// @ts-nocheck
import type { TranscriptEntry } from "@rudderhq/agent-runtime-utils";
import { parseRemovedGeminiLocalHistoryLine } from "@rudderhq/agent-runtime-utils/gemini-cli-history";
import {
  agents,
  agentWakeupRequests,
  heartbeatRunEvents,
  heartbeatRuns,
  issues
} from "@rudderhq/db";
import type {
  AgentSkillAnalytics,
  AgentSkillTelemetryEvidence,
  AgentSkillTelemetryEvidenceCounts
} from "@rudderhq/shared";
import { and, asc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import { getServerAdapter } from "../../agent-runtimes/index.js";
import { parseObject } from "../../agent-runtimes/utils.js";
import { conflict, notFound } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { type BudgetEnforcementScope } from "../budgets.js";
import { interruptOwnedChatRun } from "../chat-agent-runs.js";

export { prioritizeProjectWorkspaceCandidatesForRun, type ResolvedWorkspaceForRun } from "../agent-run-context.js";

import * as heartbeatCore from "./heartbeat.core.js";
import * as heartbeatSessions from "./heartbeat.sessions.js";
const { MAX_LIVE_LOG_CHUNK_BYTES, HEARTBEAT_MAX_CONCURRENT_RUNS_DEFAULT, HEARTBEAT_MAX_CONCURRENT_RUNS_MIN, HEARTBEAT_MAX_CONCURRENT_RUNS_MAX, DEFERRED_WAKE_CONTEXT_KEY, DETACHED_PROCESS_ERROR_CODE, ORPHANED_PROCESS_TERMINATION_GRACE_MS, ORPHANED_PROCESS_KILL_WAIT_MS, ORPHANED_PROCESS_POLL_INTERVAL_MS, startLocksByAgent, MAX_RECOVERY_CHAIN_DEPTH, ISSUE_PASSIVE_FOLLOWUP_REASON, ISSUE_PASSIVE_FOLLOWUP_WAKE_SOURCE, ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON, ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS, ISSUE_REVIEW_CLOSEOUT_REASON, ISSUE_REVIEW_CLOSEOUT_FAILURE_REASON, ISSUE_REVIEW_CLOSEOUT_MAX_ATTEMPTS, ISSUE_PASSIVE_FOLLOWUP_COOLDOWN_MS_BY_ATTEMPT, ISSUE_PASSIVE_FOLLOWUP_TIMER_CONTINUITY_MAX_WINDOW_MS, SESSIONED_LOCAL_ADAPTERS, heartbeatRunListColumns, appendExcerpt, appendTranscriptEntriesFromChunk, normalizeMaxConcurrentRuns, withAgentStartLock, readNonEmptyString, resolveHeartbeatObservabilitySurface, buildHeartbeatObservationName, compactTraceText, buildIssueRunTraceName, buildHeartbeatRuntimeTraceMetadata, buildHeartbeatAdapterInvokePayload, buildRecentDateKeys, buildDateKeysBetween, fallbackSkillLabel, normalizeLoadedSkill, normalizeLoadedSkillForPayload, emptySkillEvidenceCounts, incrementSkillEvidenceCount, strongestSkillEvidence, resolveSkillEvidence, readSkillEvidenceFromPayload, extractSkillSlugFromPath, collectSkillPathsFromText, collectStringValues, normalizeSkillUseFromPath, dedupeSkillUses, collectSkillUsesFromText, readToolCommandInput, isCommandTranscriptTool, isReadTranscriptTool, inferUsedSkillsFromTranscript, normalizeSkillCandidate, addSkillCandidate, readSkillReferenceSlug, collectSkillReferences, inferUsedSkillsFromPrompt, normalizeLedgerBillingType, resolveLedgerBiller, normalizeBilledCostCents, resolveLedgerScopeForRun } = heartbeatCore;
const { buildExplicitResumeSessionOverride, normalizeUsageTotals, readRawUsageTotals, deriveNormalizedUsageDelta, formatCount, parseSessionCompactionPolicy, resolveRuntimeSessionParamsForWorkspace, parseIssueAssigneeAgentRuntimeOverrides, deriveTaskKey, shouldResetTaskSessionForWake, formatRuntimeWorkspaceWarningLog, describeSessionResetReason, deriveCommentId, enrichWakeContextSnapshot, mergeCoalescedContextSnapshot, issueCommentAuthorKind, issueCommentAuthorLabel, buildDeferredWakePayload, readDeferredWakeContext, readDeferredWakePayload, deriveDeferredWakeTaskKey, hydrateWakeContextSnapshot, firstNonEmptyLine, deriveRecoveryFailureKind, deriveRecoveryFailureSummary, mergeMissingRecoveryContextFields, hydrateRecoveryBaseContextSnapshot, buildRecoveryContextSnapshot, normalizePassiveFollowupContext, normalizeReviewCloseoutContext, passiveFollowupCooldownMs, issueHasReviewer, isAgentEligibleForTimerContinuation, hasCredibleTimerContinuation, buildPassiveFollowupContextSnapshot, runTaskKey, isSameTaskScope, isTrackedLocalChildProcessAdapter, isProcessAlive, waitForProcessExit, terminateOrphanedProcess, truncateDisplayId, normalizeAgentNameKey, defaultSessionCodec, getAgentRuntimeSessionCodec, normalizeSessionParams, resolveNextSessionState } = heartbeatSessions;

type CancellationIntent = { errorCode?: string | null; error?: string | null } | null | undefined;
type CancelRun = (runId: string, reason: string, options: { startNext: false }) => Promise<unknown>;
type LeaseRenewal = false | CancellationIntent;

const DEFAULT_BUDGET_CANCELLATION_REASON = "Cancelled due to budget pause";

export async function cancelRunForPersistedIntent(
  runId: string,
  intent: CancellationIntent,
  activeRunExecutions: Set<string>,
  cancelRunInternal: CancelRun,
  releaseExecutionSlot = true,
) {
  if (intent?.errorCode !== "cancel_requested") return false;

  if (releaseExecutionSlot) activeRunExecutions.delete(runId);
  await cancelRunInternal(
    runId,
    intent.error ?? DEFAULT_BUDGET_CANCELLATION_REASON,
    { startNext: false },
  );
  return true;
}

export async function startExecutionLeaseRenewal(
  runId: string,
  ownerToken: string,
  renewLease: (runId: string, ownerToken: string) => Promise<LeaseRenewal>,
  abortRunExecution: (runId: string) => void,
  activeRunExecutions: Set<string>,
  cancelRunInternal: CancelRun,
) {
  const renewed = await renewLease(runId, ownerToken);
  if (!renewed) {
    abortRunExecution(runId);
    return { cancelled: true, timer: null };
  }
  if (await cancelRunForPersistedIntent(runId, renewed, activeRunExecutions, cancelRunInternal)) {
    return { cancelled: true, timer: null };
  }

  const timer = setInterval(() => {
    void renewLease(runId, ownerToken)
      .then(async (result) => {
        if (!result) abortRunExecution(runId);
        else await cancelRunForPersistedIntent(runId, result, activeRunExecutions, cancelRunInternal, false);
      })
      .catch((error) => {
        logger.warn({ err: error, runId }, "failed to honor persisted run cancellation");
      });
  }, 60_000);
  timer.unref?.();
  return { cancelled: false, timer };
}

export async function queuedLegacyRunCancellationReason(db: any, run: any) {
  if (run.errorCode === "cancel_requested") return run.error ?? DEFAULT_BUDGET_CANCELLATION_REASON;
  const persisted = await db
    .select({ errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.id, run.id),
      eq(heartbeatRuns.executionAuthority, "legacy_ts"),
      eq(heartbeatRuns.status, "queued"),
    ))
    .limit(1)
    .then((rows: Array<{ errorCode: string | null; error: string | null }>) => rows[0] ?? null);
  return persisted?.errorCode === "cancel_requested"
    ? persisted.error ?? DEFAULT_BUDGET_CANCELLATION_REASON
    : null;
}

export async function hasActiveNativeGoalRun(tx: any, agentId: string) {
  const active = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.agentId, agentId),
      eq(heartbeatRuns.executionAuthority, "native_rust"),
      eq(heartbeatRuns.scene, "heartbeat"),
      or(
        inArray(heartbeatRuns.status, ["queued", "running"]),
        eq(heartbeatRuns.terminalEffectsPending, true),
      ),
    ))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return active !== null;
}

export function createHeartbeatMiscHandlers(context: any) {
  const { db, instanceSettings, getCurrentUserRedactionOptions, runLogStore, runContextSvc, issuesSvc, executionWorkspacesSvc, workspaceOperationsSvc, activeRunExecutions, budgetHooks, budgets, getAgent, getRun, getRuntimeState, getTaskSession, getLatestRunForSession, getOldestRunForSession, resolveNormalizedUsageForSession, evaluateSessionCompaction, resolveSessionBeforeForWakeup, resolveExplicitResumeSessionOverride, upsertTaskSession, clearTaskSessions, ensureRuntimeState, buildHeartbeatObservabilityContext, emitHeartbeatObservationEvent, emitHeartbeatLiveEval, setRunStatus, transitionRunToTerminal, setWakeupStatus, updateWakeupRequestRecord, insertWakeupRequestRecord, appendRunEvent, persistRunProcessMetadata, clearDetachedRunWarning, terminateRunProcessAndWait, acknowledgeRunProcessExit, enqueueRecoveryRun, enqueueProcessLossRetry, parseHeartbeatPolicy, markAgentHeartbeatChecked, evaluateTimerPreflight, runHasIssueClosureComment, runHasIssueReviewDecision, issueHasDeferredWake, passiveFollowupAlreadyRecorded, reviewerCloseoutAlreadyRecorded, issueHasRecordedBlockedReviewerDecision, evaluatePassiveIssueClosureForLockedIssue, countRunningRunsForAgent, claimQueuedRun, finalizeAgentStatus, completeTerminalControlEffects, reapOrphanedRuns, resumeQueuedRuns, updateRuntimeState, startNextQueuedRunForAgent, executeRun, releaseIssueExecutionAndPromote, enqueueWakeup } = context;

  function assertLegacyRunAuthority(run: any) {
    if (run?.executionAuthority === "native_rust") {
      throw conflict("Native Rust runs are controlled by the Rust runtime");
    }
  }

  async function cancelQueuedRunDuringClaim(run: any, reason: string) {
    const cancelled = await transitionRunToTerminal(run.id, "cancelled", {
      finishedAt: new Date(), error: reason, errorCode: "cancelled",
    }, { expectedStatuses: ["queued"], processExitedAt: new Date() });
    if (!cancelled) return null;
    await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: new Date(), error: reason });
    await appendRunEvent(cancelled, {
      eventType: "lifecycle", stream: "system", level: "warn", message: "run cancelled",
    });
    await completeTerminalControlEffects(cancelled, { startNext: false });
    return null;
  }

  async function resumeDeferredWakeupsForAgent(agentId: string) {
    const agent = await getAgent(agentId);
    if (!agent) throw notFound("Agent not found");

    const replayedRequestIds: string[] = [];

    while (true) {
      const deferred = await db
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.orgId, agent.orgId),
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.executionAuthority, "legacy_ts"),
            eq(agentWakeupRequests.status, "deferred_agent_paused"),
            sql`${agentWakeupRequests.runId} is null`,
          ),
        )
        .orderBy(asc(agentWakeupRequests.requestedAt))
        .limit(1)
        .then((rows) => rows[0] ?? null);

      if (!deferred) break;

      const replayPayload = readDeferredWakePayload(deferred.payload);
      const replayContextSnapshot = readDeferredWakeContext(deferred.payload);

      try {
        await enqueueWakeup(agentId, {
          source: (readNonEmptyString(deferred.source) as WakeupOptions["source"]) ?? "on_demand",
          triggerDetail:
            (readNonEmptyString(deferred.triggerDetail) as WakeupOptions["triggerDetail"]) ?? undefined,
          reason: readNonEmptyString(deferred.reason) ?? null,
          payload: replayPayload,
          idempotencyKey: deferred.idempotencyKey,
          requestedByActorType:
            (deferred.requestedByActorType as WakeupOptions["requestedByActorType"]) ?? undefined,
          requestedByActorId: deferred.requestedByActorId,
          contextSnapshot: replayContextSnapshot,
          existingWakeupRequestId: deferred.id,
        });
      } catch (error) {
        const current = await db
          .select({ status: agentWakeupRequests.status })
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.id, deferred.id))
          .then((rows) => rows[0] ?? null);
        if (current?.status === "deferred_agent_paused") {
          await setWakeupStatus(deferred.id, "failed", {
            finishedAt: new Date(),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      replayedRequestIds.push(deferred.id);

      const current = await db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, deferred.id))
        .then((rows) => rows[0] ?? null);

      if (current?.status === "deferred_agent_paused") break;
    }

    return {
      replayed: replayedRequestIds.length,
      wakeupRequestIds: replayedRequestIds,
    };
  }

  async function listProjectScopedRunIds(orgId: string, projectId: string) {
    const runIssueId = sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const effectiveProjectId = sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot} ->> 'projectId', ${issues.projectId}::text)`;

    const rows = await db
      .selectDistinctOn([heartbeatRuns.id], { id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .leftJoin(
        issues,
        and(
          eq(issues.orgId, orgId),
          sql`${issues.id}::text = ${runIssueId}`,
        ),
      )
      .where(
        and(
          eq(heartbeatRuns.orgId, orgId),
          eq(heartbeatRuns.executionAuthority, "legacy_ts"),
          inArray(heartbeatRuns.status, ["queued", "running"]),
          sql`${effectiveProjectId} = ${projectId}`,
        ),
      );

    return rows.map((row) => row.id);
  }

  async function listProjectScopedWakeupIds(orgId: string, projectId: string) {
    const wakeIssueId = sql<string | null>`${agentWakeupRequests.payload} ->> 'issueId'`;
    const effectiveProjectId = sql<string | null>`coalesce(${agentWakeupRequests.payload} ->> 'projectId', ${issues.projectId}::text)`;

    const rows = await db
      .selectDistinctOn([agentWakeupRequests.id], { id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .leftJoin(
        issues,
        and(
          eq(issues.orgId, orgId),
          sql`${issues.id}::text = ${wakeIssueId}`,
        ),
      )
      .where(
        and(
          eq(agentWakeupRequests.orgId, orgId),
          eq(agentWakeupRequests.executionAuthority, "legacy_ts"),
          inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
          sql`${agentWakeupRequests.runId} is null`,
          sql`${effectiveProjectId} = ${projectId}`,
        ),
      );

    return rows.map((row) => row.id);
  }

  async function cancelPendingWakeupsForBudgetScope(scope: BudgetEnforcementScope) {
    const now = new Date();
    let wakeupIds: string[] = [];

    if (scope.scopeType === "organization") {
      wakeupIds = await db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.orgId, scope.orgId),
            eq(agentWakeupRequests.executionAuthority, "legacy_ts"),
            inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
            sql`${agentWakeupRequests.runId} is null`,
          ),
        )
        .then((rows) => rows.map((row) => row.id));
    } else if (scope.scopeType === "agent") {
      wakeupIds = await db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.orgId, scope.orgId),
            eq(agentWakeupRequests.agentId, scope.scopeId),
            eq(agentWakeupRequests.executionAuthority, "legacy_ts"),
            inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
            sql`${agentWakeupRequests.runId} is null`,
          ),
        )
        .then((rows) => rows.map((row) => row.id));
    }

    if (wakeupIds.length === 0) return 0;

    await db
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: "Cancelled due to budget pause",
        updatedAt: now,
      })
      .where(and(
        inArray(agentWakeupRequests.id, wakeupIds),
        eq(agentWakeupRequests.executionAuthority, "legacy_ts"),
      ));

    return wakeupIds.length;
  }

  async function cancelRunInternal(
    runId: string,
    reason = "Cancelled by Rudder",
    opts?: { startNext?: boolean },
  ) {
    const run = await getRun(runId);
    if (!run) throw notFound("Heartbeat run not found");
    assertLegacyRunAuthority(run);
    if (run.status !== "running" && run.status !== "queued") return run;

    const cancelled = await transitionRunToTerminal(run.id, "cancelled", {
      finishedAt: new Date(),
      error: reason,
      errorCode: "cancelled",
    }, {
      expectedStatuses: [run.status],
      processExitedAt: run.status === "queued" ? new Date() : null,
    });
    if (!cancelled) return await getRun(run.id);
    if (cancelled.invocationSource === "chat") interruptOwnedChatRun(cancelled.id);

    await setWakeupStatus(run.wakeupRequestId, "cancelled", {
      finishedAt: new Date(),
      error: reason,
    });

    if (cancelled) {
      await appendRunEvent(cancelled, {
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: "run cancelled",
      });
      const agent = await getAgent(run.agentId);
      const exited = run.status === "queued"
        || await terminateRunProcessAndWait(cancelled, agent?.agentRuntimeType ?? "");
      if (exited && !activeRunExecutions.has(cancelled.id)) {
        await acknowledgeRunProcessExit(cancelled.id);
        await completeTerminalControlEffects(cancelled, { startNext: opts?.startNext });
      }
    }

    return cancelled;
  }

  async function cancelIssueRunsInternal(
    issueId: string,
    opts?: {
      linkedRunIds?: string[];
      reason?: string;
    },
  ) {
    const reason = opts?.reason ?? "Cancelled because the linked Issue was cancelled";
    const linkedRunIds = [...new Set((opts?.linkedRunIds ?? []).filter(Boolean))];
    const issue = await db
      .select({ executionCancellationAt: issues.executionCancellationAt })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows: Array<{ executionCancellationAt: Date | null }>) => rows[0] ?? null);
    if (issue?.executionCancellationAt) {
      const now = new Date();
      await db
        .update(agentWakeupRequests)
        .set({
          status: "cancelled",
          finishedAt: now,
          error: reason,
          updatedAt: now,
        })
        .where(and(
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
          inArray(agentWakeupRequests.status, [
            "queued",
            "claimed",
            "deferred_issue_execution",
            "deferred_agent_paused",
            "deferred_goal_focus",
            "deferred_goal_blocked",
          ]),
          eq(agentWakeupRequests.executionAuthority, "legacy_ts"),
          sql`${agentWakeupRequests.requestedAt} <= (
            select ${issues.executionCancellationAt}
            from ${issues}
            where ${issues.id} = ${issueId}
          )`,
        ));
    }
    const runs = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.executionAuthority, "legacy_ts"),
        inArray(heartbeatRuns.status, ["queued", "running"]),
        or(
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          ...(linkedRunIds.length > 0 ? [inArray(heartbeatRuns.id, linkedRunIds)] : []),
        ),
        ...(issue?.executionCancellationAt
          ? [sql`${heartbeatRuns.createdAt} <= (
              select ${issues.executionCancellationAt}
              from ${issues}
              where ${issues.id} = ${issueId}
            )`]
          : []),
      ))
      .orderBy(asc(heartbeatRuns.createdAt));

    let cancelledCount = 0;
    for (const run of runs) {
      const cancelled = await cancelRunInternal(run.id, reason, { startNext: false });
      if (cancelled?.status === "cancelled") cancelledCount += 1;
    }
    if (cancelledCount > 0) await resumeQueuedRuns();
    return cancelledCount;
  }

  async function cancelActiveForAgentInternal(agentId: string, reason = "Cancelled due to agent pause") {
    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.executionAuthority, "legacy_ts"),
        inArray(heartbeatRuns.status, ["queued", "running"]),
      ));

    for (const run of runs) {
      const cancelled = await transitionRunToTerminal(run.id, "cancelled", {
        finishedAt: new Date(),
        error: reason,
        errorCode: "cancelled",
      }, {
        expectedStatuses: [run.status],
        processExitedAt: run.status === "queued" ? new Date() : null,
      });
      if (!cancelled) continue;

      await setWakeupStatus(run.wakeupRequestId, "cancelled", {
        finishedAt: new Date(),
        error: reason,
      });

      const agent = await getAgent(run.agentId);
      const exited = run.status === "queued"
        || await terminateRunProcessAndWait(cancelled, agent?.agentRuntimeType ?? "");
      if (exited && !activeRunExecutions.has(cancelled.id)) {
        await acknowledgeRunProcessExit(cancelled.id);
        await completeTerminalControlEffects(cancelled);
      }
    }

    return runs.length;
  }

  async function cancelBudgetScopeWork(scope: BudgetEnforcementScope) {
    if (scope.scopeType === "agent") {
      await cancelActiveForAgentInternal(scope.scopeId, "Cancelled due to budget pause");
      await cancelPendingWakeupsForBudgetScope(scope);
      return;
    }

    const runIds = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.orgId, scope.orgId),
          eq(heartbeatRuns.executionAuthority, "legacy_ts"),
          inArray(heartbeatRuns.status, ["queued", "running"]),
        ),
      )
      .then((rows) => rows.map((row) => row.id));

    for (const runId of runIds) {
      await cancelRunInternal(runId, "Cancelled due to budget pause");
    }

    await cancelPendingWakeupsForBudgetScope(scope);
  }

  async function retryRunInternal(
    runId: string,
    opts?: {
      requestedByActorType?: WakeupOptions["requestedByActorType"];
      requestedByActorId?: string | null;
      now?: Date;
    },
  ) {
    const run = await getRun(runId);
    if (!run) throw notFound("Heartbeat run not found");
    assertLegacyRunAuthority(run);
    if (run.status !== "failed" && run.status !== "timed_out" && run.status !== "cancelled") {
      throw conflict("Only failed, timed out, or cancelled runs can be retried", {
        status: run.status,
      });
    }
    if (run.terminalEffectsPending) {
      throw conflict("Run terminal effects must complete before it can be retried", {
        status: run.status,
        terminalEffectsPending: true,
      });
    }

    const agent = await getAgent(run.agentId);
    if (!agent) throw notFound("Agent not found");
    if (
      agent.status === "paused" ||
      agent.status === "terminated" ||
      agent.status === "pending_approval"
    ) {
      throw conflict("Agent is not invokable in its current state", { status: agent.status });
    }

    const policy = parseHeartbeatPolicy(agent);
    if (!policy.wakeOnDemand) {
      throw conflict("Agent is not configured for on-demand wakeups");
    }

    const context = parseObject(run.contextSnapshot);
    const issueId = readNonEmptyString(context.issueId);
    let projectId = readNonEmptyString(context.projectId);
    if (!projectId && issueId) {
      projectId = await db
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.orgId, agent.orgId)))
        .then((rows) => rows[0]?.projectId ?? null);
    }

    const budgetBlock = await budgets.getInvocationBlock(agent.orgId, agent.id, {
      issueId,
      projectId,
    });
    if (budgetBlock) {
      throw conflict(budgetBlock.reason, {
        scopeType: budgetBlock.scopeType,
        scopeId: budgetBlock.scopeId,
      });
    }

    const recoveryRun = await enqueueRecoveryRun(run, agent, {
      recoveryTrigger: "manual",
      source: run.invocationSource === "delegation" ? "delegation" : "on_demand",
      triggerDetail: "manual",
      wakeReason: "retry_failed_run",
      requestedByActorType: opts?.requestedByActorType ?? "user",
      requestedByActorId: opts?.requestedByActorId ?? null,
      now: opts?.now ?? new Date(),
    });
    if (!recoveryRun) {
      throw conflict("Cannot retry a run fenced by its linked Issue cancellation", {
        issueId,
      });
    }
    return recoveryRun;
  }

  async function buildSkillAnalytics(
    scope: { orgId: string; agentId?: string },
    opts?: {
      windowDays?: number;
      now?: Date;
      startDate?: string;
      endDate?: string;
      from?: string;
      to?: string;
      timezoneOffsetMinutes?: number;
    },
  ): Promise<AgentSkillAnalytics> {
    const now = opts?.now ?? new Date();
    const customDateKeys = opts?.startDate && opts?.endDate
      ? buildDateKeysBetween(opts.startDate, opts.endDate).slice(0, 120)
      : [];
    const windowDays = customDateKeys.length > 0
      ? customDateKeys.length
      : Math.max(1, Math.min(opts?.windowDays ?? 30, 90));
    const dateKeys = customDateKeys.length > 0
      ? customDateKeys
      : buildRecentDateKeys(windowDays, now);
    const startDate = dateKeys[0]!;
    const endDate = dateKeys.at(-1)!;
    const exactWindowStart = opts?.from ? new Date(opts.from) : null;
    const exactWindowEnd = opts?.to ? new Date(opts.to) : null;
    const hasExactWindow = exactWindowStart != null
      && exactWindowEnd != null
      && Number.isFinite(exactWindowStart.getTime())
      && Number.isFinite(exactWindowEnd.getTime())
      && exactWindowStart <= exactWindowEnd;
    const windowStart = hasExactWindow ? exactWindowStart : new Date(`${startDate}T00:00:00.000Z`);
    const windowEnd = hasExactWindow ? exactWindowEnd : new Date(`${endDate}T23:59:59.999Z`);
    const dateKeyForTimestamp = (value: string | Date) => {
      const timestamp = new Date(value).getTime();
      const timezoneOffsetMs = (opts?.timezoneOffsetMinutes ?? 0) * 60_000;
      return new Date(timestamp - timezoneOffsetMs).toISOString().slice(0, 10);
    };

    const rows = await db
      .select({
        runId: heartbeatRunEvents.runId,
        createdAt: heartbeatRunEvents.createdAt,
        eventType: heartbeatRunEvents.eventType,
        payload: heartbeatRunEvents.payload,
      })
      .from(heartbeatRunEvents)
      .where(
        and(
          eq(heartbeatRunEvents.orgId, scope.orgId),
          ...(scope.agentId ? [eq(heartbeatRunEvents.agentId, scope.agentId)] : []),
          inArray(heartbeatRunEvents.eventType, ["adapter.invoke", "adapter.skill_usage"]),
          gte(heartbeatRunEvents.createdAt, windowStart),
          lte(heartbeatRunEvents.createdAt, windowEnd),
        ),
      )
      .orderBy(asc(heartbeatRunEvents.createdAt), asc(heartbeatRunEvents.id));

    const days = new Map<string, {
      totalCount: number;
      runCount: number;
      evidenceCounts: AgentSkillTelemetryEvidenceCounts;
      skills: Map<string, {
        key: string;
        label: string;
        count: number;
        evidence: AgentSkillTelemetryEvidence;
        evidenceCounts: AgentSkillTelemetryEvidenceCounts;
      }>;
    }>();
    for (const date of dateKeys) {
      days.set(date, { totalCount: 0, runCount: 0, evidenceCounts: emptySkillEvidenceCounts(), skills: new Map() });
    }

    const overallSkills = new Map<string, {
      key: string;
      label: string;
      count: number;
      evidence: AgentSkillTelemetryEvidence;
      evidenceCounts: AgentSkillTelemetryEvidenceCounts;
    }>();
    const runEvidence = new Map<string, {
      date: string;
      skills: Map<string, { key: string; label: string; evidence: AgentSkillTelemetryEvidence }>;
    }>();
    let totalCount = 0;
    let totalRunsWithSkills = 0;
    const evidenceCounts = emptySkillEvidenceCounts();

    function addRunSkillEvidence(
      runId: string,
      date: string,
      evidence: { evidence: AgentSkillTelemetryEvidence; skills: Array<{ key: string; label: string }> },
    ) {
      if (!days.has(date)) return;
      if (evidence.evidence !== "used") return;
      if (evidence.skills.length === 0) return;

      const runBucket = runEvidence.get(runId) ?? { date, skills: new Map() };
      for (const entry of evidence.skills) {
        const normalized = normalizeLoadedSkill(entry);
        if (!normalized) continue;
        const existing = runBucket.skills.get(normalized.key);
        if (existing) {
          existing.evidence = strongestSkillEvidence(existing.evidence, evidence.evidence);
          if (existing.label === fallbackSkillLabel(existing.key) && normalized.label !== fallbackSkillLabel(normalized.key)) {
            existing.label = normalized.label;
          }
        } else {
          runBucket.skills.set(normalized.key, {
            key: normalized.key,
            label: normalized.label,
            evidence: evidence.evidence,
          });
        }
      }
      if (runBucket.skills.size > 0) runEvidence.set(runId, runBucket);
    }

    async function inferUsedSkillsFromStoredRunLog(row: {
      id: string;
      agentRuntimeType: string;
      contextSnapshot: Record<string, unknown> | null;
      logStore: string | null;
      logRef: string | null;
      logBytes: number | null;
    }) {
      if (row.logStore !== "local_file" || !row.logRef) return [];
      const historicalRuntimeType = readNonEmptyString(parseObject(row.contextSnapshot).agentRuntimeType)
        ?? row.agentRuntimeType;
      const adapter = (() => {
        try {
          return getServerAdapter(historicalRuntimeType);
        } catch {
          return null;
        }
      })();
      const parser = historicalRuntimeType === "gemini_local"
        ? parseRemovedGeminiLocalHistoryLine
        : adapter?.parseStdoutLine ?? null;
      if (!parser) return [];

      const limitBytes = Math.min(Math.max(row.logBytes ?? 0, 256_000), 2_000_000);
      const read = await runLogStore
        .read({ store: "local_file", logRef: row.logRef }, { limitBytes })
        .catch(() => null);
      if (!read?.content) return [];

      const transcript: TranscriptEntry[] = [];
      let stdoutBuffer = "";
      let stderrBuffer = "";
      for (const line of read.content.split("\n")) {
        if (!line.trim()) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const parsed = parseObject(raw);
        const stream = parsed.stream === "stderr" ? "stderr" : parsed.stream === "stdout" ? "stdout" : null;
        const chunk = typeof parsed.chunk === "string" ? parsed.chunk : "";
        if (!stream || !chunk) continue;
        if (stream === "stdout") {
          stdoutBuffer = appendTranscriptEntriesFromChunk({
            buffer: stdoutBuffer,
            chunk,
            transcript,
            parser,
            kind: "stdout",
          });
        } else {
          stderrBuffer = appendTranscriptEntriesFromChunk({
            buffer: stderrBuffer,
            chunk,
            transcript,
            kind: "stderr",
          });
        }
      }
      appendTranscriptEntriesFromChunk({
        buffer: stdoutBuffer,
        chunk: "",
        transcript,
        parser,
        kind: "stdout",
        finalize: true,
      });
      appendTranscriptEntriesFromChunk({
        buffer: stderrBuffer,
        chunk: "",
        transcript,
        kind: "stderr",
        finalize: true,
      });
      return inferUsedSkillsFromTranscript(transcript);
    }

    for (const row of rows) {
      const date = dateKeyForTimestamp(row.createdAt);
      const payload = parseObject(row.payload);
      addRunSkillEvidence(row.runId, date, readSkillEvidenceFromPayload(payload));
    }

    const runRows = await db
      .select({
        id: heartbeatRuns.id,
        agentRuntimeType: agents.agentRuntimeType,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        createdAt: heartbeatRuns.createdAt,
        logStore: heartbeatRuns.logStore,
        logRef: heartbeatRuns.logRef,
        logBytes: heartbeatRuns.logBytes,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .where(
        and(
          eq(heartbeatRuns.orgId, scope.orgId),
          ...(scope.agentId ? [eq(heartbeatRuns.agentId, scope.agentId)] : []),
          gte(heartbeatRuns.createdAt, windowStart),
          lte(heartbeatRuns.createdAt, windowEnd),
        ),
      );

    for (const row of runRows) {
      const usedSkills = await inferUsedSkillsFromStoredRunLog(row);
      if (usedSkills.length === 0) continue;
      addRunSkillEvidence(row.id, dateKeyForTimestamp(row.createdAt), {
        evidence: "used",
        skills: usedSkills,
      });
    }

    for (const runBucket of runEvidence.values()) {
      const bucket = days.get(runBucket.date);
      if (!bucket || runBucket.skills.size === 0) continue;

      bucket.runCount += 1;
      totalRunsWithSkills += 1;
      for (const { key, label, evidence } of runBucket.skills.values()) {
        bucket.totalCount += 1;
        totalCount += 1;
        incrementSkillEvidenceCount(bucket.evidenceCounts, evidence);
        incrementSkillEvidenceCount(evidenceCounts, evidence);

        const existingDaySkill = bucket.skills.get(key);
        if (existingDaySkill) {
          existingDaySkill.count += 1;
          existingDaySkill.evidence = strongestSkillEvidence(existingDaySkill.evidence, evidence);
          incrementSkillEvidenceCount(existingDaySkill.evidenceCounts, evidence);
        } else {
          const skillEvidenceCounts = emptySkillEvidenceCounts();
          incrementSkillEvidenceCount(skillEvidenceCounts, evidence);
          bucket.skills.set(key, { key, label, count: 1, evidence, evidenceCounts: skillEvidenceCounts });
        }

        const existingOverallSkill = overallSkills.get(key);
        if (existingOverallSkill) {
          existingOverallSkill.count += 1;
          existingOverallSkill.evidence = strongestSkillEvidence(existingOverallSkill.evidence, evidence);
          incrementSkillEvidenceCount(existingOverallSkill.evidenceCounts, evidence);
        } else {
          const skillEvidenceCounts = emptySkillEvidenceCounts();
          incrementSkillEvidenceCount(skillEvidenceCounts, evidence);
          overallSkills.set(key, { key, label, count: 1, evidence, evidenceCounts: skillEvidenceCounts });
        }
      }
    }

    return {
      agentId: scope.agentId ?? "__all__",
      orgId: scope.orgId,
      windowDays,
      startDate,
      endDate,
      totalCount,
      totalRunsWithSkills,
      evidenceCounts,
      skills: Array.from(overallSkills.values()).sort((left, right) => (
        right.count - left.count
        || left.label.localeCompare(right.label)
        || left.key.localeCompare(right.key)
      )),
      days: dateKeys.map((date) => {
        const bucket = days.get(date)!;
        return {
          date,
          totalCount: bucket.totalCount,
          runCount: bucket.runCount,
          evidenceCounts: bucket.evidenceCounts,
          skills: Array.from(bucket.skills.values()).sort((left, right) => (
            right.count - left.count
            || left.label.localeCompare(right.label)
            || left.key.localeCompare(right.key)
          )),
        };
      }),
    };
  }

  return { resumeDeferredWakeupsForAgent, listProjectScopedRunIds, listProjectScopedWakeupIds, cancelPendingWakeupsForBudgetScope, cancelRunInternal, cancelIssueRunsInternal, cancelActiveForAgentInternal, cancelBudgetScopeWork, retryRunInternal, buildSkillAnalytics, cancelQueuedRunDuringClaim };
}
