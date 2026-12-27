import { arrayMove } from "@dnd-kit/sortable";
import {
  models as CLAUDE_LOCAL_MODELS,
  DEFAULT_CLAUDE_LOCAL_MODEL,
} from "@rudderhq/agent-runtime-claude-local";
import {
  DEFAULT_CODEX_LOCAL_COUNT_SUBSCRIPTION_USAGE_AS_COST,
  DEFAULT_CODEX_LOCAL_MODEL,
  DEFAULT_CODEX_LOCAL_REASONING_EFFORT,
  DEFAULT_CODEX_LOCAL_SEARCH,
} from "@rudderhq/agent-runtime-codex-local";
import { DEFAULT_CURSOR_LOCAL_MODEL } from "@rudderhq/agent-runtime-cursor-local";
import type { CreateConfigValues, ModelFallbackConfig } from "@rudderhq/agent-runtime-utils";
import { normalizeModelFallbacks } from "@rudderhq/agent-runtime-utils";
import type {
  Agent,
  AgentRuntimeEnvironmentTestResult,
  EnvBinding
} from "@rudderhq/shared";
import { getUIAdapter } from "../agent-runtimes";
import type { AgentRuntimeModel } from "../api/agents";
import { NEW_AGENT_CODEX_LOCAL_MODEL, NEW_AGENT_CODEX_LOCAL_REASONING_EFFORT } from "../lib/runtime-models";
import {
  claudeLocalThinkingEffortOptionsForModel,
  codexLocalReasoningEffortOptionsForModel,
  cursorLocalThinkingEffortOptionsForModel,
  openCodeLocalVariantOptionsForModel,
  piLocalThinkingEffortOptionsForModel,
  type RuntimeModelMetadata,
  withDefaultThinkingEffortOption
} from "../lib/runtime-thinking-effort";
import { defaultCreateValues } from "./agent-config-defaults";
import {
  adapterLabels
} from "./agent-config-primitives";

/* ---- Create mode values ---- */

// Canonical type lives in @rudderhq/agent-runtime-utils; re-exported here
// so existing imports from this file keep working.
export type { CreateConfigValues } from "@rudderhq/agent-runtime-utils";

export type AgentConfigFormProps = {
  adapterModels?: AgentRuntimeModel[];
  onDirtyChange?: (dirty: boolean) => void;
  onSaveActionChange?: (save: (() => void) | null) => void;
  onCancelActionChange?: (cancel: (() => void) | null) => void;
  hideInlineSave?: boolean;
  showAdapterTypeField?: boolean;
  showAdapterTestEnvironmentButton?: boolean;
  showCreateRunPolicySection?: boolean;
  hideInstructionsFile?: boolean;
  /** Hide the prompt template field from the Identity section (used when it's shown in a separate Prompts tab). */
  hidePromptTemplate?: boolean;
  /** "cards" renders each section as heading + bordered card (for settings pages). Default: "inline" (border-b dividers). */
  sectionLayout?: "inline" | "cards";
} & (
  | {
      mode: "create";
      values: CreateConfigValues;
      onChange: (patch: Partial<CreateConfigValues>) => void;
    }
  | {
      mode: "edit";
      agent: Agent;
      onSave: (patch: Record<string, unknown>) => void;
      isSaving?: boolean;
    }
);

/* ---- Edit mode overlay (dirty tracking) ---- */

export interface Overlay {
  identity: Record<string, unknown>;
  agentRuntimeType?: string;
  agentRuntimeConfig: Record<string, unknown>;
  heartbeat: Record<string, unknown>;
  runtime: Record<string, unknown>;
}

export const emptyOverlay: Overlay = {
  identity: {},
  agentRuntimeConfig: {},
  heartbeat: {},
  runtime: {},
};

/** Stable empty object used as fallback for missing env config to avoid new-object-per-render. */
export const EMPTY_ENV: Record<string, EnvBinding> = {};

export function isOverlayDirty(o: Overlay): boolean {
  return (
    Object.keys(o.identity).length > 0 ||
    o.agentRuntimeType !== undefined ||
    Object.keys(o.agentRuntimeConfig).length > 0 ||
    Object.keys(o.heartbeat).length > 0 ||
    Object.keys(o.runtime).length > 0
  );
}

export { formatArgList, inputClass, parseCommaArgs } from "./agent-config-primitives";

const effortByRuntime = {
  claude_local: { key: "effort", options: claudeLocalThinkingEffortOptionsForModel },
  codex_local: {
    key: "modelReasoningEffort",
    options: (model: string, metadata?: RuntimeModelMetadata) =>
      withDefaultThinkingEffortOption("Auto", codexLocalReasoningEffortOptionsForModel(model, metadata)),
  },
  opencode_local: { key: "variant", options: openCodeLocalVariantOptionsForModel },
  pi_local: { key: "thinking", options: piLocalThinkingEffortOptionsForModel },
  cursor: { key: "effort", options: cursorLocalThinkingEffortOptionsForModel },
} as const;

function supportsThinkingEffort(runtimeType: string): runtimeType is keyof typeof effortByRuntime {
  return Object.hasOwn(effortByRuntime, runtimeType);
}

export const LOCAL_MODEL_RUNTIME_TYPES = [
  "claude_local",
  "codex_local",
  "opencode_local",
  "pi_local",
  "cursor",
] as const;

export function defaultModelForRuntime(agentRuntimeType: string, mode: "create" | "configure" = "configure") {
  if (agentRuntimeType === "claude_local") {
    return CLAUDE_LOCAL_MODELS.find((model) => model.id === DEFAULT_CLAUDE_LOCAL_MODEL)?.id
      ?? CLAUDE_LOCAL_MODELS.find((model) => model.id.startsWith("deepseek"))?.id
      ?? CLAUDE_LOCAL_MODELS[0]?.id
      ?? "";
  }
  if (agentRuntimeType === "codex_local") {
    return mode === "create" ? NEW_AGENT_CODEX_LOCAL_MODEL : DEFAULT_CODEX_LOCAL_MODEL;
  }
  if (agentRuntimeType === "cursor") return DEFAULT_CURSOR_LOCAL_MODEL;
  if (agentRuntimeType === "opencode_local") return "opencode/deepseek-v4-flash-free";
  if (agentRuntimeType === "pi_local") return "kimi-coding/kimi-for-coding";
  return "";
}

export function defaultCommandForRuntime(agentRuntimeType: string) {
  if (agentRuntimeType === "hermes_local") return "hermes";
  if (agentRuntimeType === "codex_local") return "codex";
  if (agentRuntimeType === "pi_local") return "pi";
  if (agentRuntimeType === "cursor") return "cursor-agent";
  if (agentRuntimeType === "opencode_local") return "opencode";
  return "claude";
}

export function createValuesForRuntime(
  agentRuntimeType: string,
  mode: "create" | "configure" = "configure",
): CreateConfigValues {
  const values: CreateConfigValues = {
    ...defaultCreateValues,
    agentRuntimeType,
    model: defaultModelForRuntime(agentRuntimeType, mode),
    modelFallbacks: [],
    command: agentRuntimeType === "codex_local" || agentRuntimeType === "hermes_local"
      ? ""
      : defaultCommandForRuntime(agentRuntimeType),
  };
  if (agentRuntimeType === "codex_local") {
    values.thinkingEffort = mode === "create"
      ? NEW_AGENT_CODEX_LOCAL_REASONING_EFFORT
      : DEFAULT_CODEX_LOCAL_REASONING_EFFORT;
    values.search = DEFAULT_CODEX_LOCAL_SEARCH;
    values.countSubscriptionUsageAsCost = DEFAULT_CODEX_LOCAL_COUNT_SUBSCRIPTION_USAGE_AS_COST;
    values.dangerouslyBypassSandbox = false;
    values.codexProfileId = "operator-default";
  }
  if (agentRuntimeType === "claude_local") {
    values.dangerouslySkipPermissions = false;
    values.permissionMode = "auto";
  }
  if (agentRuntimeType === "opencode_local") {
    values.dangerouslySkipPermissions = false;
  }
  return values;
}

export function defaultConfigForRuntime(agentRuntimeType: string): Record<string, unknown> {
  return getUIAdapter(agentRuntimeType).buildAdapterConfig(createValuesForRuntime(agentRuntimeType));
}

export function defaultFallbackRuntime(primaryRuntimeType: string) {
  return primaryRuntimeType === "claude_local" ? "codex_local" : "claude_local";
}

export function defaultFallbackItem(primaryRuntimeType: string): ModelFallbackConfig {
  return defaultFallbackForRuntime(defaultFallbackRuntime(primaryRuntimeType));
}

export function defaultFallbackForRuntime(agentRuntimeType: string): ModelFallbackConfig {
  const config = defaultConfigForRuntime(agentRuntimeType);
  const model = typeof config.model === "string" ? config.model : defaultModelForRuntime(agentRuntimeType);
  return {
    agentRuntimeType,
    model,
    config,
  };
}

export function defaultFallbackItemForChain(
  primaryRuntimeType: string,
  existingFallbacks: ModelFallbackConfig[],
): ModelFallbackConfig {
  const existingKeys = new Set(
    existingFallbacks.map((fallback) => `${fallback.agentRuntimeType}\u0000${fallback.model}`),
  );
  const preferredRuntimeTypes = [
    defaultFallbackRuntime(primaryRuntimeType),
    "opencode_local",
    "pi_local",
    "cursor",
    "codex_local",
    "claude_local",
  ];
  for (const agentRuntimeType of preferredRuntimeTypes) {
    const item = defaultFallbackForRuntime(agentRuntimeType);
    if (!existingKeys.has(`${agentRuntimeType}\u0000${item.model}`)) return item;
  }
  return defaultFallbackItem(primaryRuntimeType);
}

export function thinkingEffortKeyForRuntime(agentRuntimeType: string) {
  return supportsThinkingEffort(agentRuntimeType) ? effortByRuntime[agentRuntimeType].key : "effort";
}

export function thinkingEffortOptionsForRuntime(
  agentRuntimeType: string,
  model = "",
  metadata?: RuntimeModelMetadata,
) {
  if (!supportsThinkingEffort(agentRuntimeType)) return [];
  return effortByRuntime[agentRuntimeType].options(model, metadata)
    .map((option) => ({ id: option.value, label: option.label }));
}

export function thinkingEffortLabelForRuntime(_agentRuntimeType: string) {
  return "Thinking effort";
}

export function shouldShowThinkingEffort(
  agentRuntimeType: string,
  model = "",
  metadata?: RuntimeModelMetadata,
) {
  return supportsThinkingEffort(agentRuntimeType)
    ? thinkingEffortOptionsForRuntime(agentRuntimeType, model, metadata).length > 1
    : agentRuntimeType in effortByRuntime;
}

export function hasClearedConfigValue(configPatch: Record<string, unknown>) {
  return Object.values(configPatch).some((value) => value === undefined);
}

export function omitClearedConfigValues(config: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
}

export function primaryModelFallbackKey(agentRuntimeType: string, model: string) {
  return { agentRuntimeType, model };
}

export function normalizeModelFallbacksForEditor(
  rawFallbacks: unknown,
  primary: { agentRuntimeType: string; model: string },
) {
  return normalizeModelFallbacks(rawFallbacks, {
    agentRuntimeType: primary.agentRuntimeType,
    model: "",
  });
}

export type RuntimeChainItem = {
  id: string;
  agentRuntimeType: string;
  model: string;
  config: Record<string, unknown>;
};

export function runtimeChainItemsFromConfig({
  primaryRuntimeType,
  primaryModel,
  primaryConfig,
}: {
  primaryRuntimeType: string;
  primaryModel: string;
  primaryConfig: Record<string, unknown>;
}): RuntimeChainItem[] {
  const primaryConfigWithoutFallbacks = { ...primaryConfig };
  delete primaryConfigWithoutFallbacks.modelFallbacks;
  const fallbacks = normalizeModelFallbacksForEditor(
    primaryConfig.modelFallbacks ?? [],
    primaryModelFallbackKey(primaryRuntimeType, primaryModel),
  );
  return [
    {
      id: "primary",
      agentRuntimeType: primaryRuntimeType,
      model: primaryModel,
      config: {
        ...primaryConfigWithoutFallbacks,
        ...(primaryModel ? { model: primaryModel } : {}),
      },
    },
    ...fallbacks.map((fallback, index) => ({
      id: `fallback-${index}`,
      agentRuntimeType: fallback.agentRuntimeType,
      model: fallback.model,
      config: {
        ...(fallback.config ?? {}),
        ...(fallback.model ? { model: fallback.model } : {}),
      },
    })),
  ];
}

export function applyRuntimeChainOrder(
  chain: RuntimeChainItem[],
  activeId: string,
  overId: string,
): {
  primary: RuntimeChainItem;
  fallbacks: ModelFallbackConfig[];
} {
  const activeIndex = chain.findIndex((item) => item.id === activeId);
  const overIndex = chain.findIndex((item) => item.id === overId);
  if (activeIndex < 0 || overIndex < 0 || activeIndex === overIndex) {
    return runtimeChainItemsToConfig(chain);
  }
  return runtimeChainItemsToConfig(arrayMove(chain, activeIndex, overIndex));
}

function runtimeChainItemsToConfig(chain: RuntimeChainItem[]) {
  const primary = chain[0] ?? {
    id: "primary",
    agentRuntimeType: "codex_local",
    model: "",
    config: {},
  };
  return {
    primary,
    fallbacks: chain.slice(1).map((item) => ({
      agentRuntimeType: item.agentRuntimeType,
      model: item.model,
      config: {
        ...item.config,
        ...(item.model ? { model: item.model } : {}),
      },
    })),
  };
}

export const runtimeProviderRailClassName =
  "flex gap-3 overflow-x-auto overscroll-x-contain pb-2 pr-2 [-webkit-overflow-scrolling:touch]";
export const runtimeProviderItemClassName =
  "basis-[60%] min-w-[420px] shrink-0 grow-0";

export type RuntimeEnvironmentTestTarget = {
  key: string;
  title: string;
  runtimeType: string;
  model: string;
  config: Record<string, unknown>;
};

export type RuntimeEnvironmentTestItemResult = RuntimeEnvironmentTestTarget & {
  result?: AgentRuntimeEnvironmentTestResult;
  error?: Error;
};

export type RuntimeEnvironmentStatus = AgentRuntimeEnvironmentTestResult["status"] | "testing" | "error";
export type RuntimeEnvironmentDisplayStatus = RuntimeEnvironmentStatus;

export function formatRuntimeEnvironmentLabel(target: Pick<RuntimeEnvironmentTestTarget, "title" | "runtimeType" | "model">) {
  const runtimeLabel = adapterLabels[target.runtimeType] ?? target.runtimeType;
  return target.model
    ? `${target.title} · ${runtimeLabel} · ${target.model}`
    : `${target.title} · ${runtimeLabel}`;
}

export function normalizeRuntimeEnvironmentDisplayStatus(
  status?: RuntimeEnvironmentStatus,
): RuntimeEnvironmentDisplayStatus | undefined {
  return status;
}

export function filterRuntimeEnvironmentDisplayChecks(
  result: Pick<AgentRuntimeEnvironmentTestResult, "checks">,
) {
  return result.checks.filter((check) =>
    check.level === "warn" || check.level === "error" || check.code === "native_chat_provider_not_probed",
  );
}

/* ---- Form ---- */
