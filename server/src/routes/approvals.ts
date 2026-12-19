import { issueLabels, issues, labels, type Db } from "@rudderhq/db";
import {
  addApprovalCommentSchema,
  createApprovalSchema,
  requestApprovalRevisionSchema,
  resolveApprovalSchema,
  resubmitApprovalSchema,
} from "@rudderhq/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Router, type Request, type Response } from "express";
import { forbidden, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import { redactApprovalPayload } from "../redaction.js";
import { approvalReadIdentity, approvalStatusQuery, sendApprovalRead } from "../services/approval-read-bridge.js";
import {
  accessService,
  approvalService,
  chatService,
  goalService,
  heartbeatService,
  issueApprovalService,
  issueService,
  logActivity,
  secretService,
} from "../services/index.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import {
  wakeIssueAssigneeAfterChatConversion,
  type ChatConvertedIssue,
} from "./chat-issue-assignment-wakeup.js";

function isChatConvertedIssue(value: unknown): value is ChatConvertedIssue & { identifier?: string | null } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { orgId?: unknown }).orgId === "string" &&
    typeof (value as { title?: unknown }).title === "string" &&
    typeof (value as { status?: unknown }).status === "string" &&
    (
      (value as { assigneeAgentId?: unknown }).assigneeAgentId === null ||
      typeof (value as { assigneeAgentId?: unknown }).assigneeAgentId === "string"
    )
  );
}

function isOrganizationBrandingChatOperationApproval(approval: {
  type: string;
  payload: Record<string, unknown>;
}) {
  if (approval.type !== "chat_operation") return false;
  const rawProposal = approval.payload.operationProposal;
  const proposal = rawProposal && typeof rawProposal === "object" && !Array.isArray(rawProposal)
    ? rawProposal as Record<string, unknown>
    : approval.payload;
  const patch = proposal.patch;
  return proposal.targetType === "organization"
    && Boolean(patch && typeof patch === "object" && !Array.isArray(patch)
      && (Object.prototype.hasOwnProperty.call(patch, "brandColor")
        || Object.prototype.hasOwnProperty.call(patch, "logoAssetId")));
}

export interface ApprovalRouteOptions {
  /** Rust's public listener owns the migrated read-only Approval endpoints. */
  nativeApprovalReads?: boolean;
}

export function approvalRoutes(
  db: Db,
  rustFoundationBridge?: RustFoundationBridge,
  options: ApprovalRouteOptions = {},
) {
  const router = Router();
  const svc = approvalService(db);
  const access = accessService(db);
  const heartbeat = heartbeatService(db);
  const goalsSvc = goalService(db);
  const chatsSvc = chatService(db, undefined, rustFoundationBridge);
  const issueApprovalsSvc = issueApprovalService(db);
  const issuesSvc = issueService(db);
  const secretsSvc = secretService(db);
  const strictSecretsMode = process.env.RUDDER_SECRETS_STRICT_MODE === "true";

  type Approval = NonNullable<Awaited<ReturnType<typeof svc.getById>>>;

  function proposedIssueFrom(payload: Record<string, unknown>) {
    const issue = payload?.proposedIssue;
    return issue && typeof issue === "object" && !Array.isArray(issue) ? issue as Record<string, unknown> : null;
  }

  function hasValue(value: unknown) {
    return typeof value === "string" && value.trim().length > 0;
  }

  async function assertCanApproveChatIssueConversion(req: Request, approval: Pick<Approval, "orgId" | "payload">) {
    const issue = proposedIssueFrom(approval.payload);
    const hasAssignee = hasValue(issue?.assigneeAgentId) || hasValue(issue?.assigneeUserId);
    const hasUnassignedReason = hasValue(issue?.assigneeUnassignedReason);
    if (hasAssignee && hasUnassignedReason) {
      throw unprocessable("Issue proposals with an owner must not also include assigneeUnassignedReason");
    }
    if (!hasAssignee && !hasUnassignedReason) {
      throw unprocessable("Issue proposals without an owner must include assigneeUnassignedReason");
    }
    if (!hasAssignee && !hasValue(issue?.reviewerAgentId) && !hasValue(issue?.reviewerUserId)) return;
    assertCompanyAccess(req, approval.orgId);
    if (req.actor.type === "board" && (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin)) return;
    const allowed = await access.canUser(approval.orgId, req.actor.userId, "tasks:assign");
    if (!allowed) throw forbidden("Missing permission: tasks:assign");
  }

  async function assertChatIssueProposalLabelsIfNeeded(approval: { orgId: string; payload: Record<string, unknown> }) {
    const proposedByAgentId = typeof approval.payload.proposedByAgentId === "string"
      ? approval.payload.proposedByAgentId.trim()
      : "";
    if (!proposedByAgentId) return;

    const proposedIssue = proposedIssueFrom(approval.payload);
    const labelIds = Array.isArray(proposedIssue?.labelIds)
      ? proposedIssue.labelIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    if (labelIds.length > 0) {
      const uniqueLabelIds = [...new Set(labelIds)];
      const existingLabels = await db
        .select({ id: labels.id })
        .from(labels)
        .where(and(eq(labels.orgId, approval.orgId), inArray(labels.id, uniqueLabelIds)));
      if (existingLabels.length !== uniqueLabelIds.length) {
        throw unprocessable("One or more labels are invalid for this organization");
      }
      return;
    }

    const parentId = typeof proposedIssue?.parentId === "string" ? proposedIssue.parentId.trim() : "";
    if (parentId) {
      const parentLabelRows = await db
        .select({ labelId: issueLabels.labelId })
        .from(issueLabels)
        .innerJoin(issues, eq(issueLabels.issueId, issues.id))
        .where(and(eq(issues.id, parentId), eq(issues.orgId, approval.orgId), eq(issueLabels.orgId, approval.orgId)))
        .limit(1);
      if (parentLabelRows.length > 0) return;
    }

    const [labelCountRow] = await db
      .select({ count: sql<number>`count(*)` })
      .from(labels)
      .where(eq(labels.orgId, approval.orgId));
    const labelCount = Number(labelCountRow?.count ?? 0);
    if (labelCount < 5) return;

    throw unprocessable(
      `当前组织有 ${labelCount} 个 labels，agent 创建 issue 需要选择至少一个 label`,
      {
        code: "agent_issue_label_required",
        labelCount,
      },
    );
  }

  function readApproval(operation: "detail" | "issues") {
    return async (req: Request, res: Response) => {
      const approval = await approvalReadIdentity(db, "approval", req.params.id as string);
      if (!approval) {
        res.status(404).json({ error: "Approval not found" });
        return;
      }
      assertCompanyAccess(req, approval.orgId);
      await sendApprovalRead(res, rustFoundationBridge, req.actor, approval.orgId, {
        operation,
        targetId: approval.id,
      }, db);
    };
  }

  async function approvalForRequest(req: Request, res: Response) {
    const approval = await svc.getById(req.params.id as string);
    if (!approval) {
      res.status(404).json({ error: "Approval not found" });
      return null;
    }
    assertCompanyAccess(req, approval.orgId);
    return approval;
  }

  function logBoardApproval(
    approval: Pick<Approval, "orgId" | "id">,
    actorId: string,
    action: string,
    details: Record<string, unknown>,
    idempotencyKey?: string,
  ) {
    return logActivity(db, {
      orgId: approval.orgId,
      actorType: "user",
      actorId,
      action,
      entityType: "approval",
      entityId: approval.id,
      details,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
  }

  async function decideGoalChange(req: Request, res: Response, pending: Approval, decision: "approve" | "reject") {
    const id = req.params.id as string;
    const proposalId = pending.payload?.proposalId;
    if (typeof proposalId !== "string" || !proposalId) {
      throw unprocessable("Goal change approval is missing its proposal reference");
    }
    const actorId = req.actor.userId ?? "board";
    const { proposal, dispatch } = await goalsSvc.decideChangeProposal(proposalId, {
      decision,
      note: req.body.decisionNote,
    }, actorId);
    await heartbeat.wakeup(dispatch.ownerAgentId, {
      existingWakeupRequestId: dispatch.wakeupRequestId,
      source: dispatch.source,
      triggerDetail: dispatch.triggerDetail,
      reason: dispatch.reason,
      payload: dispatch.payload,
      contextSnapshot: dispatch.contextSnapshot,
      requestedByActorType: dispatch.requestedByActorType,
      requestedByActorId: dispatch.requestedByActorId,
      idempotencyKey: dispatch.idempotencyKey,
    });
    const approval = await svc.getById(id);
    if (!approval) throw unprocessable("Goal change approval disappeared after its decision");
    const approved = decision === "approve";
    await logActivity(db, {
      orgId: approval.orgId,
      actorType: "user",
      actorId,
      action: approved ? "goal.change_approved" : "goal.change_rejected",
      entityType: "goal",
      entityId: proposal.goalId,
      details: {
        approvalId: id,
        proposalId,
        status: proposal.status,
        ...(approved ? { appliedRevision: proposal.appliedRevision } : {}),
      },
      idempotencyKey: `goal-change-decision:${proposalId}:${decision}`,
    });
    await logBoardApproval(approval, actorId, approved ? "approval.approved" : "approval.rejected", {
      type: approval.type,
      requestedByAgentId: approval.requestedByAgentId,
    }, `goal-change-approval:${proposalId}:${decision}`);
    res.json(redactApprovalPayload(approval));
  }

  type LinkedIssue = NonNullable<Awaited<ReturnType<typeof issuesSvc.update>>>;

  async function wakeAfterApproval(
    req: Request,
    approval: Pick<Approval, "orgId" | "id" | "status">,
    target: { agentId: string; issue: LinkedIssue } | { agentId: string; issueIds: string[] },
  ) {
    const { agentId } = target;
    const issue = "issue" in target ? target.issue : null;
    const issueIds = "issueIds" in target ? target.issueIds : undefined;
    const issueId = issue ? issue.id : issueIds?.[0] ?? null;
    const common = { approvalId: approval.id, approvalStatus: approval.status, issueId };
    const details = issue
      ? { issueId, assigneeAgentId: agentId }
      : { requesterAgentId: agentId, linkedIssueIds: issueIds };
    try {
      const wakeRun = await heartbeat.wakeup(agentId, {
        source: issue ? "assignment" : "automation",
        triggerDetail: "system",
        reason: "approval_approved",
        payload: { ...common, ...(issue ? { mutation: "approval_approved" } : { issueIds }) },
        requestedByActorType: "user",
        requestedByActorId: req.actor.userId ?? "board",
        contextSnapshot: {
          source: "approval.approved",
          ...common,
          taskId: issueId,
          wakeReason: "approval_approved",
          ...(issue ? {
            wakeSource: "assignment",
            issue: {
              id: issue.id,
              title: issue.title,
              description: issue.description,
              status: issue.status,
              priority: issue.priority,
            },
          } : { issueIds }),
        },
      });
      const action = issue ? "approval.linked_issue_assignee_wakeup_queued" : "approval.requester_wakeup_queued";
      await logBoardApproval(approval, req.actor.userId ?? "board", action, {
        ...details,
        wakeRunId: wakeRun?.id ?? null,
      });
    } catch (err) {
      logger.warn(
        { err, approvalId: approval.id, ...(issue ? details : { requestedByAgentId: agentId }) },
        issue ? "failed to queue linked issue assignee wakeup after approval" : "failed to queue requester wakeup after approval",
      );
      const action = issue ? "approval.linked_issue_assignee_wakeup_failed" : "approval.requester_wakeup_failed";
      await logBoardApproval(approval, req.actor.userId ?? "board", action, {
        ...details,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!options.nativeApprovalReads) {
    router.get("/orgs/:orgId/approvals", async (req, res) => {
      const orgId = req.params.orgId as string;
      assertCompanyAccess(req, orgId);
      await sendApprovalRead(res, rustFoundationBridge, req.actor, orgId, {
        operation: "list",
        status: approvalStatusQuery(req.query.status),
      }, db);
    });
    router.get("/approvals/:id", readApproval("detail"));
  }

  router.post("/orgs/:orgId/approvals", validate(createApprovalSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const rawIssueIds = req.body.issueIds;
    const issueIds = Array.isArray(rawIssueIds)
      ? rawIssueIds.filter((value: unknown): value is string => typeof value === "string")
      : [];
    const uniqueIssueIds = Array.from(new Set(issueIds));
    const { issueIds: _issueIds, ...approvalInput } = req.body;
    const normalizedPayload =
      approvalInput.type === "hire_agent"
        ? await secretsSvc.normalizeHireApprovalPayloadForPersistence(
            orgId,
            approvalInput.payload,
            { strictMode: strictSecretsMode },
          )
        : approvalInput.payload;

    const actor = getActorInfo(req);
    const approval = await svc.create(orgId, {
      ...approvalInput,
      payload: normalizedPayload,
      requestedByUserId: actor.actorType === "user" ? actor.actorId : null,
      requestedByAgentId:
        approvalInput.requestedByAgentId ?? (actor.actorType === "agent" ? actor.actorId : null),
      status: "pending",
      decisionNote: null,
      decidedByUserId: null,
      decidedAt: null,
      updatedAt: new Date(),
    });

    if (uniqueIssueIds.length > 0) {
      const links = await issueApprovalsSvc.linkManyForApproval(approval.id, uniqueIssueIds, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });
      for (const link of links) {
        await logActivity(db, {
          orgId,
          ...actor,
          action: "issue.approval_linked",
          entityType: "issue",
          entityId: link.issueId,
          details: {
            approvalId: approval.id,
            linkCreatedAt: link.createdAt.toISOString(),
          },
        });
      }
    }

    await logActivity(db, {
      orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.created",
      entityType: "approval",
      entityId: approval.id,
      details: { type: approval.type, issueIds: uniqueIssueIds },
    });

    res.status(201).json(redactApprovalPayload(approval));
  });

  if (!options.nativeApprovalReads) {
    router.get("/approvals/:id/issues", readApproval("issues"));
  }

  router.post("/approvals/:id/approve", validate(resolveApprovalSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const pendingApproval = await svc.getById(id);
    if (pendingApproval) assertCompanyAccess(req, pendingApproval.orgId);
    if (
      pendingApproval?.status === "approved"
      && isOrganizationBrandingChatOperationApproval(pendingApproval)
    ) {
      const actorId = req.actor.userId ?? "board";
      if (pendingApproval.decidedByUserId && pendingApproval.decidedByUserId !== actorId) {
        throw forbidden("Only the authenticated approver can resume this Rust-backed Chat branding change");
      }
      const recovered = await chatsSvc.applyApprovedApproval(pendingApproval, actorId, req.actor, { recoveryOnly: true });
      if (recovered) {
        await logBoardApproval(pendingApproval, actorId, "approval.approved", {
          type: pendingApproval.type,
          requestedByAgentId: pendingApproval.requestedByAgentId,
        }, `approval-approved:${pendingApproval.id}`);
      }
      res.json(redactApprovalPayload(pendingApproval));
      return;
    }
    const payloadOverride =
      pendingApproval?.type === "chat_issue_creation"
      && req.body.payload
      && typeof req.body.payload === "object"
      && !Array.isArray(req.body.payload)
        ? (req.body.payload as Record<string, unknown>)
        : undefined;
    const approvalForValidation = pendingApproval && payloadOverride
      ? { ...pendingApproval, payload: payloadOverride }
      : pendingApproval;
    if (pendingApproval?.type === "goal_change") {
      return decideGoalChange(req, res, pendingApproval, "approve");
    }
    if (approvalForValidation?.type === "chat_issue_creation") {
      await assertCanApproveChatIssueConversion(req, approvalForValidation);
      await assertChatIssueProposalLabelsIfNeeded(approvalForValidation);
    }
    if (
      pendingApproval?.status === "pending"
      && isOrganizationBrandingChatOperationApproval(pendingApproval)
    ) {
      await chatsSvc.validateApprovedApproval(pendingApproval, req.actor);
    }
    const { approval, applied } = await svc.approve(
      id,
      pendingApproval?.type === "chat_operation"
        ? req.actor.userId ?? "board"
        : req.body.decidedByUserId ?? "board",
      req.body.decisionNote,
      payloadOverride,
    );

    if (applied) {
      const chatAppliedIssue = await chatsSvc.applyApprovedApproval(approval, req.actor.userId ?? "board", req.actor);

      if (approval.type === "chat_issue_creation" && isChatConvertedIssue(chatAppliedIssue)) {
        await wakeIssueAssigneeAfterChatConversion({
          db,
          heartbeat,
          issue: chatAppliedIssue,
          reason: "issue_assigned",
          mutation: "chat_approval_approved",
          contextSource: "chat.approval_approved",
          requestedByActorType: "user",
          requestedByActorId: req.actor.userId ?? "board",
          activityAction: "chat.issue_assignee_wakeup_queued",
          activityEntityType: "chat",
          activityEntityId:
            typeof approval.payload?.chatConversationId === "string" ? approval.payload.chatConversationId : approval.id,
          activityDetails: {
            approvalId: approval.id,
            issueIdentifier: chatAppliedIssue.identifier ?? null,
          },
          logActivityFn: logActivity,
        });
      }
      const linkedIssues = await issueApprovalsSvc.listIssuesForApproval(approval.id);
      const linkedIssueIds = linkedIssues.map((issue) => issue.id);
      const reactivatedLinkedIssueIds: string[] = [];

      for (const linkedIssue of linkedIssues) {
        if (linkedIssue.status !== "blocked") continue;

        const nextStatus = linkedIssue.assigneeAgentId || linkedIssue.assigneeUserId ? "in_progress" : "todo";
        const updatedIssue = await issuesSvc.update(linkedIssue.id, { status: nextStatus });
        if (!updatedIssue) continue;
        reactivatedLinkedIssueIds.push(updatedIssue.id);

        await logActivity(db, {
          orgId: approval.orgId,
          actorType: "user",
          actorId: req.actor.userId ?? "board",
          action: "issue.updated",
          entityType: "issue",
          entityId: updatedIssue.id,
          details: {
            status: updatedIssue.status,
            source: "approval.approved",
            approvalId: approval.id,
            identifier: updatedIssue.identifier,
            _previous: { status: "blocked" },
          },
        });

        if (updatedIssue.assigneeAgentId && updatedIssue.assigneeAgentId !== approval.requestedByAgentId) {
          await wakeAfterApproval(req, approval, { agentId: updatedIssue.assigneeAgentId, issue: updatedIssue });
        }
      }

      await logBoardApproval(approval, req.actor.userId ?? "board", "approval.approved", {
        type: approval.type,
        requestedByAgentId: approval.requestedByAgentId,
        linkedIssueIds,
        reactivatedLinkedIssueIds,
      }, `approval-approved:${approval.id}`);

      if (approval.requestedByAgentId) {
        await wakeAfterApproval(req, approval, { agentId: approval.requestedByAgentId, issueIds: linkedIssueIds });
      }
    }

    res.json(redactApprovalPayload(approval));
  });

  router.post("/approvals/:id/reject", validate(resolveApprovalSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const pendingApproval = await svc.getById(id);
    if (pendingApproval) assertCompanyAccess(req, pendingApproval.orgId);
    if (pendingApproval?.type === "goal_change") {
      return decideGoalChange(req, res, pendingApproval, "reject");
    }
    const { approval, applied } = await svc.reject(
      id,
      req.body.decidedByUserId ?? "board",
      req.body.decisionNote,
    );

    if (applied) {
      await logBoardApproval(approval, req.actor.userId ?? "board", "approval.rejected", { type: approval.type });
    }

    res.json(redactApprovalPayload(approval));
  });

  router.post(
    "/approvals/:id/request-revision",
    validate(requestApprovalRevisionSchema),
    async (req, res) => {
      assertBoard(req);
      const id = req.params.id as string;
      const existing = await svc.getById(id);
      if (existing?.type === "goal_change") {
        throw unprocessable("Reject this Goal update with feedback so the Owner can submit a new proposal");
      }
      const approval = await svc.requestRevision(
        id,
        req.body.decidedByUserId ?? "board",
        req.body.decisionNote,
      );

      await logBoardApproval(approval, req.actor.userId ?? "board", "approval.revision_requested", { type: approval.type });

      res.json(redactApprovalPayload(approval));
    },
  );

  router.post("/approvals/:id/resubmit", validate(resubmitApprovalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await approvalForRequest(req, res);
    if (!existing) return;
    if (existing.type === "goal_change") {
      throw unprocessable("A rejected Goal update requires a new proposal and approval");
    }

    if (req.actor.type === "agent" && req.actor.agentId !== existing.requestedByAgentId) {
      res.status(403).json({ error: "Only requesting agent can resubmit this approval" });
      return;
    }

    const normalizedPayload = req.body.payload
      ? existing.type === "hire_agent"
        ? await secretsSvc.normalizeHireApprovalPayloadForPersistence(
            existing.orgId,
            req.body.payload,
            { strictMode: strictSecretsMode },
          )
        : req.body.payload
      : undefined;
    const approval = await svc.resubmit(id, normalizedPayload);
    const actor = getActorInfo(req);
    await logActivity(db, {
      orgId: approval.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.resubmitted",
      entityType: "approval",
      entityId: approval.id,
      details: { type: approval.type },
    });
    res.json(redactApprovalPayload(approval));
  });

  router.get("/approvals/:id/comments", async (req, res) => {
    const id = req.params.id as string;
    const approval = await approvalForRequest(req, res);
    if (!approval) return;
    const comments = await svc.listComments(id);
    res.json(comments);
  });

  router.post("/approvals/:id/comments", validate(addApprovalCommentSchema), async (req, res) => {
    const id = req.params.id as string;
    const approval = await approvalForRequest(req, res);
    if (!approval) return;
    const actor = getActorInfo(req);
    const comment = await svc.addComment(id, req.body.body, {
      agentId: actor.agentId ?? undefined,
      userId: actor.actorType === "user" ? actor.actorId : undefined,
    });

    await logActivity(db, {
      orgId: approval.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.comment_added",
      entityType: "approval",
      entityId: approval.id,
      details: { commentId: comment.id },
    });

    res.status(201).json(comment);
  });

  return router;
}
