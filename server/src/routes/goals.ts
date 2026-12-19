import type { Db } from "@rudderhq/db";
import type {
  GoalAgentListLifecycle,
  GoalWorkspaceFacet,
} from "@rudderhq/shared";
import {
  GOAL_WORKSPACE_FACETS,
  acceptGoalResultProposalSchema,
  activateGoalSchema,
  assignGoalOwnerSchema,
  createGoalActivitySchema,
  createGoalChangeProposalSchema,
  createGoalCheckpointSchema,
  createGoalFeedbackSchema,
  createGoalResultProposalSchema,
  createGoalSchema,
  decideGoalChangeProposalSchema,
  evaluateGoalSchema,
  isUuidLike,
  previewGoalStartSchema,
  rejectGoalResultProposalSchema,
  setGoalFocusSchema,
  startGoalSchema,
  updateGoalPlanSchema,
  updateGoalSchema,
} from "@rudderhq/shared";
import { Router, type Request, type Response } from "express";
import { badRequest, conflict, forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import {
  publicGoalActivity,
  publicGoalChangeProposal,
  publicGoalCheckpoint,
  publicGoalDetail,
  publicGoalFeedback,
  publicGoalOwnerAssignment,
  publicGoalPlan,
  publicGoalResultProposal,
  publicGoalView,
} from "../services/goals.js";
import { goalService, heartbeatService, logActivity } from "../services/index.js";
import type { RustFoundationBridge, RustFoundationResponse } from "../services/rust-foundation-bridge.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

export function goalRoutes(
  db: Db,
  rustFoundationBridge?: RustFoundationBridge,
  options: { nativeGoalWrites?: boolean } = {},
) {
  const router = Router();
  const legacyGoalWriteRoutes = options.nativeGoalWrites ? undefined : router;
  const svc = goalService(db);
  const heartbeat = heartbeatService(db);

  type GoalReadView = Parameters<RustFoundationBridge["goalRead"]>[2]["view"];

  function pagination(req: Request) {
    return {
      cursor: typeof req.query.cursor === "string" ? req.query.cursor : null,
      limit: typeof req.query.limit === "string" ? req.query.limit : null,
    };
  }

  // Selected GETs always execute in Rust, regardless of mutation pilot ownership.
  // Node only authenticates and resolves goal references; no hydration fallback.
  async function forwardGoalRead(
    req: Request,
    res: Response,
    orgId: string,
    view: GoalReadView,
    goalId: string | null,
    additional: Partial<Parameters<RustFoundationBridge["goalRead"]>[2]> = {},
  ) {
    if (!rustFoundationBridge) {
      res.status(503).json({ error: "Rust Goal reads are unavailable", code: "rust_foundation_goal_read_unavailable" });
      return;
    }
    let response: RustFoundationResponse;
    try {
      response = await rustFoundationBridge.goalRead(req.actor, orgId, {
        view,
        goalId,
        ...(view === "history" ? pagination(req) : {}),
        ...additional,
      });
    } catch {
      res.status(503).json({ error: "Rust Goal reads are unavailable", code: "rust_foundation_goal_read_request_failed" });
      return;
    }
    res.status(response.status).set("content-type", response.contentType).send(response.body);
  }

  function dispatchGoalWakeup(dispatch: Awaited<ReturnType<typeof svc.start>>["dispatch"]) {
    return heartbeat.wakeup(dispatch.ownerAgentId, {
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
  }

  async function resolveGoalId(req: Request, id: string) {
    if (isUuidLike(id) || req.actor.type !== "agent" || !req.actor.orgId) return id;
    const resolved = await svc.resolveByReference(req.actor.orgId, id);
    if (resolved.ambiguous) throw conflict("Goal short reference is ambiguous. Use a longer typed ref.");
    return resolved.goal?.id ?? id;
  }

  router.param("id", async (req, _res, next, rawId) => {
    try {
      req.params.id = await resolveGoalId(req, rawId);
      next();
    } catch (error) {
      next(error);
    }
  });

  async function loadAuthorizedGoal(req: Request, res: Response) {
    const id = await resolveGoalId(req, req.params.id as string);
    const goal = isUuidLike(id) ? await svc.getById(id) : null;
    if (!goal) {
      res.status(404).json({ error: "Goal not found" });
      return null;
    }
    assertCompanyAccess(req, goal.orgId);
    return goal;
  }

  function readGoal(view: Extract<GoalReadView, "detail" | "workspace" | "timeline" | "history" | "dependencies" | "activities">) {
    return async (req: Request, res: Response) => {
      const goal = await loadAuthorizedGoal(req, res);
      if (!goal) return;
      const options = view === "timeline" ? pagination(req) : undefined;
      await forwardGoalRead(req, res, goal.orgId, view, goal.id, options);
    };
  }

  function logGoal(
    actor: ReturnType<typeof getActorInfo>,
    orgId: string,
    entityId: string,
    event: Pick<Parameters<typeof logActivity>[1], "action" | "details" | "idempotencyKey">,
  ) {
    return logActivity(db, { orgId, ...actor, entityType: "goal", entityId, ...event });
  }

  function requireRuntimeAgent(req: Request) {
    if (req.actor.type !== "agent" || !req.actor.agentId) {
      throw forbidden("Agent authentication required for Goal runtime context");
    }
    return req.actor.agentId;
  }

  function optionalQueryString(value: unknown) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  function parseAssignedGoalFilters(query: Record<string, unknown>) {
    const lifecycleValue = optionalQueryString(query.lifecycle) ?? "active";
    if (!["draft", "active", "closed", "all"].includes(lifecycleValue)) {
      throw badRequest("Goal lifecycle must be draft, active, closed, or all");
    }
    const focusValue = optionalQueryString(query.focus);
    if (focusValue && focusValue !== "true" && focusValue !== "false") {
      throw badRequest("Goal focus must be true or false");
    }
    const facetValue = optionalQueryString(query.facet);
    if (facetValue && !GOAL_WORKSPACE_FACETS.includes(facetValue as GoalWorkspaceFacet)) {
      throw badRequest("Goal facet is invalid");
    }
    const limitValue = optionalQueryString(query.limit);
    const limit = limitValue ? Number(limitValue) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw badRequest("Goal list limit must be between 1 and 100");
    }
    return {
      lifecycle: lifecycleValue as GoalAgentListLifecycle,
      focus: focusValue === null ? null : focusValue === "true",
      facet: facetValue as GoalWorkspaceFacet | null,
      limit,
    };
  }

  router.get("/orgs/:orgId/goals", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    await forwardGoalRead(req, res, orgId, "list", null);
  });

  router.get("/orgs/:orgId/goals/workspace", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    await forwardGoalRead(req, res, orgId, "workspaceCards", null);
  });

  router.get("/orgs/:orgId/goals/assigned", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const agentId = requireRuntimeAgent(req);
    const filters = parseAssignedGoalFilters(req.query as Record<string, unknown>);
    await forwardGoalRead(req, res, orgId, "assigned", null, {
      agentId,
      lifecycle: filters.lifecycle,
      focus: filters.focus,
      facet: filters.facet,
      limit: String(filters.limit),
    });
  });

  router.get("/goals/:id", readGoal("detail"));

  router.get("/goals/:id/workspace", readGoal("workspace"));

  router.get("/goals/:id/agent-context", async (req, res) => {
    const goal = await loadAuthorizedGoal(req, res);
    if (!goal) return;
    const agentId = requireRuntimeAgent(req);
    if (goal.ownerAgentId !== agentId) {
      throw forbidden("Agents can only read runtime context for Goals they own");
    }
    await forwardGoalRead(req, res, goal.orgId, "agentContext", goal.id, { agentId });
  });

  router.get("/goals/:id/history", readGoal("history"));

  router.get("/goals/:id/timeline", readGoal("timeline"));
  router.get("/goals/:id/dependencies", readGoal("dependencies"));
  router.get("/goals/:id/activities", readGoal("activities"));

  router.post("/goals/:id/checkpoint", validate(createGoalCheckpointSchema), async (req, res) => {
    const id = req.params.id as string;
    const goal = await loadAuthorizedGoal(req, res);
    if (!goal) return;
    const actor = getActorInfo(req);
    if (actor.actorType !== "agent") throw forbidden("Only the Goal Owner Agent can create a checkpoint");
    const result = await svc.checkpoint(id, { ...req.body, goal: id }, actor.agentId!, actor.runId!);
    if (result.dispatch) await dispatchGoalWakeup(result.dispatch);
    await logGoal(actor, goal.orgId, id, {
      action: "goal.checkpointed",
      details: { checkpointId: result.checkpoint.id, planRevision: result.checkpoint.planRevisionAfter },
      idempotencyKey: `goal-checkpoint:${req.body.idempotencyKey}`,
    });
    res.status(result.dispatch ? 201 : 200).json(publicGoalCheckpoint(result.checkpoint));
  });

  legacyGoalWriteRoutes?.post("/orgs/:orgId/goals", validate(createGoalSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    assertBoard(req);
    assertCompanyAccess(req, orgId);
    const goal = await svc.create(orgId, req.body);
    const actor = getActorInfo(req);
    await logGoal(actor, orgId, goal.id, {
      action: "goal.created",
      details: { lifecycle: goal.lifecycle, title: goal.title },
    });
    res.status(201).json(publicGoalView(goal));
  });

  legacyGoalWriteRoutes?.post("/orgs/:orgId/goals/start-preview", validate(previewGoalStartSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    assertBoard(req);
    assertCompanyAccess(req, orgId);
    res.json(await svc.previewStart(orgId, req.body));
  });

  router.post("/orgs/:orgId/goals/start", validate(startGoalSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    assertBoard(req);
    assertCompanyAccess(req, orgId);
    const actor = getActorInfo(req);
    const { goal, replayed, dispatch } = await svc.start(orgId, req.body, {
      actorType: actor.actorType,
      actorId: actor.actorId,
    });
    await dispatchGoalWakeup(dispatch);
    await logGoal(actor, orgId, goal.id, {
      action: "goal.started",
      details: { ownerAgentId: goal.ownerAgentId, packetHash: req.body.packetHash },
      idempotencyKey: `goal-start:${req.body.requestKey}`,
    });
    res.status(replayed ? 200 : 201).json(publicGoalView(goal));
  });

  legacyGoalWriteRoutes?.patch("/goals/:id", validate(updateGoalSchema), async (req, res) => {
    const id = req.params.id as string;
    if (!await loadAuthorizedGoal(req, res)) return;
    const actor = getActorInfo(req);
    const goal = await svc.update(id, req.body, actor.agentId);
    await logGoal(actor, goal!.orgId, id, {
      action: "goal.updated",
      details: req.body,
    });
    res.json(publicGoalView(goal));
  });

  legacyGoalWriteRoutes?.post("/goals/:id/activate", validate(activateGoalSchema), async (req, res) => {
    const id = req.params.id as string;
    if (!await loadAuthorizedGoal(req, res)) return;
    const actor = getActorInfo(req);
    const goal = await svc.activate(id, req.body, actor.agentId);
    await logGoal(actor, goal.orgId, id, {
      action: "goal.activated",
      details: { ownerAgentId: goal.ownerAgentId, objectiveMode: goal.objectiveMode },
    });
    res.json(publicGoalDetail(await svc.detail(id)));
  });

  legacyGoalWriteRoutes?.post("/goals/:id/plan", validate(updateGoalPlanSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const plan = await svc.updatePlan(id, req.body, actor.agentId);
    await logGoal(actor, existing.orgId, id, {
      action: "goal.plan_updated",
      details: { revision: plan.revision },
    });
    res.status(201).json(publicGoalPlan(plan));
  });

  legacyGoalWriteRoutes?.post("/goals/:id/activities", validate(createGoalActivitySchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const activity = await svc.createActivity(
      id,
      actor.runId ? { ...req.body, runRef: actor.runId } : req.body,
      actor.agentId,
    );
    await logGoal(actor, existing.orgId, id, {
      action: "goal.activity_added",
      details: { activityId: activity?.id, activityKind: activity?.activityKind },
      idempotencyKey: req.body.idempotencyKey ?? null,
    });
    res.status(201).json(publicGoalActivity(activity));
  });

  router.post("/goals/:id/feedback", validate(createGoalFeedbackSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const { feedback, dispatch } = await svc.feedback(id, req.body, actor.actorId);
    await dispatchGoalWakeup(dispatch);
    await logGoal(actor, existing.orgId, id, {
      action: "goal.feedback_added",
      details: { feedbackId: feedback.id, feedbackKind: feedback.feedbackKind },
      idempotencyKey: `goal-feedback:${feedback.id}`,
    });
    res.status(201).json(publicGoalFeedback(feedback));
  });

  router.post("/goals/:id/change-proposals", validate(createGoalChangeProposalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const proposal = await svc.createChangeProposal(id, req.body, actor.agentId);
    await logGoal(actor, existing.orgId, id, {
      action: "goal.change_proposed",
      details: { proposalId: proposal.id, expectedContractRevision: proposal.expectedContractRevision },
      idempotencyKey: `goal-change-proposal:${proposal.id}`,
    });
    res.status(201).json(publicGoalChangeProposal(proposal));
  });

  router.post("/goal-change-proposals/:proposalId/decide", validate(decideGoalChangeProposalSchema), async (req, res) => {
    assertBoard(req);
    const proposalId = req.params.proposalId as string;
    const existing = await svc.getChangeProposalById(proposalId);
    if (!existing) {
      res.status(404).json({ error: "Goal change proposal not found" });
      return;
    }
    assertCompanyAccess(req, existing.orgId);
    const actor = getActorInfo(req);
    const { proposal, dispatch } = await svc.decideChangeProposal(proposalId, req.body, actor.actorId);
    await dispatchGoalWakeup(dispatch);
    await logGoal(actor, existing.orgId, existing.goalId, {
      action: req.body.decision === "approve" ? "goal.change_approved" : "goal.change_rejected",
      details: { proposalId, status: proposal.status, appliedRevision: proposal.appliedRevision },
      idempotencyKey: `goal-change-decision:${proposalId}:${req.body.decision}`,
    });
    res.json(publicGoalChangeProposal(proposal));
  });

  router.post("/goals/:id/result-proposals", validate(createGoalResultProposalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const proposal = await svc.createResultProposal(id, req.body, actor.agentId, actor.runId);
    await logGoal(actor, existing.orgId, id, {
      action: "goal.result_proposed",
      details: { proposalId: proposal.id, status: proposal.status, outcome: proposal.preflight.outcome },
      idempotencyKey: `goal-result-proposal:${proposal.id}`,
    });
    res.status(201).json(publicGoalResultProposal(proposal));
  });

  async function resultProposalForDecision(req: Request, res: Response) {
    assertBoard(req);
    const proposalId = req.params.proposalId as string;
    const existing = await svc.getResultProposalById(proposalId);
    if (!existing) {
      res.status(404).json({ error: "Goal Result Proposal not found" });
      return;
    }
    assertCompanyAccess(req, existing.orgId);
    const actor = getActorInfo(req);
    return { proposalId, existing, actor };
  }

  router.post("/goal-result-proposals/:proposalId/accept", validate(acceptGoalResultProposalSchema), async (req, res) => {
    const target = await resultProposalForDecision(req, res);
    if (!target) return;
    const { proposalId, existing, actor } = target;
    const goal = await svc.acceptResultProposal(proposalId, req.body, actor.actorId);
    await logGoal(actor, existing.orgId, existing.goalId, {
      action: "goal.result_accepted",
      details: { proposalId, outcome: goal.evaluationResult },
      idempotencyKey: `goal-result-accept:${proposalId}:${req.body.idempotencyKey}`,
    });
    res.json(publicGoalView(goal));
  });

  router.post("/goal-result-proposals/:proposalId/reject", validate(rejectGoalResultProposalSchema), async (req, res) => {
    const target = await resultProposalForDecision(req, res);
    if (!target) return;
    const { proposalId, existing, actor } = target;
    const { proposal, dispatch } = await svc.rejectResultProposal(proposalId, req.body, actor.actorId);
    if (dispatch) await dispatchGoalWakeup(dispatch);
    await logGoal(actor, existing.orgId, existing.goalId, {
      action: "goal.result_rejected",
      details: { proposalId, status: proposal.status },
      idempotencyKey: `goal-result-reject:${proposalId}:${req.body.idempotencyKey}`,
    });
    res.json(publicGoalResultProposal(proposal));
  });

  legacyGoalWriteRoutes?.post("/goals/:id/owner", validate(assignGoalOwnerSchema), async (req, res) => {
    const id = req.params.id as string;
    assertBoard(req);
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const assignment = await svc.assignOwner(id, req.body, actor.agentId);
    await logGoal(actor, existing.orgId, id, {
      action: "goal.owner_reassigned",
      details: { agentId: assignment.agentId, assignmentRevision: assignment.assignmentRevision },
    });
    res.json(publicGoalOwnerAssignment(assignment));
  });

  router.post("/goals/:id/focus", validate(setGoalFocusSchema), async (req, res) => {
    const id = req.params.id as string;
    assertBoard(req);
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const goal = await svc.setFocus(id, req.body.focus, actor.agentId);
    await logGoal(actor, existing.orgId, id, {
      action: "goal.focus_changed",
      details: { focus: goal?.focus ?? false },
    });
    await heartbeat.resumePendingWakeupRequests({ orgId: existing.orgId });
    res.json(publicGoalView(goal));
  });

  router.post("/goals/:id/evaluate", validate(evaluateGoalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await loadAuthorizedGoal(req, res);
    if (!existing) return;
    const actor = getActorInfo(req);
    const goal = await svc.evaluate(id, req.body, actor.agentId);
    await logGoal(actor, existing.orgId, id, {
      action: "goal.evaluated",
      details: { result: goal.evaluationResult, lifecycle: goal.lifecycle },
    });
    res.json(publicGoalView(goal));
  });

  legacyGoalWriteRoutes?.delete("/goals/:id", async (req, res) => {
    const id = req.params.id as string;
    assertBoard(req);
    if (!await loadAuthorizedGoal(req, res)) return;
    const goal = await svc.remove(id);
    const actor = getActorInfo(req);
    await logGoal(actor, goal!.orgId, id, {
      action: "goal.deleted",
    });
    res.json(publicGoalView(goal));
  });

  return router;
}
