import type { Db } from "@rudderhq/db";
import {
  organizationSkillCreateSchema,
  organizationSkillFileUpdateSchema,
  organizationSkillImportSchema,
  organizationSkillLocalScanRequestSchema,
  organizationSkillProjectScanRequestSchema,
  organizationSkillUploadSchema,
} from "@rudderhq/shared";
import { Router, type Request, type Response } from "express";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService, agentService, logActivity, organizationSkillService } from "../services/index.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

export function organizationSkillRoutes(db: Db) {
  const router = Router();
  const agents = agentService(db);
  const access = accessService(db);
  const svc = organizationSkillService(db);

  function canManageSkills(agent: { permissions: Record<string, unknown> | null | undefined }) {
    if (!agent.permissions || typeof agent.permissions !== "object") return true;
    return (agent.permissions as Record<string, unknown>).canManageSkills !== false;
  }

  async function assertCanMutateOrganizationSkills(req: Request, orgId: string) {
    assertCompanyAccess(req, orgId);

    if (req.actor.type === "board") {
      if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
      const allowed = await access.canUser(orgId, req.actor.userId, "skills:manage");
      const allowedByLegacyAgentCreate = allowed
        ? false
        : await access.canUser(orgId, req.actor.userId, "agents:create");
      if (!allowed && !allowedByLegacyAgentCreate) {
        throw forbidden("Missing permission: skills:manage");
      }
      return;
    }

    if (!req.actor.agentId) {
      throw forbidden("Agent authentication required");
    }

    const actorAgent = await agents.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.orgId !== orgId) {
      throw forbidden("Agent key cannot access another organization");
    }

    const allowedByGrant = await access.hasPermission(orgId, "agent", actorAgent.id, "skills:manage");
    if (allowedByGrant || canManageSkills(actorAgent)) {
      return;
    }

    throw forbidden("Missing permission: can manage skills");
  }

  router.get("/orgs/:orgId/skills", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const result = await svc.list(orgId);
    res.json(result);
  });

  function readSkill(view: "detail" | "update-status" | "files") {
    return async (req: Request, res: Response) => {
      const orgId = req.params.orgId as string;
      const skillId = req.params.skillId as string;
      const path = view === "files" ? String(req.query.path ?? "SKILL.md") : "";
      assertCompanyAccess(req, orgId);
      const result = view === "files" ? await svc.readFile(orgId, skillId, path)
        : view === "update-status" ? await svc.updateStatus(orgId, skillId)
        : await svc.detail(orgId, skillId);
      if (!result) {
        res.status(404).json({ error: "Skill not found" });
        return;
      }
      res.json(result);
    };
  }

  router.get("/orgs/:orgId/skills/:skillId", readSkill("detail"));
  router.get("/orgs/:orgId/skills/:skillId/update-status", readSkill("update-status"));
  router.get("/orgs/:orgId/skills/:skillId/files", readSkill("files"));

  function logSkillChange(
    req: Request,
    orgId: string,
    action: string,
    details: Record<string, unknown>,
    skillId?: string,
  ) {
    return logActivity(db, {
      orgId,
      ...getActorInfo(req),
      action,
      entityType: skillId === undefined ? "organization" : "organization_skill",
      entityId: skillId ?? orgId,
      details,
    });
  }

  router.post(
    "/orgs/:orgId/skills",
    validate(organizationSkillCreateSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      await assertCanMutateOrganizationSkills(req, orgId);
      const result = await svc.createLocalSkill(orgId, req.body);

      await logSkillChange(req, orgId, "organization.skill_created", {
        slug: result.slug,
        name: result.name,
      }, result.id);

      res.status(201).json(result);
    },
  );

  router.patch(
    "/orgs/:orgId/skills/:skillId/files",
    validate(organizationSkillFileUpdateSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateOrganizationSkills(req, orgId);
      const result = await svc.updateFile(
        orgId,
        skillId,
        String(req.body.path ?? ""),
        String(req.body.content ?? ""),
      );

      await logSkillChange(req, orgId, "organization.skill_file_updated", {
        path: result.path,
        markdown: result.markdown,
      }, skillId);

      res.json(result);
    },
  );

  function importSkills(method: "import" | "upload") {
    return async (req: Request, res: Response) => {
      const orgId = req.params.orgId as string;
      await assertCanMutateOrganizationSkills(req, orgId);
      const source = method === "import" ? String(req.body.source ?? "") : null;
      const result = source === null
        ? await svc.importUploadedSkill(orgId, req.body)
        : await svc.importFromSource(orgId, source);
      const action = source === null ? "organization.skills_uploaded" : "organization.skills_imported";
      await logSkillChange(req, orgId, action, {
        ...(source === null ? {} : { source }),
        importedCount: result.imported.length,
        importedSlugs: result.imported.map((skill) => skill.slug),
        warningCount: result.warnings.length,
      });
      res.status(201).json(result);
    };
  }

  function scanSkills(scope: "projects" | "local") {
    return async (req: Request, res: Response) => {
      const orgId = req.params.orgId as string;
      await assertCanMutateOrganizationSkills(req, orgId);
      const result = scope === "projects"
        ? await svc.scanProjectWorkspaces(orgId, req.body)
        : await svc.scanLocalSkillRoots(orgId, req.body);
      await logSkillChange(req, orgId, "organization.skills_scanned", {
        ...("scannedProjects" in result
          ? { scannedProjects: result.scannedProjects, scannedWorkspaces: result.scannedWorkspaces }
          : { scannedRoots: result.scannedRoots }),
        discovered: result.discovered,
        importedCount: result.imported.length,
        updatedCount: result.updated.length,
        conflictCount: result.conflicts.length,
        warningCount: result.warnings.length,
      });
      res.json(result);
    };
  }

  router.post("/orgs/:orgId/skills/import", validate(organizationSkillImportSchema), importSkills("import"));
  router.post("/orgs/:orgId/skills/upload", validate(organizationSkillUploadSchema), importSkills("upload"));
  router.post(
    "/orgs/:orgId/skills/scan-projects",
    validate(organizationSkillProjectScanRequestSchema),
    scanSkills("projects"),
  );
  router.post("/orgs/:orgId/skills/scan-local", validate(organizationSkillLocalScanRequestSchema), scanSkills("local"));

  router.delete("/orgs/:orgId/skills/:skillId", async (req, res) => {
    const orgId = req.params.orgId as string;
    const skillId = req.params.skillId as string;
    await assertCanMutateOrganizationSkills(req, orgId);
    const result = await svc.deleteSkill(orgId, skillId);
    if (!result) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }

    await logSkillChange(req, orgId, "organization.skill_deleted", {
      slug: result.slug,
      name: result.name,
    }, result.id);

    res.json(result);
  });

  router.post("/orgs/:orgId/skills/:skillId/install-update", async (req, res) => {
    const orgId = req.params.orgId as string;
    const skillId = req.params.skillId as string;
    await assertCanMutateOrganizationSkills(req, orgId);
    const result = await svc.installUpdate(orgId, skillId);
    if (!result) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }

    await logSkillChange(req, orgId, "organization.skill_update_installed", {
      slug: result.slug,
      sourceRef: result.sourceRef,
    }, result.id);

    res.json(result);
  });

  return router;
}
