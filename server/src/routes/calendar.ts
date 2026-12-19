import type { Db } from "@rudderhq/db";
import {
  googleCalendarSyncSchema,
  updateGoogleCalendarOAuthConfigSchema,
} from "@rudderhq/shared";
import { Router, type Request, type Response } from "express";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { calendarNativeRequest, type CalendarNativeBridge } from "../services/calendar-native-bridge.js";
import { calendarService } from "../services/calendar.js";
import { RustFoundationBridgeError } from "../services/rust-foundation-bridge.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

function redirectUri(req: Request) {
  return `${req.protocol}://${req.get("host")}/api/orgs/${encodeURIComponent(req.params.orgId as string)}/calendar/google/callback`;
}

export function calendarRoutes(db: Db, native?: CalendarNativeBridge) {
  const router = Router();
  const svc = calendarService(db);

  function boardOrganization(req: Request) {
    assertBoard(req);
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    return orgId;
  }

  async function nativeRequest(req: Request, res: Response, body: Record<string, unknown>) {
    const orgId = boardOrganization(req);
    if (!native?.calendar) {
      res.status(503).json({ error: "Rust Calendar is unavailable", code: "rust_foundation_calendar_unavailable" });
      return;
    }
    const actor = getActorInfo(req);
    try {
      const result = await native.calendar(req.actor, orgId, calendarNativeRequest(body, actor.runId ?? null));
      res.status(result.status).setHeader("content-type", result.contentType).send(result.body);
    } catch (error) {
      if (!(error instanceof RustFoundationBridgeError)) throw error;
      res.status(503).json({ error: "Rust Calendar is unavailable", code: "rust_foundation_calendar_unavailable" });
    }
  }

  function command(operation: string, fields?: (req: Request) => Record<string, unknown>) {
    return (req: Request, res: Response) => nativeRequest(req, res, { operation, ...fields?.(req) });
  }

  if (native?.publicIngressEnabled !== true) {
    router.get("/orgs/:orgId/calendar/sources", command("source.list"));
  }
  if (!native?.publicIngressEnabled) {
    router.post("/orgs/:orgId/calendar/sources", command("source.create", (req) => ({ input: req.body })));
    router.patch("/orgs/:orgId/calendar/sources/:sourceId", command("source.update", (req) => ({ id: req.params.sourceId, input: req.body })));
    router.delete("/orgs/:orgId/calendar/sources/:sourceId", command("source.delete", (req) => ({ id: req.params.sourceId })));
  }
  if (native?.publicIngressEnabled !== true) {
    router.get("/orgs/:orgId/calendar/events", command("event.list", (req) => ({ filters: req.query })));
  }
  if (!native?.publicIngressEnabled) {
    router.post("/orgs/:orgId/calendar/events", command("event.create", (req) => ({ input: req.body })));
  }
  if (native?.publicIngressEnabled !== true) {
    router.get("/orgs/:orgId/calendar/events/:eventId", command("event.detail", (req) => ({ id: req.params.eventId })));
  }
  if (!native?.publicIngressEnabled) {
    router.patch("/orgs/:orgId/calendar/events/:eventId", command("event.update", (req) => ({ id: req.params.eventId, input: req.body })));
    router.delete("/orgs/:orgId/calendar/events/:eventId", command("event.delete", (req) => ({ id: req.params.eventId })));
  }

  router.post("/orgs/:orgId/calendar/google/connect", async (req, res) => {
    const orgId = boardOrganization(req);
    const actor = getActorInfo(req);
    const result = await svc.connectGoogle(orgId, redirectUri(req), { userId: actor.actorId });
    await logActivity(db, {
      orgId,
      ...actor,
      action: "calendar.google_connected",
      entityType: "calendar_source",
      entityId: result.source.id,
      details: { status: result.status, visibilityDefault: result.source.visibilityDefault },
    });
    res.json(result);
  });

  router.get("/orgs/:orgId/calendar/google/config", async (req, res) => {
    const orgId = boardOrganization(req);
    res.json(await svc.getGoogleOAuthConfig(orgId, redirectUri(req)));
  });

  router.patch("/orgs/:orgId/calendar/google/config", validate(updateGoogleCalendarOAuthConfigSchema), async (req, res) => {
    const orgId = boardOrganization(req);
    const actor = getActorInfo(req);
    const config = await svc.updateGoogleOAuthConfig(orgId, req.body, redirectUri(req), { userId: actor.actorId });
    await logActivity(db, {
      orgId,
      ...actor,
      action: "calendar.google_oauth_config_updated",
      entityType: "calendar_source",
      entityId: orgId,
      details: {
        clientIdConfigured: config.clientId.trim().length > 0,
        clientSecretConfigured: config.clientSecretConfigured,
        cleared: req.body.clear === true,
      },
    });
    res.json(config);
  });

  router.get("/orgs/:orgId/calendar/google/callback", async (req, res) => {
    const orgId = boardOrganization(req);
    const actor = getActorInfo(req);
    const code = String(req.query.code ?? "");
    const state = typeof req.query.state === "string" ? req.query.state : null;
    const source = await svc.completeGoogleCallback(orgId, { code, state, redirectUri: redirectUri(req) }, { userId: actor.actorId });
    await logActivity(db, {
      orgId,
      ...actor,
      action: "calendar.google_authorized",
      entityType: "calendar_source",
      entityId: source.id,
      details: { visibilityDefault: source.visibilityDefault },
    });
    res.redirect(303, "/dashboard/calendar?google=connected");
  });

  router.post("/orgs/:orgId/calendar/google/sync", validate(googleCalendarSyncSchema), async (req, res) => {
    const orgId = boardOrganization(req);
    const actor = getActorInfo(req);
    const result = await svc.syncGoogle(orgId, req.body.sourceId);
    await logActivity(db, {
      orgId,
      ...actor,
      action: "calendar.google_synced",
      entityType: "calendar_source",
      entityId: result.source.id,
      details: { importedCount: result.importedCount, status: result.source.status },
    });
    res.json(result);
  });

  return router;
}
