import { randomUUID } from "node:crypto";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustActivityCreateCredential, RustFoundationResponse } from "./rust-foundation-bridge.js";

export type RustAutomationWriteCredential = RustActivityCreateCredential
  | { kind: "agentJwt"; orgId: string; adapterType: string; expiresAt: number };

type AutomationDeleteInput = {
  automationId: string;
  credential: RustAutomationWriteCredential;
  runId?: string;
};

type AutomationTriggerInput = {
  triggerId: string;
  credential: RustAutomationWriteCredential;
  runId?: string;
};
type AutomationTriggerUpdateInput = AutomationTriggerInput & {
  patch: unknown;
};

type SignedAutomationWrite =
  | { scope: "automation-delete"; action: "automation.delete"; input: AutomationDeleteInput }
  | { scope: "automation-trigger-delete"; action: "automation.trigger.delete"; input: AutomationTriggerInput }
  | { scope: "automation-trigger-rotate-secret"; action: "automation.trigger.rotate_secret"; input: AutomationTriggerInput & { apiUrl: string } }
  | { scope: "automation-trigger-update"; action: "automation.trigger_update"; input: AutomationTriggerUpdateInput };

export interface AutomationWriteBridge {
  automationDelete?(actor: RustFoundationActor, input: AutomationDeleteInput): Promise<RustFoundationResponse>;
  automationTriggerDelete?(actor: RustFoundationActor, input: AutomationTriggerInput): Promise<RustFoundationResponse>;
  automationTriggerRotateSecret?(actor: RustFoundationActor, input: AutomationTriggerInput): Promise<RustFoundationResponse>;
  automationTriggerUpdate?(actor: RustFoundationActor, input: AutomationTriggerUpdateInput): Promise<RustFoundationResponse>;
}

export function assertAutomationWriteAuthorities(authorities: readonly string[]) {
  if (!authorities.includes("automation_delete")) {
    throw new RustFoundationBridgeError("startup_failed", "Rust Automation deletion authority was not confirmed");
  }
  if (!authorities.includes("automation_trigger_update")) {
    throw new RustFoundationBridgeError("startup_failed", "Rust Automation trigger update authority was not confirmed");
  }
}

export function createAutomationWriteBridge(options: {
  ensureStarted: () => Promise<void>;
  getBaseUrl: () => string | null;
  getAuthorities: () => readonly string[];
  actorEnvelopeKey: string;
}): Required<AutomationWriteBridge> {
  async function requestWrite(
    actor: RustFoundationActor,
    { scope, action, input }: SignedAutomationWrite,
  ): Promise<RustFoundationResponse> {
    await options.ensureStarted();
    const baseUrl = options.getBaseUrl();
    if (!baseUrl) throw new RustFoundationBridgeError("request_failed", "Rust foundation bridge is not running");
    if (scope === "automation-trigger-delete" && !options.getAuthorities().includes("automation_trigger_delete")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation trigger deletion authority was not confirmed");
    }
    if (scope === "automation-trigger-rotate-secret" && !options.getAuthorities().includes("automation_trigger_rotate_secret")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation trigger secret rotation authority was not confirmed");
    }
    const requestPath = `/internal/${scope}`;
    const body = Buffer.from(JSON.stringify(input), "utf8");
    const requestId = randomUUID();
    const envelope = createRustActorEnvelope({
      actor, organizationId: scope, method: "POST", path: requestPath,
      action, body, secret: options.actorEnvelopeKey, requestId,
    });
    // An admitted mutation may commit while the reply is pending.
    const response = await fetch(`${baseUrl}${requestPath}`, {
      method: "POST",
      body: body as unknown as BodyInit,
      headers: {
        "content-type": "application/json",
        "x-rudder-actor-envelope": JSON.stringify(envelope),
        "x-rudder-request-id": requestId,
      },
    });
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "application/json",
      body: Buffer.from(await response.arrayBuffer()),
    };
  }

  return {
    automationDelete(actor, input) {
      return requestWrite(actor, { scope: "automation-delete", action: "automation.delete", input });
    },
    automationTriggerDelete(actor, input) {
      return requestWrite(actor, { scope: "automation-trigger-delete", action: "automation.trigger.delete", input });
    },
    automationTriggerRotateSecret(actor, input) {
      return requestWrite(actor, {
        scope: "automation-trigger-rotate-secret", action: "automation.trigger.rotate_secret",
        input: { ...input, apiUrl: String(process.env.RUDDER_API_URL) },
      });
    },
    automationTriggerUpdate(actor, input) {
      return requestWrite(actor, { scope: "automation-trigger-update", action: "automation.trigger_update", input });
    },
  };
}
