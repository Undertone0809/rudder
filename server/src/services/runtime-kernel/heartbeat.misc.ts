// @ts-nocheck
import { parseRemovedGeminiLocalHistoryLine } from "@rudderhq/agent-runtime-utils/gemini-cli-history";
import {
  agents,
  agentWakeupRequests,
  heartbeatRunEvents,
  heartbeatRuns,
  issues
} from "@rudderhq/db";
import type { AgentSkillAnalytics, AgentSkillAnalyticsSkillTotal } from "@rudderhq/shared";
import { and, asc, eq, gte, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { getServerAdapter } from "../../agent-runtimes/index.js";
import { parseObject } from "../../agent-runtimes/utils.js";
import { conflict, notFound } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { type BudgetEnforcementScope } from "../budgets.js";

export { prioritizeProjectWorkspaceCandidatesForRun, type ResolvedWorkspaceForRun } from "../agent-run-context.js";

import type { SkillLabel } from "./heartbeat.core.js";
import * as heartbeatCore from "./heartbeat.core.js";
import * as heartbeatSessions from "./heartbeat.sessions.js";
const {
  createRunTranscript, mergeSkillLabels, readNonEmptyString, buildRecentDateKeys, buildDateKeysBetween,
  normalizeLoadedSkill, emptySkillEvidenceCounts, readSkillEvidenceFromPayload,
  inferUsedSkillsFromTranscript,
} = heartbeatCore;
const { readDeferredWakeContext, readDeferredWakePayload } = heartbeatSessions;

export type SkillAnalyticsOptions = {
  windowDays?: number;
  now?: Date;
  startDate?: string;
  endDate?: string;
  from?: string;
  to?: string;
  timezoneOffsetMinutes?: number;
};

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
      isNotNull(heartbeatRuns.goalId),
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
  const {
    db, runLogStore, activeRunExecutions, budgets, getAgent, getRun, transitionRunToTerminal,
    setWakeupStatus, appendRunEvent, terminateRunProcessAndWait, acknowledgeRunProcessExit,
    enqueueRecoveryRun, parseHeartbeatPolicy, completeTerminalControlEffects, resumeQueuedRuns,
    enqueueWakeup,
  } = context;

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

      const stillPaused = () => db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, deferred.id))
        .then((rows) => rows[0]?.status === "deferred_agent_paused");
      const replayPayload = readDeferredWakePayload(deferred.payload);
      const replayContextSnapshot = readDeferredWakeContext(deferred.payload);

      try {
        await enqueueWakeup(agentId, heartbeatSessions.deferredWakeOptions(deferred, replayPayload, replayContextSnapshot));
      } catch (error) {
        if (await stillPaused()) {
          await setWakeupStatus(deferred.id, "failed", {
            finishedAt: new Date(),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      replayedRequestIds.push(deferred.id);

      if (await stillPaused()) break;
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
    if (scope.scopeType !== "organization" && scope.scopeType !== "agent") return 0;
    const wakeupIds = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.orgId, scope.orgId),
        scope.scopeType === "agent" ? eq(agentWakeupRequests.agentId, scope.scopeId) : undefined,
        eq(agentWakeupRequests.executionAuthority, "legacy_ts"),
        inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
        sql`${agentWakeupRequests.runId} is null`,
      ))
      .then((rows) => rows.map((row) => row.id));
    if (wakeupIds.length === 0) return 0;

    await db
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: DEFAULT_BUDGET_CANCELLATION_REASON,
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
    return cancelActiveRun(run, reason, { scope: "run", startNext: opts?.startNext });
  }

  async function cancelActiveRun(
    run: typeof heartbeatRuns.$inferSelect,
    reason: string,
    request: { scope: "run"; startNext?: boolean } | { scope: "agent" },
  ) {
    const cancelled = await transitionRunToTerminal(run.id, "cancelled", {
      finishedAt: new Date(),
      error: reason,
      errorCode: "cancelled",
    }, {
      expectedStatuses: [run.status],
      processExitedAt: run.status === "queued" ? new Date() : null,
    });
    if (!cancelled) return request.scope === "run" ? await getRun(run.id) : null;

    await setWakeupStatus(run.wakeupRequestId, "cancelled", {
      finishedAt: new Date(),
      error: reason,
    });

    if (request.scope === "run") {
      await appendRunEvent(cancelled, {
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: "run cancelled",
      });
    }
    const agent = await getAgent(run.agentId);
    const exited = run.status === "queued"
      || await terminateRunProcessAndWait(cancelled, agent?.agentRuntimeType ?? "");
    if (exited && !activeRunExecutions.has(cancelled.id)) {
      await acknowledgeRunProcessExit(cancelled.id);
      if (request.scope === "run") await completeTerminalControlEffects(cancelled, { startNext: request.startNext });
      else await completeTerminalControlEffects(cancelled);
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
      await cancelActiveRun(run, reason, { scope: "agent" });
    }
    return runs.length;
  }

  async function cancelBudgetScopeWork(scope: BudgetEnforcementScope) {
    if (scope.scopeType === "agent") {
      await cancelActiveForAgentInternal(scope.scopeId, DEFAULT_BUDGET_CANCELLATION_REASON);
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
      await cancelRunInternal(runId, DEFAULT_BUDGET_CANCELLATION_REASON);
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
    opts?: SkillAnalyticsOptions,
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

    const newBucket = () => ({
      totalCount: 0,
      runCount: 0,
      evidenceCounts: emptySkillEvidenceCounts(),
      skills: new Map<string, AgentSkillAnalyticsSkillTotal>(),
    });
    const days = new Map(dateKeys.map((date) => [date, newBucket()]));
    const overall = newBucket();
    const runEvidence = new Map<string, { date: string; skills: Map<string, SkillLabel> }>();

    // Count each used skill once per run, on its first day of evidence.
    // Requested and merely available skills are excluded from both totals.
    function addRunSkills(runId: string, date: string, skills: SkillLabel[]) {
      if (!days.has(date) || !skills.length) return;
      const run = runEvidence.get(runId) ?? { date, skills: new Map<string, SkillLabel>() };
      const labels = skills.map(normalizeLoadedSkill).filter((skill) => skill !== null);
      mergeSkillLabels(run.skills, labels);
      if (run.skills.size > 0) runEvidence.set(runId, run);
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

      const transcript = createRunTranscript(parser);
      for (const line of read.content.split("\n")) {
        if (!line.trim()) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const parsed = parseObject(raw);
        if ((parsed.stream === "stdout" || parsed.stream === "stderr")
          && typeof parsed.chunk === "string" && parsed.chunk) {
          transcript.append(parsed.stream, parsed.chunk);
        }
      }
      return inferUsedSkillsFromTranscript(transcript.flush());
    }

    for (const row of rows) {
      const date = dateKeyForTimestamp(row.createdAt);
      const { evidence, skills } = readSkillEvidenceFromPayload(parseObject(row.payload));
      if (evidence === "used") addRunSkills(row.runId, date, skills);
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
      addRunSkills(row.id, dateKeyForTimestamp(row.createdAt), usedSkills);
    }

    for (const { date, skills } of runEvidence.values()) {
      for (const bucket of [days.get(date)!, overall]) {
        bucket.runCount += 1;
        bucket.totalCount += skills.size;
        bucket.evidenceCounts.used += skills.size;
        for (const { key, label } of skills.values()) {
          const current = bucket.skills.get(key);
          if (current) {
            current.count += 1;
            current.evidenceCounts.used += 1;
          } else {
            bucket.skills.set(key, {
              key,
              label,
              count: 1,
              evidence: "used",
              evidenceCounts: { ...emptySkillEvidenceCounts(), used: 1 },
            });
          }
        }
      }
    }

    const ranked = (bucket: ReturnType<typeof newBucket>) =>
      Array.from(bucket.skills.values()).sort((left, right) =>
        right.count - left.count
        || left.label.localeCompare(right.label)
        || left.key.localeCompare(right.key)
      );
    return {
      agentId: scope.agentId ?? "__all__",
      orgId: scope.orgId,
      windowDays,
      startDate,
      endDate,
      totalCount: overall.totalCount,
      totalRunsWithSkills: overall.runCount,
      evidenceCounts: overall.evidenceCounts,
      skills: ranked(overall),
      days: dateKeys.map((date) => {
        const bucket = days.get(date)!;
        return { date, ...bucket, skills: ranked(bucket) };
      }),
    };
  }

  return { resumeDeferredWakeupsForAgent, listProjectScopedRunIds, listProjectScopedWakeupIds, cancelPendingWakeupsForBudgetScope, cancelRunInternal, cancelIssueRunsInternal, cancelActiveForAgentInternal, cancelBudgetScopeWork, retryRunInternal, buildSkillAnalytics, cancelQueuedRunDuringClaim };
}
