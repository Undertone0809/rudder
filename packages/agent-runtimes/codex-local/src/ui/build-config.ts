import { normalizeModelFallbacks, type CreateConfigValues } from "@rudderhq/agent-runtime-utils";
import { buildConfigEnv, parseCommaArgs, parseJsonObject } from "@rudderhq/agent-runtime-utils/config-inputs";
import {
  DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX,
  DEFAULT_CODEX_LOCAL_COUNT_SUBSCRIPTION_USAGE_AS_COST,
  DEFAULT_CODEX_LOCAL_SEARCH,
  resolveCodexLocalModel,
  resolveCodexLocalReasoningEffort,
} from "../index.js";

export function buildCodexLocalConfig(v: CreateConfigValues): Record<string, unknown> {
  const ac: Record<string, unknown> = {};
  if (v.cwd) ac.cwd = v.cwd;
  if (v.instructionsFilePath) ac.instructionsFilePath = v.instructionsFilePath;
  if (v.promptTemplate) ac.promptTemplate = v.promptTemplate;
  if (v.bootstrapPrompt) ac.bootstrapPromptTemplate = v.bootstrapPrompt;
  ac.model = resolveCodexLocalModel({ model: v.model });
  const modelFallbacks = normalizeModelFallbacks(v.modelFallbacks, { agentRuntimeType: "codex_local", model: ac.model });
  if (modelFallbacks.length > 0) ac.modelFallbacks = modelFallbacks;
  ac.modelReasoningEffort = resolveCodexLocalReasoningEffort({ modelReasoningEffort: v.thinkingEffort });
  ac.timeoutSec = 0;
  ac.graceSec = 15;
  const env = buildConfigEnv(v);
  if (Object.keys(env).length > 0) ac.env = env;
  ac.search =
    typeof v.search === "boolean"
      ? v.search
      : DEFAULT_CODEX_LOCAL_SEARCH;
  const countSubscriptionUsageAsCost =
    typeof v.countSubscriptionUsageAsCost === "boolean"
      ? v.countSubscriptionUsageAsCost
      : DEFAULT_CODEX_LOCAL_COUNT_SUBSCRIPTION_USAGE_AS_COST;
  if (countSubscriptionUsageAsCost !== DEFAULT_CODEX_LOCAL_COUNT_SUBSCRIPTION_USAGE_AS_COST) {
    ac.countSubscriptionUsageAsCost = countSubscriptionUsageAsCost;
  }
  ac.dangerouslyBypassApprovalsAndSandbox =
    typeof v.dangerouslyBypassSandbox === "boolean"
      ? v.dangerouslyBypassSandbox
      : (v.codexProfileId ?? "operator-default") === "operator-default"
        ? false
        : DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX;
  if (v.workspaceStrategyType === "git_worktree") {
    ac.workspaceStrategy = {
      type: "git_worktree",
      ...(v.workspaceBaseRef ? { baseRef: v.workspaceBaseRef } : {}),
      ...(v.workspaceBranchTemplate ? { branchTemplate: v.workspaceBranchTemplate } : {}),
      ...(v.worktreeParentDir ? { worktreeParentDir: v.worktreeParentDir } : {}),
    };
  }
  const runtimeServices = parseJsonObject(v.runtimeServicesJson ?? "");
  if (runtimeServices && Array.isArray(runtimeServices.services)) {
    ac.workspaceRuntime = runtimeServices;
  }
  if (v.command) ac.command = v.command;
  if (v.extraArgs) ac.extraArgs = parseCommaArgs(v.extraArgs);
  return ac;
}
