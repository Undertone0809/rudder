import type { Db } from "@rudderhq/db";
import { sql } from "drizzle-orm";
import type { Response } from "express";
import { HttpError } from "../errors.js";
import type { RustFoundationActor, RustFoundationBridge } from "./rust-foundation-bridge.js";
import { signedOrganizationRequest } from "./rust-organization-request.js";

export type RunWorkspaceReadInput = { operation: "list" | "detail"; workspaceId?: string; projectId?: unknown;
  projectWorkspaceId?: unknown; issueId?: unknown; statuses?: string[]; reuseEligible?: boolean; legacyDateTimezone?: string };

export const requestRunWorkspaceRead = signedOrganizationRequest<RunWorkspaceReadInput>({
  resource: "run-workspace-reads",
  action: "run-workspace.read",
});

export async function sendRunWorkspaceRead(db: Db, res: Response, bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor, orgId: string, input: RunWorkspaceReadInput): Promise<void> {
  if (!bridge?.runWorkspaceRead) throw new HttpError(503, "Rust run workspace reads are unavailable");
  let response;
  try {
    const [context] = await db.execute(sql<{ timezone: string }>`SELECT current_setting('TimeZone') AS timezone`);
    if (typeof context?.timezone !== "string") throw new Error("Missing database date context");
    response = await bridge.runWorkspaceRead(actor, orgId, { ...input, legacyDateTimezone: context.timezone });
  } catch { throw new HttpError(503, "Rust run workspace reads are unavailable"); }
  res.status(response.status).type(response.contentType).send(response.body);
}
