import {
  activityLog, agents, automationRuns, automations, automationTriggers, boardApiKeys,
  organizationMutationOutbox, organizationSecrets, organizationSecretVersions,
} from "@rudderhq/db";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { automationRoutes } from "../routes/automations.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("deletes through the %s public Automation entry", async (ingress) => {
  const fixture = await database();
  const db = fixture.db;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  try {
    const { orgId, foreign, agentId, userId, agentToken, boardToken } = await identities(db);
    const [other, foreignAgent] = await db.insert(agents).values([
      { orgId, name: "Other assigned Agent", role: "general" },
      { orgId: foreign, name: "Separate organization Agent", role: "general" },
    ]).returning({ id: agents.id });
    const title = "Weekly check-in 雪";
    const [board, assigned, unassigned, outOfScope, rollback, revoked, grouped, urn] = await db.insert(automations).values([
      { orgId, assigneeAgentId: agentId, title },
      { orgId, assigneeAgentId: agentId, title: "Agent-managed reports" },
      { orgId, assigneeAgentId: other!.id, title: "Another Agent's checks" },
      { orgId: foreign, assigneeAgentId: foreignAgent!.id, title: "Separate reports" },
      { orgId, assigneeAgentId: agentId, title: "Retry after a database failure" },
      { orgId, assigneeAgentId: agentId, title: "Wait for current authorization" },
      { orgId, assigneeAgentId: agentId, title: "PostgreSQL grouped UUID spelling" },
      { orgId, assigneeAgentId: agentId, title: "URN UUID spelling" },
    ]).returning({ id: automations.id });
    async function addHistory(automationId: string) {
      const [secret] = await db.insert(organizationSecrets).values({
        orgId, name: `synthetic-webhook-${automationId}`, purpose: "user_managed",
      }).returning({ id: organizationSecrets.id });
      await db.insert(organizationSecretVersions).values({
        secretId: secret!.id, version: 1, material: { synthetic: true }, valueSha256: "synthetic",
      });
      const [trigger] = await db.insert(automationTriggers).values({
        orgId, automationId, kind: "webhook", secretId: secret!.id, publicId: randomUUID(),
      }).returning({ id: automationTriggers.id });
      await db.insert(automationRuns).values({ orgId, automationId, triggerId: trigger!.id, source: "webhook" });
      return secret!.id;
    }
    const boardSecret = await addHistory(board!.id);
    const rollbackSecret = await addHistory(rollback!.id);
    const unrelatedSecret = await addHistory(unassigned!.id);
    const groupedSecret = await addHistory(grouped!.id);
    const urnSecret = await addHistory(urn!.id);
    server = await publicServer(fixture, ingress, (app, bridge) => app.use("/api", automationRoutes(db, bridge)));
    const target = server.target;
    const remove = (id: string, token?: string) => {
      const action = request(target).delete(`/api/automations/${id}`);
      return token ? action.set("authorization", `Bearer ${token}`) : action;
    };
    const audits = (id: string) => db.select().from(activityLog).where(and(eq(activityLog.entityId, id), eq(activityLog.action, "automation.deleted")));
    async function relatedRows(id: string, secretId: string) {
      const rows = await Promise.all([
        db.select().from(automations).where(eq(automations.id, id)),
        db.select().from(automationTriggers).where(eq(automationTriggers.automationId, id)),
        db.select().from(automationRuns).where(eq(automationRuns.automationId, id)),
        db.select().from(organizationSecrets).where(eq(organizationSecrets.id, secretId)),
        db.select().from(organizationSecretVersions).where(eq(organizationSecretVersions.secretId, secretId)),
      ]);
      return rows.map((list) => list.length);
    }

    expect((await remove(board!.id)).status).toBe(401);
    expect((await remove(unassigned!.id, agentToken)).body.error).toBe("Agents can only manage automations assigned to themselves");
    expect((await remove(outOfScope!.id, boardToken)).status).toBe(403);
    const agentScope = await remove(outOfScope!.id, agentToken);
    expect(agentScope.status).toBe(403);
    expect(agentScope.body.error).toBe(ingress === "off" ? "Agent key cannot access another organization" : "Agent cannot access this organization");
    expect(await audits(unassigned!.id)).toHaveLength(0);
    expect(await audits(outOfScope!.id)).toHaveLength(0);

    const responses = await Promise.all([remove(board!.id, boardToken), remove(board!.id, boardToken)]);
    expect(responses.map(({ status }) => status).sort()).toEqual([204, 404]);
    expect(responses.find(({ status }) => status === 204)?.text).toBe("");
    expect((await request(target).get(`/api/automations/${board!.id}`).set("authorization", `Bearer ${boardToken}`)).status).toBe(404);
    expect(await relatedRows(board!.id, boardSecret)).toEqual([0, 0, 0, 0, 0]);
    expect(await relatedRows(unassigned!.id, unrelatedSecret)).toEqual([1, 1, 1, 1, 1]);
    const written = await audits(board!.id);
    expect(written).toMatchObject([{ orgId, actorType: "user", actorId: userId, details: { title } }]);
    expect(await db.select().from(organizationMutationOutbox).where(eq(organizationMutationOutbox.activityId, written[0]!.id)))
      .toMatchObject([{ eventType: "activity.logged" }]);

    const groupedPath = grouped!.id.replaceAll("-", "").match(/.{4}/g)!.join("-");
    for (const [id, secret, path, deletes] of [
      [grouped!.id, groupedSecret, groupedPath, ingress === "off"],
      [urn!.id, urnSecret, `urn:uuid:${urn!.id}`, ingress === "required"],
    ] as const) {
      const result = await remove(path, boardToken);
      expect(result.status).toBe(deletes ? 204 : 500);
      expect(await relatedRows(id, secret)).toEqual(Array(5).fill(deletes ? 0 : 1));
      expect(await audits(id)).toHaveLength(deletes ? 1 : 0);
    }
    expect(await relatedRows(unassigned!.id, unrelatedSecret)).toEqual([1, 1, 1, 1, 1]);

    expect((await remove(assigned!.id, agentToken)).status).toBe(204);
    expect(await audits(assigned!.id)).toMatchObject([{ actorType: "agent", actorId: agentId, agentId }]);

    await db.execute(sql`CREATE FUNCTION fail_automation_delete_audit() RETURNS trigger LANGUAGE plpgsql AS
      $$BEGIN RAISE EXCEPTION 'synthetic Automation outbox failure'; END;$$`);
    await db.execute(sql`CREATE TRIGGER fail_automation_delete_audit BEFORE INSERT ON organization_mutation_outbox
      FOR EACH ROW EXECUTE FUNCTION fail_automation_delete_audit()`);
    try {
      expect((await remove(rollback!.id, boardToken)).status).toBe(500);
      expect(await relatedRows(rollback!.id, rollbackSecret)).toEqual([1, 1, 1, 1, 1]);
      expect(await audits(rollback!.id)).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER fail_automation_delete_audit ON organization_mutation_outbox`);
    }
    expect((await remove(rollback!.id, boardToken)).status).toBe(204);
    expect(await relatedRows(rollback!.id, rollbackSecret)).toEqual([0, 0, 0, 0, 0]);
    expect(await audits(rollback!.id)).toHaveLength(1);

    let ready!: () => void;
    let unlock!: () => void;
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const release = new Promise<void>((resolve) => { unlock = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM automations WHERE id=${revoked!.id}::uuid FOR UPDATE`);
      ready();
      await release;
    });
    await Promise.race([locked, holder]);
    const awaitingDeletion = remove(revoked!.id, boardToken).then((result) => result);
    try {
      await expect.poll(async () => {
        const [row] = await db.execute(sql`SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE wait_event_type='Lock' AND query LIKE '%FROM automations t WHERE id=%FOR UPDATE'`);
        return row?.blocked;
      }, { timeout: 5_000 }).toBe(1);
      await db.update(boardApiKeys).set({ revokedAt: new Date() }).where(eq(boardApiKeys.userId, userId));
    } finally {
      unlock();
      await holder;
    }
    expect((await awaitingDeletion).status).toBe(401);
    expect(await db.select().from(automations).where(eq(automations.id, revoked!.id))).toHaveLength(1);
    expect(await audits(revoked!.id)).toHaveLength(0);
  } finally {
    try { await server?.close(); } finally { await fixture.close(); }
  }
}, 60_000);
