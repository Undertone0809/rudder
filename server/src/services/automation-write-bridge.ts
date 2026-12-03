import type { AutomationTrigger, AutomationTriggerSecretMaterial, CreateAutomationTrigger, UpdateAutomation } from "@rudderhq/shared";
import { randomUUID } from "node:crypto";
import { HttpError } from "../errors.js";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustActivityCreateCredential, RustFoundationResponse } from "./rust-foundation-bridge.js";

export type RustAutomationWriteCredential = RustActivityCreateCredential
  | { kind: "agentJwt"; orgId: string; adapterType: string; expiresAt: number };

type AutomationDefinitionInput = {
  automationId: string;
  credential: RustAutomationWriteCredential;
  runId?: string;
};

type AutomationDefinitionUpdateInput = AutomationDefinitionInput & {
  patch: UpdateAutomation;
};

type AutomationTriggerCreateInput = AutomationDefinitionInput & {
  trigger: CreateAutomationTrigger;
};

type HostTriggerCreateInput = {
  organizationId: string;
  automationId: string;
  origin:
    | { kind: "chat"; agentId: string; userId?: string | null; runId?: string | null; conversationId: string }
    | { kind: "import"; userId?: string | null };
  trigger: CreateAutomationTrigger;
};

type CreatedAutomationTrigger = {
  trigger: AutomationTrigger;
  secretMaterial: AutomationTriggerSecretMaterial | null;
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
  | { scope: "automation-delete"; action: "automation.delete"; input: AutomationDefinitionInput }
  | { scope: "automation-update"; action: "automation.update"; input: AutomationDefinitionUpdateInput }
  | { scope: "automation-trigger-create"; action: "automation.trigger.create"; input: AutomationTriggerCreateInput & { apiUrl: string } }
  | { scope: "automation-trigger-create-from-host"; action: "automation.trigger.create_from_host"; input: HostTriggerCreateInput & { apiUrl: string } }
  | { scope: "automation-trigger-delete"; action: "automation.trigger.delete"; input: AutomationTriggerInput }
  | { scope: "automation-trigger-rotate-secret"; action: "automation.trigger.rotate_secret"; input: AutomationTriggerInput & { apiUrl: string } }
  | { scope: "automation-trigger-update"; action: "automation.trigger_update"; input: AutomationTriggerUpdateInput };

export interface AutomationWriteBridge {
  automationDelete?(actor: RustFoundationActor, input: AutomationDefinitionInput): Promise<RustFoundationResponse>;
  automationUpdate?(actor: RustFoundationActor, input: AutomationDefinitionUpdateInput): Promise<RustFoundationResponse>;
  ensureAutomationTriggerCreate?(): Promise<void>;
  automationTriggerCreate?(actor: RustFoundationActor, input: AutomationTriggerCreateInput): Promise<RustFoundationResponse>;
  automationTriggerCreateFromHost?(input: HostTriggerCreateInput): Promise<RustFoundationResponse>;
  automationTriggerDelete?(actor: RustFoundationActor, input: AutomationTriggerInput): Promise<RustFoundationResponse>;
  automationTriggerRotateSecret?(actor: RustFoundationActor, input: AutomationTriggerInput): Promise<RustFoundationResponse>;
  automationTriggerUpdate?(actor: RustFoundationActor, input: AutomationTriggerUpdateInput): Promise<RustFoundationResponse>;
}

export async function requireAutomationTriggerCreation(bridge: AutomationWriteBridge | undefined) {
  if (!bridge?.ensureAutomationTriggerCreate) throw new HttpError(503, "Rust Automation trigger creation is unavailable");
  try {
    await bridge.ensureAutomationTriggerCreate();
  } catch {
    throw new HttpError(503, "Rust Automation trigger creation is unavailable");
  }
}

export async function createAutomationTriggerFromHost(
  bridge: AutomationWriteBridge | undefined,
  input: HostTriggerCreateInput,
): Promise<CreatedAutomationTrigger> {
  let response: RustFoundationResponse | undefined;
  try {
    response = await bridge?.automationTriggerCreateFromHost?.(input);
  } catch {
    throw new HttpError(503, "Rust Automation trigger creation is unavailable");
  }
  if (!response) throw new HttpError(503, "Rust Automation trigger creation is unavailable");
  const body = JSON.parse(response.body.toString("utf8"));
  if (response.status !== 201) {
    throw new HttpError(response.status, body.error ?? "Automation trigger creation failed", body.details);
  }
  return body as CreatedAutomationTrigger;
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
  function assertTriggerCreateAuthority() {
    if (!options.getAuthorities().includes("automation_trigger_create")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation trigger creation authority was not confirmed");
    }
  }

  async function requestWrite(
    actor: RustFoundationActor,
    { scope, action, input }: SignedAutomationWrite,
  ): Promise<RustFoundationResponse> {
    await options.ensureStarted();
    const baseUrl = options.getBaseUrl();
    if (!baseUrl) throw new RustFoundationBridgeError("request_failed", "Rust foundation bridge is not running");
    if (scope === "automation-update" && !options.getAuthorities().includes("automation_update")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation definition update authority was not confirmed");
    }
    if (scope === "automation-trigger-delete" && !options.getAuthorities().includes("automation_trigger_delete")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation trigger deletion authority was not confirmed");
    }
    if (scope === "automation-trigger-create" || scope === "automation-trigger-create-from-host") {
      assertTriggerCreateAuthority();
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
      allowAnonymous: scope === "automation-trigger-create-from-host",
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
    async ensureAutomationTriggerCreate() {
      await options.ensureStarted();
      assertTriggerCreateAuthority();
    },
    automationDelete(actor, input) {
      return requestWrite(actor, { scope: "automation-delete", action: "automation.delete", input });
    },
    automationUpdate(actor, input) {
      return requestWrite(actor, { scope: "automation-update", action: "automation.update", input });
    },
    automationTriggerCreate(actor, input) {
      return requestWrite(actor, {
        scope: "automation-trigger-create", action: "automation.trigger.create",
        input: { ...input, apiUrl: String(process.env.RUDDER_API_URL) },
      });
    },
    automationTriggerCreateFromHost(input) {
      return requestWrite({ type: "none", source: "none" }, {
        scope: "automation-trigger-create-from-host", action: "automation.trigger.create_from_host",
        input: { ...input, apiUrl: String(process.env.RUDDER_API_URL) },
      });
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
