import { logger } from "../middleware/logger.js";
import type { IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";

export interface IssueReviewWakeupDeps {
  wakeup: IssueAssignmentWakeupDeps["wakeup"];
}

export type IssueReviewWakeupMutation =
  | "status_to_in_review"
  | "status_to_blocked"
  | "reviewer_changed_in_review"
  | "reviewer_changed_blocked"
  | "create_in_review";
export type IssueConvergenceReviewWakeupMutation = "convergence_escalation";
export type IssueReviewCloseoutWakeupMutation = "review_outcome_missing";

type IssueReviewWakeupIssue = {
  id: string;
  identifier?: string | null;
  title: string;
  description?: string | null;
  status: string;
  priority?: string | null;
};

function buildIssueSnapshot(issue: IssueReviewWakeupIssue) {
  return {
    id: issue.id,
    identifier: issue.identifier ?? null,
    title: issue.title,
    description: issue.description,
    status: issue.status,
    priority: issue.priority,
  };
}

type ReviewRequest = {
  issue: IssueReviewWakeupIssue;
  contextSource: string;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
};

type ReviewProgress = {
  originRunId: string;
  previousRunId: string;
  attempts: number;
  maxAttempts: number;
};

function reviewOptions<M extends string, P extends object, C extends object>(
  input: ReviewRequest,
  reason: string,
  mutation: M,
  payload: P,
  context: C,
) {
  return {
    source: "review" as const,
    triggerDetail: "system" as const,
    reason,
    payload: { issueId: input.issue.id, mutation, ...payload },
    requestedByActorType: input.requestedByActorType,
    requestedByActorId: input.requestedByActorId ?? null,
    contextSnapshot: {
      issueId: input.issue.id,
      source: input.contextSource,
      wakeSource: "review",
      wakeReason: reason,
      role: "reviewer",
      issue: buildIssueSnapshot(input.issue),
      ...context,
    },
  };
}

export function buildIssueReviewWakeupOptions(input: ReviewRequest & { mutation: IssueReviewWakeupMutation }) {
  const blockedInstructions =
    input.issue.status === "blocked"
      ? "The issue is blocked and has been routed to you as reviewer. Decide whether to confirm this as a human/external blocker, request changes, approve, or keep a specific follow-up open. If you confirm the blocker with `blocked`, write the next human action clearly in the review comment; Rudder will record the blocked reviewer decision and remove it from repeated reviewer pickup until the board changes the issue."
      : "The issue is ready for review.";
  return reviewOptions(input, "issue_review_requested", input.mutation, {}, {
    reviewInstructions:
      `${blockedInstructions} Record one structured reviewer decision before exiting: approve, request_changes, needs_followup, or blocked. Use ` +
      "`rudder issue review`; do not rely on a free-form comment as the durable outcome. Do not take over implementation unless explicitly asked.",
  });
}

function reviewProgress({ originRunId, previousRunId, attempts, maxAttempts }: ReviewProgress) {
  return { originRunId, previousRunId, attempts, maxAttempts };
}

export function buildIssueConvergenceReviewWakeupOptions(
  input: ReviewRequest & ReviewProgress & { mutation?: IssueConvergenceReviewWakeupMutation },
) {
  const mutation = input.mutation ?? "convergence_escalation";
  const progress = reviewProgress(input);
  return reviewOptions(input, "issue_convergence_review_requested", mutation, progress, {
    convergenceReview: progress,
    reviewInstructions:
      "The assignee did not converge this issue after passive follow-up. Review the thread and decide the next step: request changes, mark blocked, escalate or reassign, or mark done only if the evidence is sufficient.",
  });
}

export function buildIssueReviewCloseoutWakeupOptions(
  input: ReviewRequest & ReviewProgress & { mutation?: IssueReviewCloseoutWakeupMutation },
) {
  const mutation = input.mutation ?? "review_outcome_missing";
  const progress = reviewProgress(input);
  const { originRunId, previousRunId, attempts, maxAttempts } = progress;
  return reviewOptions(input, "issue_review_closeout_missing", mutation, progress, {
    reviewCloseout: { originRunId, previousRunId, attempt: attempts, maxAttempts },
    reviewInstructions:
      "Your previous reviewer run ended without a structured decision. Inspect the current issue state and record exactly one outcome with `rudder issue review --decision approve|request_changes|needs_followup|blocked --comment-file <path>`.",
  });
}

export function queueIssueReviewWakeup(input: ReviewRequest & {
  heartbeat: IssueReviewWakeupDeps;
  issue: IssueReviewWakeupIssue & { reviewerAgentId: string | null };
  mutation: IssueReviewWakeupMutation;
  actorAgentId?: string | null;
  rethrowOnError?: boolean;
}) {
  if (!input.issue.reviewerAgentId || (input.issue.status !== "in_review" && input.issue.status !== "blocked")) return;
  if (input.actorAgentId && input.issue.reviewerAgentId === input.actorAgentId) return;

  return input.heartbeat
    .wakeup(input.issue.reviewerAgentId, buildIssueReviewWakeupOptions(input))
    .catch((err) => {
      logger.warn({ err, issueId: input.issue.id }, "failed to wake reviewer on issue review request");
      if (input.rethrowOnError) throw err;
      return null;
    });
}
