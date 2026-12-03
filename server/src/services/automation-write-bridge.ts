import { randomUUID } from "node:crypto";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustActivityCreateCredential, RustFoundationResponse } from "./rust-foundation-bridge.js";

export type RustAutomationDeleteCredential = RustActivityCreateCredential
  | { kind: "agentJwt"; orgId: string; adapterType: string; expiresAt: number };

type AutomationDeleteInput = {
  automationId: string;
  credential: RustAutomationDeleteCredential;
  runId?: string;
};

export interface AutomationWriteBridge {
  automationDelete?(actor: RustFoundationActor, input: AutomationDeleteInput): Promise<RustFoundationResponse>;
}

export function assertAutomationWriteAuthorities(authorities: readonly string[]) {
  if (!authorities.includes("automation_delete")) {
    throw new RustFoundationBridgeError("startup_failed", "Rust Automation deletion authority was not confirmed");
  }
}

export function createAutomationWriteBridge(options: {
  ensureStarted: () => Promise<void>;
  getBaseUrl: () => string | null;
  actorEnvelopeKey: string;
}): Required<AutomationWriteBridge> {
  return {
    async automationDelete(actor, input) {
      await options.ensureStarted();
      const baseUrl = options.getBaseUrl();
      if (!baseUrl) throw new RustFoundationBridgeError("request_failed", "Rust foundation bridge is not running");
      const requestPath = "/internal/automation-delete";
      const body = Buffer.from(JSON.stringify(input), "utf8");
      const requestId = randomUUID();
      const envelope = createRustActorEnvelope({
        actor, organizationId: "automation-delete", method: "POST", path: requestPath,
        action: "automation.delete", body, secret: options.actorEnvelopeKey, requestId,
      });
      const response = await fetch(`${baseUrl}${requestPath}`, {
        method: "POST",
        body: body as unknown as BodyInit,
        headers: {
          "content-type": "application/json",
          "x-rudder-actor-envelope": JSON.stringify(envelope),
          "x-rudder-request-id": requestId,
        },
        // An admitted deletion may commit while the reply is pending.
      });
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "application/json",
        body: Buffer.from(await response.arrayBuffer()),
      };
    },
  };
}
