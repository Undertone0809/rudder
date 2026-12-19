import { normalizeModelFallbacks, type CreateConfigValues } from "@rudderhq/agent-runtime-utils";
import { buildConfigEnv, parseCommaArgs } from "@rudderhq/agent-runtime-utils/config-inputs";

export function buildOpenCodeLocalConfig(v: CreateConfigValues): Record<string, unknown> {
  const ac: Record<string, unknown> = {};
  if (v.cwd) ac.cwd = v.cwd;
  if (v.instructionsFilePath) ac.instructionsFilePath = v.instructionsFilePath;
  if (v.promptTemplate) ac.promptTemplate = v.promptTemplate;
  if (v.bootstrapPrompt) ac.bootstrapPromptTemplate = v.bootstrapPrompt;
  if (v.model) ac.model = v.model;
  const modelFallbacks = normalizeModelFallbacks(v.modelFallbacks, { agentRuntimeType: "opencode_local", model: v.model });
  if (modelFallbacks.length > 0) ac.modelFallbacks = modelFallbacks;
  if (v.thinkingEffort) ac.variant = v.thinkingEffort;
  if (v.dangerouslySkipPermissions === true) ac.dangerouslySkipPermissions = true;
  // OpenCode sessions can run until the CLI exits naturally; keep timeout disabled (0)
  // and rely on graceSec for termination handling when a timeout is configured elsewhere.
  ac.timeoutSec = 0;
  ac.graceSec = 20;
  const env = buildConfigEnv(v);
  if (Object.keys(env).length > 0) ac.env = env;
  if (v.command) ac.command = v.command;
  if (v.extraArgs) ac.extraArgs = parseCommaArgs(v.extraArgs);
  return ac;
}
