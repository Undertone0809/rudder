// @ts-nocheck
import {
  activityLog,
  agents,
  agentWakeupRequests,
  automationRuns,
  automations,
  heartbeatRunEvents,
  heartbeatRuns,
  issues
} from "@rudderhq/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { parseObject } from "../../agent-runtimes/utils.js";
import { logActivity } from "../activity-log.js";
import {
  buildIssueConvergenceReviewWakeupOptions,
  buildIssueReviewCloseoutWakeupOptions,
} from "../issue-review-wakeup.js";
import { publishLiveEvent } from "../live-events.js";

export { prioritizeProjectWorkspaceCandidatesForRun, type ResolvedWorkspaceForRun } from "../agent-run-context.js";

import * as heartbeatCore from "./heartbeat.core.js";
import type { PassiveIssueClosureOutcome } from "./heartbeat.sessions.js";
import * as heartbeatSessions from "./heartbeat.sessions.js";
import { writeTerminalIssueSemanticAudit } from "./heartbeat.terminal.js";
const {
  DEFERRED_WAKE_CONTEXT_KEY, ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON, ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS,
  ISSUE_REVIEW_CLOSEOUT_REASON, readNonEmptyString,
} = heartbeatCore;
const {
  shouldResetTaskSessionForWake, enrichWakeContextSnapshot, normalizeAgentNameKey,
  getAgentRuntimeSessionCodec, normalizeSessionParams,
} = heartbeatSessions;
const { isIssueCommentMentionWake } = heartbeatCore;

// Run events omit the issue title. Only convergence events include the reviewer
// pair, while review close-out keeps the reviewer agent in the activity alone.
function describeIssueClosure(closure: Exclude<PassiveIssueClosureOutcome, { kind: "none" }>) {
  const { issue, originRunId, previousRunId } = closure;
  const describe = (
    eventType: string,
    actorId: string,
    message: string,
    fields: Record<string, unknown>,
    activityFields = fields,
  ): {
    eventType: string;
    actorId: string;
    message: string;
    payload: Record<string, unknown>;
    details: Record<string, unknown>;
  } => ({
    eventType,
    actorId,
    message,
    payload: { issueId: issue.id, ...fields },
    details: { issueId: issue.id, issueTitle: issue.title, ...activityFields },
  });

  if (closure.kind === "queued") {
    const fields = {
      originRunId,
      previousRunId,
      attempt: closure.attempt,
      maxAttempts: ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS,
      reason: ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON,
      requestedAt: closure.requestedAt.toISOString(),
    };
    return describe(
      "issue.passive_followup_queued",
      "issue_closure_governance",
      `Queued passive issue follow-up ${closure.run.id}`,
      { followupRunId: closure.run.id, ...fields },
    );
  }

  const fields = {
    originRunId,
    previousRunId,
    attempts: closure.attempts,
    maxAttempts: "maxAttempts" in closure ? closure.maxAttempts : ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS,
    reason: closure.reason,
  };
  switch (closure.kind) {
    case "operator_review":
      return describe(
        "issue.closure_needs_operator_review",
        "issue_closure_governance",
        "Passive issue follow-up stopped and needs operator review",
        fields,
      );
    case "reviewer_convergence":
      return describe(
        "issue.convergence_review_requested",
        "issue_closure_governance",
        "Passive issue follow-up stopped and needs reviewer convergence",
        { reviewerAgentId: issue.reviewerAgentId, reviewerUserId: issue.reviewerUserId, ...fields },
      );
    case "reviewer_closeout":
    case "reviewer_closeout_operator_review": {
      const escalate = closure.kind === "reviewer_closeout_operator_review";
      return describe(
        escalate ? "issue.review_closure_needs_operator_review" : "issue.review_closeout_missing",
        "issue_review_followup",
        escalate
          ? "Reviewer close-out attempts stopped and need operator review"
          : "Reviewer run finished without a structured review decision",
        fields,
        { reviewerAgentId: issue.reviewerAgentId, ...fields },
      );
    }
  }
}

export function createHeartbeatReleaseHandlers(context: any) {
  const {
    db, resolveSessionBeforeForWakeup, appendRunEvent, evaluatePassiveIssueClosureForLockedIssue,
    startNextQueuedRunForAgent, enqueueWakeup,
  } = context;

  async function completeChatOutputAutomationIssueIfEligible(input: {
    tx: any;
    run: typeof heartbeatRuns.$inferSelect;
    issue: typeof issues.$inferSelect;
    now: Date;
  }) {
    const { tx, run, issue, now } = input;
    if (
      run.status !== "succeeded" ||
      issue.originKind !== "automation_execution" ||
      !issue.originRunId ||
      (issue.status !== "todo" && issue.status !== "in_progress")
    ) {
      return null;
    }

    const execution = await tx
      .select({
        automationId: automations.id,
        automationTitle: automations.title,
        outputMode: automations.outputMode,
        runId: automationRuns.id,
      })
      .from(automationRuns)
      .innerJoin(automations, eq(automationRuns.automationId, automations.id))
      .where(
        and(
          eq(automationRuns.orgId, issue.orgId),
          sql`${automationRuns.id}::text = ${issue.originRunId}`,
        ),
      )
      .limit(1)
      .then((rows: Array<{
        automationId: string;
        automationTitle: string;
        outputMode: string;
        runId: string;
      }>) => rows[0] ?? null);

    if (!execution || execution.outputMode !== "chat_output") return null;

    await tx
      .update(issues)
      .set({
        status: "done",
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(issues.id, issue.id));

    await tx
      .update(automationRuns)
      .set({
        status: "completed",
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(automationRuns.id, execution.runId));

    await tx.insert(activityLog).values({
      orgId: issue.orgId,
      actorType: "system",
      actorId: "automation_chat_output",
      agentId: run.agentId,
      runId: run.id,
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        status: "done",
        identifier: issue.identifier,
        automationId: execution.automationId,
        automationTitle: execution.automationTitle,
        automationRunId: execution.runId,
        closeoutReason: "chat_output_run_succeeded",
        _previous: { status: issue.status },
      },
    });

    return {
      issueId: issue.id,
      automationId: execution.automationId,
      automationRunId: execution.runId,
      previousStatus: issue.status,
    };
  }

  async function releaseIssueExecutionAndPromote(
    run: typeof heartbeatRuns.$inferSelect,
    opts?: { startNext?: boolean },
  ) {
    const writeDurableReleaseAudit = async (
      tx: any,
      action: "issue.execution_released" | "issue.execution_promoted",
      issue: { id: string; orgId: string },
      details: Record<string, unknown>,
    ) => {
      const idempotencyKey = `${action}:${run.id}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${run.id}))`);
      const [currentSeq] = await tx
        .select({ maxSeq: sql<number | null>`max(${heartbeatRunEvents.seq})` })
        .from(heartbeatRunEvents)
        .where(eq(heartbeatRunEvents.runId, run.id));
      await tx
        .insert(heartbeatRunEvents)
        .values({
          orgId: run.orgId,
          runId: run.id,
          agentId: run.agentId,
          seq: Number(currentSeq?.maxSeq ?? 0) + 1,
          eventType: action,
          stream: "system",
          level: "info",
          message: action === "issue.execution_promoted"
            ? "Issue execution promoted after terminal run"
            : "Issue execution released after terminal run",
          payload: details,
          idempotencyKey,
        })
        .onConflictDoNothing();
      await tx
        .insert(activityLog)
        .values({
          orgId: issue.orgId,
          actorType: "system",
          actorId: "terminal_effects",
          action,
          entityType: "issue",
          entityId: issue.id,
          agentId: run.agentId,
          runId: run.id,
          details,
          idempotencyKey: `${run.id}:${idempotencyKey}`,
        })
        .onConflictDoNothing();
    };
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select id from issues where org_id = ${run.orgId} and execution_run_id = ${run.id} for update`,
      );

      const issue = await tx
        .select({
          id: issues.id,
          orgId: issues.orgId,
          identifier: issues.identifier,
          title: issues.title,
          description: issues.description,
          status: issues.status,
          executionCancellationAt: issues.executionCancellationAt,
          priority: issues.priority,
          projectId: issues.projectId,
          originKind: issues.originKind,
          originId: issues.originId,
          originRunId: issues.originRunId,
          assigneeAgentId: issues.assigneeAgentId,
          reviewerAgentId: issues.reviewerAgentId,
          reviewerUserId: issues.reviewerUserId,
        })
        .from(issues)
        .where(and(eq(issues.orgId, run.orgId), eq(issues.executionRunId, run.id)))
        .then((rows) => rows[0] ?? null);

      if (!issue) return { promotedRun: null, passiveClosure: null };

      const now = new Date();
      const chatOutputCompletion = await completeChatOutputAutomationIssueIfEligible({ tx, run, issue, now });
      const passiveClosure = chatOutputCompletion
        ? { kind: "none", reason: "chat_output_run_succeeded" }
        : await evaluatePassiveIssueClosureForLockedIssue({
            tx,
            run,
            issue,
            now,
          });

      if (passiveClosure.kind === "queued") {
        const passiveFollowupDetails = {
          issueId: passiveClosure.issue.id,
          issueTitle: passiveClosure.issue.title,
          followupRunId: passiveClosure.run.id,
          originRunId: passiveClosure.originRunId,
          previousRunId: passiveClosure.previousRunId,
          attempt: passiveClosure.attempt,
          maxAttempts: ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS,
          reason: ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON,
          requestedAt: passiveClosure.requestedAt.toISOString(),
        };
        await writeTerminalIssueSemanticAudit(tx, {
          sourceRun: run,
          issue: passiveClosure.issue,
          eventType: "issue.passive_followup_queued",
          action: "issue.passive_followup_queued",
          actorId: "issue_closure_governance",
          level: "warn",
          message: `Queued passive issue follow-up ${passiveClosure.run.id}`,
          details: passiveFollowupDetails,
          mirrorRun: {
            run: passiveClosure.run,
            message: `Passive follow-up queued because run ${run.id} ended without issue close-out`,
            details: {
              issueId: passiveClosure.issue.id,
              originRunId: passiveClosure.originRunId,
              previousRunId: passiveClosure.previousRunId,
              attempt: passiveClosure.attempt,
              maxAttempts: ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS,
              reason: ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON,
              requestedAt: passiveClosure.requestedAt.toISOString(),
            },
          },
        });
        await writeDurableReleaseAudit(tx, "issue.execution_promoted", issue, {
          issueId: issue.id,
          sourceRunId: run.id,
          promotedRunId: passiveClosure.run.id,
          reason: "passive_followup",
        });
        return { promotedRun: passiveClosure.run, passiveClosure, chatOutputCompletion };
      }
      if (
        passiveClosure.kind === "operator_review"
        || passiveClosure.kind === "reviewer_closeout_operator_review"
        || (passiveClosure.kind === "reviewer_convergence" && !passiveClosure.issue.reviewerAgentId)
      ) {
        // Retain source ownership until the durable attention event/activity is
        // written. A crash can then replay the outcome from this terminal run.
        return {
          promotedRun: null,
          passiveClosure,
          chatOutputCompletion,
          releaseSourceAfterEffects: true,
        };
      }
      if (
        (passiveClosure.kind === "reviewer_convergence" || passiveClosure.kind === "reviewer_closeout")
        && passiveClosure.issue.reviewerAgentId
      ) {
        // Keep the source run as issue owner until the durable reviewer wake is
        // inserted. A failed enqueue can then be replayed from terminal effects
        // without losing the follow-up intent.
        return { promotedRun: null, passiveClosure, chatOutputCompletion };
      }

      await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id));

      while (true) {
        const deferred = await tx
          .select()
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.orgId, issue.orgId),
              eq(agentWakeupRequests.status, "deferred_issue_execution"),
              sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issue.id}`,
            ),
          )
          .orderBy(asc(agentWakeupRequests.requestedAt))
          .limit(1)
          .then((rows) => rows[0] ?? null);

        if (!deferred) {
          await writeDurableReleaseAudit(tx, "issue.execution_released", issue, {
            issueId: issue.id,
            sourceRunId: run.id,
          });
          return { promotedRun: null, passiveClosure, chatOutputCompletion };
        }

        const deferredPayload = parseObject(deferred.payload);
        const deferredContextSeed = parseObject(deferredPayload[DEFERRED_WAKE_CONTEXT_KEY]);
        const deferredIsCommentMentionWake = isIssueCommentMentionWake({
          reason: deferred.reason,
          contextSnapshot: deferredContextSeed,
          payload: deferredPayload,
        });
        const deferredWasFenced = await tx
          .select({
            fenced: sql<boolean>`${agentWakeupRequests.requestedAt} <= ${issues.executionCancellationAt}`,
          })
          .from(agentWakeupRequests)
          .innerJoin(issues, and(
            eq(issues.id, issue.id),
            eq(issues.orgId, issue.orgId),
          ))
          .where(eq(agentWakeupRequests.id, deferred.id))
          .then((rows) => rows[0]?.fenced === true);
        if (
          deferredWasFenced
          || ((issue.status === "done" || issue.status === "cancelled") && !deferredIsCommentMentionWake)
        ) {
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "cancelled",
              finishedAt: new Date(),
              error: "Cancelled because the linked Issue is no longer actionable",
              updatedAt: new Date(),
            })
            .where(eq(agentWakeupRequests.id, deferred.id));
          continue;
        }

        const deferredAgent = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, deferred.agentId))
          .then((rows) => rows[0] ?? null);

        if (
          !deferredAgent ||
          deferredAgent.orgId !== issue.orgId ||
          deferredAgent.status === "paused" ||
          deferredAgent.status === "terminated" ||
          deferredAgent.status === "pending_approval"
        ) {
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "failed",
              finishedAt: new Date(),
              error: "Deferred wake could not be promoted: agent is not invokable",
              updatedAt: new Date(),
            })
            .where(eq(agentWakeupRequests.id, deferred.id));
          continue;
        }

        const promotedContextSeed: Record<string, unknown> = { ...deferredContextSeed };
        const promotedReason = readNonEmptyString(deferred.reason) ?? "issue_execution_promoted";
        const promotedSource =
          (readNonEmptyString(deferred.source) as WakeupOptions["source"]) ?? "automation";
        const promotedTriggerDetail =
          (readNonEmptyString(deferred.triggerDetail) as WakeupOptions["triggerDetail"]) ?? null;
        const promotedPayload = deferredPayload;
        delete promotedPayload[DEFERRED_WAKE_CONTEXT_KEY];

        const {
          contextSnapshot: promotedContextSnapshot,
          taskKey: promotedTaskKey,
        } = enrichWakeContextSnapshot({
          contextSnapshot: promotedContextSeed,
          reason: promotedReason,
          source: promotedSource,
          triggerDetail: promotedTriggerDetail,
          payload: promotedPayload,
        });

        const sessionCodec = getAgentRuntimeSessionCodec(deferredAgent.agentRuntimeType);
        const explicitSessionParams = normalizeSessionParams(
          sessionCodec.deserialize(
            promotedContextSnapshot.resumeSessionParams &&
              typeof promotedContextSnapshot.resumeSessionParams === "object"
              ? promotedContextSnapshot.resumeSessionParams as Record<string, unknown>
              : null,
          ),
        );
        const resetTaskSession = shouldResetTaskSessionForWake(promotedContextSnapshot);
        const taskSessionDisplayId = resetTaskSession
          ? null
          : await resolveSessionBeforeForWakeup(deferredAgent, promotedTaskKey);
        const promotedSessionSelection = heartbeatSessions.selectRunSessionLineage({
          forceFresh: Boolean(heartbeatSessions.readSessionReuseSuppression(promotedContextSnapshot)),
          explicitSessionParams,
          explicitSessionDisplayId: readNonEmptyString(promotedContextSnapshot.resumeSessionDisplayId),
          taskSessionParams: null,
          taskSessionDisplayId,
        });
        const sessionBefore = promotedSessionSelection.sessionDisplayId ??
          readNonEmptyString(promotedSessionSelection.sessionParams?.sessionId);
        const now = new Date();
        const newRun = await tx
          .insert(heartbeatRuns)
          .values({
            orgId: deferredAgent.orgId,
            agentId: deferredAgent.id,
            goalId: readNonEmptyString(promotedContextSnapshot.goalId) ?? null,
            invocationSource: promotedSource,
            triggerDetail: promotedTriggerDetail,
            status: "queued",
            wakeupRequestId: deferred.id,
            sourceRunId: readNonEmptyString(promotedContextSnapshot.sourceRunId),
            contextSnapshot: promotedContextSnapshot,
            sessionIdBefore: sessionBefore,
            sessionParamsBeforeJson: promotedSessionSelection.sessionParams,
            sessionReuseScope: promotedSessionSelection.reuseScope,
          })
          .returning()
          .then((rows) => rows[0]);

        await tx
          .update(agentWakeupRequests)
          .set({
            status: "queued",
            reason: "issue_execution_promoted",
            runId: newRun.id,
            claimedAt: null,
            finishedAt: null,
            error: null,
            updatedAt: now,
          })
          .where(eq(agentWakeupRequests.id, deferred.id));

        await tx
          .update(issues)
          .set({
            executionRunId: newRun.id,
            executionAgentNameKey: normalizeAgentNameKey(deferredAgent.name),
            executionLockedAt: now,
            updatedAt: now,
          })
          .where(eq(issues.id, issue.id));

        await writeDurableReleaseAudit(tx, "issue.execution_promoted", issue, {
          issueId: issue.id,
          sourceRunId: run.id,
          promotedRunId: newRun.id,
          wakeupRequestId: deferred.id,
        });
        return { promotedRun: newRun, passiveClosure };
      }
    });
    if (outcome.promotedRun) {
      await context.afterIssuePromotionCommitted?.(outcome);
    }

    const passiveClosure = outcome.passiveClosure;
    const assertDurableReviewerWake = async (input: {
      agentId: string;
      idempotencyKey: string;
      run: unknown;
    }) => {
      if (input.run) return;
      const durableWake = await db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.agentId, input.agentId),
          eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey),
          inArray(agentWakeupRequests.status, [
            "queued",
            "claimed",
            "deferred_agent_paused",
            "deferred_issue_execution",
          ]),
        ))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!durableWake) {
        throw new Error("Reviewer follow-up could not be persisted as actionable work");
      }
    };
    if (passiveClosure && passiveClosure.kind !== "none") {
      const { issue, kind } = passiveClosure;
      const { eventType, actorId, message, payload, details } = describeIssueClosure(passiveClosure);
      if (issue.reviewerAgentId && (kind === "reviewer_convergence" || kind === "reviewer_closeout")) {
        const reviewer = {
          issue,
          originRunId: passiveClosure.originRunId,
          previousRunId: passiveClosure.previousRunId,
          attempts: passiveClosure.attempts,
          requestedByActorType: "system" as const,
          requestedByActorId: actorId,
        };
        const idempotencyKey = kind === "reviewer_convergence"
          ? `issue_convergence_review_requested:${passiveClosure.originRunId}`
          : `${ISSUE_REVIEW_CLOSEOUT_REASON}:${run.id}`;
        const options = kind === "reviewer_convergence"
          ? buildIssueConvergenceReviewWakeupOptions({
              ...reviewer,
              contextSource: "issue.passive_followup_exhausted",
              maxAttempts: ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS,
            })
          : buildIssueReviewCloseoutWakeupOptions({
              ...reviewer,
              contextSource: "issue.review_closeout_missing",
              maxAttempts: passiveClosure.maxAttempts,
            });
        const reviewerRun = await enqueueWakeup(issue.reviewerAgentId, {
          ...options,
          idempotencyKey,
          originTerminalRunId: run.id,
          terminalIssueAudit: {
            sourceRun: run,
            issue,
            eventType,
            action: eventType,
            actorId,
            level: "warn",
            message,
            details: { ...details },
          },
          startImmediately: false,
        });
        await assertDurableReviewerWake({ agentId: issue.reviewerAgentId, idempotencyKey, run: reviewerRun });
      }

      const event = {
        eventType,
        idempotencyKey: `terminal-issue-effect:${run.id}:${eventType}`,
        stream: "system",
        level: "warn",
      };
      await appendRunEvent(run, { ...event, message, payload });
      if (kind === "queued") {
        const { followupRunId: _, ...mirrorPayload } = payload;
        await appendRunEvent(passiveClosure.run, {
          ...event,
          message: `Passive follow-up queued because run ${run.id} ended without issue close-out`,
          payload: mirrorPayload,
        });
      }
      await logActivity(db, {
        orgId: issue.orgId,
        actorType: "system",
        actorId,
        action: eventType,
        entityType: "issue",
        entityId: issue.id,
        agentId: run.agentId,
        runId: run.id,
        idempotencyKey: `${run.id}:${eventType}`,
        details,
      });
    }

    if (outcome.releaseSourceAfterEffects && passiveClosure?.issue) {
      await db.transaction(async (tx) => {
        const released = await tx
          .update(issues)
          .set({
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: new Date(),
          })
          .where(and(
            eq(issues.id, passiveClosure.issue.id),
            eq(issues.executionRunId, run.id),
          ))
          .returning({ id: issues.id })
          .then((rows: Array<{ id: string }>) => rows[0] ?? null);
        if (released) {
          await writeDurableReleaseAudit(tx, "issue.execution_released", passiveClosure.issue, {
            issueId: passiveClosure.issue.id,
            sourceRunId: run.id,
            reason: passiveClosure.kind,
          });
        }
      });
    }

    const promotedRun = outcome.promotedRun;
    if (!promotedRun) return;

    publishLiveEvent(heartbeatCore.queuedRunEvent(promotedRun));

    if (opts?.startNext !== false) await startNextQueuedRunForAgent(promotedRun.agentId);
  }

  return { releaseIssueExecutionAndPromote };
}
