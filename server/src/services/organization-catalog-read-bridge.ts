import type { Db } from "@rudderhq/db";
import { sql } from "drizzle-orm";
import type { Response } from "express";
import { randomUUID } from "node:crypto";
import { signRustBridgeMessage } from "./rust-actor-envelope.js";
import {
  createRustActorEnvelope, RustFoundationBridgeError,
  type RustFoundationActor, type RustFoundationBridge, type RustFoundationResponse,
} from "./rust-foundation-bridge.js";

export type OrganizationCatalogReadInput = {
  operation: "detail" | "resources" | "intelligence-profiles";
  /** Signed Node connection context, never a caller-controlled query filter. */
  legacyDateTimezone?: string;
};

const ORGANIZATION_LIST_PATH = "/internal/organization-list";
const ORGANIZATION_LIST_DOMAIN = Buffer.from(`rudder.organization-list.v1\0POST\0${ORGANIZATION_LIST_PATH}\0`);

function listActor(actor: RustFoundationActor) {
  if (actor.type === "board") {
    if (actor.source === "local_implicit") return { kind: "local_implicit" };
    if (actor.source === "session" && actor.userId && actor.sessionId) {
      return { kind: "session", user_id: actor.userId, session_id: actor.sessionId };
    }
    if (actor.source === "board_key" && actor.userId && actor.keyId) {
      return { kind: "board_key", user_id: actor.userId, key_id: actor.keyId };
    }
  }
  throw new RustFoundationBridgeError("request_failed", "Organization list requires a verified Board identity");
}

export async function requestOrganizationList(
  baseUrl: string,
  secret: string,
  timeoutMs: number,
  actor: RustFoundationActor,
): Promise<RustFoundationResponse> {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({
    actor: listActor(actor),
    nonce: randomUUID(),
    issued_at: Math.max(1, now - 1),
    expires_at: now + 60,
  }));
  return requestOrganizationRead(baseUrl, ORGANIZATION_LIST_PATH, timeoutMs, body, {
    "x-rudder-instance-signature": signRustBridgeMessage(secret, Buffer.concat([ORGANIZATION_LIST_DOMAIN, body])),
  }, "error");
}

export async function requestOrganizationCatalogRead(
  baseUrl: string,
  secret: string,
  timeoutMs: number,
  actor: RustFoundationActor,
  orgId: string,
  input: OrganizationCatalogReadInput,
): Promise<RustFoundationResponse> {
  const path = `/internal/orgs/${encodeURIComponent(orgId)}/organization-catalog-reads`;
  const body = Buffer.from(JSON.stringify(input));
  const requestId = randomUUID();
  const envelope = createRustActorEnvelope({ actor, organizationId: orgId, method: "POST", path,
    action: "organization_catalog.read", body, secret, requestId });
  return requestOrganizationRead(baseUrl, path, timeoutMs, body, {
    "x-rudder-actor-envelope": JSON.stringify(envelope), "x-rudder-request-id": requestId,
  });
}

async function requestOrganizationRead(
  baseUrl: string, path: string, timeoutMs: number, body: Buffer, headers: Record<string, string>,
  redirect?: RequestRedirect,
): Promise<RustFoundationResponse> {
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: body as unknown as BodyInit,
      signal: AbortSignal.timeout(timeoutMs),
      redirect,
    });
    return { status: response.status, contentType: response.headers.get("content-type") ?? "application/json", body: Buffer.from(await response.arrayBuffer()) };
  } catch (cause) {
    throw new RustFoundationBridgeError("request_failed", "Rust Organization catalog read request failed", { cause });
  }
}

export async function sendOrganizationList(
  res: Response,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
): Promise<void> {
  let response: RustFoundationResponse | undefined;
  try {
    response = await bridge?.organizationList?.(actor);
  } catch {
    // An unavailable private reader must not return the old Node projection.
  }
  if (!response || response.status === 404) {
    res.status(503).json({ error: "Rust organization list is unavailable", code: "rust_foundation_organization_list_unavailable" });
    return;
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}

/** Selected GETs never fall back to Node projection or mutation ownership. */
export async function sendOrganizationCatalogRead(
  res: Response,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: OrganizationCatalogReadInput,
  db: Db,
): Promise<void> {
  if (!bridge?.organizationCatalogRead) {
    res.status(503).json({ error: "Rust Organization catalog reads are unavailable", code: "rust_foundation_organization_catalog_read_unavailable" });
    return;
  }
  let response: RustFoundationResponse;
  try {
    let request = input;
    if (input.operation !== "detail") {
      const [context] = await db.execute(sql<{ timezone: string }>`SELECT current_setting('TimeZone') AS timezone`);
      if (typeof context?.timezone !== "string") throw new Error("Missing database date context");
      request = { ...input, legacyDateTimezone: context.timezone };
    }
    response = await bridge.organizationCatalogRead(actor, orgId, request);
  } catch {
    res.status(503).json({ error: "Rust Organization catalog reads are unavailable", code: "rust_foundation_organization_catalog_read_request_failed" });
    return;
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}
