/**
 * @fileoverview Issue REST routes for board and agent access to issue lists,
 * details, comments, labels, attachments, work products, and mutations.
 *
 * @see doc/product/domains/issues/surfaces.md - issue UI and API surfaces
 * @see doc/product/workflows/issue-intake-to-completion.md - issue lifecycle workflow
 * @see doc/product/domains/work-routing/ownership-and-assignment.md - assignee and reviewer routing
 */
import type { Db } from "@rudderhq/db";
import {
  createIssueWorkProductSchema,
  isUuidLike,
  linkIssueApprovalSchema,
  parseShortRef,
  reorderIssueSchema,
  updateIssueWorkProductSchema,
  type IssueSearchField
} from "@rudderhq/shared";
import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { MAX_ATTACHMENT_BYTES } from "../attachment-types.js";
import { forbidden, HttpError, unauthorized, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { approvalReadIdentity, sendApprovalRead } from "../services/approval-read-bridge.js";
import { publicGoalView } from "../services/goals.js";
import {
  accessService,
  agentIssueCreationService,
  agentService,
  automationService,
  goalService,
  heartbeatService,
  issueApprovalService,
  issueService,
  logActivity,
  messengerService,
  projectService,
  runWorkspaceService,
  workProductService,
  type IssueSortDir,
  type IssueSortField,
} from "../services/index.js";
import { issueMetadataReadIdentity, sendIssueMetadataRead } from "../services/issue-metadata-read-bridge.js";
import { resolveIssueReference } from "../services/issue-references.js";
import { sendLabelWrite } from "../services/label-write-bridge.js";
import { sendMessengerState } from "../services/messenger-state-bridge.js";
import { organizationWorkspaceBrowserService } from "../services/organization-workspace-browser.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import type { StorageService } from "../storage/types.js";
import { registerAgentIssueCreationRoutes } from "./agent-issue-creation.js";
import { assertBoard, assertCompanyAccess, getActorInfo, getAuthorizedOrgScope } from "./authz.js";
import { registerIssueCommentAttachmentRoutes } from "./issues.comments-attachments.js";
import { normalizeIssueRunWorkspaceFields, registerIssueMutationRoutes } from "./issues.mutations.js";

const MAX_ISSUE_COMMENT_LIMIT = 500;
const MAX_ISSUE_LIST_LIMIT = 500;
const ISSUE_SEARCH_FIELDS = new Set<IssueSearchField>(["title", "description", "comment"]);
const ISSUE_SORT_FIELDS = new Set<IssueSortField>(["manual", "status", "priority", "title", "created", "updated"]);

function positiveIntegerQuery(value: unknown, max: number): number | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return undefined;
  return Math.min(max, parsed);
}

function nonNegativeIntegerQuery(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

function issueSortFieldQuery(value: unknown): IssueSortField | undefined {
  return typeof value === "string" && ISSUE_SORT_FIELDS.has(value as IssueSortField)
    ? value as IssueSortField
    : undefined;
}

function issueSortDirQuery(value: unknown): IssueSortDir | undefined {
  return value === "asc" || value === "desc" ? value : undefined;
}

function createIssueRouteHelpers(db: Db, svc: ReturnType<typeof issueService>) {
  async function issueForRequest(req: Request, res: Response, id: string) {
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return null;
    }
    assertCompanyAccess(req, issue.orgId);
    return issue;
  }

  function logIssueActivity(
    issue: { orgId: string; id: string },
    actor: ReturnType<typeof getActorInfo>,
    action: string,
    details?: Record<string, unknown>,
  ) {
    return logActivity(db, {
      orgId: issue.orgId,
      ...actor,
      action,
      entityType: "issue",
      entityId: issue.id,
      ...(details === undefined ? {} : { details }),
    });
  }

  return { issueForRequest, logIssueActivity };
}

export type IssueRouteHelpers = ReturnType<typeof createIssueRouteHelpers>;

export interface IssueRouteOptions {
  /**
   * Compatibility bit for Rust public ingress. The production router passes this
   * when Rust ingress is selected; it gates the migrated Issue Core handlers as
   * well as the approval reads until ingress-off compatibility is retired.
   */
  nativeApprovalReads?: boolean;
}

export function issueRoutes(
  db: Db,
  storage: StorageService,
  rustFoundationBridge?: RustFoundationBridge,
  options: IssueRouteOptions = {},
) {
  const router = Router();
  const nativePublicIssueIngress = options.nativeApprovalReads === true;
  const svc = issueService(db, storage);
  const issueHelpers = createIssueRouteHelpers(db, svc);
  const { issueForRequest, logIssueActivity } = issueHelpers;
  const messengerSvc = messengerService(db);
  const access = accessService(db);
  const heartbeat = heartbeatService(db);
  const agentsSvc = agentService(db);
  const projectsSvc = projectService(db);
  const goalsSvc = goalService(db);
  const issueApprovalsSvc = issueApprovalService(db);
  const executionWorkspacesSvc = runWorkspaceService(db);
  const workProductsSvc = workProductService(db);
  const automationsSvc = automationService(db);
  const agentIssueCreationSvc = agentIssueCreationService(db);
  const workspaceBrowser = organizationWorkspaceBrowserService(db);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
  });

  function withContentPath<T extends { id: string }>(attachment: T) {
    return {
      ...attachment,
      contentPath: `/api/attachments/${attachment.id}/content`,
    };
  }

  async function runSingleFileUpload(req: Request, res: Response) {
    await new Promise<void>((resolve, reject) => {
      upload.single("file")(req, res, (err: unknown) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async function issueForApprovalLink(req: Request, res: Response, id: string) {
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return null;
    }
    return await assertCanManageIssueApprovalLinks(req, res, issue.orgId) ? issue : null;
  }

  async function assertCanManageIssueApprovalLinks(req: Request, res: Response, orgId: string) {
    assertCompanyAccess(req, orgId);
    if (req.actor.type === "board") return true;
    if (!req.actor.agentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    const actorAgent = await agentsSvc.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.orgId !== orgId) {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
    if (actorAgent.role === "ceo" || Boolean(actorAgent.permissions?.canCreateAgents)) return true;
    res.status(403).json({ error: "Missing permission to link approvals" });
    return false;
  }

  function canCreateAgentsLegacy(agent: { permissions: Record<string, unknown> | null | undefined; role: string }) {
    if (agent.role === "ceo") return true;
    if (!agent.permissions || typeof agent.permissions !== "object") return false;
    return Boolean((agent.permissions as Record<string, unknown>).canCreateAgents);
  }

  async function assertCanAssignTasks(req: Request, orgId: string) {
    assertCompanyAccess(req, orgId);
    if (req.actor.type === "board") {
      if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
      const allowed = await access.canUser(orgId, req.actor.userId, "tasks:assign");
      if (!allowed) throw forbidden("Missing permission: tasks:assign");
      return;
    }
    if (req.actor.type === "agent") {
      if (!req.actor.agentId) throw forbidden("Agent authentication required");
      const allowedByGrant = await access.hasPermission(orgId, "agent", req.actor.agentId, "tasks:assign");
      if (allowedByGrant) return;
      const actorAgent = await agentsSvc.getById(req.actor.agentId);
      if (actorAgent && actorAgent.orgId === orgId && canCreateAgentsLegacy(actorAgent)) return;
      throw forbidden("Missing permission: tasks:assign");
    }
    throw unauthorized();
  }

  function requireAgentRunId(req: Request, res: Response) {
    if (req.actor.type !== "agent") return null;
    const runId = req.actor.runId?.trim();
    if (runId) return runId;
    res.status(401).json({ error: "Agent run id required" });
    return null;
  }

  async function assertAgentRunCheckoutOwnership(
    req: Request,
    res: Response,
    issue: {
      id: string;
      orgId: string;
      status: string;
      assigneeAgentId: string | null;
      reviewerAgentId: string | null;
      checkoutRunId?: string | null;
      executionRunId?: string | null;
    },
    options: { allowBoundCollaborator?: boolean } = {},
  ) {
    if (req.actor.type !== "agent") return true;
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    async function logOwnershipRejected(reason: string, details?: Record<string, unknown>) {
      const actor = getActorInfo(req);
      await logIssueActivity(issue, actor, "issue.run_ownership_rejected", {
        reason,
        status: issue.status,
        assigneeAgentId: issue.assigneeAgentId,
        actorAgentId,
        actorRunId: actor.runId,
        ...details,
      });
    }
    const isAssignee = issue.assigneeAgentId === actorAgentId;
    const isReviewer = issue.reviewerAgentId === actorAgentId;
    if (!isAssignee && !isReviewer) {
      if (options.allowBoundCollaborator) {
        const runId = requireAgentRunId(req, res);
        if (!runId) {
          await logOwnershipRejected("missing_agent_run_id");
          return false;
        }
        return true;
      }
      await logOwnershipRejected("agent_not_current_assignee_or_reviewer");
      res.status(403).json({ error: "Agent is not the current assignee or reviewer" });
      return false;
    }
    // The current assignee/reviewer relationship is sufficient authority when
    // no checkout exists. Only an established assignee checkout is run-owned.
    if (issue.status !== "in_progress" || !isAssignee || !issue.checkoutRunId) return true;
    const runId = requireAgentRunId(req, res);
    if (!runId) {
      await logOwnershipRejected("missing_agent_run_id");
      return false;
    }
    if (!isUuidLike(runId)) {
      await logOwnershipRejected("invalid_agent_run_id");
      res.status(403).json({ error: "Run context is not valid for this issue" });
      return false;
    }
    let ownership;
    try {
      ownership = await svc.assertCheckoutOwner(issue.id, actorAgentId, runId);
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        await logOwnershipRejected("checkout_owner_conflict", {
          error: err.message,
          errorDetails: err.details,
        });
      }
      throw err;
    }
    if (ownership.adoptedFromRunId) {
      const actor = getActorInfo(req);
      await logIssueActivity(issue, actor, "issue.checkout_lock_adopted", {
        previousCheckoutRunId: ownership.adoptedFromRunId,
        checkoutRunId: runId,
        reason: "stale_checkout_run",
      });
    }
    return true;
  }

  function readIssueIdFromRunContext(contextSnapshot: unknown) {
    if (!contextSnapshot || typeof contextSnapshot !== "object") return null;
    const issueId = (contextSnapshot as Record<string, unknown>).issueId;
    return typeof issueId === "string" && issueId.trim() ? issueId.trim() : null;
  }

  async function resolveAgentIssueRunId(
    req: Request,
    res: Response,
    issue: {
      id: string;
      orgId: string;
      checkoutRunId?: string | null;
      executionRunId?: string | null;
    },
  ): Promise<{ ok: true; runId: string | null } | { ok: false }> {
    if (req.actor.type !== "agent") return { ok: true, runId: null };
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return { ok: false };
    }

    const runId = req.actor.runId?.trim();
    if (!runId) return { ok: true, runId: null };
    if (!isUuidLike(runId)) {
      res.status(403).json({ error: "Run context is not valid for this issue" });
      return { ok: false };
    }

    const run = await heartbeat.getRun(runId);
    const runIssueId = readIssueIdFromRunContext(run?.contextSnapshot);
    const runBoundToIssue =
      issue.checkoutRunId === runId ||
      issue.executionRunId === runId ||
      runIssueId === issue.id;

    if (
      !run ||
      run.orgId !== issue.orgId ||
      run.agentId !== actorAgentId ||
      !runBoundToIssue
    ) {
      res.status(403).json({ error: "Run context is not valid for this issue" });
      return { ok: false };
    }

    return { ok: true, runId };
  }

  async function normalizeIssueIdentifier(req: Request, rawId: string): Promise<string> {
    if (/^[A-Z][A-Z0-9]*-\d+$/i.test(rawId)) {
      const issue = await svc.getByIdentifier(rawId);
      if (issue) {
        return issue.id;
      }
    }
    const parsed = parseShortRef(rawId);
    if (parsed) {
      if (parsed.kind !== "issue") {
        throw unprocessable("Issue ID must be a UUID, issue identifier, or typed iss_<prefix> reference");
      }
      return resolveIssueReference(db, rawId, { orgIds: getAuthorizedOrgScope(req) });
    }
    if (/^[a-z]{3}_/i.test(rawId)) {
      throw unprocessable("Issue ID must be a UUID, issue identifier, or typed iss_<prefix> reference");
    }
    return rawId;
  }

  function requireIssueBoardUser(req: Request, res: Response) {
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return null;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "Board user context required" });
      return null;
    }
    return req.actor.userId;
  }

  function parseIssueSearchFields(raw: unknown): IssueSearchField[] | undefined {
    if (typeof raw !== "string") return undefined;
    const fields = raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry): entry is IssueSearchField => ISSUE_SEARCH_FIELDS.has(entry as IssueSearchField));
    return fields.length > 0 ? fields : undefined;
  }

  function issueHasReviewer(issue: { reviewerAgentId: string | null; reviewerUserId: string | null }) {
    return Boolean(issue.reviewerAgentId || issue.reviewerUserId);
  }

  function isReviewerAgentForIssue(actor: ReturnType<typeof getActorInfo>, issue: { reviewerAgentId: string | null }) {
    return actor.actorType === "agent" && Boolean(actor.agentId) && actor.agentId === issue.reviewerAgentId;
  }

  function canAgentCompleteIssue(actor: ReturnType<typeof getActorInfo>, issue: {
    status: string;
    assigneeAgentId: string | null;
    reviewerAgentId: string | null;
  }) {
    if (actor.actorType !== "agent") return true;
    if (!actor.agentId) return false;
    if (statusAcceptsReviewerDecision(issue.status) && isReviewerAgentForIssue(actor, issue)) return true;
    return issue.status === "in_progress" && issue.assigneeAgentId === actor.agentId;
  }

  function statusForReviewDecision(decision: string) {
    switch (decision) {
      case "approve":
        return "done";
      case "request_changes":
        return "in_progress";
      case "blocked":
        return "blocked";
      case "needs_followup":
        return "todo";
      default:
        return null;
    }
  }

  function statusAcceptsReviewerDecision(status: string) {
    return status === "in_review" || status === "blocked";
  }

  function commitSubject(message: string) {
    return message.split(/\r?\n/, 1)[0]?.trim() || message.trim();
  }

  // Resolve both direct issue URLs and scoped attachment references.
  const issueParam = (key: "id" | "issueId") =>
    async (req: Request, _res: Response, next: NextFunction, rawId: string) => {
      try {
        req.params[key] = await normalizeIssueIdentifier(req, rawId);
        next();
      } catch (error) {
        next(error);
      }
    };
  router.param("id", issueParam("id"));
  router.param("issueId", issueParam("issueId"));

  // Common malformed path when orgId is empty in "/api/orgs/{orgId}/issues".
  router.get("/issues", (_req, res) => {
    res.status(400).json({
      error: "Missing orgId in path. Use /api/orgs/{orgId}/issues.",
    });
  });

  if (!nativePublicIssueIngress) router.get("/orgs/:orgId/issues", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const userFilterKeys = [
      "assigneeUserId",
      "reviewerUserId",
      "touchedByUserId",
      "unreadForUserId",
      "followedByUserId",
      "involvedUserId",
    ] as const;
    const userFilters: Partial<Record<typeof userFilterKeys[number], string>> = {};
    for (const key of userFilterKeys) {
      const value = req.query[key] as string | undefined;
      if (value === "me" && (req.actor.type !== "board" || !req.actor.userId)) {
        res.status(403).json({ error: `${key}=me requires board authentication` });
        return;
      }
      userFilters[key] = value === "me" ? req.actor.userId : value;
    }

    const result = await svc.list(orgId, {
      status: req.query.status as string | undefined,
      assigneeAgentId: req.query.assigneeAgentId as string | undefined,
      participantAgentId: req.query.participantAgentId as string | undefined,
      reviewerAgentId: req.query.reviewerAgentId as string | undefined,
      ...userFilters,
      projectId: req.query.projectId as string | undefined,
      parentId: req.query.parentId as string | undefined,
      labelId: req.query.labelId as string | undefined,
      originKind: req.query.originKind as string | undefined,
      originId: req.query.originId as string | undefined,
      includeAutomationExecutions:
        req.query.includeAutomationExecutions === "true" || req.query.includeAutomationExecutions === "1",
      q: req.query.q as string | undefined,
      searchFields: parseIssueSearchFields(req.query.searchFields),
      limit: positiveIntegerQuery(req.query.limit, MAX_ISSUE_LIST_LIMIT),
      offset: nonNegativeIntegerQuery(req.query.offset),
      sortField: issueSortFieldQuery(req.query.sortField),
      sortDir: issueSortDirQuery(req.query.sortDir),
    });
    res.json(result);
  });

  if (!nativePublicIssueIngress) router.post("/orgs/:orgId/issues/reorder", validate(reorderIssueSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    assertBoard(req);
    const result = await svc.reorder(orgId, req.body);
    if (!result) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (result.previousStatus !== "cancelled" && result.issue.status === "cancelled") {
      const linkedRunIds = [result.previousExecutionRunId, result.previousCheckoutRunId].filter(
        (runId): runId is string => Boolean(runId),
      );
      if (linkedRunIds.length > 0) {
        await heartbeat.cancelIssueRuns(result.issue.id, { linkedRunIds });
      } else {
        await heartbeat.cancelIssueRuns(result.issue.id);
      }
    }
    const actor = getActorInfo(req);
    await logIssueActivity(result.issue, actor, "issue.reordered", {
      identifier: result.issue.identifier,
      status: result.issue.status,
      boardOrder: result.issue.boardOrder,
      previousIssueId: req.body.previousIssueId ?? null,
      nextIssueId: req.body.nextIssueId ?? null,
      position: req.body.position ?? null,
      _previous: {
        status: result.previousStatus,
        boardOrder: result.previousBoardOrder,
      },
    });
    res.json(result.issue);
  });

  router.get("/orgs/:orgId/issues/follows", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const userId = requireIssueBoardUser(req, res);
    if (!userId) return;
    await sendIssueMetadataRead(res, rustFoundationBridge, req.actor, orgId, {
      operation: "follows", boardUserContext: Boolean(userId),
    }, db);
  });

  if (!options.nativeApprovalReads) {
    router.get("/orgs/:orgId/labels", async (req, res) => {
      const orgId = req.params.orgId as string;
      assertCompanyAccess(req, orgId);
      await sendApprovalRead(res, rustFoundationBridge, req.actor, orgId, { operation: "labels" }, db);
    });
  }

  if (!nativePublicIssueIngress) router.post("/orgs/:orgId/labels", async (req, res) => {
    await sendLabelWrite(req, res, rustFoundationBridge, {
      operation: "create", reference: req.params.orgId as string, body: req.body,
    });
  });

  if (!nativePublicIssueIngress) router.patch("/labels/:labelId", async (req, res) => {
    await sendLabelWrite(req, res, rustFoundationBridge, {
      operation: "update", reference: req.params.labelId as string, body: req.body,
    });
  });

  if (!nativePublicIssueIngress) router.delete("/labels/:labelId", async (req, res) => {
    await sendLabelWrite(req, res, rustFoundationBridge, {
      operation: "delete", reference: req.params.labelId as string,
    });
  });

  if (!nativePublicIssueIngress) router.get("/issues/:id", async (req, res) => {
    const id = req.params.id as string;
    const issue = await issueForRequest(req, res, id);
    if (!issue) return;
    const [ancestors, project, goal, mentionedProjectIds] = await Promise.all([
      svc.getAncestors(issue.id),
      issue.projectId ? projectsSvc.getById(issue.projectId) : null,
      issue.goalId ? goalsSvc.getById(issue.goalId) : null,
      svc.findMentionedProjectIds(issue.id),
    ]);
    const mentionedProjects = mentionedProjectIds.length > 0
      ? await projectsSvc.listByIds(issue.orgId, mentionedProjectIds)
      : [];
    const currentRunWorkspace = issue.executionWorkspaceId
      ? await executionWorkspacesSvc.getById(issue.executionWorkspaceId)
      : null;
    const workProducts = await workProductsSvc.listForIssue(issue.id);
    res.json({
      ...issue,
      goalId: issue.goalId,
      ancestors,
      project: project ?? null,
      goal: goal ? publicGoalView(goal) : null,
      mentionedProjects,
      currentRunWorkspace,
      currentExecutionWorkspace: currentRunWorkspace,
      workProducts,
    });
  });

  router.get("/issues/:id/heartbeat-context", async (req, res) => {
    const id = req.params.id as string;
    const issue = await issueForRequest(req, res, id);
    if (!issue) return;

    const wakeCommentId =
      typeof req.query.wakeCommentId === "string" && req.query.wakeCommentId.trim().length > 0
        ? req.query.wakeCommentId.trim()
        : null;

    const resolvedWakeCommentId = wakeCommentId
      ? await svc.resolveCommentReference(issue.id, wakeCommentId)
      : null;

    const [ancestors, project, goal, commentCursor, wakeComment] = await Promise.all([
      svc.getAncestors(issue.id),
      issue.projectId ? projectsSvc.getById(issue.projectId) : null,
      issue.goalId ? goalsSvc.getById(issue.goalId) : null,
      svc.getCommentCursor(issue.id),
      resolvedWakeCommentId ? svc.getComment(resolvedWakeCommentId) : null,
    ]);

    res.json({
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        status: issue.status,
        priority: issue.priority,
        projectId: issue.projectId,
        goalId: issue.goalId,
        parentId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        updatedAt: issue.updatedAt,
      },
      ancestors: ancestors.map((ancestor: Awaited<ReturnType<typeof svc.getAncestors>>[number]) => ({
        id: ancestor.id,
        identifier: ancestor.identifier,
        title: ancestor.title,
        status: ancestor.status,
        priority: ancestor.priority,
      })),
      project: project
        ? {
            id: project.id,
            name: project.name,
            status: project.status,
            targetDate: project.targetDate,
          }
        : null,
      goal: goal
        ? {
            id: goal.id,
            title: goal.title,
            status: goal.status,
            level: goal.level,
            parentId: goal.parentId,
          }
        : null,
      commentCursor,
      wakeComment:
        wakeComment && wakeComment.issueId === issue.id
          ? wakeComment
          : null,
    });
  });

  router.get("/issues/:id/work-products", async (req, res) => {
    const id = req.params.id as string;
    const issue = await issueMetadataReadIdentity(db, id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.orgId);
    await sendIssueMetadataRead(res, rustFoundationBridge, req.actor, issue.orgId, {
      operation: "work-products", issueId: issue.id,
    }, db);
  });

  function sendRetiredIssueDocumentsResponse(_req: Request, res: Response) {
    res.status(410).json({
      error: "Issue documents have been retired. Use Project Library files and cite them from issue descriptions or comments.",
    });
  }

  router.get("/issues/:id/documents", sendRetiredIssueDocumentsResponse);

  router.get("/issues/:id/documents/:key", sendRetiredIssueDocumentsResponse);

  router.put("/issues/:id/documents/:key", sendRetiredIssueDocumentsResponse);

  router.get("/issues/:id/documents/:key/revisions", sendRetiredIssueDocumentsResponse);

  router.delete("/issues/:id/documents/:key", sendRetiredIssueDocumentsResponse);

  if (!nativePublicIssueIngress) router.post("/issues/:id/work-products", validate(createIssueWorkProductSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await issueForRequest(req, res, id);
    if (!issue) return;
    const body = normalizeIssueRunWorkspaceFields(req.body, "workProduct");
    const product = await workProductsSvc.createForIssue(issue.id, issue.orgId, {
      ...body,
      projectId: body.projectId ?? issue.projectId ?? null,
    });
    if (!product) {
      res.status(422).json({ error: "Invalid work product payload" });
      return;
    }
    const actor = getActorInfo(req);
    await logIssueActivity(issue, actor, "issue.work_product_created", {
      workProductId: product.id,
      type: product.type,
      provider: product.provider,
    });
    res.status(201).json(product);
  });

  async function workProductForRequest(req: Request, res: Response, id: string) {
    const product = await workProductsSvc.getById(id);
    if (!product) {
      res.status(404).json({ error: "Work product not found" });
      return null;
    }
    assertCompanyAccess(req, product.orgId);
    return product;
  }

  if (!nativePublicIssueIngress) router.patch("/work-products/:id", validate(updateIssueWorkProductSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await workProductForRequest(req, res, id);
    if (!existing) return;
    const body = normalizeIssueRunWorkspaceFields(req.body, "workProduct");
    const product = await workProductsSvc.update(id, body);
    if (!product) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logIssueActivity({ orgId: existing.orgId, id: existing.issueId }, actor, "issue.work_product_updated", {
      workProductId: product.id,
      changedKeys: Object.keys(body).sort(),
    });
    res.json(product);
  });

  if (!nativePublicIssueIngress) router.delete("/work-products/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await workProductForRequest(req, res, id);
    if (!existing) return;
    const removed = await workProductsSvc.remove(id);
    if (!removed) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logIssueActivity({ orgId: existing.orgId, id: existing.issueId }, actor, "issue.work_product_deleted", {
      workProductId: removed.id,
      type: removed.type,
    });
    res.json(removed);
  });

  if (!nativePublicIssueIngress) router.post("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await issueForRequest(req, res, id);
    if (!issue) return;
    const userId = requireIssueBoardUser(req, res);
    if (!userId) return;
    const readAt = new Date();
    const readState = await svc.markRead(issue.orgId, issue.id, userId, readAt);
    await messengerSvc.setThreadRead(issue.orgId, userId, `issue:${issue.id}`, readAt);
    res.json(readState);
  });

  function issueFollow(operation: "issueFollow" | "issueUnfollow") {
    return async (req: Request, res: Response) => {
      const issue = await issueForRequest(req, res, req.params.id as string);
      if (!issue || !requireIssueBoardUser(req, res)) return;
      await sendMessengerState(res, rustFoundationBridge, req.actor, issue.orgId, {
        operation,
        issueId: issue.id,
      });
    };
  }

  if (!nativePublicIssueIngress) {
    router.post("/issues/:id/follow", issueFollow("issueFollow"));
    router.delete("/issues/:id/follow", issueFollow("issueUnfollow"));
  }

  if (!options.nativeApprovalReads) {
    router.get("/issues/:id/approvals", async (req, res) => {
      const id = req.params.id as string;
      const issue = await approvalReadIdentity(db, "issue", id);
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      assertCompanyAccess(req, issue.orgId);
      await sendApprovalRead(res, rustFoundationBridge, req.actor, issue.orgId, { operation: "issue-approvals", targetId: issue.id }, db);
    });
  }

  router.post("/issues/:id/approvals", validate(linkIssueApprovalSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await issueForApprovalLink(req, res, id);
    if (!issue) return;

    const actor = getActorInfo(req);
    const link = await issueApprovalsSvc.link(id, req.body.approvalId, {
      agentId: actor.agentId,
      userId: actor.actorType === "user" ? actor.actorId : null,
    });

    await logIssueActivity(issue, actor, "issue.approval_linked", {
      approvalId: req.body.approvalId,
      ...(link?.createdAt ? { linkCreatedAt: link.createdAt.toISOString() } : {}),
    });

    const approvals = await issueApprovalsSvc.listApprovalsForIssue(id);
    res.status(201).json(approvals);
  });

  router.delete("/issues/:id/approvals/:approvalId", async (req, res) => {
    const id = req.params.id as string;
    const approvalId = req.params.approvalId as string;
    const issue = await issueForApprovalLink(req, res, id);
    if (!issue) return;

    await issueApprovalsSvc.unlink(id, approvalId);

    const actor = getActorInfo(req);
    await logIssueActivity(issue, actor, "issue.approval_unlinked", { approvalId });

    res.json({ ok: true });
  });

  registerIssueMutationRoutes({
    router,
    db,
    storage,
    rustFoundationBridge,
    svc,
    agentsSvc,
    projectsSvc,
    heartbeat,
    automationsSvc,
    ...issueHelpers,
    nativeIssueCore: nativePublicIssueIngress,
    assertCanAssignTasks,
    assertAgentRunCheckoutOwnership,
    resolveAgentIssueRunId,
    requireAgentRunId,
    issueHasReviewer,
    isReviewerAgentForIssue,
    canAgentCompleteIssue,
    statusForReviewDecision,
    statusAcceptsReviewerDecision,
    commitSubject,
    agentIssueCreationSvc,
  });

  registerAgentIssueCreationRoutes({
    router,
    db,
    service: agentIssueCreationSvc,
    heartbeat,
    assertCanAssignTasks,
    logActivity,
  });

  registerIssueCommentAttachmentRoutes({
    router,
    db,
    storage,
    rustFoundationBridge,
    svc,
    runSingleFileUpload,
    withContentPath,
    MAX_ISSUE_COMMENT_LIMIT,
    heartbeat,
    workspaceBrowser,
    assertAgentRunCheckoutOwnership,
    resolveAgentIssueRunId,
    ...issueHelpers,
    nativeIssueCore: nativePublicIssueIngress,
  });
  return router;
}
