import { approvals, issues, type Db } from "@rudderhq/db";
import { eq } from "drizzle-orm";
import { organizationDateContext } from "./organization-catalog-read-bridge.js";
import { organizationRead, signedOrganizationRequest } from "./rust-organization-request.js";

export type ApprovalReadInput = (
  | { operation: "list"; status?: string }
  | { operation: "detail" | "issues" | "issue-approvals"; targetId: string }
  | { operation: "labels" }
) & { legacyDateTimezone?: string };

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

export const requestApprovalRead = signedOrganizationRequest<ApprovalReadInput>({
  resource: "approval-reads",
  action: "approval.read",
  failureMessage: "Rust Approval read request failed",
});

/** Selected GETs never fall back to Node projection or mutation ownership. */
export const sendApprovalRead = organizationRead<ApprovalReadInput>(
  (bridge) => bridge.approvalRead,
  "Rust Approval reads are unavailable",
  "approval",
).withTrailingDb(organizationDateContext);
