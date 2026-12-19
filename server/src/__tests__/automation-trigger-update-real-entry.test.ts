import {
  activityLog, agents, automationRuns, automations, automationTriggers, organizationMutationOutbox,
  principalPermissionGrants,
} from "@rudderhq/db";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import { automationRoutes } from "../routes/automations.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("updates a schedule through the %s public Automation entry", async (ingress) => {
  const fixture = await database();
  const { db } = fixture;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  try {
    const { orgId, foreign, agentId, userId, agentToken, boardToken } = await identities(db);
    const [otherAgent, foreignAgent] = await db.insert(agents).values([
      { orgId, name: "Other assigned Agent", role: "general" },
      { orgId: foreign, name: "Separate organization Agent", role: "general" },
    ]).returning({ id: agents.id });
    const [owned, unassigned, foreignAutomation] = await db.insert(automations).values([
      { orgId, assigneeAgentId: agentId, title: "Assigned schedule", status: "active" },
      { orgId, assigneeAgentId: otherAgent!.id, title: "Another Agent's schedule", status: "active" },
      { orgId: foreign, assigneeAgentId: foreignAgent!.id, title: "Separate schedule", status: "active" },
    ]).returning({ id: automations.id });
    const previousTick = new Date("2000-01-01T00:00:00.000Z");
    const triggerFields = { kind: "schedule", label: "Original", enabled: true, cronExpression: "7 10 * * *", timezone: "pSt", nextRunAt: previousTick } as const;
    const [schedule, otherSchedule, foreignSchedule, noTimezone, noCron] = await db.insert(automationTriggers).values([
      { ...triggerFields, orgId, automationId: owned!.id },
      { ...triggerFields, orgId, automationId: unassigned!.id },
      { ...triggerFields, orgId: foreign, automationId: foreignAutomation!.id },
      { ...triggerFields, orgId, automationId: owned!.id, timezone: null },
      { ...triggerFields, orgId, automationId: owned!.id, cronExpression: null },
    ]).returning();
    const trigger = schedule!;
    server = await publicServer(fixture, ingress, (app, bridge) => app.use("/api", automationRoutes(db, bridge)));
    const update = (id: string, patch: object, token?: string) => {
      const call = request(server!.target).patch(`/api/automation-triggers/${id}`).send(patch);
      return token ? call.set("authorization", `Bearer ${token}`) : call;
    };
    const rejectedPatch = { enabled: false };
    const readSchedule = () => db.select().from(automationTriggers).where(eq(automationTriggers.id, trigger.id)).then(([row]) => row);
    const audits = () => db.select().from(activityLog)
      .where(and(eq(activityLog.entityType, "automation_trigger"), eq(activityLog.action, "automation.trigger_updated")));
    const outbox = () => db.select().from(organizationMutationOutbox);

    expect((await update(trigger.id, rejectedPatch)).status).toBe(401);
    expect((await update(otherSchedule!.id, rejectedPatch, agentToken)).body.error).toBe("Agents can only manage automations assigned to themselves");
    expect((await update(foreignSchedule!.id, rejectedPatch, agentToken)).status).toBe(403);
    expect((await update(trigger.id, rejectedPatch, boardToken)).body.error).toBe("Missing permission: tasks:assign");
    expect(await readSchedule()).toEqual(trigger);
    expect(await audits()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);

    await db.insert(principalPermissionGrants).values({
      orgId, principalType: "user", principalId: userId, permissionKey: "tasks:assign",
    });
    expect((await update(trigger.id, { timezone: null }, boardToken)).status).toBe(422);
    expect((await update(trigger.id, { enabled: "false" }, boardToken)).status).toBe(400);
    for (const [legacy, patch, error] of [
      [noTimezone!, { cronExpression: "60 * * * *" }, "out of range"],
      [noCron!, { timezone: "Invalid/Synthetic" }, "Invalid timezone: Invalid/Synthetic"],
    ] as const) {
      const rejected = await update(legacy.id, patch, boardToken);
      expect(rejected.status).toBe(422);
      expect(rejected.body.error).toContain(error);
      expect(await db.select().from(automationTriggers).where(eq(automationTriggers.id, legacy.id))).toEqual([legacy]);
    }
    expect(await readSchedule()).toEqual(trigger);
    expect(await audits()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);

    await db.execute(sql`CREATE FUNCTION fail_automation_trigger_update_audit() RETURNS trigger LANGUAGE plpgsql AS
      $$BEGIN RAISE EXCEPTION 'synthetic Automation update outbox failure'; END;$$`);
    await db.execute(sql`CREATE TRIGGER fail_automation_trigger_update_audit BEFORE INSERT ON organization_mutation_outbox
      FOR EACH ROW EXECUTE FUNCTION fail_automation_trigger_update_audit()`);
    try {
      expect((await update(trigger.id, rejectedPatch, boardToken)).status).toBe(500);
      expect(await readSchedule()).toEqual(trigger);
      expect(await audits()).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER fail_automation_trigger_update_audit ON organization_mutation_outbox`);
    }

    const start = Date.now();
    const disabled = await update(trigger.id, { enabled: false, label: " Paused " }, boardToken);
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({
      id: trigger.id, enabled: false, label: "Paused", timezone: "pSt", updatedByUserId: userId, updatedByAgentId: null,
    });
    const disabledTick = new Date(disabled.body.nextRunAt);
    expect(disabledTick.getTime()).toBeGreaterThan(start);
    expect(new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
    }).format(disabledTick)).toBe("10:07");
    expect(await readSchedule()).toMatchObject({ enabled: false, timezone: "pSt", nextRunAt: disabledTick });

    const resumed = await update(trigger.id, { enabled: true, cronExpression: "7 * * * *", timezone: "Asia/Kathmandu" }, agentToken);
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      id: trigger.id, enabled: true, label: "Paused", cronExpression: "7 * * * *", timezone: "Asia/Kathmandu",
      updatedByAgentId: agentId, updatedByUserId: null,
    });
    const next = new Date(resumed.body.nextRunAt);
    expect(next.getTime()).toBeGreaterThan(start);
    expect(next.getUTCMinutes()).toBe(22);
    expect(await readSchedule()).toMatchObject({ enabled: true, nextRunAt: next, updatedByAgentId: agentId });

    const entries = await audits();
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ orgId, entityId: trigger.id, actorType: "user", actorId: userId, details: { automationId: owned!.id, kind: "schedule" } }),
      expect.objectContaining({ orgId, entityId: trigger.id, actorType: "agent", actorId: agentId, agentId, details: { automationId: owned!.id, kind: "schedule" } }),
    ]));
    const events = await outbox();
    expect(events).toHaveLength(2);
    for (const entry of entries) {
      expect(events).toContainEqual(expect.objectContaining({ activityId: entry.id, eventType: "activity.logged" }));
    }
    expect(await db.select().from(automationRuns)).toHaveLength(0);
    expect(await db.select().from(automationTriggers).where(eq(automationTriggers.id, otherSchedule!.id))).toEqual([otherSchedule]);
    expect(await db.select().from(automationTriggers).where(eq(automationTriggers.id, foreignSchedule!.id))).toEqual([foreignSchedule]);
  } finally {
    try { await server?.close(); } finally { await fixture.close(); }
  }
}, 60_000);
