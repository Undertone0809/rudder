// @ts-nocheck
import type { Db } from "@rudderhq/db";
import { heartbeatRuns, issues } from "@rudderhq/db";
import { and, eq, sql } from "drizzle-orm";
import { logger } from "../../middleware/logger.js";
import { getAgentIssueCreationRequestIdFromRunContext, type agentIssueCreationService } from "../agent-issue-creation.js";
import { finishLatestHeartbeatRunAttempt } from "./heartbeat-attempt-ledger.js";
import * as heartbeatCore from "./heartbeat.core.js";
import {
  transitionHeartbeatRunToTerminalInTransaction,
  type TerminalRunTransition,
} from "./heartbeat.terminal.js";

const { isIssueCommentMentionWake } = heartbeatCore;

export async function resolveIssueCreationEffects(
  service: ReturnType<typeof agentIssueCreationService>,
  run: typeof heartbeatRuns.$inferSelect,
  runId: string,
) {
  const warn = (kind: "settlement" | "notification") => (error: unknown) => {
    logger.warn({ err: error, runId }, `failed to resolve Agent Issue creation ${kind} terminal effect`);
    return null;
  };
  const requestId = getAgentIssueCreationRequestIdFromRunContext(run.contextSnapshot);
  const agentIssueCreationSettlement = requestId
    ? { orgId: run.orgId, agentId: run.agentId, runId: run.id, requestId }
    : await service.getSettlementIntentForRun(run.orgId, run.agentId, run.id).catch(warn("settlement"));
  const agentIssueCreationNotification = await service
    .getNotificationIntentForRun(run.orgId, run.agentId, runId)
    .catch(warn("notification"));
  return {
    ...(agentIssueCreationSettlement ? { agentIssueCreationSettlement } : {}),
    ...(agentIssueCreationNotification ? { agentIssueCreationNotification } : {}),
  };
}

export function finishTerminalAttempt(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
  status: TerminalRunTransition["status"],
) {
  return finishLatestHeartbeatRunAttempt(db, run.id, {
    status,
    usageDeltaJson: run.usageJson,
    costUsd: run.usageJson?.costUsd,
    sessionDisplayId: run.sessionIdAfter,
    sessionParamsJson: run.sessionParamsAfterJson,
    errorCode: run.errorCode,
    error: run.error,
    finishedAt: run.finishedAt ?? new Date(),
  }).catch((error: unknown) => {
    logger.warn({ err: error, runId: run.id }, "failed to persist heartbeat attempt terminal state");
    return null;
  });
}

export function createHeartbeatIssueCancellationHandlers(context: any) {
  const {
    db,
    agentIssueCreationSvc,
    appendRunEvent,
    completeTerminalControlEffects,
    publishRunStatus,
  } = context;

  async function cancelQueuedRunWithinClaimTransaction(
    tx: any,
    currentRun: any,
    reason: string,
  ) {
    const effects = await resolveIssueCreationEffects(agentIssueCreationSvc, currentRun, currentRun.id);
    return transitionHeartbeatRunToTerminalInTransaction(tx as Db, {
      runId: currentRun.id,
      status: "cancelled",
      patch: {
        finishedAt: new Date(),
        error: reason,
        errorCode: "cancelled",
        processExitedAt: new Date(),
      },
      expectedStatuses: ["queued"],
      terminalEffectsIntent: { version: 1, ...effects },
    });
  }

  async function getQueuedIssueCancellationReason(input: {
    tx: any;
    issueId: string | null;
    currentIssue: { id: string; status: string; executionCancellationAt: Date | null } | null;
    currentRun: { id: string; orgId: string };
    currentContext: Record<string, unknown>;
    wakeup: { reason: string | null; payload: unknown } | null;
  }) {
    const currentCommentMentionWake = isIssueCommentMentionWake({
      reason: readWakeReason(input.currentContext, input.wakeup),
      contextSnapshot: input.currentContext,
      payload: input.wakeup?.payload,
    });
    const queuedBeforeIssueCancellation = input.currentIssue?.executionCancellationAt
      ? await input.tx
          .select({
            fenced: sql<boolean>`${heartbeatRuns.createdAt} <= ${issues.executionCancellationAt}`,
          })
          .from(heartbeatRuns)
          .innerJoin(issues, and(
            eq(issues.id, input.currentIssue.id),
            eq(issues.orgId, input.currentRun.orgId),
          ))
          .where(eq(heartbeatRuns.id, input.currentRun.id))
          .then((rows: Array<{ fenced: boolean }>) => rows[0]?.fenced === true)
      : false;

    if (
      input.issueId
      && (
        !input.currentIssue
        || queuedBeforeIssueCancellation
        || ((input.currentIssue.status === "done" || input.currentIssue.status === "cancelled") && !currentCommentMentionWake)
      )
    ) {
      return input.currentIssue
        ? "Cancelled because the linked issue is no longer actionable"
        : "Cancelled because the linked issue no longer exists";
    }
    return null;
  }

  async function finishClaimedRunCancellation(claimed: any) {
    publishRunStatus(claimed);
    await finishTerminalAttempt(db, claimed, "cancelled");
    await appendRunEvent(claimed, {
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: "run cancelled",
    });
    await completeTerminalControlEffects(claimed, { startNext: false });
  }

  return {
    cancelQueuedRunWithinClaimTransaction,
    getQueuedIssueCancellationReason,
    finishClaimedRunCancellation,
  };
}

function readWakeReason(
  context: Record<string, unknown>,
  wakeup: { reason: string | null } | null,
) {
  const contextReason = context.wakeReason;
  return typeof contextReason === "string" && contextReason.trim().length > 0
    ? contextReason
    : wakeup?.reason;
}
