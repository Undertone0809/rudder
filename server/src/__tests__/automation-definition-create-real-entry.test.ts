import { activityLog, automations, automationTriggers, chatConversations, organizationMutationOutbox, organizationSecrets, organizationSecretVersions, principalPermissionGrants } from "@rudderhq/db";
import { createHash } from "node:crypto";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { automationRoutes } from "../routes/automations.js";
import { createAutomationFromHost } from "../services/automation-write-bridge.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("creates Automation definitions and atomically writes host triggers in %s mode", async (ingress) => {
  const fixture = await database();
  const db = fixture.db;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  vi.stubEnv("RUDDER_SECRETS_MASTER_KEY", Buffer.alloc(32, 26).toString("base64"));
  try {
    const { orgId, foreign, userId, agentId, boardToken, agentToken } = await identities(db);
    const [conversation, foreignConversation] = await db.insert(chatConversations).values([
      { orgId, preferredAgentId: agentId }, { orgId: foreign },
    ]).returning();
    server = await publicServer(fixture, ingress, (app, bridge) => app.use("/api", automationRoutes(db, bridge)));
    const create = (token: string, definition: object, organization = orgId) => request(server!.target)
      .post(`/api/orgs/${organization}/automations`).set("authorization", `Bearer ${token}`).send(definition);
    const rows = async () => ({
      definitions: await db.select().from(automations).orderBy(automations.id),
      triggers: await db.select().from(automationTriggers).orderBy(automationTriggers.id),
      secrets: await db.select().from(organizationSecrets).orderBy(organizationSecrets.id),
      versions: await db.select().from(organizationSecretVersions).orderBy(organizationSecretVersions.id),
      audit: await db.select().from(activityLog).orderBy(activityLog.id),
      // Delivery may advance while we compare the receipts committed by the request.
      outbox: await db.select({
        id: organizationMutationOutbox.id,
        orgId: organizationMutationOutbox.orgId,
        activityId: organizationMutationOutbox.activityId,
        eventType: organizationMutationOutbox.eventType,
        payload: organizationMutationOutbox.payload,
        createdAt: organizationMutationOutbox.createdAt,
      }).from(organizationMutationOutbox).orderBy(organizationMutationOutbox.id),
    });
    const before = await rows();
    expect((await create(boardToken, { title: "Denied", assigneeAgentId: agentId })).status).toBe(403);
    expect((await create(boardToken, { title: "Foreign", assigneeAgentId: agentId }, foreign)).status).toBe(403);
    expect((await create(agentToken, { title: "Other assignee", assigneeAgentId: userId })).status).toBe(403);
    expect((await create(agentToken, { title: "Select unrelated Chat", assigneeAgentId: agentId, outputMode: "chat_output", chatConversationId: conversation!.id })).status).toBe(400);
    expect(await rows()).toEqual(before);
    await db.insert(principalPermissionGrants).values({ orgId, principalType: "user", principalId: userId, permissionKey: "tasks:assign" });

    const baseDefinition = {
      title: "Scheduled review", assigneeAgentId: agentId, projectId: null, chatConversationId: null,
      status: "active", outputMode: "track_issue", priority: "medium", concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed", notifyOnIssueCreated: false,
    } as const;
    const chat = {
      organizationId: orgId, definition: { ...baseDefinition, outputMode: "chat_output" as const },
      triggers: [{ kind: "schedule" as const, enabled: true, cronExpression: "0 9 * * 1-5", timezone: "America/Chicago" }],
      origin: { kind: "chat" as const, agentId, userId, conversationId: conversation!.id },
    };
    await expect(createAutomationFromHost(server.bridge, {
      ...chat, origin: { ...chat.origin, conversationId: foreignConversation!.id },
    })).rejects.toMatchObject({ status: 404 });

    await db.$client.unsafe(`
      CREATE FUNCTION test_reject_automation_create_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic Automation create outbox failure'; END;
      $$;
      CREATE CONSTRAINT TRIGGER test_reject_automation_create_outbox AFTER INSERT ON organization_mutation_outbox
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_reject_automation_create_outbox();
    `);
    try {
      expect((await create(boardToken, baseDefinition)).status).toBe(500);
      await expect(createAutomationFromHost(server.bridge, chat)).rejects.toMatchObject({ status: 500 });
      expect(await rows()).toEqual(before);
    } finally {
      await db.$client.unsafe("DROP TRIGGER test_reject_automation_create_outbox ON organization_mutation_outbox");
    }

    const publicResult = await create(boardToken, { ...baseDefinition, notifyOnIssueCreated: true });
    expect(publicResult.status).toBe(201);
    expect(publicResult.body).toMatchObject({ createdByUserId: userId, notifyOnIssueCreatedUserId: userId });
    const agentResult = await create(agentToken, baseDefinition);
    expect(agentResult.status).toBe(201);
    expect(agentResult.body).toMatchObject({ createdByAgentId: agentId, createdByUserId: null });
    const scheduled = await createAutomationFromHost(server.bridge, chat);
    expect(scheduled.automation).toMatchObject({ createdByAgentId: agentId, createdByUserId: userId, chatConversationId: null });
    expect(scheduled.triggers).toEqual([expect.objectContaining({
      automationId: scheduled.automation.id, kind: "schedule", createdByAgentId: agentId, createdByUserId: userId, nextRunAt: expect.any(String),
    })]);
    const afterChat = await rows();
    expect(afterChat.audit).toHaveLength(4);
    expect(afterChat.outbox).toHaveLength(4);
    expect(afterChat.audit.find((entry) => entry.entityId === scheduled.automation.id)).toMatchObject({
      action: "automation.created", actorId: agentId, details: { source: "chat_automation_create", chatConversationId: conversation!.id },
    });
    expect(afterChat.audit.find((entry) => entry.entityId === scheduled.triggers[0]!.id)).toMatchObject({
      action: "automation.trigger_created", actorId: agentId, details: { source: "chat_automation_create", chatConversationId: conversation!.id },
    });

    const portable = {
      organizationId: orgId,
      definition: { ...baseDefinition, title: "Historical portable Automation ".repeat(10).trim() },
      triggers: [
        { kind: "webhook" as const, enabled: false, label: "Historical hook label ".repeat(7).trim(), signingMode: "bearer" as const, replayWindowSec: 10 },
        { kind: "api" as const, enabled: true, label: "Second imported trigger" },
      ],
      origin: { kind: "import" as const, userId: null },
    };
    await db.$client.unsafe("ALTER TABLE automation_triggers ADD CONSTRAINT test_reject_second_import CHECK (label IS DISTINCT FROM 'Second imported trigger')");
    try {
      await expect(createAutomationFromHost(server.bridge, portable)).rejects.toMatchObject({ status: 500 });
      expect(await rows()).toEqual(afterChat);
    } finally {
      await db.$client.unsafe("ALTER TABLE automation_triggers DROP CONSTRAINT test_reject_second_import");
    }
    const imported = await createAutomationFromHost(server.bridge, portable);
    expect(imported.automation.title).toBe(portable.definition.title);
    expect(imported.automation.createdByUserId).toBeNull();
    expect(imported.triggers).toEqual([
      expect.objectContaining({ kind: "webhook", automationId: imported.automation.id, label: portable.triggers[0]!.label, replayWindowSec: 10, createdByUserId: null }),
      expect.objectContaining({ kind: "api", automationId: imported.automation.id }),
    ]);
    expect(imported.triggers[0]).not.toHaveProperty("secretMaterial");
    const manual = await createAutomationFromHost(server.bridge, { ...portable, triggers: [], definition: { ...baseDefinition, title: "Imported manual definition" } });
    expect(manual.triggers).toEqual([]);
    const final = await rows();
    expect(final.secrets).toEqual([expect.objectContaining({ id: imported.triggers[0]!.secretId, latestVersion: 1, createdByUserId: null })]);
    expect(final.versions).toHaveLength(1);
    expect(final.audit).toEqual(afterChat.audit);
    expect(final.outbox).toEqual(afterChat.outbox);

    if (ingress === "off") {
      const text = "Large GitHub Markdown\n".repeat(600_000);
      const large = await createAutomationFromHost(server.bridge, {
        ...portable, triggers: [], definition: { ...baseDefinition, title: "Large portable definition", description: text },
      });
      const [stored] = await db.$client<{ bytes: number; sha256: string }[]>`
        SELECT octet_length(description) AS bytes, encode(sha256(convert_to(description, 'UTF8')), 'hex') AS sha256
        FROM automations WHERE id = ${large.automation.id}
      `;
      expect(stored).toEqual({ bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") });
    }
  } finally {
    vi.unstubAllEnvs();
    try { await server?.close(); } finally { await fixture.close(); }
  }
}, 60_000);
