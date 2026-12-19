import type {
  AgentRuntimeExecutionContext,
  AgentRuntimeExecutionResult,
  AgentRuntimeInvocationMeta,
  AgentRuntimeState,
  ServerAgentRuntimeModule,
} from "@rudderhq/agent-runtime-utils";
import {
  buildModelAttemptSpecs,
  isAgentRuntimeNetworkSuspension,
  isSuccessfulRuntimeResult,
  type ModelAttemptSpec,
} from "@rudderhq/agent-runtime-utils";
import {
  isBrowserSkillSelectionKey,
  isSupportedBrowserRuntimeType,
} from "../browser-capability.js";

interface ModelFallbackExecutionOptions {
  resolveAdapter?: (agentRuntimeType: string) => ServerAgentRuntimeModule | null;
  createAuthToken?: (agentRuntimeType: string) => string | undefined;
  onAttemptStart?: (attempt: ModelAttemptSpec, adapter: ServerAgentRuntimeModule) => Promise<void> | void;
  /** Called only when this attempt failed and the next fallback will run. */
  onAttemptFailure?: (attempt: ModelAttemptSpec, failure: AgentRuntimeExecutionResult | Error) => Promise<void> | void;
  /** Resume a network-suspended fallback at its persisted model cursor. */
  startAttemptIndex?: number;
}

const SHARED_ATTEMPT_CONFIG_KEYS = [
  "promptTemplate",
  "bootstrapPromptTemplate",
  "instructionsFilePath",
  "instructionsRootPath",
  "instructionsEntryFile",
  "instructionsBundleMode",
  "agentsMdPath",
  "rudderSkillSync",
  "paperclipSkillSync",
  "rudderRuntimeSkills",
  "paperclipRuntimeSkills",
  "rudderBrowserEnabled",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isBrowserSkillEntry(value: unknown): value is { key: string } {
  return value !== null && typeof value === "object" && "key" in value && isBrowserSkillSelectionKey(value.key);
}

function resolveBrowserCapabilitySource(baseConfig: Record<string, unknown>) {
  const configured = baseConfig.rudderBrowserCapability;
  if (!isRecord(configured)) return { instanceEligible: false, runtimeSkillEntries: [] };
  return {
    instanceEligible: configured.instanceEligible === true,
    runtimeSkillEntries: asList(configured.runtimeSkillEntries).filter(isBrowserSkillEntry),
  };
}

type BrowserCapabilitySource = ReturnType<typeof resolveBrowserCapabilitySource>;

function projectBrowserCapabilityForAttempt(
  config: Record<string, unknown>,
  source: BrowserCapabilitySource,
  agentRuntimeType: string,
) {
  const enabled = source.instanceEligible && isSupportedBrowserRuntimeType(agentRuntimeType);
  return projectBrowserCapability(config, enabled ? source.runtimeSkillEntries : null);
}

// Remove browser selections from both legacy and current settings. Only an
// eligible attempt can restore entries from the trusted runtime capability.
function projectBrowserCapability(
  config: Record<string, unknown>,
  entries: BrowserCapabilitySource["runtimeSkillEntries"] | null,
) {
  const { rudderBrowserCapability: _private, ...publicConfig } = config;
  const keys = entries?.map((entry) => entry.key).filter((key) => typeof key === "string") ?? [];
  function projectList(value: unknown, additions: unknown[]) {
    const retained = asList(value).filter((entry) =>
      typeof entry === "string" ? !isBrowserSkillSelectionKey(entry) : !isBrowserSkillEntry(entry)
    );
    return [...retained, ...additions];
  }
  function projectSync(value: unknown) {
    if (!isRecord(value) && !entries) return value;
    const record = isRecord(value) ? value : {};
    return { ...record, desiredSkills: projectList(record.desiredSkills, keys) };
  }
  return {
    ...publicConfig,
    rudderBrowserEnabled: entries !== null,
    rudderSkillSync: projectSync(publicConfig.rudderSkillSync),
    paperclipSkillSync: projectSync(publicConfig.paperclipSkillSync),
    rudderRuntimeSkills: projectList(publicConfig.rudderRuntimeSkills, entries ?? []),
    paperclipRuntimeSkills: projectList(publicConfig.paperclipRuntimeSkills, entries ?? []),
  };
}

export function sanitizeUntrustedRuntimeConfig(
  config: Record<string, unknown>,
): Record<string, unknown> {
  return projectBrowserCapability(config, null);
}

export function projectPrimaryRuntimeConfig(
  config: Record<string, unknown>,
  agentRuntimeType: string,
): Record<string, unknown> {
  return projectBrowserCapabilityForAttempt(
    config,
    resolveBrowserCapabilitySource(config),
    agentRuntimeType,
  );
}

function clearRuntimeSession(runtime: AgentRuntimeState): AgentRuntimeState {
  return {
    ...runtime,
    sessionId: null,
    sessionParams: null,
    sessionDisplayId: null,
  };
}

function describeFailure(failure: AgentRuntimeExecutionResult | Error | null): string {
  if (!failure) return "previous attempt failed";
  if (failure instanceof Error) return failure.message || "adapter threw";
  if (failure.timedOut) return "timed out";
  if (failure.errorMessage) return failure.errorMessage;
  if (failure.errorCode) return failure.errorCode;
  return `exit code ${failure.exitCode ?? -1}`;
}

function isTerminalProviderAuthFailure(result: AgentRuntimeExecutionResult): boolean {
  const failure = result.resultJson?.providerFailure;
  return result.errorCode === "codex_provider_auth_required"
    || (isRecord(failure) && failure.classification === "authentication" && failure.retryable === false);
}

function providerAuthFailureFingerprint(result: AgentRuntimeExecutionResult): string | null {
  const failure = result.resultJson?.providerFailure;
  const fingerprint = isRecord(failure) ? failure.readinessFingerprint : null;
  return typeof fingerprint === "string" && fingerprint.length > 0 ? fingerprint : null;
}

function readinessScopeKey(runtimeType: string, fingerprint: string): string {
  return `${runtimeType}\0${fingerprint}`;
}

function buildAttemptConfig(
  baseConfig: Record<string, unknown>,
  attempt: ModelAttemptSpec,
  primaryRuntimeType: string,
  attemptRuntimeType: string,
  browserCapabilitySource: BrowserCapabilitySource,
): Record<string, unknown> {
  if (!attempt.isFallback) {
    return projectPrimaryRuntimeConfig(baseConfig, attemptRuntimeType);
  }
  let sharedConfig: Record<string, unknown>;
  if (attemptRuntimeType === primaryRuntimeType) {
    const { modelFallbacks: _modelFallbacks, ...baseWithoutFallbacks } = baseConfig;
    sharedConfig = baseWithoutFallbacks;
  } else {
    sharedConfig = Object.fromEntries(
      SHARED_ATTEMPT_CONFIG_KEYS
        .filter((key) => baseConfig[key] !== undefined)
        .map((key) => [key, baseConfig[key]]),
    );
  }
  return projectBrowserCapabilityForAttempt({
    ...sharedConfig,
    ...(attempt.config ?? {}),
    model: attempt.model,
  }, browserCapabilitySource, attemptRuntimeType);
}

function buildAttemptContext(
  baseContext: Record<string, unknown>,
  attempt: ModelAttemptSpec,
): Record<string, unknown> {
  if (!attempt.isFallback) return baseContext;
  return {
    ...baseContext,
    rudderModelFallback: {
      attemptIndex: attempt.index,
      agentRuntimeType: attempt.agentRuntimeType,
      fallbackIndex: attempt.fallbackIndex,
      totalFallbacks: attempt.totalFallbacks,
      model: attempt.model,
    },
  };
}

function wrapMeta(
  meta: AgentRuntimeInvocationMeta,
  attempt: ModelAttemptSpec,
  previousFailure: AgentRuntimeExecutionResult | Error | null,
): AgentRuntimeInvocationMeta {
  if (!attempt.isFallback) return meta;
  const note = `model fallback ${attempt.fallbackIndex}/${attempt.totalFallbacks}: ${attempt.agentRuntimeType}/${attempt.model} after ${describeFailure(previousFailure)}`;
  return {
    ...meta,
    commandNotes: [...(meta.commandNotes ?? []), note],
    context: {
      ...(meta.context ?? {}),
      rudderModelFallback: {
        attemptIndex: attempt.index,
        agentRuntimeType: attempt.agentRuntimeType,
        fallbackIndex: attempt.fallbackIndex,
        totalFallbacks: attempt.totalFallbacks,
        model: attempt.model,
        previousFailure: describeFailure(previousFailure),
      },
    },
  };
}

export async function executeAdapterWithModelFallbacks(
  adapter: ServerAgentRuntimeModule,
  ctx: AgentRuntimeExecutionContext,
  options: ModelFallbackExecutionOptions = {},
): Promise<AgentRuntimeExecutionResult> {
  const attempts = buildModelAttemptSpecs(ctx.config, ctx.agent.agentRuntimeType);
  // Resolve once so per-attempt config cannot escalate instance-level Browser eligibility.
  const browserCapabilitySource = resolveBrowserCapabilitySource(ctx.config);
  let previousFailure: AgentRuntimeExecutionResult | Error | null = null;
  const authFailedReadinessScopes = new Set<string>();
  const authFailedRuntimeTypes = new Set<string>();
  const requestedStartIndex = Number.isFinite(options.startAttemptIndex)
    ? Math.max(0, Math.floor(options.startAttemptIndex as number))
    : 0;

  const startIndex = Math.min(requestedStartIndex, Math.max(0, attempts.length - 1));
  for (const attempt of attempts.slice(startIndex)) {
    const attemptRuntimeType = attempt.agentRuntimeType ?? ctx.agent.agentRuntimeType ?? adapter.type;
    const attemptAdapter = attempt.isFallback && attemptRuntimeType !== adapter.type
      ? options.resolveAdapter?.(attemptRuntimeType) ?? null
      : adapter;

    if (!attemptAdapter) {
      previousFailure = new Error(`No adapter found for fallback runtime ${attemptRuntimeType}`);
      continue;
    }

    let controlAttempt: Awaited<ReturnType<NonNullable<typeof ctx.controlCoordinator>["beginAttempt"]>> | null = null;
    let networkSuspended = false;
    try {
      const attemptConfig = buildAttemptConfig(
        ctx.config,
        attempt,
        ctx.agent.agentRuntimeType ?? adapter.type,
        attemptRuntimeType,
        browserCapabilitySource,
      );
      const attemptContext: AgentRuntimeExecutionContext = {
        ...ctx,
        agent: {
          ...ctx.agent,
          agentRuntimeType: attemptRuntimeType,
          agentRuntimeConfig: attemptConfig,
        },
        config: attemptConfig,
        context: buildAttemptContext(ctx.context, attempt),
        runtime: attempt.isFallback ? clearRuntimeSession(ctx.runtime) : ctx.runtime,
        authToken: options.createAuthToken?.(attemptRuntimeType) ?? ctx.authToken,
      };
      const readinessFingerprint = await attemptAdapter.getProviderReadinessFingerprint?.(
        attemptContext,
      ) ?? null;
      if (
        (readinessFingerprint
          && authFailedReadinessScopes.has(readinessScopeKey(attemptRuntimeType, readinessFingerprint)))
        || (!readinessFingerprint && authFailedRuntimeTypes.has(attemptRuntimeType))
      ) {
        continue;
      }

      if (attempt.isFallback) {
        await ctx.onLog(
          "stdout",
          `[rudder] ${describeFailure(previousFailure)}; retrying with fallback model ${attempt.fallbackIndex}/${attempt.totalFallbacks}: ${attemptRuntimeType}/${attempt.model}\n`,
        );
      }
      controlAttempt = await ctx.controlCoordinator?.beginAttempt({
        attemptIndex: attempt.index,
        runtimeType: attemptRuntimeType,
        model: attempt.model,
        isFallback: attempt.isFallback,
      }) ?? null;
      await options.onAttemptStart?.(attempt, attemptAdapter);
      const result = await attemptAdapter.execute({
        ...attemptContext,
        controlAttempt: controlAttempt ?? undefined,
        onMeta: ctx.onMeta
          ? async (meta) => {
            await ctx.onMeta?.(wrapMeta(meta, attempt, previousFailure));
          }
          : undefined,
      });

      if (isTerminalProviderAuthFailure(result)) {
        const failureFingerprint = providerAuthFailureFingerprint(result) ?? readinessFingerprint;
        if (failureFingerprint) {
          authFailedReadinessScopes.add(readinessScopeKey(attemptRuntimeType, failureFingerprint));
        } else {
          authFailedRuntimeTypes.add(attemptRuntimeType);
        }
        if (attempt.index === attempts.length - 1) return result;
        await options.onAttemptFailure?.(attempt, result);
        previousFailure = result;
        continue;
      }

      // A provider transport suspension is non-terminal. Keep the current
      // attempt/fallback cursor pinned so recovery can resume the same model
      // instead of silently changing providers while the network is down.
      if (
        (isAgentRuntimeNetworkSuspension(result.networkSuspension)
          || isAgentRuntimeNetworkSuspension(result.suspension))
        || isSuccessfulRuntimeResult(result)
        || ctx.abortSignal?.aborted
          || attempt.index === attempts.length - 1
      ) {
        networkSuspended = Boolean(
          isAgentRuntimeNetworkSuspension(result.networkSuspension)
          || isAgentRuntimeNetworkSuspension(result.suspension),
        );
        return result;
      }

      await options.onAttemptFailure?.(attempt, result);
      previousFailure = result;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (ctx.abortSignal?.aborted || attempt.index === attempts.length - 1) {
        throw err;
      }
      await options.onAttemptFailure?.(attempt, err);
      previousFailure = err;
    } finally {
      // Chat marks the durable generation as waiting after this result is
      // returned. Keep the in-process owner alive until that CAS transition
      // clears the lease; completing it here would briefly publish `closing`
      // and allow stale-owner recovery to terminalize a healthy waiting run.
      if (!networkSuspended) await controlAttempt?.complete();
    }
  }

  if (previousFailure instanceof Error) throw previousFailure;
  return previousFailure ?? {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorMessage: "No adapter execution attempt was made",
  };
}
