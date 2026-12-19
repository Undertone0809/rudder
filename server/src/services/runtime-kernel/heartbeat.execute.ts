// @ts-nocheck
/**
 * @fileoverview Executes claimed heartbeat runs through runtime adapters,
 * workspace realization, transcript persistence, and close-out release.
 *
 * @see doc/product/domains/execution/agent-runs.md - run execution state and evidence
 * @see doc/product/domains/execution/run-admission-and-recovery.md - retry and recovery behavior
 * @see doc/product/domains/agents/instruction-loading.md - AGENT.INSTRUCTIONS.001 runtime instruction frame
 */
import {
  buildModelAttemptSpecs,
  isAgentRuntimeNetworkSuspension,
} from "@rudderhq/agent-runtime-utils";
import {
  goals,
  heartbeatRuns,
  issues,
  projects
} from "@rudderhq/db";
import {
  resolveAgentRunScene,
  type HeartbeatRun,
} from "@rudderhq/shared";
import { and, eq, sql } from "drizzle-orm";
import { createLocalAgentJwt } from "../../agent-auth-jwt.js";
import type { AgentRuntimeInvocationMeta } from "../../agent-runtimes/index.js";
import { findServerAdapter, getServerAdapter } from "../../agent-runtimes/index.js";
import { parseObject } from "../../agent-runtimes/utils.js";
import {
  resolveDefaultAgentWorkspaceDir,
} from "../../home-paths.js";
import { redactCurrentUserText } from "../../log-redaction.js";
import { logger } from "../../middleware/logger.js";
import {
  buildExecutionWorkspaceAdapterConfig,
  issueExecutionWorkspaceModeForPersistedWorkspace,
  parseIssueExecutionWorkspaceSettings,
  parseProjectExecutionWorkspacePolicy,
  resolveExecutionWorkspaceMode,
} from "../execution-workspace-policy.js";
import { summarizeHeartbeatRunResultJson } from "../heartbeat-run-summary.js";
import { publishLiveEvent } from "../live-events.js";
import {
  isManagedWorkspaceConfigurationError,
  isWorkspacePermissionPreflightError,
  preflightManagedAgentWorkspace,
} from "../managed-workspace-preflight.js";
import { type RunLogHandle } from "../run-log-store.js";
import {
  buildWorkspaceReadyComment,
  cleanupExecutionWorkspaceArtifacts,
  ensureRuntimeServicesForRun,
  persistAdapterManagedRuntimeServices,
  realizeExecutionWorkspace,
  releaseRuntimeServicesForRun,
  type RuntimeServiceRef,
} from "../workspace-runtime.js";
import {
  ASSIGNMENT_RUN_RECOVERY_BACKOFF_MS,
  createAssignmentRunFailureBudget,
  formatAssignmentRunGuardrailError,
  type AssignmentRunGuardrailCheckpoint,
} from "./assignment-run-guardrail.js";
import {
  beginHeartbeatRunAttempt,
  finishHeartbeatRunAttempt,
  markHeartbeatRunAttemptWaiting,
  type HeartbeatAttemptRef,
} from "./heartbeat-attempt-ledger.js";
import { executeAdapterWithModelFallbacks } from "./model-fallback.js";

export { prioritizeProjectWorkspaceCandidatesForRun, type ResolvedWorkspaceForRun } from "../agent-run-context.js";

import * as heartbeatCore from "./heartbeat.core.js";
import { cancelRunForPersistedIntent, startExecutionLeaseRenewal } from "./heartbeat.misc.js";
import * as heartbeatSessions from "./heartbeat.sessions.js";
const {
  MAX_LIVE_LOG_CHUNK_BYTES, networkWaitBackoffMs, appendExcerpt, createRunTranscript, usedSkillSummary,
  readNonEmptyString, buildHeartbeatAdapterInvokePayload, sanitizeStartupContextContextForPersistence,
  inferUsedSkillsFromTranscript, resolveForbiddenRuntimeSkillMarkers, detectForbiddenRuntimeSkillMarker,
  normalizeLedgerBillingType, resolveLedgerBiller,
} = heartbeatCore;
const {
  selectRunSessionLineage, normalizeUsageTotals, resolveRuntimeSessionParamsForWorkspace,
  parseIssueAssigneeAgentRuntimeOverrides, deriveTaskKey,
  formatRuntimeWorkspaceWarningLog, describeSessionResetReason, mergeCoalescedContextSnapshot,
  getAgentRuntimeSessionCodec, resolveNextSessionState,
} = heartbeatSessions;

function buildPersistableHeartbeatContext(context: Record<string, unknown>) {
  return sanitizeStartupContextContextForPersistence(context) ?? {};
}

const EXECUTOR_OWNED_CONTEXT_KEYS = [
  "executionWorkspaceId",
  "rudderGitIdentity",
  "rudderScene",
  "rudderWorkspace",
  "rudderWorkspaces",
  "rudderStartupContext",
  "rudderStartupContextMetrics",
  "rudderRuntimeServiceIntents",
  "rudderSessionHandoffMarkdown",
  "rudderSessionRotationReason",
  "rudderPreviousSessionId",
  "rudderRuntimeServices",
  "rudderRuntimePrimaryUrl",
  "managedMcpPolicySnapshot",
] as const;

function resolveRuntimeSceneForRun(run: typeof heartbeatRuns.$inferSelect) {
  return resolveAgentRunScene({
    ...run,
    invocationSource: run.invocationSource as HeartbeatRun["invocationSource"],
    triggerDetail: run.triggerDetail as HeartbeatRun["triggerDetail"],
    status: run.status as HeartbeatRun["status"],
    contextSnapshot: run.contextSnapshot as HeartbeatRun["contextSnapshot"],
  });
}

export function createHeartbeatExecuteHandlers(context: any) {
  const {
    db, approvalsSvc, getCurrentUserRedactionOptions, runLogStore, runContextSvc, issuesSvc,
    executionWorkspacesSvc, workspaceOperationsSvc, activeRunExecutions, runAbortControllers, getAgent,
    getRun, getTaskSession, resolveNormalizedUsageForSession, evaluateSessionCompaction,
    ensureRuntimeState, transitionRunToTerminal, reconcileRunEvidence, reconcileTerminalEffectsIntent,
    setWakeupStatus, appendRunEvent, persistRunProcessMetadata, acknowledgeRunProcessExit,
    abortRunExecution, renewRunExecutionLease, enqueueRecoveryRun, claimQueuedRun,
    completeTerminalControlEffects, startNextQueuedRunForAgent, cancelRunInternal,
    beforeAssignmentRecoveryEnqueue,
  } = context;

  async function persistRunningExecutionContext(
    runId: string,
    desiredContext: Record<string, unknown>,
    patch: Partial<typeof heartbeatRuns.$inferInsert> = {},
  ) {
    return db.transaction(async (tx) => {
      await tx.execute(sql`select id from heartbeat_runs where id = ${runId} for update`);
      const currentRun = await tx
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      if (!currentRun || currentRun.status !== "running") return null;

      const persistableContext = buildPersistableHeartbeatContext(desiredContext);
      const mergedContext = mergeCoalescedContextSnapshot(
        persistableContext,
        parseObject(currentRun.contextSnapshot),
      );
      for (const key of EXECUTOR_OWNED_CONTEXT_KEYS) {
        if (Object.prototype.hasOwnProperty.call(persistableContext, key)) {
          mergedContext[key] = persistableContext[key];
        } else {
          delete mergedContext[key];
        }
      }

      return tx
        .update(heartbeatRuns)
        .set({
          ...patch,
          contextSnapshot: mergedContext,
          updatedAt: new Date(),
        })
        .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "running")))
        .returning()
        .then((rows) => rows[0] ?? null);
    });
  }

  async function executeRun(runId: string, opts?: { executionReserved?: boolean }) {
    const executionReserved = opts?.executionReserved === true;
    if (executionReserved && !activeRunExecutions.has(runId)) return;
    let run: Awaited<ReturnType<typeof getRun>>;
    let executionLeaseTimer: ReturnType<typeof setInterval> | null = null;
    let executionOwnerToken: string | null = null;
    try {
      run = await getRun(runId);
    } catch (error) {
      if (executionReserved) {
        runAbortControllers.delete(runId);
        activeRunExecutions.delete(runId);
      }
      throw error;
    }
    if (!run || (run.status !== "queued" && run.status !== "running")) {
      if (executionReserved) {
        runAbortControllers.delete(runId);
        activeRunExecutions.delete(runId);
        if (run?.terminalEffectsPending) {
          await acknowledgeRunProcessExit(run.id);
          await completeTerminalControlEffects(run);
        }
        if (run) await startNextQueuedRunForAgent(run.agentId);
      }
      return;
    }

    if (executionReserved) {
      if (!activeRunExecutions.has(run.id)) return;
    } else {
      if (activeRunExecutions.has(run.id)) return;
      activeRunExecutions.add(run.id);
    }
    const executionAbortController = runAbortControllers.get(run.id) ?? new AbortController();
    runAbortControllers.set(run.id, executionAbortController);
    let activeAttemptRef: HeartbeatAttemptRef | null = null;
    let networkSuspended = false;
    const finishActiveAttempt = async (input: Record<string, unknown>) => {
      const ref = activeAttemptRef;
      activeAttemptRef = null;
      if (!ref) return;
      try {
        await finishHeartbeatRunAttempt(db, ref, input as any);
      } catch (error) {
        logger.warn({ err: error, runId: runId, attemptIndex: ref.attemptIndex }, "failed to persist heartbeat attempt terminal state");
      }
    };

    try {
    if (run.status === "queued") {
      const claimed = await claimQueuedRun(run);
      if (!claimed) {
        // Another worker has already claimed or finalized this run.
        return;
      }
      run = claimed;
    }

    executionOwnerToken = run.executionOwnerToken;
    if (executionOwnerToken) {
      await renewRunExecutionLease(run.id, executionOwnerToken);
      const lease = await startExecutionLeaseRenewal(
        run.id,
        executionOwnerToken,
        renewRunExecutionLease,
        abortRunExecution,
        activeRunExecutions,
        cancelRunInternal,
      );
      if (lease.cancelled) return;
      executionLeaseTimer = lease.timer;
    }

    const agent = await getAgent(run.agentId);
    if (!agent) {
      const failed = await transitionRunToTerminal(runId, "failed", {
        error: "Agent not found",
        errorCode: "agent_not_found",
        finishedAt: new Date(),
      }, {
        processExitedAt: new Date(),
        expectedExecutionOwnerToken: executionOwnerToken,
      });
      if (failed) {
        await setWakeupStatus(run.wakeupRequestId, "failed", {
          finishedAt: new Date(),
          error: "Agent not found",
        });
        await completeTerminalControlEffects(failed);
      }
      return;
    }

    const transcript = createRunTranscript();
    const executionTranscript = transcript.entries;
    let latestAdapterMeta: AgentRuntimeInvocationMeta | null = null;
    let adapterForbiddenMarkerObserved = false;
    let finalRunOutput: string | null = null;
    let ownsTerminalState = false;
    let shouldCompleteTerminalEffects = false;
    let assignmentRecoveryRequestedAt: Date | null = null;
    let activeAttemptSpec: { index: number; fallbackIndex: number | null } | null = null;
    await ensureRuntimeState(agent);
    const context = parseObject(run.contextSnapshot);
    delete context.rudderGitIdentity;
    const assignmentContinuationAttempt = Math.max(
      0,
      Math.floor(Number(context.assignmentGuardrailContinuationAttempt) || 0),
    );
    const assignmentGuardrailEnabled = run.invocationSource === "assignment"
      || context.wakeSource === "assignment"
      || run.invocationSource === "automation"
      || assignmentContinuationAttempt > 0;
    const assignmentFailureBudget = assignmentGuardrailEnabled ? createAssignmentRunFailureBudget() : null;
    let assignmentGuardrailCheckpoint: AssignmentRunGuardrailCheckpoint | null = null;
    const taskKey = deriveTaskKey(context, null);
    const sessionCodec = getAgentRuntimeSessionCodec(agent.agentRuntimeType);
    const issueId = readNonEmptyString(context.issueId);
    const issueContext = issueId
      ? await db
          .select({
            id: issues.id,
            identifier: issues.identifier,
            title: issues.title,
            description: issues.description,
            projectId: issues.projectId,
            projectWorkspaceId: issues.projectWorkspaceId,
            executionWorkspaceId: issues.executionWorkspaceId,
            executionWorkspacePreference: issues.executionWorkspacePreference,
            assigneeAgentId: issues.assigneeAgentId,
            assigneeAgentRuntimeOverrides: issues.assigneeAgentRuntimeOverrides,
            executionWorkspaceSettings: issues.executionWorkspaceSettings,
          })
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.orgId, agent.orgId)))
          .then((rows) => rows[0] ?? null)
      : null;
    const goalId = readNonEmptyString(context.goalId);
    const goalContext = goalId
      ? await db
          .select({
            id: goals.id,
            ownerAgentId: goals.ownerAgentId,
            ownerAgentRuntimeOverrides: goals.ownerAgentRuntimeOverrides,
          })
          .from(goals)
          .where(and(eq(goals.id, goalId), eq(goals.orgId, agent.orgId)))
          .then((rows) => rows[0] ?? null)
      : null;
    const issueAssigneeOverrides =
      issueContext && issueContext.assigneeAgentId === agent.id
        ? parseIssueAssigneeAgentRuntimeOverrides(
            issueContext.assigneeAgentRuntimeOverrides,
          )
        : null;
    const goalOwnerOverrides =
      goalContext && goalContext.ownerAgentId === agent.id
        ? parseIssueAssigneeAgentRuntimeOverrides(goalContext.ownerAgentRuntimeOverrides)
        : null;
    const runtimeOverrides = issueContext ? issueAssigneeOverrides : goalOwnerOverrides;
    const issueExecutionWorkspaceSettings = parseIssueExecutionWorkspaceSettings(issueContext?.executionWorkspaceSettings);
    const contextProjectId = readNonEmptyString(context.projectId);
    const executionProjectId = issueContext?.projectId ?? contextProjectId;
    const projectExecutionWorkspacePolicy = executionProjectId
      ? await db
          .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects)
          .where(and(eq(projects.id, executionProjectId), eq(projects.orgId, agent.orgId)))
          .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.executionWorkspacePolicy))
      : null;
    const taskSession = taskKey
      ? await getTaskSession(agent.orgId, agent.id, agent.agentRuntimeType, taskKey)
      : null;
    const sessionResetReason = describeSessionResetReason(context);
    const resetTaskSession = sessionResetReason !== null
      && (run.sessionReuseScope === "unknown" || run.sessionReuseScope === "none");
    const taskSessionForRun = resetTaskSession ? null : taskSession;
    const explicit = heartbeatSessions.decodeSession(
      sessionCodec, parseObject(context.resumeSessionParams), readNonEmptyString(context.resumeSessionDisplayId),
    );
    const task = heartbeatSessions.decodeSession(
      sessionCodec, taskSessionForRun?.sessionParamsJson, taskSessionForRun?.sessionDisplayId,
    );
    const frozen = heartbeatSessions.decodeSession(sessionCodec, run.sessionParamsBeforeJson, run.sessionIdBefore);
    const sessionSelection = run.sessionReuseScope === "unknown"
      ? selectRunSessionLineage({
          forceFresh: Boolean(heartbeatSessions.readSessionReuseSuppression(context)),
          explicitSessionParams: explicit.params,
          explicitSessionDisplayId: explicit.displayId,
          taskSessionParams: task.params,
          taskSessionDisplayId: task.displayId,
        })
      : {
          reuseScope: run.sessionReuseScope,
          sessionParams: run.sessionReuseScope === "none" ? null : frozen.params,
          sessionDisplayId: run.sessionReuseScope === "none" ? null : frozen.displayId,
        };
    const previousSessionParams = sessionSelection.sessionParams;
    const runtimeScene = resolveRuntimeSceneForRun(run);
    const config = await runContextSvc.materializeManagedInstructionsForRun({
      ...agent,
      agentRuntimeConfig: parseObject(agent.agentRuntimeConfig),
    });
    const workspacePolicy = {
      projectPolicy: projectExecutionWorkspacePolicy,
      issueSettings: issueExecutionWorkspaceSettings,
      legacyUseProjectWorkspace: runtimeOverrides?.useProjectWorkspace ?? null,
    };
    const executionWorkspaceMode = resolveExecutionWorkspaceMode(workspacePolicy);
    const resolvedWorkspace = await runContextSvc.resolveWorkspaceForRun(
      agent,
      context,
      previousSessionParams,
      { useProjectWorkspace: executionWorkspaceMode !== "agent_default" },
    );
    const workspaceManagedConfig = buildExecutionWorkspaceAdapterConfig({
      ...workspacePolicy,
      agentConfig: config,
      mode: executionWorkspaceMode,
    });
    const mergedConfig = runtimeOverrides?.agentRuntimeConfig
      ? { ...workspaceManagedConfig, ...runtimeOverrides.agentRuntimeConfig }
      : workspaceManagedConfig;
    const { resolvedConfig, runtimeConfig, runtimeSkillEntries, secretKeys } =
      await runContextSvc.prepareRuntimeConfig({
        scene: runtimeScene,
        agent,
        baseConfig: mergedConfig,
      });
    context.managedMcpPolicySnapshot = runtimeConfig.managedExternalMcpBindings ?? [];
    const issueRef = issueContext
      ? {
          id: issueContext.id,
          identifier: issueContext.identifier,
          title: issueContext.title,
          projectId: issueContext.projectId,
          projectWorkspaceId: issueContext.projectWorkspaceId,
          executionWorkspaceId: issueContext.executionWorkspaceId,
          executionWorkspacePreference: issueContext.executionWorkspacePreference,
        }
      : null;
    const existingExecutionWorkspace =
      issueRef?.executionWorkspaceId ? await executionWorkspacesSvc.getById(issueRef.executionWorkspaceId) : null;
    const workspaceOperationRecorder = workspaceOperationsSvc.createRecorder({
      orgId: agent.orgId,
      heartbeatRunId: run.id,
      executionWorkspaceId: existingExecutionWorkspace?.id ?? null,
    });
    const workspaceAgent = () => ({ id: agent.id, name: agent.name, orgId: agent.orgId });
    const executionWorkspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: resolvedWorkspace.cwd,
        source: resolvedWorkspace.source,
        projectId: resolvedWorkspace.projectId,
        workspaceId: resolvedWorkspace.workspaceId,
        repoUrl: resolvedWorkspace.repoUrl,
        repoRef: resolvedWorkspace.repoRef,
      },
      config: runtimeConfig,
      issue: issueRef,
      agent: workspaceAgent(),
      recorder: workspaceOperationRecorder,
    });
    const resolvedProjectId = executionWorkspace.projectId ?? issueRef?.projectId ?? executionProjectId ?? null;
    const resolvedProjectWorkspaceId = issueRef?.projectWorkspaceId ?? resolvedWorkspace.workspaceId ?? null;
    const shouldReuseExisting =
      issueRef?.executionWorkspacePreference === "reuse_existing" &&
      existingExecutionWorkspace &&
      existingExecutionWorkspace.status !== "archived";
    const workspaceLocation = () => ({
      cwd: executionWorkspace.cwd,
      repoUrl: executionWorkspace.repoUrl,
      baseRef: executionWorkspace.repoRef,
      branchName: executionWorkspace.branchName,
      providerType: executionWorkspace.strategy === "git_worktree" ? "git_worktree" : "local_fs",
      providerRef: executionWorkspace.worktreePath,
    });
    const workspaceOrigin = {
      projectId: resolvedProjectId,
      projectWorkspaceId: resolvedProjectWorkspaceId,
      sourceIssueId: issueRef?.id ?? null,
    };
    let persistedExecutionWorkspace = null;
    try {
      persistedExecutionWorkspace = shouldReuseExisting && existingExecutionWorkspace
        ? await executionWorkspacesSvc.update(existingExecutionWorkspace.id, {
            ...workspaceLocation(),
            status: "active",
            lastUsedAt: new Date(),
            metadata: {
              ...(existingExecutionWorkspace.metadata ?? {}),
              source: executionWorkspace.source,
              createdByRuntime: executionWorkspace.created,
            },
          })
        : resolvedProjectId
          ? await executionWorkspacesSvc.create({
              orgId: agent.orgId,
              ...workspaceOrigin,
              mode:
                executionWorkspaceMode === "isolated_workspace"
                  ? "isolated_workspace"
                  : executionWorkspaceMode === "operator_branch"
                    ? "operator_branch"
                    : executionWorkspaceMode === "agent_default"
                      ? "adapter_managed"
                      : "shared_workspace",
              strategyType: executionWorkspace.strategy === "git_worktree" ? "git_worktree" : "project_primary",
              name: executionWorkspace.branchName ?? issueRef?.identifier ?? `workspace-${agent.id.slice(0, 8)}`,
              status: "active",
              ...workspaceLocation(),
              lastUsedAt: new Date(),
              openedAt: new Date(),
              metadata: {
                source: executionWorkspace.source,
                createdByRuntime: executionWorkspace.created,
              },
            })
          : null;
    } catch (error) {
      if (executionWorkspace.created) {
        try {
          await cleanupExecutionWorkspaceArtifacts({
            workspace: {
              id: existingExecutionWorkspace?.id ?? `transient-${run.id}`,
              ...workspaceLocation(),
              ...workspaceOrigin,
              metadata: {
                createdByRuntime: true,
                source: executionWorkspace.source,
              },
            },
            projectWorkspace: {
              cwd: resolvedWorkspace.cwd,
              cleanupCommand: null,
            },
            teardownCommand: projectExecutionWorkspacePolicy?.workspaceStrategy?.teardownCommand ?? null,
            recorder: workspaceOperationRecorder,
          });
        } catch (cleanupError) {
          logger.warn(
            {
              runId: run.id,
              issueId,
              executionWorkspaceCwd: executionWorkspace.cwd,
              cleanupError: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            },
            "Failed to cleanup realized run workspace after persistence failure",
          );
        }
      }
      throw error;
    }
    await workspaceOperationRecorder.attachExecutionWorkspaceId(persistedExecutionWorkspace?.id ?? null);
    if (
      existingExecutionWorkspace &&
      persistedExecutionWorkspace &&
      existingExecutionWorkspace.id !== persistedExecutionWorkspace.id &&
      existingExecutionWorkspace.status === "active"
    ) {
      await executionWorkspacesSvc.update(existingExecutionWorkspace.id, {
        status: "idle",
        cleanupReason: null,
      });
    }
    if (issueId && persistedExecutionWorkspace) {
      const nextIssueWorkspaceMode = issueExecutionWorkspaceModeForPersistedWorkspace(persistedExecutionWorkspace.mode);
      const shouldSwitchIssueToExistingWorkspace =
        issueRef?.executionWorkspacePreference === "reuse_existing" ||
        executionWorkspaceMode === "isolated_workspace" ||
        executionWorkspaceMode === "operator_branch";
      const nextIssuePatch: Record<string, unknown> = {};
      if (issueRef?.executionWorkspaceId !== persistedExecutionWorkspace.id) {
        nextIssuePatch.executionWorkspaceId = persistedExecutionWorkspace.id;
      }
      if (resolvedProjectWorkspaceId && issueRef?.projectWorkspaceId !== resolvedProjectWorkspaceId) {
        nextIssuePatch.projectWorkspaceId = resolvedProjectWorkspaceId;
      }
      if (shouldSwitchIssueToExistingWorkspace) {
        nextIssuePatch.executionWorkspacePreference = "reuse_existing";
        nextIssuePatch.executionWorkspaceSettings = {
          ...(issueExecutionWorkspaceSettings ?? {}),
          mode: nextIssueWorkspaceMode,
        };
      }
      if (Object.keys(nextIssuePatch).length > 0) {
        await issuesSvc.update(issueId, nextIssuePatch);
      }
    }
    if (persistedExecutionWorkspace) {
      context.executionWorkspaceId = persistedExecutionWorkspace.id;
      const workspaceContextRun = await persistRunningExecutionContext(run.id, context);
      if (workspaceContextRun) run = workspaceContextRun;
    }
    const runtimeSessionResolution = resolveRuntimeSessionParamsForWorkspace({
      orgId: agent.orgId,
      agent,
      previousSessionParams,
      resolvedWorkspace: {
        ...resolvedWorkspace,
        cwd: resolveDefaultAgentWorkspaceDir(agent.orgId, agent),
        source: "agent_home",
      },
    });
    const runtimeSessionParams = runtimeSessionResolution.sessionParams;
    const runtimeWorkspaceWarnings = [
      ...resolvedWorkspace.warnings,
      ...executionWorkspace.warnings,
      ...(runtimeSessionResolution.warning ? [runtimeSessionResolution.warning] : []),
      ...(resetTaskSession && sessionResetReason
        ? [
            taskKey
              ? `Skipping saved session resume for task "${taskKey}" because ${sessionResetReason}.`
              : `Skipping saved session resume because ${sessionResetReason}.`,
          ]
        : []),
    ];
    const runtimeSceneContext = await runContextSvc.buildSceneContext({
      scene: runtimeScene,
      agent,
      resolvedWorkspace,
      runtimeConfig,
      issueId,
      executionWorkspaceMode,
      executionWorkspace: {
        cwd: executionWorkspace.cwd,
        source: executionWorkspace.source,
        strategy: executionWorkspace.strategy,
        projectId: executionWorkspace.projectId,
        workspaceId: executionWorkspace.workspaceId,
        repoUrl: executionWorkspace.repoUrl,
        repoRef: executionWorkspace.repoRef,
        branchName: executionWorkspace.branchName,
        worktreePath: executionWorkspace.worktreePath,
      },
    });
    context.rudderScene = runtimeSceneContext.rudderScene;
    context.rudderWorkspace = runtimeSceneContext.rudderWorkspace;
    context.rudderWorkspaces = runtimeSceneContext.rudderWorkspaces;
    context.rudderStartupContext = runtimeSceneContext.rudderStartupContext;
    context.rudderStartupContextMetrics = runtimeSceneContext.rudderStartupContextMetrics;
    if (runtimeSceneContext.rudderRuntimeServiceIntents) {
      context.rudderRuntimeServiceIntents = runtimeSceneContext.rudderRuntimeServiceIntents;
    } else {
      delete context.rudderRuntimeServiceIntents;
    }
    if (executionWorkspace.projectId && !readNonEmptyString(context.projectId)) {
      context.projectId = executionWorkspace.projectId;
    }
    let previousSessionDisplayId = heartbeatSessions.sessionDisplayId(
      sessionCodec, runtimeSessionParams, sessionSelection.sessionDisplayId,
    );
    let runtimeSessionIdForAdapter =
      readNonEmptyString(runtimeSessionParams?.sessionId);
    let runtimeSessionParamsForAdapter = runtimeSessionParams;

    const sessionCompaction = await evaluateSessionCompaction({
      agent,
      sessionId: previousSessionDisplayId ?? runtimeSessionIdForAdapter,
      issueId,
    });
    if (sessionCompaction.rotate) {
      context.rudderSessionHandoffMarkdown = sessionCompaction.handoffMarkdown;
      context.rudderSessionRotationReason = sessionCompaction.reason;
      context.rudderPreviousSessionId = previousSessionDisplayId ?? runtimeSessionIdForAdapter;
      runtimeSessionIdForAdapter = null;
      runtimeSessionParamsForAdapter = null;
      previousSessionDisplayId = null;
      if (sessionCompaction.reason) {
        runtimeWorkspaceWarnings.push(
          `Starting a fresh session because ${sessionCompaction.reason}.`,
        );
      }
    } else {
      delete context.rudderSessionHandoffMarkdown;
      delete context.rudderSessionRotationReason;
      delete context.rudderPreviousSessionId;
    }
    const sessionReuseScope = sessionCompaction.rotate ? "none" : sessionSelection.reuseScope;

    const runtimeForAdapter = {
      sessionId: runtimeSessionIdForAdapter,
      sessionParams: runtimeSessionParamsForAdapter,
      sessionDisplayId: previousSessionDisplayId,
      taskKey,
    };
    const attemptStride = Math.max(1, buildModelAttemptSpecs(runtimeConfig, agent.agentRuntimeType).length);
    const recoveryAttemptOrdinal = Math.max(0, Math.floor(Number(run.networkWaitAttemptCount) || 0));
    const attemptResumeSource = recoveryAttemptOrdinal === 0
      ? "fresh"
      : run.recoveryCheckpoint?.continuation === "resume_same_session"
        ? "same_session"
        : "pristine_replay";
    const resolveLedgerAttemptIndex = (attempt: { index: number }) =>
      recoveryAttemptOrdinal * attemptStride + attempt.index;
    const recoveryStartAttemptIndex = recoveryAttemptOrdinal > 0
      && typeof run.recoveryCheckpoint?.fallbackIndex === "number"
      ? Math.max(0, Math.floor(run.recoveryCheckpoint.fallbackIndex))
      : 0;
    const persistAttempt = async (label: string, operation: () => Promise<unknown>) => {
      try {
        return await operation();
      } catch (error) {
        logger.warn({ err: error, runId: run.id, label }, "failed to persist heartbeat attempt ledger state");
        return null;
      }
    };

    const taskSessionKey = () => ({
      orgId: agent.orgId,
      agentId: agent.id,
      agentRuntimeType: agent.agentRuntimeType,
      taskKey,
    });
    let handle: RunLogHandle | null = null;
    let stdoutExcerpt = "";
    let stderrExcerpt = "";
    let lastRunActivityTouchMs = 0;
    const buildForbiddenMarkerScan = (resultJson: Record<string, unknown> | null = null) => detectForbiddenRuntimeSkillMarker({
      markers: resolveForbiddenRuntimeSkillMarkers(runtimeConfig),
      meta: adapterForbiddenMarkerObserved ? { forbiddenMarkerObserved: true } : latestAdapterMeta,
      stdoutExcerpt,
      stderrExcerpt,
      resultJson,
      transcript: executionTranscript,
    });
    const appendForbiddenMarkerEvent = async (
      eventRun: typeof heartbeatRuns.$inferSelect,
      scan: ReturnType<typeof detectForbiddenRuntimeSkillMarker>,
    ) => {
      if (!scan.observed) return;
      await appendRunEvent(eventRun, {
        eventType: "adapter.forbidden_marker",
        stream: "system",
        level: "error",
        message: "forbidden runtime skill marker observed",
        payload: {
          source: "runtime_skill_isolation",
          forbiddenMarkerObserved: true,
          forbiddenMarkerCount: scan.evidence.length,
          forbiddenMarkerEvidence: scan.evidence,
        },
      });
    };
    try {
      await preflightManagedAgentWorkspace({
        agentHome: readNonEmptyString(runtimeSceneContext.rudderWorkspace.agentHome) ?? "",
        instructionsDir: readNonEmptyString(runtimeSceneContext.rudderWorkspace.instructionsDir) ?? "",
        memoryDir: readNonEmptyString(runtimeSceneContext.rudderWorkspace.memoryDir) ?? "",
        lifeDir: readNonEmptyString(runtimeSceneContext.rudderWorkspace.lifeDir) ?? "",
        skillsDir: readNonEmptyString(runtimeSceneContext.rudderWorkspace.agentSkillsDir) ?? "",
      });

      const startedAt = run.startedAt ?? new Date();
      const runningWithSession = await persistRunningExecutionContext(
        run.id,
        context,
        {
          startedAt,
          runningSubstate: "executing",
          sessionIdBefore: runtimeForAdapter.sessionDisplayId ?? runtimeForAdapter.sessionId,
          sessionParamsBeforeJson: runtimeForAdapter.sessionParams,
          sessionReuseScope,
        },
      );
      if (runningWithSession) run = runningWithSession;

      const currentRun = run;
      await appendRunEvent(currentRun, {
        eventType: "lifecycle",
        stream: "system",
        level: "info",
        message: "run started",
      });
      handle = await runLogStore.begin({
        orgId: run.orgId,
        agentId: run.agentId,
        runId,
        append: Boolean(run.logRef),
      });

      await db
        .update(heartbeatRuns)
        .set({
          logStore: handle.store,
          logRef: handle.logRef,
          updatedAt: new Date(),
        })
        .where(eq(heartbeatRuns.id, runId));

      const adapter = getServerAdapter(agent.agentRuntimeType);
      transcript.setParser(adapter.parseStdoutLine);
      const currentUserRedactionOptions = await getCurrentUserRedactionOptions();
      const onLog = async (stream: "stdout" | "stderr", chunk: string) => {
        const sanitizedChunk = redactCurrentUserText(chunk, currentUserRedactionOptions);
        if (stream === "stdout") stdoutExcerpt = appendExcerpt(stdoutExcerpt, sanitizedChunk);
        if (stream === "stderr") stderrExcerpt = appendExcerpt(stderrExcerpt, sanitizedChunk);
        const ts = new Date().toISOString();

        if (handle) {
          await runLogStore.append(handle, {
            stream,
            chunk: sanitizedChunk,
            ts,
          });
        }
        const nowMs = Date.now();
        if (nowMs - lastRunActivityTouchMs >= 30_000) {
          lastRunActivityTouchMs = nowMs;
          await db
            .update(heartbeatRuns)
            .set({ updatedAt: new Date(nowMs) })
            .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "running")));
        }

        const payloadChunk = sanitizedChunk.slice(-MAX_LIVE_LOG_CHUNK_BYTES);

        publishLiveEvent({
          orgId: run.orgId,
          type: "heartbeat.run.log",
          payload: {
            runId: run.id,
            agentId: run.agentId,
            ts,
            stream,
            chunk: payloadChunk,
            truncated: payloadChunk.length !== sanitizedChunk.length,
          },
        });

        transcript.append(stream === "stdout" ? "stdout" : "stderr", sanitizedChunk);
        if (stream === "stdout") {
          const checkpoint = assignmentFailureBudget?.observe(executionTranscript) ?? null;
          if (checkpoint && !assignmentGuardrailCheckpoint) {
            const completedWorkSummary = [...executionTranscript]
              .reverse()
              .find((entry) => entry.kind === "assistant" && entry.text.trim())?.text
              .trim()
              .slice(0, 2_000)
              ?? "No reliable completed-work summary was emitted before the guardrail stopped this run.";
            assignmentGuardrailCheckpoint = { ...checkpoint, completedWorkSummary };
            const continuationRequired = assignmentContinuationAttempt < 1
              && assignmentGuardrailCheckpoint.automaticContinuationAllowed;
            await appendRunEvent(currentRun, {
              eventType: "runtime.assignment_guardrail",
              stream: "system",
              level: "warn",
              message: "assignment run failure budget reached; checkpoint requested",
              payload: {
                ...assignmentGuardrailCheckpoint,
                continuationRequired,
              },
            });
            executionAbortController.abort("assignment_run_failure_budget");
          }
        }
      };
      for (const warning of runtimeWorkspaceWarnings) {
        const logEntry = formatRuntimeWorkspaceWarningLog(warning);
        await onLog(logEntry.stream, logEntry.chunk);
      }
      const adapterEnv = Object.fromEntries(
        Object.entries(parseObject(resolvedConfig.env)).filter(
          (entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string",
        ),
      );
      const serviceContext = () => ({
        db,
        runId: run.id,
        agent: workspaceAgent(),
        issue: issueRef,
        workspace: executionWorkspace,
      });
      const runtimeServices = await ensureRuntimeServicesForRun({
        ...serviceContext(),
        executionWorkspaceId: persistedExecutionWorkspace?.id ?? issueRef?.executionWorkspaceId ?? null,
        config: resolvedConfig,
        adapterEnv,
        onLog,
      });
      const persistServices = (services: RuntimeServiceRef[]) => {
        context.rudderRuntimeServices = services;
        context.rudderRuntimePrimaryUrl = services.find((service) => readNonEmptyString(service.url))?.url ?? null;
        return persistRunningExecutionContext(run.id, context);
      };
      const postWorkspaceComment = async (
        services: RuntimeServiceRef[],
        kind: "workspace-ready" | "adapter-managed runtime",
      ) => {
        try {
          await issuesSvc.addComment(
            issueId,
            buildWorkspaceReadyComment({ workspace: executionWorkspace, runtimeServices: services }),
            { agentId: agent.id },
          );
        } catch (err) {
          await onLog(
            "stderr",
            `[rudder] Failed to post ${kind} comment: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      };
      if (runtimeServices.length > 0) await persistServices(runtimeServices);
      if (issueId && (executionWorkspace.created || runtimeServices.some((service) => !service.reused))) {
        await postWorkspaceComment(runtimeServices, "workspace-ready");
      }
      const onAdapterMeta = async (meta: AgentRuntimeInvocationMeta) => {
        latestAdapterMeta = meta;
        adapterForbiddenMarkerObserved ||= meta.forbiddenMarkerObserved === true;
        if (meta.env && secretKeys.size > 0) {
          for (const key of secretKeys) {
            if (key in meta.env) meta.env[key] = "***REDACTED***";
          }
        }
        await appendRunEvent(currentRun, {
          eventType: "adapter.invoke",
          stream: "system",
          level: "info",
          message: "adapter invocation",
          payload: buildHeartbeatAdapterInvokePayload({
            meta,
            runtimeSkills: runtimeSkillEntries,
          }),
        });
      };

      const authToken = adapter.supportsLocalAgentJwt
        ? createLocalAgentJwt(agent.id, agent.orgId, agent.agentRuntimeType, run.id)
        : null;
      if (adapter.supportsLocalAgentJwt && !authToken) {
        logger.warn(
          {
            orgId: agent.orgId,
            agentId: agent.id,
            runId: run.id,
            agentRuntimeType: agent.agentRuntimeType,
          },
          "local agent jwt secret missing or invalid; running without injected RUDDER_API_KEY",
        );
      }
      const runBeforeAdapter = await getRun(run.id);
      if (await cancelRunForPersistedIntent(run.id, runBeforeAdapter, activeRunExecutions, cancelRunInternal)) return;
      if (runBeforeAdapter?.status !== "running") {
        throw new Error("Run was finalized before adapter invocation");
      }
      const requestApproval = async (request: { type: "agent_runtime"; payload: Record<string, unknown> }) => {
        const approval = await approvalsSvc.create(agent.orgId, {
          type: request.type,
          requestedByAgentId: agent.id,
          payload: {
            ...request.payload,
            runId: run.id,
            agentId: agent.id,
            agentRuntimeType: agent.agentRuntimeType,
          },
          status: "pending",
          requestedByUserId: null,
          decisionNote: null,
          decidedByUserId: null,
          decidedAt: null,
          updatedAt: new Date(),
        });
        await appendRunEvent(run, {
          eventType: "approval.requested",
          stream: "system",
          level: "info",
          message: "agent runtime approval requested",
          payload: { approvalId: approval.id, type: request.type },
        });
        return { id: approval.id, status: approval.status };
      };
      const waitForApproval = async (approvalId: string, timeoutMs: number) => {
        const deadline = Date.now() + Math.max(1_000, Math.min(timeoutMs, 30 * 60_000));
        while (Date.now() < deadline) {
          const approval = await approvalsSvc.getById(approvalId);
          if (approval && approval.status !== "pending" && approval.status !== "revision_requested") {
            return { id: approval.id, status: approval.status, decisionNote: approval.decisionNote };
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return { id: approvalId, status: "pending" as const, decisionNote: null };
      };
      const adapterResult = await executeAdapterWithModelFallbacks(adapter, {
        runId: run.id,
        agent,
        runtime: runtimeForAdapter,
        config: {
          ...runtimeConfig,
          cwd: executionWorkspace.cwd,
        },
        context,
        onLog,
        onMeta: onAdapterMeta,
        onSpawn: async (meta) => {
          await persistRunProcessMetadata(run.id, meta);
        },
        abortSignal: executionAbortController.signal,
        authToken: authToken ?? undefined,
        requestApproval,
        waitForApproval,
      }, {
        startAttemptIndex: recoveryStartAttemptIndex,
        resolveAdapter: findServerAdapter,
        createAuthToken: (agentRuntimeType) =>
          createLocalAgentJwt(agent.id, agent.orgId, agentRuntimeType, run.id) ?? undefined,
        onAttemptStart: async (attempt, attemptAdapter) => {
          activeAttemptSpec = {
            index: attempt.index,
            fallbackIndex: attempt.fallbackIndex,
          };
          activeAttemptRef = await persistAttempt("started", () => beginHeartbeatRunAttempt(db, {
            orgId: run.orgId,
            runId: run.id,
            agentId: run.agentId,
            attemptIndex: resolveLedgerAttemptIndex(attempt),
            fallbackIndex: attempt.fallbackIndex,
            runtimeType: attempt.agentRuntimeType ?? agent.agentRuntimeType,
            model: attempt.model,
            isFallback: attempt.isFallback,
            resumeSource: attemptResumeSource,
          }));
          transcript.setParser(attemptAdapter.parseStdoutLine);
        },
        onAttemptFailure: async (_attempt, failure) => {
          const failureRecord = failure && typeof failure === "object" ? failure as Record<string, unknown> : null;
          const failureMessage = failure instanceof Error
            ? failure.message
            : readNonEmptyString(failureRecord?.errorMessage) ?? "Adapter fallback attempt failed";
          await finishActiveAttempt({
            status: "failed",
            errorCode: readNonEmptyString(failureRecord?.errorCode) ?? "adapter_failed",
            error: failureMessage,
            usageDeltaJson: failureRecord?.usage,
            costUsd: failureRecord?.costUsd,
            sessionDisplayId: readNonEmptyString(failureRecord?.sessionDisplayId)
              ?? readNonEmptyString(failureRecord?.sessionId),
            sessionParamsJson: failureRecord?.sessionParams,
          });
        },
      });
      if (assignmentGuardrailCheckpoint) {
        const assignmentRecoveryEligible = assignmentContinuationAttempt < 1
          && assignmentGuardrailCheckpoint.automaticContinuationAllowed;
        adapterResult.errorMessage = formatAssignmentRunGuardrailError(
          assignmentGuardrailCheckpoint,
          assignmentRecoveryEligible,
        );
        adapterResult.errorCode = "assignment_run_failure_budget";
        adapterResult.exitCode = adapterResult.exitCode ?? 1;
        adapterResult.resultJson = {
          ...(adapterResult.resultJson ?? {}),
          assignmentGuardrailCheckpoint,
        };
      }
      const adapterManagedRuntimeServices = adapterResult.runtimeServices
        ? await persistAdapterManagedRuntimeServices({
            ...serviceContext(),
            agentRuntimeType: agent.agentRuntimeType,
            reports: adapterResult.runtimeServices,
          })
        : [];
      if (adapterManagedRuntimeServices.length > 0) {
        await persistServices([...runtimeServices, ...adapterManagedRuntimeServices]);
        if (issueId) await postWorkspaceComment(adapterManagedRuntimeServices, "adapter-managed runtime");
      }

      const networkSuspension = isAgentRuntimeNetworkSuspension(adapterResult.networkSuspension)
        ? adapterResult.networkSuspension
        : isAgentRuntimeNetworkSuspension(adapterResult.suspension)
          ? adapterResult.suspension
          : null;
      if (networkSuspension) {
        // A transport suspension is a non-terminal transition. Persist the
        // provider checkpoint before releasing the local execution lease so a
        // restart or another scheduler tick can safely claim this same Run.
        const now = new Date();
        const currentRunForWait = await getRun(run.id);
        const waitAttempt = (currentRunForWait?.networkWaitAttemptCount ?? 0) + 1;
        const backoff = networkWaitBackoffMs(waitAttempt);
        const jitteredBackoff = Math.max(1_000, Math.round(backoff * (0.9 + Math.random() * 0.2)));
        const nextRetryAt = new Date(now.getTime() + jitteredBackoff);
        const checkpoint = {
          kind: networkSuspension.kind,
          code: networkSuspension.code ?? "provider_transport_unavailable",
          transport: networkSuspension.transport,
          provider: networkSuspension.provider ?? adapterResult.provider ?? null,
          model: networkSuspension.model ?? adapterResult.model ?? null,
          submissionPhase: networkSuspension.submissionPhase,
          continuation: networkSuspension.continuation,
          sessionId: networkSuspension.sessionId ?? adapterResult.sessionDisplayId ?? adapterResult.sessionId ?? null,
          sessionParams: networkSuspension.sessionParams ?? adapterResult.sessionParams ?? null,
          progress: networkSuspension.progress ?? {
            modelOutputObserved: networkSuspension.modelOutputObserved,
            toolActivityObserved: networkSuspension.toolActivityObserved,
          },
          modelOutputObserved: networkSuspension.modelOutputObserved
            ?? networkSuspension.progress?.modelOutputObserved
            ?? false,
          toolActivityObserved: networkSuspension.toolActivityObserved
            ?? networkSuspension.progress?.toolActivityObserved
            ?? false,
          sideEffectRisk: networkSuspension.sideEffectRisk ?? null,
          attemptIndex: activeAttemptSpec?.index ?? 0,
          fallbackIndex: activeAttemptSpec?.fallbackIndex ?? null,
          message: networkSuspension.message,
          observedAt: now.toISOString(),
        } satisfies Record<string, unknown>;
        const resumedSessionId = readNonEmptyString(networkSuspension.sessionId)
          ?? readNonEmptyString(adapterResult.sessionDisplayId)
          ?? readNonEmptyString(adapterResult.sessionId)
          ?? previousSessionDisplayId
          ?? null;
        const resumedSessionParams = networkSuspension.sessionParams
          ?? adapterResult.sessionParams
          ?? runtimeForAdapter.sessionParams
          ?? null;
        const waitingRun = await db
          .update(heartbeatRuns)
          .set({
            runningSubstate: "waiting_for_network",
            networkWaitStartedAt: currentRunForWait?.networkWaitStartedAt ?? now,
            networkWaitNextRetryAt: nextRetryAt,
            networkWaitAttemptCount: waitAttempt,
            recoveryCheckpoint: checkpoint,
            sessionIdBefore: resumedSessionId,
            sessionParamsBeforeJson: resumedSessionParams,
            sessionReuseScope: resumedSessionParams || resumedSessionId ? "explicit" : "none",
            processExitedAt: now,
            processPid: null,
            processStartedAt: null,
            executionOwnerToken: null,
            executionLeaseExpiresAt: null,
            updatedAt: now,
          })
          .where(and(
            eq(heartbeatRuns.id, run.id),
            eq(heartbeatRuns.status, "running"),
            ...(executionOwnerToken ? [eq(heartbeatRuns.executionOwnerToken, executionOwnerToken)] : []),
          ))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!waitingRun) return;
        networkSuspended = true;
        const waitingAttemptRef = activeAttemptRef;
        activeAttemptRef = null;
        await persistAttempt("waiting_for_network", () => markHeartbeatRunAttemptWaiting(db, waitingAttemptRef, {
          submissionPhase: networkSuspension.submissionPhase,
          providerThreadId: networkSuspension.providerThreadId ?? adapterResult.providerThreadId,
          providerTurnId: networkSuspension.providerTurnId ?? adapterResult.providerTurnId,
          sessionDisplayId: resumedSessionId,
          sessionParamsJson: resumedSessionParams,
          checkpointJson: checkpoint,
          errorCode: networkSuspension.code ?? "provider_transport_unavailable",
          error: networkSuspension.message ?? null,
          suspendedAt: now,
        }));
        await appendRunEvent(waitingRun, {
          eventType: "network.waiting",
          stream: "system",
          level: "info",
          message: "run waiting for network",
          payload: {
            attempt: waitAttempt,
            nextRetryAt: nextRetryAt.toISOString(),
            backoffMs: jitteredBackoff,
            suspension: checkpoint,
          },
        });
        publishLiveEvent({
          orgId: waitingRun.orgId,
          type: "heartbeat.run.status",
          payload: {
            runId: waitingRun.id,
            agentId: waitingRun.agentId,
            status: waitingRun.status,
            executionPhase: "waiting_for_network",
            networkWaitAttemptCount: waitAttempt,
            networkWaitNextRetryAt: nextRetryAt.toISOString(),
          },
        });
        if (handle) {
          await runLogStore.finalize(handle).catch(() => undefined);
          handle = null;
        }
        return;
      }
      const nextSessionState = resolveNextSessionState({
        codec: sessionCodec,
        adapterResult,
        previousParams: previousSessionParams,
        previousDisplayId: runtimeForAdapter.sessionDisplayId,
        previousLegacySessionId: runtimeForAdapter.sessionId,
      });
      const rawUsage = normalizeUsageTotals(adapterResult.usage);
      const sessionIdAfter = nextSessionState.displayId ?? nextSessionState.legacySessionId;
      const sessionUsageResolution = await resolveNormalizedUsageForSession({
        agentId: agent.id,
        runId: run.id,
        sessionId: sessionIdAfter,
        rawUsage,
      });
      const normalizedUsage = sessionUsageResolution.normalizedUsage;
      const forbiddenMarkerScan = buildForbiddenMarkerScan(adapterResult.resultJson ?? null);

      const adapterWouldHaveSucceeded = (adapterResult.exitCode ?? 0) === 0 && !adapterResult.errorMessage;
      const latestRun = await getRun(run.id);
      let status: "succeeded" | "failed" | "cancelled" | "timed_out";
      if (latestRun?.status === "cancelled" || latestRun?.status === "timed_out") {
        status = latestRun.status;
      } else if (adapterResult.timedOut) {
        status = "timed_out";
      } else {
        status = adapterWouldHaveSucceeded && !forbiddenMarkerScan.observed ? "succeeded" : "failed";
      }
      const failureCausedByForbiddenMarker = status === "failed" && forbiddenMarkerScan.observed && adapterWouldHaveSucceeded;
      const logSummary = handle ? await runLogStore.finalize(handle) : null;

      const adapterResultSummary = summarizeHeartbeatRunResultJson(adapterResult.resultJson);
      const persistedResultSummary = summarizeHeartbeatRunResultJson({
        ...(adapterResult.resultJson ?? {}),
        ...(readNonEmptyString(adapterResult.summary) ? { summary: adapterResult.summary } : {}),
      });
      finalRunOutput = readNonEmptyString(adapterResult.summary)
        ?? readNonEmptyString(adapterResultSummary?.result)
        ?? readNonEmptyString(adapterResultSummary?.summary)
        ?? readNonEmptyString(adapterResultSummary?.message);

      const usageJson =
        normalizedUsage || adapterResult.costUsd != null
          ? ({
              ...(normalizedUsage ?? {}),
              ...(rawUsage ? {
                rawInputTokens: rawUsage.inputTokens,
                rawCachedInputTokens: rawUsage.cachedInputTokens,
                rawOutputTokens: rawUsage.outputTokens,
              } : {}),
              ...(sessionUsageResolution.derivedFromSessionTotals ? { usageSource: "session_delta" } : {}),
              ...(sessionIdAfter ? { persistedSessionId: sessionIdAfter } : {}),
              sessionReused: sessionReuseScope !== "none",
              taskSessionReused: sessionReuseScope === "task",
              freshSession: sessionReuseScope === "none",
              sessionReuseScope,
              sessionRotated: sessionCompaction.rotate,
              sessionRotationReason: sessionCompaction.reason,
              provider: readNonEmptyString(adapterResult.provider) ?? "unknown",
              biller: resolveLedgerBiller(adapterResult),
              model: readNonEmptyString(adapterResult.model) ?? "unknown",
              ...(adapterResult.costUsd != null ? { costUsd: adapterResult.costUsd } : {}),
              billingType: normalizeLedgerBillingType(adapterResult.billingType),
            } as Record<string, unknown>)
          : null;

      transcript.flush();
      const terminalEvidence = {
        finishedAt: new Date(),
        error:
          status === "succeeded"
            ? null
            : redactCurrentUserText(
                failureCausedByForbiddenMarker
                  ? "Forbidden runtime skill marker observed"
                  : adapterResult.errorMessage ?? (status === "timed_out" ? "Timed out" : "Adapter failed"),
                currentUserRedactionOptions,
              ),
        errorCode:
          failureCausedByForbiddenMarker
            ? "runtime_skill_isolation_failed"
            : status === "timed_out"
            ? "timeout"
            : status === "cancelled"
              ? "cancelled"
              : status === "failed"
                ? (adapterResult.errorCode ?? "adapter_failed")
                : null,
        exitCode: adapterResult.exitCode,
        signal: adapterResult.signal,
        usageJson,
        resultJson: adapterResult.resultJson ?? null,
        resultSummaryJson: persistedResultSummary,
        sessionIdAfter,
        sessionParamsAfterJson: adapterResult.clearSession ? {} : nextSessionState.params,
        stdoutExcerpt,
        stderrExcerpt,
        logBytes: logSummary?.bytes,
        logSha256: logSummary?.sha256,
        logCompressed: logSummary?.compressed ?? false,
      };
      const automationTerminalEffect = {
        output: finalRunOutput ?? terminalEvidence.error,
        transcript: executionTranscript,
      };
      const terminalEffectsIntent = {
        version: 1 as const,
        automation: automationTerminalEffect,
        runtime: {
          adapterResult: adapterResult as unknown as Record<string, unknown>,
          legacySessionId: nextSessionState.legacySessionId,
          normalizedUsage: normalizedUsage as unknown as Record<string, number> | null,
          ownsTerminal: true,
        },
        ...(taskKey
          ? {
              taskSession: adapterResult.clearSession || (!nextSessionState.params && !nextSessionState.displayId)
                ? {
                    operation: "clear" as const,
                    ...taskSessionKey(),
                    lastRunId: run.id,
                  }
                : {
                    operation: "upsert" as const,
                    ...taskSessionKey(),
                    sessionParamsJson: nextSessionState.params,
                    sessionDisplayId: nextSessionState.displayId,
                    lastRunId: run.id,
                    lastError: status === "succeeded" ? null : (adapterResult.errorMessage ?? "run_failed"),
                  },
            }
          : {}),
      };
      const claimedTerminalRun = await transitionRunToTerminal(run.id, status, terminalEvidence, {
        terminalEffectsIntent,
        processExitedAt: new Date(),
        expectedExecutionOwnerToken: executionOwnerToken,
      });
      ownsTerminalState = Boolean(claimedTerminalRun);
      await finishActiveAttempt({
        status,
        submissionPhase: adapterResult.submissionPhase,
        providerThreadId: adapterResult.providerThreadId,
        providerTurnId: adapterResult.providerTurnId,
        sessionDisplayId: sessionIdAfter,
        sessionParamsJson: adapterResult.clearSession ? {} : nextSessionState.params,
        usageDeltaJson: usageJson ?? adapterResult.usage,
        costUsd: adapterResult.costUsd,
        errorCode: terminalEvidence.errorCode,
        error: terminalEvidence.error,
        finishedAt: terminalEvidence.finishedAt,
      });
      if (!claimedTerminalRun) {
        await reconcileRunEvidence(run.id, terminalEvidence);
        await reconcileTerminalEffectsIntent(run.id, {
          version: 1,
          automation: terminalEffectsIntent.automation,
          runtime: { ...terminalEffectsIntent.runtime, legacySessionId: null, ownsTerminal: false },
        });
      }

      const finalizedRun = claimedTerminalRun ?? await getRun(run.id);
      if (finalizedRun) {
        if (ownsTerminalState) {
          await setWakeupStatus(run.wakeupRequestId, status === "succeeded" ? "completed" : status, {
            finishedAt: new Date(),
            error: failureCausedByForbiddenMarker
              ? "Forbidden runtime skill marker observed"
              : adapterResult.errorMessage ?? null,
          });
        }
        await appendForbiddenMarkerEvent(finalizedRun, forbiddenMarkerScan);
        const transcriptUsedSkills = inferUsedSkillsFromTranscript(executionTranscript);
        if (transcriptUsedSkills.length > 0) {
          await appendRunEvent(finalizedRun, {
            eventType: "adapter.skill_usage",
            stream: "system",
            level: "info",
            message: "skill usage inferred from transcript",
            payload: {
              source: "transcript.skill_usage",
              ...usedSkillSummary(transcriptUsedSkills),
            },
          });
        }
        if (ownsTerminalState) {
          await appendRunEvent(finalizedRun, {
            eventType: "lifecycle",
            stream: "system",
            level: status === "succeeded" ? "info" : "error",
            message: `run ${status}`,
            payload: {
              status,
              exitCode: adapterResult.exitCode,
            },
          });
        }
        if (ownsTerminalState || finalizedRun.terminalEffectsPending) shouldCompleteTerminalEffects = true;
        if (ownsTerminalState && assignmentGuardrailCheckpoint) {
          const continuationRequired = assignmentContinuationAttempt < 1
            && assignmentGuardrailCheckpoint.automaticContinuationAllowed;
          await appendRunEvent(finalizedRun, {
            eventType: "runtime.assignment_checkpoint",
            stream: "system",
            level: "warn",
            message: "assignment run checkpoint created",
            payload: {
              completed: assignmentGuardrailCheckpoint.completedWorkSummary,
              unresolvedError: assignmentGuardrailCheckpoint.unresolvedError,
              nextRecoveryCommand: assignmentGuardrailCheckpoint.nextRecoveryCommand,
              continuationRequired,
              failureCount: assignmentGuardrailCheckpoint.failureCount,
              unresolvedFailureCount: assignmentGuardrailCheckpoint.unresolvedFailureCount,
              failureClass: assignmentGuardrailCheckpoint.failureClass,
              continuationBlockReason: assignmentGuardrailCheckpoint.continuationBlockReason,
              fingerprint: assignmentGuardrailCheckpoint.fingerprint,
            },
          });
          if (continuationRequired) {
            const recoveryRequestedAt = new Date(Date.now() + ASSIGNMENT_RUN_RECOVERY_BACKOFF_MS);
            const recoveryPolicy = {
              attempt: assignmentContinuationAttempt + 1,
              maxAttempts: 1,
              backoffMs: ASSIGNMENT_RUN_RECOVERY_BACKOFF_MS,
              requestedAt: recoveryRequestedAt.toISOString(),
            };
            let recoveryRun = null;
            try {
              await beforeAssignmentRecoveryEnqueue?.(finalizedRun);
              recoveryRun = await enqueueRecoveryRun(finalizedRun, agent, {
                recoveryTrigger: "automatic",
                source: "automation",
                triggerDetail: "system",
                wakeReason: "assignment_failure_budget_continuation",
                requestedByActorType: "system",
                requestedByActorId: null,
                contextPatch: {
                  assignmentGuardrailContinuationAttempt: recoveryPolicy.attempt,
                  assignmentGuardrailCheckpoint,
                  assignmentGuardrailRecovery: { ...recoveryPolicy },
                },
                startImmediately: false,
                notBefore: recoveryRequestedAt,
                suppressSourceAutomationOutput: true,
                now: new Date(),
              });
            } catch (recoveryError) {
              const recoveryErrorMessage = recoveryError instanceof Error
                ? recoveryError.message
                : "Unknown recovery enqueue failure";
              await appendRunEvent(finalizedRun, {
                eventType: "runtime.assignment_recovery_request_failed",
                stream: "system",
                level: "error",
                message: "bounded assignment recovery request failed",
                payload: {
                  attempt: recoveryPolicy.attempt,
                  maxAttempts: recoveryPolicy.maxAttempts,
                  failureClass: assignmentGuardrailCheckpoint.failureClass,
                  error: recoveryErrorMessage,
                },
              });
              logger.error({ err: recoveryError, runId: finalizedRun.id }, "failed to enqueue bounded assignment recovery");
            }
            if (recoveryRun) {
              assignmentRecoveryRequestedAt = recoveryRequestedAt;
              await appendRunEvent(finalizedRun, {
                eventType: "runtime.assignment_recovery_requested",
                stream: "system",
                level: "warn",
                message: "bounded assignment recovery requested",
                payload: {
                  recoveryRunId: recoveryRun.id,
                  ...recoveryPolicy,
                  failureClass: assignmentGuardrailCheckpoint.failureClass,
                },
              }).catch((eventError) => {
                logger.error({ err: eventError, runId: finalizedRun.id }, "failed to record bounded assignment recovery request");
              });
            }
          }
        }
      }
    } catch (err) {
      const isWorkspacePreflightFailure =
        isWorkspacePermissionPreflightError(err) ||
        isManagedWorkspaceConfigurationError(err);
      const message = redactCurrentUserText(
        err instanceof Error ? err.message : "Unknown adapter failure",
        await getCurrentUserRedactionOptions(),
      );
      finalRunOutput = message;
      logger.error({ err, runId }, "heartbeat execution failed");

      const latestRun = await getRun(run.id);
      if (latestRun && ["succeeded", "failed", "cancelled", "timed_out"].includes(latestRun.status)) {
        finalRunOutput = latestRun.error ?? message;
        const lateLogSummary = handle ? await runLogStore.finalize(handle).catch(() => null) : null;
        await reconcileRunEvidence(run.id, {
          stdoutExcerpt,
          stderrExcerpt,
          logBytes: lateLogSummary?.bytes,
          logSha256: lateLogSummary?.sha256,
          logCompressed: lateLogSummary?.compressed,
        });
        if (latestRun.terminalEffectsPending) {
          shouldCompleteTerminalEffects = true;
        }
        return;
      }

      let logSummary: { bytes: number; sha256?: string; compressed: boolean } | null = null;
      if (handle) {
        try {
          logSummary = await runLogStore.finalize(handle);
        } catch (finalizeErr) {
          logger.warn({ err: finalizeErr, runId }, "failed to finalize run log after error");
        }
      }

      const failureEvidence = {
        error: message,
        errorCode: isWorkspacePreflightFailure ? err.errorCode : "adapter_failed",
        finishedAt: new Date(),
        stdoutExcerpt,
        stderrExcerpt,
        logBytes: logSummary?.bytes,
        logSha256: logSummary?.sha256,
        logCompressed: logSummary?.compressed ?? false,
      };
      transcript.flush();
      const failureIntent = {
        version: 1 as const,
        automation: { output: message, transcript: executionTranscript },
        ...(!isWorkspacePreflightFailure
          ? {
              runtime: {
                adapterResult: {
                  exitCode: null,
                  signal: null,
                  timedOut: false,
                  errorMessage: message,
                },
                legacySessionId: runtimeForAdapter.sessionId,
              },
            }
          : {}),
        ...(taskKey && !isWorkspacePreflightFailure && (previousSessionParams || previousSessionDisplayId || taskSession)
          ? {
              taskSession: {
                operation: "upsert" as const,
                ...taskSessionKey(),
                sessionParamsJson: previousSessionParams,
                sessionDisplayId: previousSessionDisplayId,
                lastRunId: run.id,
                lastError: message,
              },
            }
          : {}),
      };
      const claimedFailedRun = await transitionRunToTerminal(run.id, "failed", failureEvidence, {
        terminalEffectsIntent: failureIntent,
        processExitedAt: new Date(),
        expectedExecutionOwnerToken: executionOwnerToken,
      });
      ownsTerminalState = Boolean(claimedFailedRun);
      await finishActiveAttempt({
        status: "failed",
        errorCode: failureEvidence.errorCode,
        error: failureEvidence.error,
        sessionDisplayId: previousSessionDisplayId,
        sessionParamsJson: previousSessionParams,
        finishedAt: failureEvidence.finishedAt,
      });
      if (!claimedFailedRun) await reconcileRunEvidence(run.id, failureEvidence);
      const failedRun = claimedFailedRun ?? await getRun(run.id);
      if (ownsTerminalState) {
        await setWakeupStatus(run.wakeupRequestId, "failed", {
          finishedAt: new Date(),
          error: message,
        });
      }

      if (failedRun) {
        if (ownsTerminalState) {
          await appendForbiddenMarkerEvent(failedRun, buildForbiddenMarkerScan(null));
          await appendRunEvent(failedRun, {
            eventType: isWorkspacePreflightFailure
              ? "runtime.workspace_preflight_failed"
              : "error",
            stream: "system",
            level: "error",
            message,
            ...(isWorkspacePreflightFailure
              ? {
                  payload: {
                    errorCode: err.errorCode,
                    failure: err.failure,
                  },
                }
              : {}),
          });
        }

        if (ownsTerminalState || failedRun.terminalEffectsPending) {
          shouldCompleteTerminalEffects = true;
        }
      }

    } finally {
      transcript.flush();
      if (ownsTerminalState || shouldCompleteTerminalEffects) {
        const terminalRun = await getRun(run.id).catch(() => null);
        if (terminalRun?.terminalEffectsPending) {
          await acknowledgeRunProcessExit(terminalRun.id);
          await completeTerminalControlEffects(terminalRun, ownsTerminalState
            ? {
                automationOutput: finalRunOutput,
                automationTranscript: executionTranscript,
              }
            : undefined);
        }
      }
      if (assignmentRecoveryRequestedAt) {
        const delayMs = Math.max(0, assignmentRecoveryRequestedAt.getTime() - Date.now());
        const recoveryTimer = setTimeout(() => {
          void startNextQueuedRunForAgent(agent.id).catch((error) => {
            logger.error({ err: error, runId }, "failed to start bounded assignment recovery");
          });
        }, delayMs);
        recoveryTimer.unref?.();
      }
    }
    } catch (outerErr) {
          // Setup code before adapter.execute threw (e.g. ensureRuntimeState, resolveWorkspaceForRun).
          // The inner catch did not fire, so we must record the failure here.
          const message = outerErr instanceof Error ? outerErr.message : "Unknown setup failure";
          logger.error({ err: outerErr, runId }, "heartbeat execution setup failed");
          await finishActiveAttempt({
            status: "failed",
            errorCode: "adapter_failed",
            error: message,
            finishedAt: new Date(),
          });
          const latestRun = await getRun(runId).catch(() => null);
          const claimedFailedRun = latestRun?.status === "running"
            ? await transitionRunToTerminal(runId, "failed", {
                error: message,
                errorCode: "adapter_failed",
                finishedAt: new Date(),
              }, {
                processExitedAt: new Date(),
                expectedExecutionOwnerToken: executionOwnerToken,
              }).catch(() => undefined)
            : null;
          const terminalRun = claimedFailedRun ?? await getRun(runId).catch(() => latestRun);
          if (claimedFailedRun) {
            await setWakeupStatus(run.wakeupRequestId, "failed", {
              finishedAt: new Date(),
              error: message,
            }).catch(() => undefined);
            // Emit a run-log event so the failure is visible in the run timeline,
            // consistent with what the inner catch block does for adapter failures.
            await appendRunEvent(claimedFailedRun, {
              eventType: "error",
              stream: "system",
              level: "error",
              message,
            }).catch(() => undefined);
          }
          if (terminalRun?.terminalEffectsPending) {
            await acknowledgeRunProcessExit(terminalRun.id).catch(() => undefined);
            await completeTerminalControlEffects(terminalRun).catch(() => undefined);
          }
        } finally {
          if (executionLeaseTimer) clearInterval(executionLeaseTimer);
          await releaseRuntimeServicesForRun(run.id).catch(() => undefined);
          runAbortControllers.delete(run.id);
          activeRunExecutions.delete(run.id);
          if (!networkSuspended) await startNextQueuedRunForAgent(run.agentId);
        }
  }

  return { executeRun };
}
