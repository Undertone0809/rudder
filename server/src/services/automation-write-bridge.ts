import type { Automation, AutomationTrigger, CreateAutomation, CreateAutomationTrigger, UpdateAutomation } from "@rudderhq/shared";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HttpError } from "../errors.js";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustActivityCreateCredential, RustFoundationResponse } from "./rust-foundation-bridge.js";

// Matches Foundation's PRIVATE_CREATE_BODY_LIMIT. GitHub imports may exceed it.
const automationCreateBodyLimit = 11 * 1024 * 1024;

export type RustAutomationWriteCredential = RustActivityCreateCredential
  | { kind: "agentJwt"; orgId: string; adapterType: string; expiresAt: number };

type AutomationDefinitionInput = {
  automationId: string;
  credential: RustAutomationWriteCredential;
  runId?: string;
};

type AutomationDefinitionCreateInput = Omit<AutomationDefinitionInput, "automationId"> & {
  organizationId: string;
  definition: CreateAutomation;
};

type AutomationDefinitionUpdateInput = AutomationDefinitionInput & {
  patch: UpdateAutomation;
};

type AutomationTriggerCreateInput = AutomationDefinitionInput & {
  trigger: CreateAutomationTrigger;
};

type HostAutomationCreateInput = {
  organizationId: string;
  origin:
    | { kind: "chat"; agentId: string; userId?: string | null; runId?: string | null; conversationId: string }
    | { kind: "import"; userId?: string | null };
  definition: CreateAutomation;
  triggers: CreateAutomationTrigger[];
};

type CreatedAutomation = {
  automation: Automation;
  triggers: AutomationTrigger[];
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
  | { scope: "automation-create"; action: "automation.create"; input: AutomationDefinitionCreateInput }
  | { scope: "automation-create-from-host"; action: "automation.create_from_host"; input: HostAutomationCreateInput }
  | { scope: "automation-delete"; action: "automation.delete"; input: AutomationDefinitionInput }
  | { scope: "automation-update"; action: "automation.update"; input: AutomationDefinitionUpdateInput }
  | { scope: "automation-trigger-create"; action: "automation.trigger.create"; input: AutomationTriggerCreateInput & { apiUrl: string } }
  | { scope: "automation-trigger-delete"; action: "automation.trigger.delete"; input: AutomationTriggerInput }
  | { scope: "automation-trigger-rotate-secret"; action: "automation.trigger.rotate_secret"; input: AutomationTriggerInput & { apiUrl: string } }
  | { scope: "automation-trigger-update"; action: "automation.trigger_update"; input: AutomationTriggerUpdateInput };

export interface AutomationWriteBridge {
  automationCreate?(actor: RustFoundationActor, input: AutomationDefinitionCreateInput): Promise<RustFoundationResponse>;
  automationCreateFromHost?(input: HostAutomationCreateInput): Promise<RustFoundationResponse>;
  ensureAutomationCreate?(): Promise<void>;
  automationDelete?(actor: RustFoundationActor, input: AutomationDefinitionInput): Promise<RustFoundationResponse>;
  automationUpdate?(actor: RustFoundationActor, input: AutomationDefinitionUpdateInput): Promise<RustFoundationResponse>;
  automationTriggerCreate?(actor: RustFoundationActor, input: AutomationTriggerCreateInput): Promise<RustFoundationResponse>;
  automationTriggerDelete?(actor: RustFoundationActor, input: AutomationTriggerInput): Promise<RustFoundationResponse>;
  automationTriggerRotateSecret?(actor: RustFoundationActor, input: AutomationTriggerInput): Promise<RustFoundationResponse>;
  automationTriggerUpdate?(actor: RustFoundationActor, input: AutomationTriggerUpdateInput): Promise<RustFoundationResponse>;
}

export async function requireAutomationCreation(bridge: AutomationWriteBridge | undefined) {
  if (!bridge?.ensureAutomationCreate) throw new HttpError(503, "Rust Automation creation is unavailable");
  try {
    await bridge.ensureAutomationCreate();
  } catch {
    throw new HttpError(503, "Rust Automation creation is unavailable");
  }
}

export async function createAutomationFromHost(
  bridge: AutomationWriteBridge | undefined,
  input: HostAutomationCreateInput,
): Promise<CreatedAutomation> {
  let response: RustFoundationResponse | undefined;
  try {
    response = await bridge?.automationCreateFromHost?.(input);
  } catch {
    throw new HttpError(503, "Rust Automation creation is unavailable");
  }
  if (!response) throw new HttpError(503, "Rust Automation creation is unavailable");
  const body = JSON.parse(response.body.toString("utf8"));
  if (response.status !== 201) {
    throw new HttpError(response.status, body.error ?? "Automation creation failed", body.details);
  }
  return body as CreatedAutomation;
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
  function assertCreateAuthority() {
    if (!options.getAuthorities().includes("automation_create")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation creation authority was not confirmed");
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
    if (scope === "automation-create" || scope === "automation-create-from-host") {
      assertCreateAuthority();
    }
    if (scope === "automation-trigger-create" && !options.getAuthorities().includes("automation_trigger_create")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation trigger creation authority was not confirmed");
    }
    if (scope === "automation-trigger-rotate-secret" && !options.getAuthorities().includes("automation_trigger_rotate_secret")) {
      throw new RustFoundationBridgeError("request_failed", "Rust Automation trigger secret rotation authority was not confirmed");
    }
    const requestPath = `/internal/${scope}`;
    let body = Buffer.from(JSON.stringify(input), "utf8");
    let commandDirectory: string | undefined;
    try {
      if (scope === "automation-create-from-host" && body.length > automationCreateBodyLimit) {
        commandDirectory = await mkdtemp(resolve(tmpdir(), "rudder-automation-create-"));
        const commandFile = join(commandDirectory, "command.json");
        await writeFile(commandFile, body, { flag: "wx", mode: 0o600 });
        const sha256 = createHash("sha256").update(body).digest("hex");
        body = Buffer.from(JSON.stringify({ commandFile, sha256 }), "utf8");
      }
      const requestId = randomUUID();
      const envelope = createRustActorEnvelope({
        actor, organizationId: scope, method: "POST", path: requestPath,
        action, body, secret: options.actorEnvelopeKey, requestId,
        allowAnonymous: scope === "automation-create-from-host",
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
    } finally {
      if (commandDirectory) await rm(commandDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    async ensureAutomationCreate() {
      await options.ensureStarted();
      assertCreateAuthority();
    },
    automationCreate(actor, input) {
      return requestWrite(actor, { scope: "automation-create", action: "automation.create", input });
    },
    automationCreateFromHost(input) {
      return requestWrite({ type: "none", source: "none" }, {
        scope: "automation-create-from-host", action: "automation.create_from_host",
        input,
      });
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
