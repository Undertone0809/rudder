import {
  activityLog, agents, automationRuns, automations, automationTriggers,
  organizationMutationOutbox, organizationSecrets, organizationSecretVersions,
} from "@rudderhq/db";
import { eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { automationRoutes } from "../routes/automations.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("deletes only the trigger through the %s public Automation entry", async (ingress) => {
  const fixture = await database();
  const db = fixture.db;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  try {
    const { orgId, empty, userId, agentToken, boardToken } = await identities(db);
    const [assignee] = await db.insert(agents).values({
      orgId, name: "Assigned Agent", role: "general",
    }).returning({ id: agents.id });
    const [automation] = await db.insert(automations).values({
      orgId, assigneeAgentId: assignee!.id, title: "Weekly webhook",
    }).returning();
    const automationId = automation!.id;
    const [secret] = await db.insert(organizationSecrets).values({
      orgId, name: "synthetic-webhook", purpose: "user_managed",
    }).returning();
    const secretId = secret!.id;
    const [version] = await db.insert(organizationSecretVersions).values({
      secretId, version: 1, material: { synthetic: true }, valueSha256: "synthetic",
    }).returning();
    // The Board belongs to both organizations. A malformed cross-org trigger
    // therefore exercises the trigger-parent invariant independently of membership.
    const [webhook, sibling, mismatched] = await db.insert(automationTriggers).values([
      { orgId, automationId, kind: "webhook", publicId: randomUUID(), secretId },
      { orgId, automationId, kind: "schedule", cronExpression: "0 9 * * 1", timezone: "UTC" },
      { orgId: empty, automationId, kind: "schedule", cronExpression: "0 10 * * 1", timezone: "UTC" },
    ]).returning();
    const [history] = await db.insert(automationRuns).values({
      orgId, automationId, triggerId: webhook!.id, source: "webhook",
      triggerPayload: { message: "Historical delivery" },
    }).returning();

    server = await publicServer(fixture, ingress, (app, bridge) => app.use("/api", automationRoutes(db, bridge)));
    const target = server.target;
    const remove = (id: string, token: string) =>
      request(target).delete(`/api/automation-triggers/${id}`).set("authorization", `Bearer ${token}`);
    const triggerRows = (id: string) => db.select().from(automationTriggers).where(eq(automationTriggers.id, id));
    const triggerAudits = () => db.select().from(activityLog).where(inArray(activityLog.entityId, [webhook!.id, mismatched!.id]));

    const denied = await remove(webhook!.id, agentToken);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe("Agents can only manage automations assigned to themselves");
    expect(await triggerRows(webhook!.id)).toEqual([webhook]);

    expect((await remove(mismatched!.id, boardToken)).status).toBe(404);
    expect(await triggerRows(mismatched!.id)).toEqual([mismatched]);
    expect(await triggerAudits()).toEqual([]);
    expect(await db.select().from(organizationMutationOutbox)).toEqual([]);

    const removed = await remove(webhook!.id, boardToken);
    expect(removed.status).toBe(204);
    expect(removed.text).toBe("");
    expect((await remove(webhook!.id, boardToken)).status).toBe(404);

    expect(await triggerRows(webhook!.id)).toEqual([]);
    expect(await triggerRows(sibling!.id)).toEqual([sibling]);
    expect(await triggerRows(mismatched!.id)).toEqual([mismatched]);
    expect(await db.select().from(automations).where(eq(automations.id, automationId))).toEqual([automation]);
    expect(await db.select().from(automationRuns).where(eq(automationRuns.id, history!.id)))
      .toEqual([{ ...history, triggerId: null }]);
    expect(await db.select().from(organizationSecrets).where(eq(organizationSecrets.id, secretId))).toEqual([secret]);
    expect(await db.select().from(organizationSecretVersions).where(eq(organizationSecretVersions.secretId, secretId)))
      .toEqual([version]);

    const written = await triggerAudits();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      orgId, actorType: "user", actorId: userId, action: "automation.trigger_deleted",
      entityType: "automation_trigger", entityId: webhook!.id,
      details: { automationId, kind: "webhook" },
    });
    const outbox = await db.select().from(organizationMutationOutbox);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ orgId, activityId: written[0]!.id, eventType: "activity.logged" });
  } finally {
    try { await server?.close(); } finally { await fixture.close(); }
  }
}, 60_000);
