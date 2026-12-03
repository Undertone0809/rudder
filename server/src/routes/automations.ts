/**
 * @fileoverview Automation REST routes for definitions, triggers, manual runs,
 * trigger secret rotation, and output-mode access control.
 *
 * @see doc/product/domains/automations/definition-triggers-runs.md - automation API behavior
 * @see doc/product/domains/automations/output-routing.md - output routing contract
 * @see doc/product/workflows/automation-to-output.md - automation execution workflow
 */
import type { Db } from "@rudderhq/db";
import {
  createAutomationSchema,
  createAutomationTriggerSchema,
  rotateAutomationTriggerSecretSchema,
  runAutomationSchema,
  updateAutomationSchema,
  updateAutomationTriggerSchema,
} from "@rudderhq/shared";
import { Router, type Request } from "express";
import { forbidden, unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { sendAutomationRead } from "../services/automation-read-bridge.js";
import type { RustAutomationDeleteCredential } from "../services/automation-write-bridge.js";
import { hashBearerToken } from "../services/board-auth.js";
import { accessService, automationService, logActivity } from "../services/index.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

function automationDeleteCredential(req: Request): RustAutomationDeleteCredential {
  const { actor } = req;
  switch (actor.source) {
    case "board_key":
    case "agent_key": {
      const header = req.get("authorization");
      const token = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
      if (actor.keyId && token) return { kind: "bearerKey", tokenHash: hashBearerToken(token) };
      break;
    }
    case "session":
      if (actor.userId && actor.sessionId) return { kind: "session" };
      break;
    case "agent_jwt":
      if (actor.agentId && actor.orgId && actor.runId && actor.adapterType && actor.credentialExpiresAt !== undefined) {
        return { kind: "agentJwt", orgId: actor.orgId, adapterType: actor.adapterType, expiresAt: actor.credentialExpiresAt };
      }
      break;
    case "local_implicit":
      if (actor.userId === "local-board" && actor.sessionId === "local-implicit") return { kind: "localImplicit" };
      break;
  }
  throw unauthorized();
}

export function automationRoutes(db: Db, rustBridge?: RustFoundationBridge) {
  const router = Router();
  const svc = automationService(db);
  const access = accessService(db);
  const nativeAutomationReads = rustBridge?.publicIngressEnabled === true;

  async function assertBoardCanAssignTasks(req: Request, orgId: string) {
    assertCompanyAccess(req, orgId);
    if (req.actor.type !== "board") return;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    const allowed = await access.canUser(orgId, req.actor.userId, "tasks:assign");
    if (!allowed) {
      throw forbidden("Missing permission: tasks:assign");
    }
  }

  function assertCanManageCompanyAutomation(req: Request, orgId: string, assigneeAgentId?: string | null) {
    assertCompanyAccess(req, orgId);
    if (req.actor.type === "board") return;
    if (req.actor.type !== "agent" || !req.actor.agentId) throw unauthorized();
    if (assigneeAgentId && assigneeAgentId !== req.actor.agentId) {
      throw forbidden("Agents can only manage automations assigned to themselves");
    }
  }

  async function assertCanManageExistingAutomation(req: Request, automationId: string) {
    const automation = await svc.get(automationId);
    if (!automation) return null;
    assertCompanyAccess(req, automation.orgId);
    if (req.actor.type === "board") return automation;
    if (req.actor.type !== "agent" || !req.actor.agentId) throw unauthorized();
    if (automation.assigneeAgentId !== req.actor.agentId) {
      throw forbidden("Agents can only manage automations assigned to themselves");
    }
    return automation;
  }

  if (!nativeAutomationReads) {
    router.get("/orgs/:orgId/automations", async (req, res) => {
      const orgId = req.params.orgId as string;
      assertCompanyAccess(req, orgId);
      await sendAutomationRead(res, rustBridge, req.actor, orgId, { operation: "list" });
    });
  }

  if (!nativeAutomationReads) {
    router.post("/orgs/:orgId/automations", validate(createAutomationSchema), async (req, res) => {
      const orgId = req.params.orgId as string;
      await assertBoardCanAssignTasks(req, orgId);
      assertCanManageCompanyAutomation(req, orgId, req.body.assigneeAgentId);
      const created = await svc.create(orgId, req.body, {
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "automation.created",
        entityType: "automation",
        entityId: created.id,
        details: { title: created.title, assigneeAgentId: created.assigneeAgentId },
      });
      res.status(201).json(created);
    });
  }

  if (!nativeAutomationReads) {
    router.get("/automations/:id", async (req, res) => {
      const detail = await svc.get(req.params.id as string);
      if (!detail || detail.status === "archived") {
        res.status(404).json({ error: "Automation not found" });
        return;
      }
      assertCompanyAccess(req, detail.orgId);
      await sendAutomationRead(res, rustBridge, req.actor, detail.orgId, { operation: "detail", automationId: detail.id });
    });
  }

  if (!nativeAutomationReads) {
    router.patch("/automations/:id", validate(updateAutomationSchema), async (req, res) => {
      const automation = await assertCanManageExistingAutomation(req, req.params.id as string);
      if (!automation) {
        res.status(404).json({ error: "Automation not found" });
        return;
      }
      const assigneeWillChange =
        req.body.assigneeAgentId !== undefined &&
        req.body.assigneeAgentId !== automation.assigneeAgentId;
      if (assigneeWillChange) {
        await assertBoardCanAssignTasks(req, automation.orgId);
      }
      const statusWillActivate =
        req.body.status !== undefined &&
        req.body.status === "active" &&
        automation.status !== "active";
      if (statusWillActivate) {
        await assertBoardCanAssignTasks(req, automation.orgId);
      }
      if (req.actor.type === "agent" && req.body.assigneeAgentId && req.body.assigneeAgentId !== req.actor.agentId) {
        throw forbidden("Agents can only assign automations to themselves");
      }
      const updated = await svc.update(automation.id, req.body, {
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      });
      res.json(updated);
    });
  }

  if (!nativeAutomationReads) {
    router.delete("/automations/:id", async (req, res) => {
      const credential = automationDeleteCredential(req);
      if (!rustBridge?.automationDelete) {
        res.status(503).json({ error: "Rust Automation management is unavailable" });
        return;
      }
      let response;
      try {
        response = await rustBridge.automationDelete(req.actor, {
          automationId: req.params.id as string,
          credential,
          runId: req.actor.runId,
        });
      } catch {
        res.status(503).json({ error: "Rust Automation management is unavailable" });
        return;
      }
      if (response.status === 204) {
        res.status(204).end();
        return;
      }
      res.status(response.status).set("content-type", response.contentType).send(response.body);
    });
  }

  if (!nativeAutomationReads) {
    router.get("/automations/:id/runs", async (req, res) => {
      const automation = await svc.get(req.params.id as string);
      if (!automation) {
        res.status(404).json({ error: "Automation not found" });
        return;
      }
      assertCompanyAccess(req, automation.orgId);
      const limit = Number(req.query.limit ?? 50);
      await sendAutomationRead(res, rustBridge, req.actor, automation.orgId, {
        operation: "runs", automationId: automation.id, limit: Number.isFinite(limit) ? limit : 50,
      });
    });
  }

  if (!nativeAutomationReads) {
    router.post("/automations/:id/triggers", validate(createAutomationTriggerSchema), async (req, res) => {
      const automation = await assertCanManageExistingAutomation(req, req.params.id as string);
      if (!automation) {
        res.status(404).json({ error: "Automation not found" });
        return;
      }
      await assertBoardCanAssignTasks(req, automation.orgId);
      const created = await svc.createTrigger(automation.id, req.body, {
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        orgId: automation.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "automation.trigger_created",
        entityType: "automation_trigger",
        entityId: created.trigger.id,
        details: { automationId: automation.id, kind: created.trigger.kind },
      });
      res.status(201).json(created);
    });
  }

  if (!nativeAutomationReads) {
    router.patch("/automation-triggers/:id", validate(updateAutomationTriggerSchema), async (req, res) => {
      const trigger = await svc.getTrigger(req.params.id as string);
      if (!trigger) {
        res.status(404).json({ error: "Automation trigger not found" });
        return;
      }
      const automation = await assertCanManageExistingAutomation(req, trigger.automationId);
      if (!automation) {
        res.status(404).json({ error: "Automation not found" });
        return;
      }
      await assertBoardCanAssignTasks(req, automation.orgId);
      const updated = await svc.updateTrigger(trigger.id, req.body, {
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        orgId: automation.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "automation.trigger_updated",
        entityType: "automation_trigger",
        entityId: trigger.id,
        details: { automationId: automation.id, kind: updated?.kind ?? trigger.kind },
      });
      res.json(updated);
    });
  }

  if (!nativeAutomationReads) {
    router.delete("/automation-triggers/:id", async (req, res) => {
      const trigger = await svc.getTrigger(req.params.id as string);
      if (!trigger) {
        res.status(404).json({ error: "Automation trigger not found" });
        return;
      }
      const automation = await assertCanManageExistingAutomation(req, trigger.automationId);
      if (!automation) {
        res.status(404).json({ error: "Automation not found" });
        return;
      }
      await svc.deleteTrigger(trigger.id);
      const actor = getActorInfo(req);
      await logActivity(db, {
        orgId: automation.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "automation.trigger_deleted",
        entityType: "automation_trigger",
        entityId: trigger.id,
        details: { automationId: automation.id, kind: trigger.kind },
      });
      res.status(204).end();
    });
  }

  if (!nativeAutomationReads) {
    router.post(
      "/automation-triggers/:id/rotate-secret",
      validate(rotateAutomationTriggerSecretSchema),
      async (req, res) => {
        const trigger = await svc.getTrigger(req.params.id as string);
        if (!trigger) {
          res.status(404).json({ error: "Automation trigger not found" });
          return;
        }
        const automation = await assertCanManageExistingAutomation(req, trigger.automationId);
        if (!automation) {
          res.status(404).json({ error: "Automation not found" });
          return;
        }
        const rotated = await svc.rotateTriggerSecret(trigger.id, {
          agentId: req.actor.type === "agent" ? req.actor.agentId : null,
          userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
        });
        const actor = getActorInfo(req);
        await logActivity(db, {
          orgId: automation.orgId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          action: "automation.trigger_secret_rotated",
          entityType: "automation_trigger",
          entityId: trigger.id,
          details: { automationId: automation.id },
        });
        res.json(rotated);
      },
    );
  }

  router.post("/automations/:id/run", validate(runAutomationSchema), async (req, res) => {
    const automation = await assertCanManageExistingAutomation(req, req.params.id as string);
    if (!automation) {
      res.status(404).json({ error: "Automation not found" });
      return;
    }
    await assertBoardCanAssignTasks(req, automation.orgId);
    const run = await svc.runAutomation(automation.id, req.body);
    const actor = getActorInfo(req);
    await logActivity(db, {
      orgId: automation.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "automation.run_triggered",
      entityType: "automation_run",
      entityId: run.id,
      details: { automationId: automation.id, source: run.source, status: run.status },
    });
    res.status(202).json(run);
  });

  router.post("/automation-triggers/public/:publicId/fire", async (req, res) => {
    const result = await svc.firePublicTrigger(req.params.publicId as string, {
      authorizationHeader: req.header("authorization"),
      signatureHeader: req.header("x-rudder-signature"),
      timestampHeader: req.header("x-rudder-timestamp"),
      idempotencyKey: req.header("idempotency-key"),
      rawBody: (req as { rawBody?: Buffer }).rawBody ?? null,
      payload: typeof req.body === "object" && req.body !== null ? req.body as Record<string, unknown> : null,
    });
    res.status(202).json(result);
  });

  return router;
}
