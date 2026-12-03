import { activityLog, agents, automations, chatConversations, organizationMutationOutbox, principalPermissionGrants, projects } from "@rudderhq/db";
import request from "supertest";
import { expect, it } from "vitest";
import { automationRoutes } from "../routes/automations.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("updates Automation definitions through Rust in %s mode", async (ingress) => {
  const fixture = await database();
  const db = fixture.db;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  try {
    const { orgId, foreign, userId, agentId, boardToken, agentToken } = await identities(db);
    const [other] = await db.insert(agents).values({ orgId, name: "Another fixture agent", role: "general" }).returning();
    const [foreignProject] = await db.insert(projects).values({ orgId: foreign, name: "Foreign fixture" }).returning();
    const [chat] = await db.insert(chatConversations).values({ orgId, title: "Unrelated fixture Chat" }).returning();
    const recipient = "fixture-previous-board";
    const overrides = { agentRuntimeConfig: { model: "fixture-model" } };
    const triggered = new Date("2026-03-01T10:00:00Z");
    const [automation] = await db.insert(automations).values({
      orgId, title: "Review queue", assigneeAgentId: agentId, status: "paused", outputMode: "track_issue",
      assigneeAgentRuntimeOverrides: overrides, notifyOnIssueCreated: true,
      notifyOnIssueCreatedUserId: recipient, lastTriggeredAt: triggered,
    }).returning();
    const [foreignAutomation] = await db.insert(automations).values({
      orgId: foreign, title: "External Automation",
      assigneeAgentId: (await db.insert(agents).values({ orgId: foreign, name: "Foreign agent", role: "general" }).returning())[0]!.id,
    }).returning();
    const id = automation!.id;
    server = await publicServer(fixture, ingress, (app, bridge) => app.use("/api", automationRoutes(db, bridge)));
    const target = server.target;
    const edit = (token: string, patch: object, automationId = id) => request(target)
      .patch(`/api/automations/${automationId}`).set("authorization", `Bearer ${token}`).send(patch);
    const snapshot = async () => ({
      definitions: await db.select().from(automations).orderBy(automations.id),
      activity: await db.select().from(activityLog).orderBy(activityLog.id),
      outbox: await db.select().from(organizationMutationOutbox).orderBy(organizationMutationOutbox.id),
    });
    const before = await snapshot();
    expect((await request(target).patch(`/api/automations/${id}`).send({ title: "Anonymous" })).status).toBe(401);
    expect((await edit(boardToken, { status: "active" })).status).toBe(403);
    expect((await edit(boardToken, { assigneeAgentId: other!.id })).status).toBe(403);
    expect((await edit(agentToken, { assigneeAgentId: other!.id })).status).toBe(403);
    expect((await edit(boardToken, { title: "Foreign" }, foreignAutomation!.id)).status).toBe(403);
    expect((await edit(boardToken, { projectId: foreignProject!.id })).status).toBe(422);
    expect((await edit(boardToken, { outputMode: "chat_output", chatConversationId: chat!.id })).status).toBe(400);
    expect(await snapshot()).toEqual(before);

    await db.$client.unsafe(`
      CREATE FUNCTION test_fail_definition_update_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic Automation update outbox failure'; END;
      $$;
      CREATE CONSTRAINT TRIGGER test_fail_definition_update_outbox AFTER INSERT ON organization_mutation_outbox
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_fail_definition_update_outbox();
    `);
    try {
      expect((await edit(boardToken, { title: "Revised review queue" })).status).toBe(500);
      expect(await snapshot()).toEqual(before);
    } finally {
      await db.$client.unsafe("DROP TRIGGER test_fail_definition_update_outbox ON organization_mutation_outbox");
    }

    const changed = await edit(boardToken, { title: "Revised review queue" });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      title: "Revised review queue", assigneeAgentRuntimeOverrides: overrides, notifyOnIssueCreated: true,
      notifyOnIssueCreatedUserId: recipient, lastTriggeredAt: triggered.toISOString(), updatedByUserId: userId,
    });
    const committed = await snapshot();
    expect(committed.activity).toEqual([expect.objectContaining({ action: "automation.updated", entityId: id, actorId: userId })]);
    expect(committed.outbox).toEqual([expect.objectContaining({ activityId: committed.activity[0]!.id })]);

    const edits = await Promise.all([
      edit(agentToken, { instructions: "Inspect the review queue" }),
      edit(boardToken, { priority: "high" }),
    ]);
    expect(edits.map((response) => response.status)).toEqual([200, 200]);
    expect(edits[0]!.body.updatedByAgentId).toBe(agentId);
    const detail = await request(target).get(`/api/automations/${id}`).set("authorization", `Bearer ${boardToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ description: "Inspect the review queue", priority: "high" });

    await db.insert(principalPermissionGrants).values({ orgId, principalType: "user", principalId: userId, permissionKey: "tasks:assign" });
    const reassigned = await edit(boardToken, { status: "active", assigneeAgentId: other!.id, outputMode: "chat_output" });
    expect(reassigned.status).toBe(200);
    expect(reassigned.body).toMatchObject({
      status: "active", assigneeAgentId: other!.id, assigneeAgentRuntimeOverrides: null,
      outputMode: "chat_output", notifyOnIssueCreated: false, notifyOnIssueCreatedUserId: null,
    });
    const after = await snapshot();
    expect(after.activity).toHaveLength(4);
    expect(after.outbox).toHaveLength(4);
    expect(after.definitions.find((row) => row.id === foreignAutomation!.id)).toEqual(foreignAutomation);
  } finally {
    try { await server?.close(); } finally { await fixture.close(); }
  }
}, 60_000);
