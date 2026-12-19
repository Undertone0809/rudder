import type { RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustFoundationResponse } from "./rust-foundation-bridge.js";
import { bufferedFoundationRequest } from "./rust-organization-request.js";

export type IssueCheckoutInput = {
  issueId: string;
  agentId: string;
  expectedStatuses: string[];
};

export type IssueCheckoutBridgeContext = {
  ensureStarted: () => Promise<void>;
  getBaseUrl: () => string | null;
  actorEnvelopeKey: string;
};

export async function requestIssueCheckout(
  context: IssueCheckoutBridgeContext,
  actor: RustFoundationActor,
  orgId: string,
  input: IssueCheckoutInput,
): Promise<RustFoundationResponse> {
  await context.ensureStarted();
  const baseUrl = context.getBaseUrl();
  if (!baseUrl) throw new RustFoundationBridgeError("request_failed", "Rust foundation bridge is not running");
  const requestPath = `/internal/orgs/${encodeURIComponent(orgId)}/issue-checkout`;
  const body = Buffer.from(JSON.stringify({
    orgId,
    issueId: input.issueId,
    agentId: input.agentId,
    expectedStatuses: input.expectedStatuses,
    actorRunId: actor.type === "agent" ? actor.runId ?? null : null,
  }));
  // Checkout commits issue state, activity, and the mutation outbox in one
  // transaction. Do not abort after admission; a retry could duplicate activity.
  return bufferedFoundationRequest(baseUrl, context.actorEnvelopeKey, {
    actor, organizationId: orgId, method: "POST", path: requestPath,
    action: "issue.checkout", body,
  }, null, "Rust Issue checkout request failed");
}
