import type { AgentRuntimeExecutionResult, CreateConfigValues, ModelFallbackConfig } from "./types.js";

export interface ModelAttemptSpec {
  index: number;
  agentRuntimeType: string | null;
  model: string | null;
  config: Record<string, unknown> | null;
  isFallback: boolean;
  fallbackIndex: number | null;
  totalFallbacks: number;
}

function readModel(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function sameRuntimeModel(left: { agentRuntimeType: string | null; model: string | null }, right: { agentRuntimeType: string | null; model: string | null }) {
  return left.agentRuntimeType === right.agentRuntimeType && left.model === right.model;
}

export function normalizeModelFallbacks(
  rawFallbacks: unknown,
  primary?: { agentRuntimeType?: unknown; model?: unknown } | unknown,
): ModelFallbackConfig[] {
  if (!Array.isArray(rawFallbacks)) return [];

  const primaryRecord = readRecord(primary);
  const primarySpec = {
    agentRuntimeType: readModel(primaryRecord?.agentRuntimeType),
    model: readModel(primaryRecord?.model ?? primary),
  };
  const normalized: ModelFallbackConfig[] = [];
  const seen = new Set<string>();
  if (primarySpec.agentRuntimeType && primarySpec.model) {
    seen.add(`${primarySpec.agentRuntimeType}\u0000${primarySpec.model}`);
  }

  for (const rawFallback of rawFallbacks) {
    const record = readRecord(rawFallback);
    const agentRuntimeType = record
      ? readModel(record.agentRuntimeType) ?? primarySpec.agentRuntimeType
      : primarySpec.agentRuntimeType;
    const model = record ? readModel(record.model) : readModel(rawFallback);
    if (!agentRuntimeType || !model) continue;

    const key = `${agentRuntimeType}\u0000${model}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const nestedConfig = readRecord(record?.config);
    const cleanedNestedConfig = nestedConfig
      ? Object.fromEntries(
          Object.entries(nestedConfig).filter(([key]) => !["agentRuntimeType", "model", "modelFallbacks", "config"].includes(key)),
        )
      : {};
    const topLevelConfig = record
      ? Object.fromEntries(
          Object.entries(record).filter(([key]) => !["agentRuntimeType", "model", "modelFallbacks", "config"].includes(key)),
        )
      : {};
    const config = {
      ...topLevelConfig,
      ...cleanedNestedConfig,
    };
    normalized.push({
      agentRuntimeType,
      model,
      ...(Object.keys(config).length > 0 ? { config } : {}),
    });
  }

  return normalized;
}

export function buildModelAttemptSpecs(
  config: Record<string, unknown>,
  primaryAgentRuntimeType?: string | null,
): ModelAttemptSpec[] {
  const primaryModel = readModel(config.model);
  const primary = {
    agentRuntimeType: readModel(primaryAgentRuntimeType),
    model: primaryModel,
  };
  const fallbackModels = normalizeModelFallbacks(config.modelFallbacks, primary)
    .filter((fallback) => !sameRuntimeModel(fallback, primary));

  return [
    {
      index: 0,
      agentRuntimeType: primary.agentRuntimeType,
      model: primaryModel,
      config,
      isFallback: false,
      fallbackIndex: null,
      totalFallbacks: fallbackModels.length,
    },
    ...fallbackModels.map((fallback, index) => ({
      index: index + 1,
      agentRuntimeType: fallback.agentRuntimeType,
      model: fallback.model,
      config: fallback.config ?? null,
      isFallback: true,
      fallbackIndex: index + 1,
      totalFallbacks: fallbackModels.length,
    })),
  ];
}

export function isSuccessfulRuntimeResult(result: AgentRuntimeExecutionResult): boolean {
  return !result.timedOut && (result.exitCode ?? 0) === 0 && !result.errorMessage;
}

// Shared input parsing for runtime configuration forms.
function parseEnvVars(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function parseEnvBindings(bindings: unknown): Record<string, unknown> {
  if (typeof bindings !== "object" || bindings === null || Array.isArray(bindings)) return {};
  const env: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(bindings)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (typeof raw === "string") {
      env[key] = { type: "plain", value: raw };
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (rec.type === "plain" && typeof rec.value === "string") {
      env[key] = { type: "plain", value: rec.value };
      continue;
    }
    if (rec.type === "secret_ref" && typeof rec.secretId === "string") {
      env[key] = {
        type: "secret_ref",
        secretId: rec.secretId,
        ...(typeof rec.version === "number" || rec.version === "latest"
          ? { version: rec.version }
          : {}),
      };
    }
  }
  return env;
}

export function buildConfigEnv(v: Pick<CreateConfigValues, "envBindings" | "envVars">): Record<string, unknown> {
  const env = parseEnvBindings(v.envBindings);
  const legacy = parseEnvVars(v.envVars);
  for (const [key, value] of Object.entries(legacy)) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      env[key] = { type: "plain", value };
    }
  }
  return env;
}

export function parseCommaArgs(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
