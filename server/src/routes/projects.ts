import type { Db } from "@rudderhq/db";
import {
  createProjectSchema,
  isUuidLike,
  projectResourceAttachmentInputSchema,
  updateProjectResourceAttachmentSchema,
  updateProjectSchema,
} from "@rudderhq/shared";
import { sql } from "drizzle-orm";
import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { badRequest, conflict } from "../errors.js";
import { resolveOrganizationWorkspaceRoot } from "../home-paths.js";
import { validate } from "../middleware/validate.js";
import { logActivity, projectService, resourceCatalogService } from "../services/index.js";
import type { ProjectCreateContext } from "../services/projects.js";
import type { RustFoundationBridge, RustFoundationResponse } from "../services/rust-foundation-bridge.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

type ProjectResourceAttachmentReceiptResponse = {
  status: 200 | 201;
  body: Record<string, unknown>;
};

function parseProjectResourceAttachmentReceiptResponse(
  value: unknown,
): ProjectResourceAttachmentReceiptResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Rust Project resource attachment receipt is invalid");
  }
  const response = value as Record<string, unknown>;
  if ((response.status !== 200 && response.status !== 201)
    || !response.body
    || typeof response.body !== "object"
    || Array.isArray(response.body)) {
    throw new Error("Rust Project resource attachment receipt is invalid");
  }
  return {
    status: response.status,
    body: response.body as Record<string, unknown>,
  };
}

function queryRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}

async function readProjectDeleteReceiptOrganizationScope(
  db: Db,
  projectId: string,
  idempotencyKey: string,
): Promise<string | null> {
  const result = await db.execute(sql<{ org_id: string }>`
    SELECT org_id::text AS org_id
    FROM organization_mutation_receipts
    WHERE command_kind = 'project_delete'
      AND idempotency_key = ${idempotencyKey}
      AND result->'result'->>'project_id' = ${projectId}
    LIMIT 2
  `);
  const organizationIds = [...new Set(queryRows<{ org_id: string }>(result).map((row) => row.org_id))];
  if (organizationIds.length > 1) {
    throw conflict("Project deletion receipt scope is ambiguous");
  }
  return organizationIds[0] ?? null;
}

export interface ProjectRouteOptions {
  /** Compatibility-named startup flag: Rust owns migrated Project reads and writes. */
  nativeProjectReads?: boolean;
}

export function projectRoutes(
  db: Db,
  rustFoundationBridge?: RustFoundationBridge,
  options: ProjectRouteOptions = {},
) {
  const router = Router();
  const svc = projectService(db, rustFoundationBridge);
  const resources = resourceCatalogService(db);

  async function forwardProjectRead(req: Request, res: Response, orgId: string, projectId: string | null, resourcesOnly = false) {
    if (!rustFoundationBridge) {
      res.status(503).json({ error: "Rust Project reads are unavailable", code: "rust_foundation_project_read_unavailable" });
      return;
    }
    let response: RustFoundationResponse;
    try {
      response = await rustFoundationBridge.projectRead(req.actor, orgId, {
        projectId,
        resourcesOnly,
        // SQL UUIDs are canonical lowercase. Use the same key as legacy
        // hydration when looking up a friendly organization folder mapping.
        organizationWorkspaceRoot: resolveOrganizationWorkspaceRoot(isUuidLike(orgId) ? orgId.toLowerCase() : orgId),
      });
    } catch {
      res.status(503).json({ error: "Rust Project reads are unavailable", code: "rust_foundation_project_read_request_failed" });
      return;
    }
    res.status(response.status).set("content-type", response.contentType).send(response.body);
  }

  async function readResourceAttachmentReceiptResponse(
    req: Request,
    orgId: string,
  ): Promise<ProjectResourceAttachmentReceiptResponse> {
    const idempotencyKey = req.header("x-rudder-idempotency-key")?.trim();
    if (!idempotencyKey) {
      throw badRequest("x-rudder-idempotency-key is required for Rust Project updates");
    }
    const result = await db.execute(sql<{ resource_attachment_response: unknown }>`
      SELECT result->'resource_attachment_response' AS resource_attachment_response
      FROM organization_mutation_receipts
      WHERE org_id = ${orgId}::uuid
        AND idempotency_key = ${idempotencyKey}
        AND command_kind = 'project_goal_set_replacement'
      LIMIT 1
    `);
    const row = queryRows<{ resource_attachment_response: unknown }>(result)[0];
    return parseProjectResourceAttachmentReceiptResponse(row?.resource_attachment_response);
  }

  async function forwardRustProjectDelete(
    req: Request,
    res: Response,
    orgId: string,
    projectId: string,
    idempotencyKey: string,
  ): Promise<void> {
    if (rustFoundationBridge?.projectGoalSetMode !== "required") {
      res.status(503).json({
        error: "Rust Project deletion is not enabled",
        code: "rust_foundation_project_delete_disabled",
      });
      return;
    }
    const requestPath = `/api/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}`;
    let response: RustFoundationResponse;
    try {
      response = await rustFoundationBridge.projectDelete(
        req,
        orgId,
        projectId,
        Buffer.from(JSON.stringify({ runId: req.actor.runId ?? null }), "utf8"),
        idempotencyKey,
        requestPath,
      );
    } catch (error) {
      res.status(503).json({
        error: "Rust Project deletion is unavailable",
        code: `rust_foundation_project_delete_${error instanceof Error ? "request_failed" : "unavailable"}`,
      });
      return;
    }
    res.status(response.status).set("content-type", response.contentType).send(response.body);
  }

  // A Rust owner always supplies the response. Only a Node owner may fall
  // through to a legacy mutation, including when the bridge is unavailable.
  async function forwardRustOwnedProjectPatch(
    req: Request,
    res: Response,
    orgId: string,
    patch: Record<string, unknown>,
    target: "project" | "resource",
  ): Promise<boolean> {
    const projectId = req.params.id as string;
    const forceRust = req.header("x-rudder-required-authority")?.trim().toLowerCase() === "rust";
    const owner = await svc.getMutationOwner(orgId, projectId);
    if (owner !== "rust") {
      if (!forceRust) return false;
      res.status(503).json({
        error: "Rust does not own this Project-Goal authority",
        code: "rust_foundation_project_goal_set_not_owned",
      });
      return true;
    }
    if (rustFoundationBridge?.projectGoalSetMode !== "required") {
      res.status(503).json({
        error: "Rust Project-Goal authority is not enabled",
        code: "rust_foundation_project_goal_set_disabled",
      });
      return true;
    }
    if (!req.header("x-rudder-idempotency-key")?.trim()) {
      throw badRequest("x-rudder-idempotency-key is required for Rust Project updates");
    }
    const goalSetOnly = (Object.hasOwn(patch, "goalIds") || Object.hasOwn(patch, "goalId"))
      && Object.keys(patch).every((key) => key === "goalIds" || key === "goalId");
    const goalIds = patch.goalIds !== undefined ? patch.goalIds as string[] : patch.goalId ? [patch.goalId] : [];
    const body = goalSetOnly ? { goalIds, primaryGoalId: goalIds[0] ?? null } : { projectPatch: patch };
    const requestPath = `/api/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/goal-set`;
    let response: RustFoundationResponse;
    try {
      response = await rustFoundationBridge.projectGoalSet(
        req,
        orgId,
        projectId,
        Buffer.from(JSON.stringify({ ...body, runId: req.actor.runId ?? null }), "utf8"),
        requestPath,
      );
    } catch (error) {
      res.status(503).json({
        error: "Rust Project-Goal authority is unavailable",
        code: `rust_foundation_project_goal_set_${error instanceof Error ? "request_failed" : "unavailable"}`,
      });
      return true;
    }
    if (response.status < 200 || response.status >= 300) {
      res.status(response.status).set("content-type", response.contentType).send(response.body);
    } else if (target === "resource") {
      const stored = await readResourceAttachmentReceiptResponse(req, orgId);
      res.status(stored.status).json(stored.body);
    } else {
      const project = await svc.getById(projectId);
      if (project) res.json(project);
      else res.status(404).json({ error: "Project not found" });
    }
    return true;
  }

  async function resolveOrgIdForProjectReference(req: Request) {
    const orgIdQuery = req.query.orgId;
    const requestedOrgId =
      typeof orgIdQuery === "string" && orgIdQuery.trim().length > 0
        ? orgIdQuery.trim()
        : null;
    if (requestedOrgId) {
      assertCompanyAccess(req, requestedOrgId);
      return requestedOrgId;
    }
    if (req.actor.type === "agent" && req.actor.orgId) {
      return req.actor.orgId;
    }
    return null;
  }

  async function normalizeProjectReference(req: Request, rawId: string) {
    if (isUuidLike(rawId)) return rawId;
    const orgId = await resolveOrgIdForProjectReference(req);
    if (!orgId) return rawId;
    const resolved = await svc.resolveByReference(orgId, rawId);
    if (resolved.ambiguous) {
      throw conflict("Project shortname is ambiguous in this organization. Use the project ID.");
    }
    return resolved.project?.id ?? rawId;
  }

  router.param("id", async (req, _res, next, rawId) => {
    try {
      req.params.id = await normalizeProjectReference(req, rawId);
      next();
    } catch (err) {
      next(err);
    }
  });

  // Keep the existing Rust bridge routes in private-listener mode for
  // compatibility. When the public Rust ingress is required, the native
  // listener owns these paths and Node must not expose a fallback.
  function readProject(resourcesOnly: boolean) {
    return async (req: Request, res: Response) => {
      const id = req.params.id as string;
      const orgId = await svc.getOrganizationId(id);
      if (!orgId) {
        res.status(404).json({ error: "Project not found" });
        return;
      }
      assertCompanyAccess(req, orgId);
      await forwardProjectRead(req, res, orgId, id, resourcesOnly);
    };
  }

  async function projectForMutation(req: Request, res: Response) {
    const project = await svc.getById(req.params.id as string);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return null;
    }
    assertCompanyAccess(req, project.orgId);
    return project;
  }

  function resourceMutation(kind: "attach" | "update" | "remove") {
    const action = {
      attach: "project.resource.attached",
      update: "project.resource.updated",
      remove: "project.resource.detached",
    }[kind];
    return async (req: Request, res: Response) => {
      const id = req.params.id as string;
      const attachmentId = req.params.attachmentId as string;
      const project = await projectForMutation(req, res);
      if (!project) return;
      const existing = kind === "attach" || project.resources.some((resource) => resource.id === attachmentId);
      const resourceAttachmentOperation = {
        kind,
        ...(kind === "attach" ? {} : { attachmentId }),
        ...(kind === "remove" ? {} : req.body),
      };
      if (await forwardRustOwnedProjectPatch(req, res, project.orgId, { resourceAttachmentOperation }, "resource")) return;

      // A replay can still have a Rust receipt after the attachment is gone.
      let attachment;
      if (kind === "attach") {
        attachment = await resources.createProjectResourceAttachment(id, req.body);
      } else if (existing) {
        attachment = kind === "update"
          ? await resources.updateProjectResourceAttachment(id, attachmentId, req.body)
          : await resources.removeProjectResourceAttachment(id, attachmentId);
      }
      if (!attachment) {
        const error = kind === "attach" ? "Resource not found" : "Project resource attachment not found";
        res.status(404).json({ error });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        orgId: project.orgId,
        ...actor,
        action,
        entityType: "project_resource_attachment",
        entityId: attachment.id,
        details: kind === "attach" ? {
          projectId: project.id,
          resourceId: attachment.resourceId,
          role: attachment.role,
          isPrimary: attachment.isPrimary,
        } : kind === "update" ? req.body : { resourceId: attachment.resourceId },
      });
      if (kind === "attach") res.status(201);
      res.json(attachment);
    };
  }

  if (!options.nativeProjectReads) {
    router.get("/orgs/:orgId/projects", async (req, res) => {
      const orgId = req.params.orgId as string;
      assertCompanyAccess(req, orgId);
      await forwardProjectRead(req, res, orgId, null);
    });

    router.get("/projects/:id", readProject(false));
    router.get("/projects/:id/resources", readProject(true));

    router.post("/orgs/:orgId/projects", validate(createProjectSchema), async (req, res) => {
      const orgId = req.params.orgId as string;
      assertCompanyAccess(req, orgId);
      // Legacy project workspace creation used a nested `workspace` body. Current
      // project creation ignores that old shape; workspaces are resolved through
      // organization Library/codebase and run workspace paths.
      const { workspace: _ignoredWorkspace, ...projectData } = req.body as Parameters<typeof svc.create>[1] & {
        workspace?: unknown;
      };
      const context: ProjectCreateContext = {
        lane: "rust",
        caller: "public",
        actor: req.actor,
        idempotencyKey: req.header("x-rudder-idempotency-key"),
      };
      const project = await svc.create(orgId, projectData, context);
      res.status(201).json(project);
    });

    router.patch("/projects/:id", validate(updateProjectSchema), async (req, res) => {
      const id = req.params.id as string;
      const existing = await projectForMutation(req, res);
      if (!existing) return;
      const body = { ...req.body };
      if (await forwardRustOwnedProjectPatch(req, res, existing.orgId, body, "project")) return;
      if (typeof body.archivedAt === "string") {
        body.archivedAt = new Date(body.archivedAt);
      }
      const project = await svc.update(id, body);
      if (!project) {
        res.status(404).json({ error: "Project not found" });
        return;
      }

      const actor = getActorInfo(req);
      await logActivity(db, {
        orgId: project.orgId,
        ...actor,
        action: "project.updated",
        entityType: "project",
        entityId: project.id,
        details: req.body,
      });

      res.json(project);
    });

    router.post("/projects/:id/resources", validate(projectResourceAttachmentInputSchema), resourceMutation("attach"));
    router.patch(
      "/projects/:id/resources/:attachmentId",
      validate(updateProjectResourceAttachmentSchema),
      resourceMutation("update"),
    );
    router.delete("/projects/:id/resources/:attachmentId", resourceMutation("remove"));

    router.delete("/projects/:id", async (req, res) => {
      const id = req.params.id as string;
      const explicitIdempotencyKey = req.header("x-rudder-idempotency-key")?.trim();
      if (explicitIdempotencyKey) {
        const receiptOrgId = await readProjectDeleteReceiptOrganizationScope(
          db,
          id,
          explicitIdempotencyKey,
        );
        if (receiptOrgId) {
          assertCompanyAccess(req, receiptOrgId);
          await forwardRustProjectDelete(req, res, receiptOrgId, id, explicitIdempotencyKey);
          return;
        }
      }

      const existing = await projectForMutation(req, res);
      if (!existing) return;

      const mutationOwner = await svc.getMutationOwner(existing.orgId, id);
      const rustRequiredHeader = req.header("x-rudder-required-authority")?.trim().toLowerCase() === "rust";
      if (rustRequiredHeader && mutationOwner !== "rust") {
        res.status(503).json({
          error: "Rust does not own this Project deletion authority",
          code: "rust_foundation_project_delete_not_owned",
        });
        return;
      }
      if (mutationOwner === "rust") {
        await forwardRustProjectDelete(
          req,
          res,
          existing.orgId,
          id,
          explicitIdempotencyKey ?? randomUUID(),
        );
        return;
      }

      const project = await svc.remove(id);
      if (!project) {
        res.status(404).json({ error: "Project not found" });
        return;
      }

      const actor = getActorInfo(req);
      await logActivity(db, {
        orgId: project.orgId,
        ...actor,
        action: "project.deleted",
        entityType: "project",
        entityId: project.id,
      });

      res.json(project);
    });
  }

  return router;
}
