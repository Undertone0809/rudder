import { normalizeModelFallbacks, type CreateConfigValues } from "@rudderhq/agent-runtime-utils";
import { buildConfigEnv, parseCommaArgs } from "@rudderhq/agent-runtime-utils/config-inputs";
import { DEFAULT_CURSOR_LOCAL_MODEL } from "../index.js";

function normalizeMode(value: string): "plan" | "ask" | null {
  const mode = value.trim().toLowerCase();
  if (mode === "plan" || mode === "ask") return mode;
  return null;
}

export function buildCursorLocalConfig(v: CreateConfigValues): Record<string, unknown> {
  const ac: Record<string, unknown> = {};
  ac.profileId = v.nativeProfileId ?? "operator-default";
  if (v.cwd) ac.cwd = v.cwd;
  if (v.instructionsFilePath) ac.instructionsFilePath = v.instructionsFilePath;
  if (v.promptTemplate) ac.promptTemplate = v.promptTemplate;
  if (v.bootstrapPrompt) ac.bootstrapPromptTemplate = v.bootstrapPrompt;
  ac.model = v.model || DEFAULT_CURSOR_LOCAL_MODEL;
  const modelFallbacks = normalizeModelFallbacks(v.modelFallbacks, { agentRuntimeType: "cursor", model: ac.model });
  if (modelFallbacks.length > 0) ac.modelFallbacks = modelFallbacks;
  const mode = normalizeMode(v.mode ?? "");
  if (mode) ac.mode = mode;
  if (v.thinkingEffort) ac.effort = v.thinkingEffort;
  ac.timeoutSec = 0;
  ac.graceSec = 15;
  const env = buildConfigEnv(v);
  if (Object.keys(env).length > 0) ac.env = env;
  if (v.command) ac.command = v.command;
  if (v.extraArgs) ac.extraArgs = parseCommaArgs(v.extraArgs);
  return ac;
}
