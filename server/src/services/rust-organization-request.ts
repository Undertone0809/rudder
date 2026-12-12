import { randomUUID } from "node:crypto";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustFoundationResponse } from "./rust-foundation-bridge.js";

export type OrganizationRequest<Input> = (
  baseUrl: string,
  secret: string,
  timeoutMs: number,
  actor: RustFoundationActor,
  orgId: string,
  input: Input,
) => Promise<RustFoundationResponse>;

/** For signed, timeout-bound JSON POSTs with a buffered response. */
export function signedOrganizationRequest<Input>(options: {
  resource: string;
  action: string;
  failureMessage?: string;
  payload?: (input: Input) => unknown;
}): OrganizationRequest<Input> {
  return async (baseUrl, secret, timeoutMs, actor, orgId, input) => {
    const path = `/internal/orgs/${encodeURIComponent(orgId)}/${options.resource}`;
    const body = Buffer.from(JSON.stringify(options.payload ? options.payload(input) : input), "utf8");
    const requestId = randomUUID();
    const envelope = createRustActorEnvelope({
      actor, organizationId: orgId, method: "POST", path, action: options.action, body, secret, requestId,
    });

    // Only transport and body-read errors are wrapped. Some callers propagate them directly.
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rudder-actor-envelope": JSON.stringify(envelope),
          "x-rudder-request-id": requestId,
        },
        body: body as unknown as BodyInit,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "application/json",
        body: Buffer.from(await response.arrayBuffer()),
      };
    } catch (cause) {
      if (!options.failureMessage) throw cause;
      throw new RustFoundationBridgeError("request_failed", options.failureMessage, { cause });
    }
  };
}
