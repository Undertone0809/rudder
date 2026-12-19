import type { Db } from "@rudderhq/db";
import {
  appBuilderOpaqueBindingSchema,
  attachAppBuilderConversationSchema,
  createAppBuilderAppSchema,
  updateAppBuilderBuildSchema,
  type AppBuilderBuildStatus,
  type UpdateAppBuilderBuild,
} from "@rudderhq/shared";
import { Router, type Request, type RequestHandler, type Response } from "express";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import {
  appBuilderService,
  logActivity,
  projectService,
} from "../services/index.js";
import {
  assertBoard,
  assertCompanyAccess,
  getActorInfo,
} from "./authz.js";

const BUILD_ACTIVITY_ACTIONS: Record<AppBuilderBuildStatus, string> = {
  preparing: "app_builder.build_preparing",
  building: "app_builder.build_started",
  verified_source_ready: "app_builder.source_verified",
  verifying: "app_builder.build_verifying",
  ready: "app_builder.build_ready",
  launch_failed: "app_builder.launch_failed",
  failed: "app_builder.build_failed",
};

export function appBuilderRoutes(db: Db, options?: { onAppChanged?: (orgId: string) => Promise<void> }) {
  const router = Router();
  const projects = projectService(db);
  const apps = appBuilderService(db);

  async function loadAuthorizedProject(req: Request, res: Response) {
    const projectId = req.params.projectId as string;
    const project = await projects.getById(projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return null;
    }
    assertCompanyAccess(req, project.orgId);
    return project;
  }

  async function loadAuthorizedApp(req: Request) {
    const appId = req.params.appId as string;
    const orgId = typeof req.query.orgId === "string" ? req.query.orgId : "";
    if (!orgId) return null;
    assertCompanyAccess(req, orgId);
    return apps.getById(orgId, appId);
  }

  function assertAuthenticatedBuildUpdate(req: Request, body: UpdateAppBuilderBuild) {
    if (body.status === "verified_source_ready" && req.actor.type !== "agent") {
      throw forbidden("Only the authenticated App Builder run can report verified source");
    }
    if (body.status === "building" && req.actor.type !== "agent") {
      throw forbidden("Only an authenticated App Builder run can start a build");
    }
    if (
      req.actor.type === "agent"
      && (!body.runId || !req.actor.runId || body.runId !== req.actor.runId)
    ) {
      throw forbidden("Agent App Builder updates require the authenticated run ID");
    }
    if (
      req.actor.type === "agent"
      && !["building", "verified_source_ready", "failed"].includes(body.status)
    ) {
      throw forbidden("Agents cannot control the Desktop App Builder lifecycle");
    }
  }

  type Target = "app" | "project";

  function recordChange(req: Request, orgId: string, entityId: string, action: string, details: Record<string, unknown>) {
    return logActivity(db, {
      orgId,
      ...getActorInfo(req),
      action,
      entityType: "app_builder_app",
      entityId,
      details,
    });
  }

  function appNotFound(res: Response) {
    res.status(404).json({ error: "App Builder app not found" });
  }

  // Authorize a project build before looking up its app. A direct build
  // checks the app first. Keep the same error precedence for both routes.
  async function mutationTarget(req: Request, res: Response, target: Target, operation: "build" | "binding") {
    if (target === "project") {
      const project = await loadAuthorizedProject(req, res);
      if (!project) return;
      if (operation === "build") assertAuthenticatedBuildUpdate(req, req.body);
      const app = await apps.getForProject(project.orgId, project.id);
      if (!app) return appNotFound(res);
      return { orgId: project.orgId, projectId: project.id, appId: app.id };
    }
    const app = await loadAuthorizedApp(req);
    if (!app) return appNotFound(res);
    if (operation === "build") assertAuthenticatedBuildUpdate(req, req.body);
    return { orgId: app.orgId, projectId: app.projectId, appId: app.id };
  }

  function createApp(scope: "org" | "project"): RequestHandler {
    return async (req, res) => {
      assertBoard(req);
      const project = scope === "project" ? await loadAuthorizedProject(req, res) : null;
      if (scope === "project" && !project) return;
      const orgId = project ? project.orgId : req.params.orgId as string;
      if (!project) assertCompanyAccess(req, orgId);
      const app = await apps.create(orgId, project ? { ...req.body, projectId: project.id } : req.body);
      await recordChange(req, orgId, app.id, "app_builder.created", {
        projectId: project ? project.id : app.projectId,
        sourceRoot: app.sourceRoot,
        scaffoldVersion: app.scaffoldVersion,
      });
      await options?.onAppChanged?.(orgId);
      res.status(201).json(app);
    };
  }

  function updateBuild(target: Target): RequestHandler {
    return async (req, res) => {
      const selected = await mutationTarget(req, res, target, "build");
      if (!selected) return;
      const { orgId, projectId, appId } = selected;
      const body: UpdateAppBuilderBuild = req.body;
      const updated = await apps.updateBuild(orgId, appId, body);
      await recordChange(req, orgId, target === "project" ? updated.id : appId, BUILD_ACTIVITY_ACTIONS[body.status], {
        projectId,
        status: body.status,
        runKind: body.runKind,
        runId: body.runId ?? null,
      });
      await options?.onAppChanged?.(orgId);
      res.json(updated);
    };
  }

  function localBinding(target: Target, operation: "attach" | "remove"): RequestHandler {
    return async (req, res) => {
      assertBoard(req);
      const selected = await mutationTarget(req, res, target, "binding");
      if (!selected) return;
      const { orgId, projectId, appId } = selected;
      const attach = operation === "attach";
      const updated = attach
        ? await apps.bindLocalRuntime(orgId, appId, req.body)
        : await apps.clearLocalBinding(orgId, appId);
      const action = attach ? "app_builder.local_binding_attached" : "app_builder.local_binding_removed";
      await recordChange(req, orgId, target === "project" ? updated.id : appId, action, { projectId });
      await options?.onAppChanged?.(orgId);
      res.json(updated);
    };
  }

  router.get("/orgs/:orgId/app-builder", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    res.json(await apps.listForOrganization(orgId));
  });
  router.post("/orgs/:orgId/app-builder", validate(createAppBuilderAppSchema), createApp("org"));

  router.get("/projects/:projectId/app-builder", async (req, res) => {
    const project = await loadAuthorizedProject(req, res);
    if (!project) return;
    const app = await apps.getForProject(project.orgId, project.id);
    if (!app) return appNotFound(res);
    res.json(app);
  });
  router.post("/projects/:projectId/app-builder", validate(createAppBuilderAppSchema), createApp("project"));

  router.patch("/app-builder/:appId/build", validate(updateAppBuilderBuildSchema), updateBuild("app"));
  router.patch(
    "/app-builder/:appId/conversation",
    validate(attachAppBuilderConversationSchema),
    async (req, res) => {
      assertBoard(req);
      const app = await loadAuthorizedApp(req);
      if (!app) return appNotFound(res);
      const updated = await apps.attachConversation(app.orgId, app.id, req.body);
      await recordChange(req, app.orgId, app.id, "app_builder.conversation_attached", {
        conversationId: updated.conversationId,
      });
      res.json(updated);
    },
  );
  router.patch("/projects/:projectId/app-builder/build", validate(updateAppBuilderBuildSchema), updateBuild("project"));

  router.put("/app-builder/:appId/local-binding", validate(appBuilderOpaqueBindingSchema), localBinding("app", "attach"));
  router.put(
    "/projects/:projectId/app-builder/local-binding",
    validate(appBuilderOpaqueBindingSchema),
    localBinding("project", "attach"),
  );
  router.delete("/app-builder/:appId/local-binding", localBinding("app", "remove"));
  router.delete("/projects/:projectId/app-builder/local-binding", localBinding("project", "remove"));

  return router;
}
