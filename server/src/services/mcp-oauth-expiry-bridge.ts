import { randomUUID } from "node:crypto";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";

export async function expireMcpOAuthSessions(
  baseUrl: string,
  secret: string,
  timeoutMs: number,
  actor: RustFoundationActor,
  orgId: string,
): Promise<void> {
  const path = `/internal/orgs/${encodeURIComponent(orgId)}/mcp-oauth-expiry`;
  const requestId = randomUUID();
  const envelope = createRustActorEnvelope({
    actor, organizationId: orgId, method: "POST", path, action: "mcp_oauth.expire_sessions",
    body: Buffer.alloc(0), secret, requestId,
  });
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "x-rudder-actor-envelope": JSON.stringify(envelope),
      "x-rudder-request-id": requestId,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== 204) {
    throw new RustFoundationBridgeError("request_failed", "Rust managed MCP OAuth session cleanup failed");
  }
}
