import { organizationDateContext } from "./organization-catalog-read-bridge.js";
import { organizationRead, signedOrganizationRequest } from "./rust-organization-request.js";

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
export const sendActivityLinkRead = organizationRead<ActivityLinkReadInput>(
  (bridge) => bridge.activityLinkRead,
  "Rust ActivityLink reads are unavailable",
  "activity_link",
).withTrailingDb(organizationDateContext);
