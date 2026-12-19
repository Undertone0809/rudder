import {
  resolveSessionCompactionPolicy,
  type SessionCompactionPolicy
} from "@rudderhq/agent-runtime-utils";
import type { agentWakeupRequests, Db } from "@rudderhq/db";
import {
  agents,
  authUsers,
  heartbeatRuns,
  issueComments,
  issues
} from "@rudderhq/db";
import type {
  HeartbeatRecoveryTrigger,
  HeartbeatRunRecoveryContext
} from "@rudderhq/shared";
import { shortRefFor } from "@rudderhq/shared";
import { and, eq, inArray } from "drizzle-orm";
import path from "node:path";
import type {
  AgentRuntimeExecutionResult,
  AgentRuntimeSessionCodec,
  UsageSummary
} from "../../agent-runtimes/index.js";
import { getServerAdapter } from "../../agent-runtimes/index.js";
import { asNumber, parseObject } from "../../agent-runtimes/utils.js";
import {
  resolveDefaultAgentWorkspaceDir,
} from "../../home-paths.js";
import {
  type ResolvedWorkspaceForRun
} from "../agent-run-context.js";

export { prioritizeProjectWorkspaceCandidatesForRun, type ResolvedWorkspaceForRun } from "../agent-run-context.js";

import type { ParsedIssueAssigneeAgentRuntimeOverrides, UsageTotals, WakeupOptions } from "./heartbeat.core.js";
import * as heartbeatCore from "./heartbeat.core.js";
const {
  DEFERRED_WAKE_CONTEXT_KEY, ORPHANED_PROCESS_TERMINATION_GRACE_MS, ORPHANED_PROCESS_KILL_WAIT_MS,
  ORPHANED_PROCESS_POLL_INTERVAL_MS, MAX_RECOVERY_CHAIN_DEPTH, ISSUE_PASSIVE_FOLLOWUP_REASON,
  ISSUE_PASSIVE_FOLLOWUP_WAKE_SOURCE, ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON,
  ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS, ISSUE_REVIEW_CLOSEOUT_FAILURE_REASON,
  ISSUE_REVIEW_CLOSEOUT_MAX_ATTEMPTS, ISSUE_PASSIVE_FOLLOWUP_COOLDOWN_MS_BY_ATTEMPT,
  ISSUE_PASSIVE_FOLLOWUP_TIMER_CONTINUITY_MAX_WINDOW_MS, SESSIONED_LOCAL_ADAPTERS, readNonEmptyString,
} = heartbeatCore;
export type ResumeSessionRow = {
  sessionParamsJson: Record<string, unknown> | null;
  sessionDisplayId: string | null;
  lastRunId: string | null;
};

export type SessionReuseScope = "explicit" | "task" | "none";
export type SessionReuseSuppression =
  | { kind: "force_fresh" }
  | { kind: "source_session_cleared"; sourceRunId: string };

export function readSessionReuseSuppression(
  contextSnapshot: Record<string, unknown> | null | undefined,
): SessionReuseSuppression | null {
  const persisted = parseObject(contextSnapshot?.sessionReuseSuppression);
  if (persisted.kind === "source_session_cleared") {
    const sourceRunId = readNonEmptyString(persisted.sourceRunId) ??
      readNonEmptyString(contextSnapshot?.resumeFromRunId);
    if (sourceRunId) return { kind: "source_session_cleared", sourceRunId };
  }
  if (persisted.kind === "force_fresh") return { kind: "force_fresh" };

  if (contextSnapshot?.sessionResumeSuppressed === true) {
    const sourceRunId = readNonEmptyString(contextSnapshot.resumeFromRunId);
    if (sourceRunId) return { kind: "source_session_cleared", sourceRunId };
  }
  if (contextSnapshot?.forceFreshSession === true) return { kind: "force_fresh" };
  return null;
}

export function writeSessionReuseSuppression(
  contextSnapshot: Record<string, unknown>,
  suppression: SessionReuseSuppression | null,
) {
  delete contextSnapshot.forceFreshSession;
  delete contextSnapshot.sessionResumeSuppressed;
  if (suppression) contextSnapshot.sessionReuseSuppression = suppression;
  else delete contextSnapshot.sessionReuseSuppression;
  return contextSnapshot;
}

export function selectRunSessionLineage(input: {
  forceFresh: boolean;
  explicitSessionParams: Record<string, unknown> | null;
  explicitSessionDisplayId: string | null;
  taskSessionParams: Record<string, unknown> | null;
  taskSessionDisplayId: string | null;
}) {
  const { explicitSessionParams, explicitSessionDisplayId, taskSessionParams, taskSessionDisplayId } = input;
  if (!input.forceFresh && (explicitSessionParams || explicitSessionDisplayId)) {
    return {
      reuseScope: "explicit" as const,
      sessionParams: explicitSessionParams ?? { sessionId: explicitSessionDisplayId },
      sessionDisplayId: explicitSessionDisplayId,
    };
  }
  if (!input.forceFresh && (taskSessionParams || taskSessionDisplayId)) {
    return {
      reuseScope: "task" as const,
      sessionParams: taskSessionParams ?? { sessionId: taskSessionDisplayId },
      sessionDisplayId: taskSessionDisplayId,
    };
  }
  return { reuseScope: "none" as const, sessionParams: null, sessionDisplayId: null };
}

export function sessionDisplayId(
  codec: AgentRuntimeSessionCodec,
  params: Record<string, unknown> | null,
  persisted: string | null | undefined,
) {
  return truncateDisplayId(persisted ?? codec.getDisplayId?.(params) ?? readNonEmptyString(params?.sessionId));
}

export function decodeSession(codec: AgentRuntimeSessionCodec, raw: unknown, persisted?: string | null) {
  const params = normalizeSessionParams(codec.deserialize(raw ?? null));
  return { params, displayId: sessionDisplayId(codec, params, persisted) };
}

export function buildExplicitResumeSessionOverride(input: {
  resumeFromRunId: string;
  resumeRunSessionIdBefore: string | null;
  resumeRunSessionIdAfter: string | null;
  resumeRunSessionParamsBefore?: Record<string, unknown> | null;
  resumeRunSessionParamsAfter?: Record<string, unknown> | null;
  resumeRunSessionCleared?: boolean;
  resumeRunSessionSuppression?: SessionReuseSuppression | null;
  resumeContextSessionParams?: Record<string, unknown> | null;
  resumeContextSessionDisplayId?: string | null;
  taskSession: ResumeSessionRow | null;
  sessionCodec: AgentRuntimeSessionCodec;
}) {
  const suppression = input.resumeRunSessionCleared
    ? { kind: "source_session_cleared" as const, sourceRunId: input.resumeFromRunId }
    : input.resumeRunSessionSuppression;
  if (suppression) {
    return {
      sessionDisplayId: null,
      sessionParams: null,
      sessionCleared: suppression.kind === "source_session_cleared",
      sessionReuseSuppression: suppression,
    };
  }
  const deserialize = (raw: unknown) => normalizeSessionParams(input.sessionCodec.deserialize(raw ?? null));
  const afterSessionParams = deserialize(input.resumeRunSessionParamsAfter);
  const beforeSessionParams = deserialize(input.resumeRunSessionParamsBefore);
  const contextSessionParams = deserialize(input.resumeContextSessionParams);
  const sourceRunSessionParams = afterSessionParams ?? beforeSessionParams ?? contextSessionParams;
  const persistedDisplayId = afterSessionParams
    ? input.resumeRunSessionIdAfter
    : beforeSessionParams
      ? input.resumeRunSessionIdBefore
      : contextSessionParams
        ? input.resumeContextSessionDisplayId
        : input.resumeRunSessionIdAfter ?? input.resumeRunSessionIdBefore ?? input.resumeContextSessionDisplayId;
  const desiredDisplayId = sessionDisplayId(input.sessionCodec, sourceRunSessionParams, persistedDisplayId);
  const { params: taskSessionParams, displayId: taskSessionDisplayId } = decodeSession(
    input.sessionCodec,
    input.taskSession?.sessionParamsJson,
    input.taskSession?.sessionDisplayId,
  );
  const canReuseTaskSessionParams =
    input.taskSession != null &&
    (
      input.taskSession.lastRunId === input.resumeFromRunId ||
      (!!desiredDisplayId && taskSessionDisplayId === desiredDisplayId)
    );
  const sessionParams =
    sourceRunSessionParams ??
    (canReuseTaskSessionParams
      ? taskSessionParams
      : desiredDisplayId
        ? { sessionId: desiredDisplayId }
        : null);
  const displayId = desiredDisplayId ?? (canReuseTaskSessionParams ? taskSessionDisplayId : null);
  return displayId || sessionParams ? { sessionDisplayId: displayId, sessionParams } : null;
}

export function normalizeUsageTotals(usage: UsageSummary | null | undefined): UsageTotals | null {
  if (!usage) return null;
  return {
    inputTokens: Math.max(0, Math.floor(asNumber(usage.inputTokens, 0))),
    cachedInputTokens: Math.max(0, Math.floor(asNumber(usage.cachedInputTokens, 0))),
    outputTokens: Math.max(0, Math.floor(asNumber(usage.outputTokens, 0))),
  };
}

export function readRawUsageTotals(usageJson: unknown): UsageTotals | null {
  const parsed = parseObject(usageJson);
  if (Object.keys(parsed).length === 0) return null;

  const tokens = (raw: unknown, fallback: unknown) => Math.max(0, Math.floor(asNumber(raw, asNumber(fallback, 0))));
  const inputTokens = tokens(parsed.rawInputTokens, parsed.inputTokens);
  const cachedInputTokens = tokens(parsed.rawCachedInputTokens, parsed.cachedInputTokens);
  const outputTokens = tokens(parsed.rawOutputTokens, parsed.outputTokens);
  if (inputTokens <= 0 && cachedInputTokens <= 0 && outputTokens <= 0) return null;
  return { inputTokens, cachedInputTokens, outputTokens };
}

export function deriveNormalizedUsageDelta(current: UsageTotals | null, previous: UsageTotals | null): UsageTotals | null {
  if (!current) return null;
  if (!previous) return { ...current };
  const delta = (next: number, prior: number) => Math.max(0, next >= prior ? next - prior : next);
  return {
    inputTokens: delta(current.inputTokens, previous.inputTokens),
    cachedInputTokens: delta(current.cachedInputTokens, previous.cachedInputTokens),
    outputTokens: delta(current.outputTokens, previous.outputTokens),
  };
}

export function formatCount(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return value.toLocaleString("en-US");
}

export function parseSessionCompactionPolicy(agent: typeof agents.$inferSelect): SessionCompactionPolicy {
  return resolveSessionCompactionPolicy(agent.agentRuntimeType, agent.runtimeConfig).policy;
}

export function resolveRuntimeSessionParamsForWorkspace(input: {
  orgId: string;
  agent: {
    id: string;
    name?: string | null;
    workspaceKey?: string | null;
  };
  previousSessionParams: Record<string, unknown> | null;
  resolvedWorkspace: ResolvedWorkspaceForRun;
}) {
  const { orgId, agent, previousSessionParams, resolvedWorkspace } = input;
  const unchanged = { sessionParams: previousSessionParams, warning: null };
  const previousSessionId = readNonEmptyString(previousSessionParams?.sessionId);
  if (!previousSessionId) return unchanged;
  const canonicalAgentCwd = readNonEmptyString(resolvedWorkspace.cwd) ?? resolveDefaultAgentWorkspaceDir(orgId, agent);
  if (!canonicalAgentCwd) return unchanged;
  const previousCwd = readNonEmptyString(previousSessionParams?.cwd);
  if (previousCwd && path.resolve(previousCwd) === path.resolve(canonicalAgentCwd)) return unchanged;
  const previousWorkspaceId = readNonEmptyString(previousSessionParams?.workspaceId);

  const migratedSessionParams: Record<string, unknown> = {
    ...(previousSessionParams ?? {}),
    cwd: canonicalAgentCwd,
  };
  if (
    !previousWorkspaceId ||
    !resolvedWorkspace.workspaceId ||
    previousWorkspaceId === resolvedWorkspace.workspaceId
  ) {
    if (resolvedWorkspace.workspaceId) migratedSessionParams.workspaceId = resolvedWorkspace.workspaceId;
    if (resolvedWorkspace.repoUrl) migratedSessionParams.repoUrl = resolvedWorkspace.repoUrl;
    if (resolvedWorkspace.repoRef) migratedSessionParams.repoRef = resolvedWorkspace.repoRef;
  }

  const origin = previousCwd
    ? `that was previously saved in "${previousCwd}".`
    : "with the canonical agent directory attached.";
  return {
    sessionParams: migratedSessionParams,
    warning: `Agent directory "${canonicalAgentCwd}" is now the canonical run directory. ` +
      `Attempting to resume session "${previousSessionId}" ${origin}`,
  };
}

export function parseIssueAssigneeAgentRuntimeOverrides(
  raw: unknown,
): ParsedIssueAssigneeAgentRuntimeOverrides | null {
  const parsed = parseObject(raw);
  const parsedAdapterConfig = parseObject(parsed.agentRuntimeConfig);
  const agentRuntimeConfig = Object.keys(parsedAdapterConfig).length > 0 ? parsedAdapterConfig : null;
  const useProjectWorkspace = typeof parsed.useProjectWorkspace === "boolean" ? parsed.useProjectWorkspace : null;
  return agentRuntimeConfig || useProjectWorkspace !== null ? { agentRuntimeConfig, useProjectWorkspace } : null;
}

export function deriveTaskKey(
  contextSnapshot: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
) {
  return (
    readNonEmptyString(contextSnapshot?.taskKey) ??
    readNonEmptyString(contextSnapshot?.taskId) ??
    readNonEmptyString(contextSnapshot?.issueId) ??
    readNonEmptyString(payload?.taskKey) ??
    readNonEmptyString(payload?.taskId) ??
    readNonEmptyString(payload?.issueId) ??
    null
  );
}

export function shouldResetTaskSessionForWake(
  contextSnapshot: Record<string, unknown> | null | undefined,
) {
  return describeSessionResetReason(contextSnapshot) !== null;
}

export function formatRuntimeWorkspaceWarningLog(warning: string) {
  return {
    stream: "stdout" as const,
    chunk: `[rudder] ${warning}\n`,
  };
}

export function describeSessionResetReason(
  contextSnapshot: Record<string, unknown> | null | undefined,
) {
  const suppression = readSessionReuseSuppression(contextSnapshot);
  if (suppression?.kind === "force_fresh") return "forceFreshSession was requested";
  if (suppression?.kind === "source_session_cleared") return "the selected source run cleared its session";

  const wakeReason = readNonEmptyString(contextSnapshot?.wakeReason);
  if (wakeReason === "issue_assigned") return "wake reason is issue_assigned";
  return null;
}

export function deriveCommentId(
  contextSnapshot: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
) {
  return (
    readNonEmptyString(contextSnapshot?.wakeCommentId) ??
    readNonEmptyString(contextSnapshot?.commentId) ??
    readNonEmptyString(payload?.commentId) ??
    null
  );
}

export function enrichWakeContextSnapshot(input: {
  contextSnapshot: Record<string, unknown>;
  reason: string | null;
  source: WakeupOptions["source"];
  triggerDetail: WakeupOptions["triggerDetail"] | null;
  payload: Record<string, unknown> | null;
}) {
  const { contextSnapshot, reason, source, triggerDetail, payload } = input;
  const issueIdFromPayload = readNonEmptyString(payload?.["issueId"]);
  const commentIdFromPayload = readNonEmptyString(payload?.["commentId"]);
  const taskKey = deriveTaskKey(contextSnapshot, payload);
  const wakeCommentId = deriveCommentId(contextSnapshot, payload);

  const defaults = {
    wakeReason: reason,
    issueId: issueIdFromPayload,
    taskId: issueIdFromPayload,
    taskKey,
    commentId: commentIdFromPayload,
    wakeCommentId,
    wakeSource: source,
    wakeTriggerDetail: triggerDetail,
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!readNonEmptyString(contextSnapshot[key]) && value) contextSnapshot[key] = value;
  }

  return {
    contextSnapshot,
    issueIdFromPayload,
    commentIdFromPayload,
    taskKey,
    wakeCommentId,
  };
}

export function mergeCoalescedContextSnapshot(
  existingRaw: unknown,
  incoming: Record<string, unknown>,
) {
  const existing = parseObject(existingRaw);
  const existingSuppression = readSessionReuseSuppression(existing);
  const incomingSuppression = readSessionReuseSuppression(incoming);
  const merged: Record<string, unknown> = {
    ...existing,
    ...incoming,
  };
  const suppression =
    existingSuppression?.kind === "source_session_cleared"
      ? existingSuppression
      : incomingSuppression?.kind === "source_session_cleared"
        ? incomingSuppression
        : existingSuppression ?? incomingSuppression;
  writeSessionReuseSuppression(merged, suppression);
  const commentId = deriveCommentId(incoming, null);
  if (commentId) {
    merged.commentId = commentId;
    merged.wakeCommentId = commentId;
  }
  return merged;
}

export function issueCommentAuthorKind(comment: {
  authorAgentId?: string | null;
  authorUserId?: string | null;
}) {
  if (comment.authorAgentId) return "agent";
  if (comment.authorUserId) return "user";
  return "system";
}

export function issueCommentAuthorLabel(comment: {
  authorAgentId?: string | null;
  authorUserId?: string | null;
  authorAgentName?: string | null;
  authorUserName?: string | null;
}) {
  if (comment.authorAgentId) {
    return comment.authorAgentName?.trim() || `Agent ${shortPrincipalRef("agent", comment.authorAgentId)}`;
  }
  if (comment.authorUserId) {
    return comment.authorUserName?.trim() || `User ${shortPrincipalRef("user", comment.authorUserId)}`;
  }
  return "System";
}

function formatIssuePromptDate(value: Date | string | null | undefined) {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function issuePrincipalLabel(input: {
  kind: "agent" | "user";
  id: string | null | undefined;
  name: string | null | undefined;
}) {
  if (!input.id) return null;
  const fallback = input.kind === "agent"
    ? `Agent ${shortPrincipalRef("agent", input.id)}`
    : `User ${shortPrincipalRef("user", input.id)}`;
  return `${input.name?.trim() || fallback} (${input.kind})`;
}

function shortPrincipalRef(kind: "agent" | "user", id: string) {
  try {
    return shortRefFor(kind, id);
  } catch {
    const compact = id.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase() || "unknown";
    return `${kind === "agent" ? "agt" : "usr"}_${compact}`;
  }
}

export function buildDeferredWakePayload(
  payload: Record<string, unknown> | null,
  contextSnapshot: Record<string, unknown>,
  issueId?: string | null,
) {
  const deferredPayload: Record<string, unknown> = { ...(payload ?? {}) };
  if (issueId && !readNonEmptyString(deferredPayload.issueId)) {
    deferredPayload.issueId = issueId;
  }
  deferredPayload[DEFERRED_WAKE_CONTEXT_KEY] = contextSnapshot;
  return deferredPayload;
}

export function readDeferredWakeContext(payloadRaw: unknown) {
  const payload = parseObject(payloadRaw);
  return parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
}

export function readDeferredWakePayload(payloadRaw: unknown) {
  const payload = { ...parseObject(payloadRaw) };
  delete payload[DEFERRED_WAKE_CONTEXT_KEY];
  return payload;
}

export function deferredWakeOptions(
  request: typeof agentWakeupRequests.$inferSelect,
  payload: Record<string, unknown>,
  contextSnapshot: Record<string, unknown>,
) {
  return {
    source: readNonEmptyString(request.source) ?? "on_demand",
    triggerDetail: readNonEmptyString(request.triggerDetail) ?? undefined,
    reason: readNonEmptyString(request.reason),
    payload,
    idempotencyKey: request.idempotencyKey,
    requestedByActorType: request.requestedByActorType ?? undefined,
    requestedByActorId: request.requestedByActorId,
    contextSnapshot,
    existingWakeupRequestId: request.id,
  };
}

export function deriveDeferredWakeTaskKey(payloadRaw: unknown) {
  const payload = readDeferredWakePayload(payloadRaw);
  const contextSnapshot = readDeferredWakeContext(payloadRaw);
  return deriveTaskKey(contextSnapshot, payload);
}

export async function hydrateWakeContextSnapshot(
  db: Db,
  orgId: string,
  contextSnapshot: Record<string, unknown>,
) {
  const issueId = readNonEmptyString(contextSnapshot.issueId);
  const commentId = deriveCommentId(contextSnapshot, null);
  const issueContext = parseObject(contextSnapshot.issue);
  const commentContext = parseObject(contextSnapshot.comment);
  const needsIssueContext = !!issueId;
  const needsProjectId = !!issueId && !readNonEmptyString(contextSnapshot.projectId);
  const needsGoalId = !!issueId && !readNonEmptyString(contextSnapshot.goalId);
  const needsCommentContext =
    !!commentId &&
    (
      !readNonEmptyString(commentContext.id) ||
      !readNonEmptyString(commentContext.body) ||
      !readNonEmptyString(commentContext.authorKind) ||
      !readNonEmptyString(commentContext.authorLabel) ||
      !readNonEmptyString(commentContext.createdAt)
    );

  if (!needsIssueContext && !needsProjectId && !needsGoalId && !needsCommentContext) return;

  if (issueId && (needsIssueContext || needsProjectId || needsGoalId)) {
    const issueRow = await db
      .select({
        id: issues.id,
        title: issues.title,
        description: issues.description,
        status: issues.status,
        priority: issues.priority,
        goalId: issues.goalId,
        projectId: issues.projectId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        reviewerAgentId: issues.reviewerAgentId,
        reviewerUserId: issues.reviewerUserId,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.orgId, orgId)))
      .then((rows) => rows[0] ?? null);

    if (issueRow) {
      const agentIds = [
        issueRow.assigneeAgentId,
        issueRow.reviewerAgentId,
      ].filter((value): value is string => Boolean(value));
      const userIds = [
        issueRow.assigneeUserId,
        issueRow.reviewerUserId,
      ].filter((value): value is string => Boolean(value));
      const agentNames = new Map<string, string | null>();
      const userNames = new Map<string, string | null>();
      if (agentIds.length > 0) {
        const agentRows = await db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds)));
        for (const agentRow of agentRows) agentNames.set(agentRow.id, agentRow.name);
      }
      if (userIds.length > 0) {
        const userRows = await db
          .select({ id: authUsers.id, name: authUsers.name })
          .from(authUsers)
          .where(inArray(authUsers.id, userIds));
        for (const userRow of userRows) userNames.set(userRow.id, userRow.name);
      }
      const principal = (agentId: string | null, userId: string | null) =>
        issuePrincipalLabel({ kind: "agent", id: agentId, name: agentId ? agentNames.get(agentId) : null })
        ?? issuePrincipalLabel({ kind: "user", id: userId, name: userId ? userNames.get(userId) : null })
        ?? "none";
      const assigneeLabel = principal(issueRow.assigneeAgentId, issueRow.assigneeUserId);
      const reviewerLabel = principal(issueRow.reviewerAgentId, issueRow.reviewerUserId);
      contextSnapshot.issue = {
        ...issueContext,
        id: issueRow.id,
        title: issueRow.title,
        description: issueRow.description,
        status: issueRow.status,
        priority: issueRow.priority,
        assigneeAgentId: issueRow.assigneeAgentId,
        assigneeUserId: issueRow.assigneeUserId,
        assigneeLabel,
        reviewerAgentId: issueRow.reviewerAgentId,
        reviewerUserId: issueRow.reviewerUserId,
        reviewerLabel,
        createdAt: formatIssuePromptDate(issueRow.createdAt),
        updatedAt: formatIssuePromptDate(issueRow.updatedAt),
      };
      if (!readNonEmptyString(contextSnapshot.projectId) && issueRow.projectId) {
        contextSnapshot.projectId = issueRow.projectId;
      }
      if (!readNonEmptyString(contextSnapshot.goalId) && issueRow.goalId) {
        contextSnapshot.goalId = issueRow.goalId;
      }
    }
  }

  if (commentId && needsCommentContext) {
    const commentConditions = [eq(issueComments.id, commentId), eq(issueComments.orgId, orgId)];
    if (issueId) {
      commentConditions.push(eq(issueComments.issueId, issueId));
    }
    const commentRow = await db
      .select({
        id: issueComments.id,
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
        authorAgentName: agents.name,
        authorUserName: authUsers.name,
        createdAt: issueComments.createdAt,
      })
      .from(issueComments)
      .leftJoin(agents, eq(issueComments.authorAgentId, agents.id))
      .leftJoin(authUsers, eq(issueComments.authorUserId, authUsers.id))
      .where(and(...commentConditions))
      .then((rows) => rows[0] ?? null);

    if (commentRow) {
      contextSnapshot.comment = {
        ...commentContext,
        id: readNonEmptyString(commentContext.id) ?? commentRow.id,
        body: readNonEmptyString(commentContext.body) ?? commentRow.body,
        authorAgentId: "authorAgentId" in commentContext ? commentContext.authorAgentId : commentRow.authorAgentId,
        authorUserId: "authorUserId" in commentContext ? commentContext.authorUserId : commentRow.authorUserId,
        authorKind: readNonEmptyString(commentContext.authorKind) ?? issueCommentAuthorKind(commentRow),
        authorLabel: readNonEmptyString(commentContext.authorLabel) ?? issueCommentAuthorLabel(commentRow),
        createdAt: readNonEmptyString(commentContext.createdAt) ?? commentRow.createdAt.toISOString(),
      };
    }
  }
}

export function firstNonEmptyLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.split("\n").map((chunk) => chunk.trim()).find(Boolean) ?? null;
}

export function deriveRecoveryFailureKind(run: typeof heartbeatRuns.$inferSelect): string {
  return readNonEmptyString(run.errorCode) ?? run.status;
}

export function deriveRecoveryFailureSummary(run: typeof heartbeatRuns.$inferSelect): string {
  return (
    firstNonEmptyLine(run.error) ??
    firstNonEmptyLine(run.stderrExcerpt) ??
    firstNonEmptyLine(run.stdoutExcerpt) ??
    (run.status === "timed_out" ? "The run timed out before it completed." : null) ??
    "The previous run failed before it completed."
  );
}

export function mergeMissingRecoveryContextFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
) {
  const keysToBackfill = [
    "issueId",
    "taskId",
    "taskKey",
    "projectId",
    "projectWorkspaceId",
    "sourceRunId",
    "delegationTask",
    "commentId",
    "wakeCommentId",
    "issue",
    "comment",
    "source",
    "wakeSource",
    "wakeTriggerDetail",
  ] as const;

  for (const key of keysToBackfill) {
    if (!(key in target) || target[key] === null || target[key] === undefined || target[key] === "") {
      const value = source[key];
      if (value !== null && value !== undefined && value !== "") {
        target[key] = value;
      }
    }
  }
}

export async function hydrateRecoveryBaseContextSnapshot(
  run: typeof heartbeatRuns.$inferSelect,
  getRunById: (runId: string) => Promise<typeof heartbeatRuns.$inferSelect | null>,
) {
  const mergedContext = { ...parseObject(run.contextSnapshot) };
  if (readNonEmptyString(run.goalId)) {
    mergedContext.goalId = run.goalId;
  }
  let ancestorRunId = readNonEmptyString(run.retryOfRunId);
  let depth = 0;

  while (ancestorRunId && depth < MAX_RECOVERY_CHAIN_DEPTH) {
    const ancestorRun = await getRunById(ancestorRunId);
    if (!ancestorRun) break;
    mergeMissingRecoveryContextFields(mergedContext, parseObject(ancestorRun.contextSnapshot));
    ancestorRunId = readNonEmptyString(ancestorRun.retryOfRunId);
    depth += 1;
  }

  return mergedContext;
}

export function buildRecoveryContextSnapshot(input: {
  baseContextSnapshot: Record<string, unknown>;
  run: typeof heartbeatRuns.$inferSelect;
  recoveryTrigger: HeartbeatRecoveryTrigger;
  wakeReason: string;
  wakeSource: string;
  triggerDetail: NonNullable<WakeupOptions["triggerDetail"]>;
}): Record<string, unknown> {
  const { baseContextSnapshot, run, recoveryTrigger, wakeReason, wakeSource, triggerDetail } = input;
  const failureKind = deriveRecoveryFailureKind(run);
  const failureSummary = deriveRecoveryFailureSummary(run);
  const recovery: HeartbeatRunRecoveryContext = {
    originalRunId: run.id,
    failureKind,
    failureSummary,
    recoveryTrigger,
    recoveryMode: "continue_preferred",
  };

  return {
    ...baseContextSnapshot,
    wakeReason,
    wakeSource,
    wakeTriggerDetail: triggerDetail,
    retryOfRunId: run.id,
    retryReason: failureKind,
    recovery,
  };
}

export type PassiveFollowupIssueRow = Pick<
  typeof issues.$inferSelect,
  | "id"
  | "orgId"
  | "identifier"
  | "title"
  | "description"
  | "status"
  | "priority"
  | "projectId"
  | "assigneeAgentId"
  | "reviewerAgentId"
  | "reviewerUserId"
>;

type FollowupContext = {
  originRunId: string;
  previousRunId: string | null;
  attempt: number;
  maxAttempts: number;
};

export type PassiveFollowupContext = FollowupContext & {
  reason: typeof ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON;
  queuedAt: string | null;
};

export type ReviewCloseoutContext = FollowupContext & {
  reason: typeof ISSUE_REVIEW_CLOSEOUT_FAILURE_REASON;
};

type ClosureSource = {
  issue: PassiveFollowupIssueRow;
  originRunId: string;
  previousRunId: string;
};

type PassiveEscalation = ClosureSource & {
  attempts: number;
  reason: typeof ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON;
};

type ReviewCloseout = ClosureSource & {
  attempts: number;
  maxAttempts: number;
  reason: typeof ISSUE_REVIEW_CLOSEOUT_FAILURE_REASON;
};

export type PassiveIssueClosureOutcome =
  | { kind: "none"; reason: string }
  | (ClosureSource & {
      kind: "queued";
      run: typeof heartbeatRuns.$inferSelect;
      attempt: number;
      requestedAt: Date;
    })
  | (PassiveEscalation & { kind: "operator_review" })
  | (PassiveEscalation & { kind: "reviewer_convergence" })
  | (ReviewCloseout & { kind: "reviewer_closeout" })
  | (ReviewCloseout & { kind: "reviewer_closeout_operator_review" });

function followupContext(parsed: Record<string, unknown>, defaultMax: number): FollowupContext | null {
  const originRunId = readNonEmptyString(parsed.originRunId);
  if (!originRunId) return null;
  const attempt = Math.max(0, Math.floor(asNumber(parsed.attempt, 0)));
  return {
    originRunId,
    previousRunId: readNonEmptyString(parsed.previousRunId),
    attempt,
    maxAttempts: Math.max(1, Math.floor(asNumber(parsed.maxAttempts, defaultMax))),
  };
}

export function normalizePassiveFollowupContext(raw: unknown): PassiveFollowupContext | null {
  const parsed = parseObject(raw);
  const context = followupContext(parsed, ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS);
  return context && {
    ...context,
    reason: ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON,
    queuedAt: readNonEmptyString(parsed.queuedAt),
  };
}

export function normalizeReviewCloseoutContext(raw: unknown): ReviewCloseoutContext | null {
  const context = followupContext(parseObject(raw), ISSUE_REVIEW_CLOSEOUT_MAX_ATTEMPTS);
  return context && { ...context, reason: ISSUE_REVIEW_CLOSEOUT_FAILURE_REASON };
}

export function passiveFollowupCooldownMs(attempt: number) {
  return ISSUE_PASSIVE_FOLLOWUP_COOLDOWN_MS_BY_ATTEMPT.get(attempt) ?? 5 * 60 * 1000;
}

export function issueHasReviewer(issue: Pick<PassiveFollowupIssueRow, "reviewerAgentId" | "reviewerUserId">) {
  return Boolean(issue.reviewerAgentId || issue.reviewerUserId);
}

export function isAgentEligibleForTimerContinuation(agent: typeof agents.$inferSelect) {
  return (
    agent.status !== "paused" &&
    agent.status !== "terminated" &&
    agent.status !== "pending_approval"
  );
}

export function hasCredibleTimerContinuation(input: {
  agent: typeof agents.$inferSelect;
  policy: { enabled: boolean; intervalSec: number };
  run: typeof heartbeatRuns.$inferSelect;
  now: Date;
}) {
  if (!input.policy.enabled || input.policy.intervalSec <= 0) return false;
  if (!isAgentEligibleForTimerContinuation(input.agent)) return false;

  const intervalMs = input.policy.intervalSec * 1000;
  const nearTermWindowMs = Math.min(
    intervalMs * 2,
    ISSUE_PASSIVE_FOLLOWUP_TIMER_CONTINUITY_MAX_WINDOW_MS,
  );
  const lastHeartbeatMs = input.agent.lastHeartbeatAt
    ? new Date(input.agent.lastHeartbeatAt).getTime()
    : new Date(input.agent.createdAt).getTime();
  const runFinishedMs = input.run.finishedAt
    ? new Date(input.run.finishedAt).getTime()
    : input.now.getTime();
  const baselineMs = Math.max(lastHeartbeatMs, runFinishedMs);
  const nextTimerMs = baselineMs + intervalMs;
  return Math.max(0, nextTimerMs - input.now.getTime()) <= nearTermWindowMs;
}

export function buildPassiveFollowupContextSnapshot(input: {
  run: typeof heartbeatRuns.$inferSelect;
  issue: PassiveFollowupIssueRow;
  originRunId: string;
  attempt: number;
  now: Date;
}) {
  const baseContext = { ...parseObject(input.run.contextSnapshot) };
  delete baseContext.recovery;
  delete baseContext.retryOfRunId;
  delete baseContext.retryReason;

  const taskKey = deriveTaskKey(baseContext, { issueId: input.issue.id }) ?? input.issue.id;
  return {
    ...baseContext,
    issueId: input.issue.id,
    taskId: input.issue.id,
    taskKey,
    projectId: readNonEmptyString(baseContext.projectId) ?? input.issue.projectId ?? undefined,
    wakeReason: ISSUE_PASSIVE_FOLLOWUP_REASON,
    wakeSource: ISSUE_PASSIVE_FOLLOWUP_WAKE_SOURCE,
    wakeTriggerDetail: "system",
    issue: {
      id: input.issue.id,
      title: input.issue.title,
      description: input.issue.description,
      status: input.issue.status,
      priority: input.issue.priority,
    },
    passiveFollowup: {
      originRunId: input.originRunId,
      previousRunId: input.run.id,
      attempt: input.attempt,
      maxAttempts: ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS,
      reason: ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON,
      queuedAt: input.now.toISOString(),
    },
    ...(issueHasReviewer(input.issue)
      ? {
          reviewGate: {
            reviewerAgentId: input.issue.reviewerAgentId,
            reviewerUserId: input.issue.reviewerUserId,
            closeOutRequirement:
              "Move the issue to in_review when work is ready. If it still cannot proceed after bounded recovery, submit a blocker claim so Rudder can audit the Assistance Request; cancel only when cancellation is the true outcome.",
          },
        }
      : {}),
  };
}

export function runTaskKey(run: typeof heartbeatRuns.$inferSelect) {
  return deriveTaskKey(run.contextSnapshot as Record<string, unknown> | null, null);
}

export function isSameTaskScope(left: string | null, right: string | null) {
  return (left ?? null) === (right ?? null);
}

export function isTrackedLocalChildProcessAdapter(agentRuntimeType: string) {
  return SESSIONED_LOCAL_ADAPTERS.has(agentRuntimeType);
}

// A positive liveness check means some process currently owns the PID.
// On Linux, PIDs can be recycled, so this is a best-effort signal rather
// than proof that the original child is still alive.
export function isProcessAlive(pid: number | null | undefined) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export async function waitForProcessExit(pid: number, timeoutMs: number) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, ORPHANED_PROCESS_POLL_INTERVAL_MS));
  }
  return !isProcessAlive(pid);
}

export async function terminateOrphanedProcess(pid: number): Promise<{
  stillAlive: boolean;
  terminationSignal: NodeJS.Signals | null;
  error: string | null;
}> {
  let terminationSignal: NodeJS.Signals | null = null;
  const exited = () => ({ stillAlive: false, terminationSignal, error: null });
  if (!isProcessAlive(pid)) return exited();

  const attempts = [
    ["SIGTERM", ORPHANED_PROCESS_TERMINATION_GRACE_MS],
    ["SIGKILL", ORPHANED_PROCESS_KILL_WAIT_MS],
  ] as const;
  for (const [signal, timeoutMs] of attempts) {
    try {
      process.kill(pid, signal);
      terminationSignal = signal;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ESRCH") return exited();
      return {
        stillAlive: isProcessAlive(pid),
        terminationSignal,
        error: `${signal} failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (await waitForProcessExit(pid, timeoutMs)) return exited();
  }
  return {
    stillAlive: true,
    terminationSignal,
    error: `Timed out waiting for child pid ${pid} to exit after ${terminationSignal}`,
  };
}

export function truncateDisplayId(value: string | null | undefined, max = 128) {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

export function normalizeAgentNameKey(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export const defaultSessionCodec: AgentRuntimeSessionCodec = {
  deserialize(raw: unknown) {
    const asObj = parseObject(raw);
    if (Object.keys(asObj).length > 0) return asObj;
    const sessionId = readNonEmptyString((raw as Record<string, unknown> | null)?.sessionId);
    if (sessionId) return { sessionId };
    return null;
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params || Object.keys(params).length === 0) return null;
    return params;
  },
  getDisplayId(params: Record<string, unknown> | null) {
    return readNonEmptyString(params?.sessionId);
  },
};

export function getAgentRuntimeSessionCodec(agentRuntimeType: string) {
  if (agentRuntimeType === "gemini_local") return defaultSessionCodec;
  const adapter = getServerAdapter(agentRuntimeType);
  return adapter.sessionCodec ?? defaultSessionCodec;
}

export function normalizeSessionParams(params: Record<string, unknown> | null | undefined) {
  if (!params) return null;
  return Object.keys(params).length > 0 ? params : null;
}

export function resolveNextSessionState(input: {
  codec: AgentRuntimeSessionCodec;
  adapterResult: AgentRuntimeExecutionResult;
  previousParams: Record<string, unknown> | null;
  previousDisplayId: string | null;
  previousLegacySessionId: string | null;
}) {
  const { codec, adapterResult, previousParams, previousDisplayId, previousLegacySessionId } = input;

  if (adapterResult.clearSession) {
    return {
      params: null as Record<string, unknown> | null,
      displayId: null as string | null,
      legacySessionId: null as string | null,
    };
  }

  const explicitParams = adapterResult.sessionParams;
  const hasExplicitParams = adapterResult.sessionParams !== undefined;
  const hasExplicitSessionId = adapterResult.sessionId !== undefined;
  const explicitSessionId = readNonEmptyString(adapterResult.sessionId);
  const hasExplicitDisplay = adapterResult.sessionDisplayId !== undefined;
  const explicitDisplayId = readNonEmptyString(adapterResult.sessionDisplayId);
  const shouldUsePrevious = !hasExplicitParams && !hasExplicitSessionId && !hasExplicitDisplay;

  const candidateParams =
    hasExplicitParams
      ? explicitParams
      : hasExplicitSessionId
        ? (explicitSessionId ? { sessionId: explicitSessionId } : null)
        : previousParams;

  const serialized = normalizeSessionParams(codec.serialize(normalizeSessionParams(candidateParams) ?? null));
  const deserialized = normalizeSessionParams(codec.deserialize(serialized));

  const displayId = truncateDisplayId(
    explicitDisplayId ??
      (codec.getDisplayId ? codec.getDisplayId(deserialized) : null) ??
      readNonEmptyString(deserialized?.sessionId) ??
      (shouldUsePrevious ? previousDisplayId : null) ??
      explicitSessionId ??
      (shouldUsePrevious ? previousLegacySessionId : null),
  );

  const legacySessionId =
    explicitSessionId ??
    readNonEmptyString(deserialized?.sessionId) ??
    displayId ??
    (shouldUsePrevious ? previousLegacySessionId : null);

  return {
    params: serialized,
    displayId,
    legacySessionId,
  };
}
