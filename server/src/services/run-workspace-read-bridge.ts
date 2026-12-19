import { organizationDateContext } from "./organization-catalog-read-bridge.js";
import { organizationRead, signedOrganizationRequest } from "./rust-organization-request.js";

export type RunWorkspaceReadInput = { operation: "list" | "detail"; workspaceId?: string; projectId?: unknown;
  projectWorkspaceId?: unknown; issueId?: unknown; statuses?: string[]; reuseEligible?: boolean; legacyDateTimezone?: string };

export const requestRunWorkspaceRead = signedOrganizationRequest<RunWorkspaceReadInput>({
  resource: "run-workspace-reads",
  action: "run-workspace.read",
});

export const sendRunWorkspaceRead = organizationRead<RunWorkspaceReadInput>(
  (bridge) => bridge.runWorkspaceRead,
  "Rust run workspace reads are unavailable",
).withLeadingDb(organizationDateContext);
