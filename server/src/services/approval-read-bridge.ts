import { approvals, issues, type Db } from "@rudderhq/db";
import type { IssueLabel } from "@rudderhq/shared";
import { eq, sql } from "drizzle-orm";
import type { Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../errors.js";
import {
  createRustActorEnvelope, RustFoundationBridgeError,
  type RustFoundationActor, type RustFoundationBridge, type RustFoundationResponse,
} from "./rust-foundation-bridge.js";

type PublicApprovalReadInput = (
  | { operation: "list"; status?: string }
  | { operation: "detail" | "issues" | "issue-approvals"; targetId: string }
  | { operation: "labels" }
) & { legacyDateTimezone?: string };

export type ApprovalReadInput = PublicApprovalReadInput | { operation: "internal-label-catalog" };
export type LabelCatalogEntry = Pick<IssueLabel, "id" | "name">;

const labelCatalogEntries = z.array(z.object({ id: z.string(), name: z.string() }));

/** Match the legacy postgres-js text binding after Express's simple parser. */
export function approvalStatusQuery(value: unknown): string | undefined {
  return value ? String(value) : undefined;
}

/** Identity only; Rust rechecks this target and owns all response projection. */
export async function approvalReadIdentity(db: Db, kind: "approval" | "issue", id: string) {
  const table = kind === "approval" ? approvals : issues;
  return db.select({ id: table.id, orgId: table.orgId }).from(table).where(eq(table.id, id))
    .then((rows) => rows[0] ?? null);
}

export async function requestApprovalRead(
  baseUrl: string,
  secret: string,
  timeoutMs: number,
  actor: RustFoundationActor,
  orgId: string,
  input: ApprovalReadInput,
): Promise<RustFoundationResponse> {
  const internalCatalog = input.operation === "internal-label-catalog";
  const resource = internalCatalog ? "label-catalog" : "approval-reads";
  const path = `/internal/orgs/${encodeURIComponent(orgId)}/${resource}`;
  const body = Buffer.from(JSON.stringify(internalCatalog ? { operation: "labels" } : input));
  const requestId = randomUUID();
  const envelope = createRustActorEnvelope({ actor, organizationId: orgId, method: "POST", path,
    action: internalCatalog ? "label_catalog.read" : "approval.read", body, secret, requestId, allowAnonymous: internalCatalog });
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-rudder-actor-envelope": JSON.stringify(envelope), "x-rudder-request-id": requestId },
      body: body as unknown as BodyInit,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, contentType: response.headers.get("content-type") ?? "application/json", body: Buffer.from(await response.arrayBuffer()) };
  } catch (cause) {
    throw new RustFoundationBridgeError("request_failed", "Rust Approval read request failed", { cause });
  }
}

export async function readLabelCatalog(
  bridge: Pick<RustFoundationBridge, "approvalRead"> | undefined,
  orgId: string,
): Promise<LabelCatalogEntry[]> {
  try {
    const response = await bridge?.approvalRead?.({ type: "none", source: "none" }, orgId, { operation: "internal-label-catalog" });
    if (response?.status === 200) return labelCatalogEntries.parse(JSON.parse(response.body.toString("utf8")));
  } catch {
    // Unavailable or malformed native replies cannot substitute for the organization's label catalog.
  }
  throw new HttpError(503, "Rust label catalog is unavailable");
}

/** Selected GETs never fall back to Node projection or mutation ownership. */
export async function sendApprovalRead(
  res: Response,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: PublicApprovalReadInput,
  db: Db,
): Promise<void> {
  if (!bridge?.approvalRead) {
    res.status(503).json({ error: "Rust Approval reads are unavailable", code: "rust_foundation_approval_read_unavailable" });
    return;
  }
  let response: RustFoundationResponse;
  try {
    const [context] = await db.execute(sql<{ timezone: string }>`SELECT current_setting('TimeZone') AS timezone`);
    if (typeof context?.timezone !== "string") throw new Error("Missing database date context");
    response = await bridge.approvalRead(actor, orgId, { ...input, legacyDateTimezone: context.timezone });
  } catch {
    res.status(503).json({ error: "Rust Approval reads are unavailable", code: "rust_foundation_approval_read_request_failed" });
    return;
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}
