import { randomUUID } from "node:crypto";
import { publishLiveEvent } from "./live-events.js";
import { createRustActorEnvelope } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";

export type RunInactivitySweepOptions = { recoveryCutoff?: Date };

export async function requestRunInactivityWarnings(
  getBaseUrl: () => string | null,
  actorEnvelopeKey: string,
  requestTimeoutMs: number,
  options?: RunInactivitySweepOptions,
): Promise<void> {
  const sweepBaseUrl = getBaseUrl();
  if (!sweepBaseUrl) return;
  const path = "/internal/run-inactivity-warnings";
  const scope = "run-inactivity-warnings";
  const method = "POST";
  const signal = AbortSignal.timeout(requestTimeoutMs);
  let afterRunId: string | null = null;
  do {
    const body = Buffer.from(JSON.stringify({ afterRunId, recoveryCutoffMs: options?.recoveryCutoff?.getTime() }));
    const requestId = randomUUID();
    const envelope = createRustActorEnvelope({
      actor: { type: "none", source: "none", sessionId: scope },
      organizationId: scope, method, path, action: "run.inactivity.warn",
      body, secret: actorEnvelopeKey, requestId, allowAnonymous: true,
    });
    const response = await fetch(`${sweepBaseUrl}${path}`, {
      method,
      body: body as unknown as BodyInit,
      signal,
      headers: {
        "content-type": "application/json",
        "x-rudder-actor-envelope": JSON.stringify(envelope),
        "x-rudder-request-id": requestId,
      },
    });
    if (!response.ok) {
      throw new RustFoundationBridgeError("request_failed", `Rust Run inactivity sweep returned HTTP ${response.status}`);
    }
    const page = await response.json() as {
      events: Array<{ orgId: string; runId: string; seq: number } & Record<string, unknown>>;
      nextAfterRunId: string | null;
    };
    if (getBaseUrl() !== sweepBaseUrl) return;
    for (const { orgId, ...payload } of page.events) {
      publishLiveEvent({ orgId, type: "heartbeat.run.event", payload });
    }
    afterRunId = page.nextAfterRunId;
  } while (afterRunId);
}
