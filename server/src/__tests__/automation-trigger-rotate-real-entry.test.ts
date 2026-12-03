import {
  activityLog, agents, automationRuns, automations, automationTriggers,
  organizationMutationOutbox, organizationSecrets, organizationSecretVersions,
} from "@rudderhq/db";
import { eq } from "drizzle-orm";
import { createHash, createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { automationRoutes } from "../routes/automations.js";
import { secretService } from "../services/secrets.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("rotates a webhook secret through the %s public entry", async (ingress) => {
  const fixture = await database();
  const db = fixture.db;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  const encodedKey = Buffer.alloc(32, 9).toString("base64");
  vi.stubEnv("RUDDER_SECRETS_MASTER_KEY", `${encodedKey.slice(0, 22)}\n\t${encodedKey.slice(22)}`);
  vi.stubEnv("RUDDER_API_URL", "https://startup.example.test");
  try {
    const { orgId, empty, userId, boardToken, agentToken } = await identities(db);
    const [assignee] = await db.insert(agents).values({ orgId, name: "Assigned Agent", role: "general" }).returning();
    const [automation] = await db.insert(automations).values({
      orgId, title: "Synthetic report", assigneeAgentId: assignee!.id,
      outputMode: "chat_output", concurrencyPolicy: "coalesce_if_active",
    }).returning();
    // Keep a run active so this webhook exercises dispatch without invoking a provider.
    const [active] = await db.insert(automationRuns).values({
      orgId, automationId: automation!.id, source: "manual", status: "running",
    }).returning();
    const oldSecret = "synthetic-old-webhook-material";
    const secret = await secretService(db).create(orgId, { name: "test-webhook", provider: "local_encrypted", value: oldSecret }, { userId });
    const publicId = randomUUID();
    const [trigger, schedule, crossOrg] = await db.insert(automationTriggers).values([
      { orgId, automationId: automation!.id, kind: "webhook", publicId, secretId: secret.id, signingMode: "hmac_sha256", replayWindowSec: 300 },
      { orgId, automationId: automation!.id, kind: "schedule", cronExpression: "0 9 * * 1", timezone: "UTC" },
      { orgId: empty, automationId: automation!.id, kind: "webhook", publicId: randomUUID(), secretId: secret.id, signingMode: "hmac_sha256" },
    ]).returning();
    const triggerId = trigger!.id;
    server = await publicServer(fixture, ingress, (app, bridge) => app.use("/api", automationRoutes(db, bridge)));
    vi.stubEnv("RUDDER_API_URL", "https://current.example.test");
    const target = server.target;
    const rotate = (id: string, token: string) => request(target)
      .post(`/api/automation-triggers/${id}/rotate-secret`).set("authorization", `Bearer ${token}`).send({});
    const rows = async () => ({
      secret: await db.select().from(organizationSecrets).where(eq(organizationSecrets.id, secret.id)),
      versions: await db.select().from(organizationSecretVersions).where(eq(organizationSecretVersions.secretId, secret.id)),
      trigger: await db.select().from(automationTriggers).where(eq(automationTriggers.id, triggerId)),
      audit: await db.select().from(activityLog).where(eq(activityLog.entityId, triggerId)),
      outbox: await db.select().from(organizationMutationOutbox).where(eq(organizationMutationOutbox.orgId, orgId)),
    });
    const before = await rows();
    expect((await rotate(triggerId, agentToken)).status).toBe(403);
    expect((await rotate(schedule!.id, boardToken)).status).toBe(422);
    expect((await rotate(crossOrg!.id, boardToken)).status).toBe(404);
    expect(await rows()).toEqual(before);

    await db.$client.unsafe(`
      CREATE FUNCTION test_fail_rotation_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic rotation outbox failure'; END;
      $$;
      CREATE TRIGGER test_fail_rotation_outbox BEFORE INSERT ON organization_mutation_outbox
      FOR EACH ROW EXECUTE FUNCTION test_fail_rotation_outbox();
    `);
    try {
      expect((await rotate(triggerId, boardToken)).status).toBe(500);
      expect(await rows()).toEqual(before);
    } finally {
      await db.$client.unsafe("DROP TRIGGER test_fail_rotation_outbox ON organization_mutation_outbox");
    }

    const rotated = await rotate(triggerId, boardToken);
    expect(rotated.status).toBe(200);
    expect(rotated.body.trigger).toMatchObject({ id: triggerId, secretId: secret.id, publicId, updatedByUserId: userId });
    const expectedOrigin = ingress === "off" ? "https://current.example.test" : "https://startup.example.test";
    expect(rotated.body.secretMaterial.webhookUrl).toBe(`${expectedOrigin}/api/automation-triggers/public/${publicId}/fire`);
    const material: string = rotated.body.secretMaterial.webhookSecret;
    const stored = await rows();
    expect(stored.secret[0]?.latestVersion).toBe(2);
    expect(stored.versions).toHaveLength(2);
    expect(stored.versions.find((version) => version.version === 2)?.valueSha256)
      .toBe(createHash("sha256").update(material).digest("hex"));
    expect(stored.audit).toHaveLength(1);
    expect(stored.audit[0]).toMatchObject({ action: "automation.trigger_secret_rotated", orgId, actorId: userId });
    expect(stored.outbox).toHaveLength(1);
    expect(stored.outbox[0]).toMatchObject({ eventType: "activity.logged", activityId: stored.audit[0]!.id });

    const payload = { test: "rotated-webhook" };
    const timestamp = String(Date.now());
    const fire = (key: string) => request(target).post(`/api/automation-triggers/public/${publicId}/fire`)
      .set("x-rudder-timestamp", timestamp)
      .set("x-rudder-signature", createHmac("sha256", key).update(`${timestamp}.${JSON.stringify(payload)}`).digest("hex"))
      .send(payload);
    expect((await fire(oldSecret)).status).toBe(401);
    const fired = await fire(material);
    expect(fired.status).toBe(202);
    expect(fired.body).toMatchObject({ source: "webhook", status: "coalesced", coalescedIntoRunId: active!.id });
  } finally {
    vi.unstubAllEnvs();
    try { await server?.close(); } finally { await fixture.close(); }
  }
}, 60_000);
