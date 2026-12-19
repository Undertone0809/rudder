import { organizationDateContext } from "./organization-catalog-read-bridge.js";
import type { RustFoundationActor, RustFoundationResponse } from "./rust-foundation-bridge.js";
import { bufferedFoundationRequest, organizationRead } from "./rust-organization-request.js";

export type OverviewReadInput = { operation: "dashboard-summary" | "budget-overview"; legacyDateTimezone?: string };

export async function requestOverviewRead(baseUrl: string, secret: string, timeoutMs: number,
  actor: RustFoundationActor, orgId: string, input: OverviewReadInput): Promise<RustFoundationResponse> {
  // Startup and database-context awaits have completed. This one sample also
  // supplies envelope issuance; only the host-local calendar constructor stays Node.
  const nowMs = Date.now(), now = new Date(nowMs);
  const hostLocalMonthStartMs = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const requestPath = `/internal/orgs/${encodeURIComponent(orgId)}/overview-reads`;
  const body = Buffer.from(JSON.stringify({ ...input, nowMs, hostLocalMonthStartMs }), "utf8");
  return bufferedFoundationRequest(baseUrl, secret, {
    actor, organizationId: orgId, method: "POST", path: requestPath,
    action: "overview.read", body, nowSeconds: Math.floor(nowMs / 1000),
  }, timeoutMs);
}

export const sendOverviewRead = organizationRead<OverviewReadInput>(
  (bridge) => bridge.overviewRead,
  "Rust Overview reads are unavailable",
).withLeadingDb(organizationDateContext);
