import {
  activityLog, automations, automationTriggers, organizationMutationOutbox,
  organizationSecrets, organizationSecretVersions, principalPermissionGrants,
} from "@rudderhq/db";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { automationRoutes } from "../routes/automations.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("persists trigger creation through Rust in %s mode", async (ingress) => {
  const fixture = await database();
  const db = fixture.db;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  vi.stubEnv("RUDDER_SECRETS_MASTER_KEY", Buffer.alloc(32, 11).toString("base64"));
  vi.stubEnv("RUDDER_API_URL", "https://startup.example.test");
  try {
    const { orgId, userId, agentId, boardToken, agentToken } = await identities(db);
    const [automation] = await db.insert(automations).values({
      orgId, title: "Synthetic scheduled report", assigneeAgentId: agentId,
    }).returning();
    const automationId = automation!.id;
    server = await publicServer(fixture, ingress, (app, bridge) => app.use("/api", automationRoutes(db, bridge)));
    vi.stubEnv("RUDDER_API_URL", "https://current.example.test");
    const target = server.target;
    const create = (token: string) => request(target).post(`/api/automations/${automationId}/triggers`)
      .set("authorization", `Bearer ${token}`).send({ kind: "webhook", signingMode: "hmac_sha256" });
    const rows = async () => ({
      triggers: await db.select().from(automationTriggers).where(eq(automationTriggers.automationId, automationId)),
      secrets: await db.select().from(organizationSecrets).where(eq(organizationSecrets.orgId, orgId)),
      versions: await db.select().from(organizationSecretVersions),
      audit: await db.select().from(activityLog).where(eq(activityLog.orgId, orgId)),
      outbox: await db.select().from(organizationMutationOutbox).where(eq(organizationMutationOutbox.orgId, orgId)),
    });
    const before = await rows();
    expect((await create(boardToken)).status).toBe(403);
    expect(await rows()).toEqual(before);
    await db.insert(principalPermissionGrants).values({ orgId, principalType: "user", principalId: userId, permissionKey: "tasks:assign" });

    await db.$client.unsafe(`
      CREATE FUNCTION test_fail_trigger_create_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic trigger creation outbox failure'; END;
      $$;
      CREATE TRIGGER test_fail_trigger_create_outbox BEFORE INSERT ON organization_mutation_outbox
      FOR EACH ROW EXECUTE FUNCTION test_fail_trigger_create_outbox();
    `);
    try {
      expect((await create(boardToken)).status).toBe(500);
      expect(await rows()).toEqual(before);
    } finally {
      await db.$client.unsafe("DROP TRIGGER test_fail_trigger_create_outbox ON organization_mutation_outbox");
    }

    const created = await create(boardToken);
    expect(created.status).toBe(201);
    const webhook = created.body.trigger;
    expect(webhook).toMatchObject({ kind: "webhook", orgId, automationId, createdByUserId: userId, replayWindowSec: 300 });
    const origin = ingress === "off" ? "https://current.example.test" : "https://startup.example.test";
    expect(created.body.secretMaterial.webhookUrl).toBe(`${origin}/api/automation-triggers/public/${webhook.publicId}/fire`);
    const stored = await rows();
    expect(stored.secrets).toEqual([expect.objectContaining({ id: webhook.secretId, latestVersion: 1 })]);
    expect(stored.versions).toEqual([expect.objectContaining({
      valueSha256: createHash("sha256").update(created.body.secretMaterial.webhookSecret).digest("hex"),
    })]);
    expect(stored.audit).toEqual([expect.objectContaining({ action: "automation.trigger_created", entityId: webhook.id })]);
    expect(stored.outbox).toEqual([expect.objectContaining({ activityId: stored.audit[0]!.id })]);

    const agent = await request(target).post(`/api/automations/${automationId}/triggers`)
      .set("authorization", `Bearer ${agentToken}`).send({ kind: "api" });
    expect(agent.status).toBe(201);
    expect(agent.body.trigger).toMatchObject({ kind: "api", createdByAgentId: agentId });

    const final = await rows();
    expect(final.triggers).toHaveLength(2);
    expect(final.audit).toHaveLength(2);
    expect(final.outbox).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
    try { await server?.close(); } finally { await fixture.close(); }
  }
}, 60_000);
