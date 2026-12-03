import { randomUUID } from "node:crypto";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustFoundationResponse } from "./rust-foundation-bridge.js";

export async function requestManagedMcpTools(
  baseUrl: string | null,
  actorEnvelopeKey: string,
  requestTimeoutMs: number,
  actor: RustFoundationActor,
  bindingId: string,
  localTrusted: boolean,
): Promise<RustFoundationResponse> {
  if (!baseUrl || !actor.orgId || !actor.runId) {
    throw new RustFoundationBridgeError("request_failed", "Rust Managed MCP catalog is unavailable");
  }
  const requestPath = `/internal/orgs/${encodeURIComponent(actor.orgId)}/managed-mcp-tools`;
  const body = Buffer.from(JSON.stringify({ bindingId, localTrusted, runId: actor.runId }));
  const requestId = randomUUID();
  const envelope = createRustActorEnvelope({
    actor, organizationId: actor.orgId, method: "POST", path: requestPath,
    action: "managed_mcp.tools.list", body, secret: actorEnvelopeKey, requestId,
  });
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method: "POST",
    body: body as unknown as BodyInit,
    headers: {
      "content-type": "application/json",
      "x-rudder-actor-envelope": JSON.stringify(envelope),
      "x-rudder-request-id": requestId,
    },
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "application/json",
    body: Buffer.from(await response.arrayBuffer()),
  };
}
