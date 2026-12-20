import type { Db } from "@rudderhq/db";
import { sql } from "drizzle-orm";
import type { Response } from "express";
import type { RustFoundationActor, RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";
import { signedOrganizationRequest } from "./rust-organization-request.js";

export type ActivityLinkReadInput = {
  operation: "user-ledger" | "issue-runs" | "run-issues";
  userId?: string;
  issueId?: string;
  runId?: string;
  runAlias?: "heartbeat" | "agent";
  since?: string;
  until?: string;
  include?: Array<"chat" | "comments" | "issues" | "approvals" | "activity">;
  agentId?: string;
  projectId?: string;
  limit?: number;
  cursor?: string;
  /** Trusted host collation context, overridden by the signing helper. */
  canonicalLocale?: string;
  /** Signed Node connection context, never a caller-controlled query filter. */
  legacyDateTimezone?: string;
};

export const requestActivityLinkRead = signedOrganizationRequest<ActivityLinkReadInput>({
  resource: "activity-link-reads",
  action: "activity_link.read",
  failureMessage: "Rust ActivityLink read request failed",
  payload: (input) => input.operation === "user-ledger"
    ? { ...input, canonicalLocale: Intl.Collator().resolvedOptions().locale }
    : input,
});

/** Selected GETs never fall back to Node projection or mutation ownership. */
export async function sendActivityLinkRead(
  res: Response,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: ActivityLinkReadInput,
  db: Db,
): Promise<void> {
  if (!bridge?.activityLinkRead) {
    res.status(503).json({ error: "Rust ActivityLink reads are unavailable", code: "rust_foundation_activity_link_read_unavailable" });
    return;
  }
  let response: RustFoundationResponse;
  try {
    const [context] = await db.execute(sql<{ timezone: string }>`SELECT current_setting('TimeZone') AS timezone`);
    if (typeof context?.timezone !== "string") throw new Error("Missing database date context");
    response = await bridge.activityLinkRead(actor, orgId, { ...input, legacyDateTimezone: context.timezone });
  } catch {
    res.status(503).json({ error: "Rust ActivityLink reads are unavailable", code: "rust_foundation_activity_link_read_request_failed" });
    return;
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}
