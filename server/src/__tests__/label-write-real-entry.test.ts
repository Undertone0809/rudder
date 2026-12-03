import { activityLog, issueLabels, issues, labels, organizationMutationOutbox } from "@rudderhq/db";
import { createIssueLabelSchema, updateIssueLabelSchema } from "@rudderhq/shared";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueRoutes } from "../routes/issues.js";
import type { StorageService } from "../storage/types.js";
import { database, identities, publicServer, type Database } from "./visibility-read-fixture.js";

describe.each(["off", "required"] as const)("Label writes (%s ingress)", (ingress) => {
  let fixture: Database;
  let ids: Awaited<ReturnType<typeof identities>>;
  let server: Awaited<ReturnType<typeof publicServer>>;
  let privateWrite: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    fixture = await database();
    ids = await identities(fixture.db);
    server = await publicServer(fixture, ingress, (app, bridge) => {
      privateWrite = vi.fn(bridge.labelWrite!);
      app.use("/api", issueRoutes(fixture.db, {} as StorageService, { ...bridge, labelWrite: privateWrite }, {
        nativeApprovalReads: ingress === "required",
      }));
    });
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    await fixture?.close();
  });

  it("creates and edits shared Labels, audits successful changes and removes an existing Issue link", async () => {
    const client = request(server.target);
    const collection = `/api/orgs/${ids.orgId}/labels`;
    const board = `Bearer ${ids.boardToken}`;
    const agent = `Bearer ${ids.agentToken}`;
    const beforeCalls = privateWrite.mock.calls.length;
    const created = await client.post(collection).set("authorization", board)
      .send({ name: "  Roadmap  ", color: "#aB10Ef", extra: true });
    expect(created.status, created.text).toBe(201);
    expect(created.body).toMatchObject({ orgId: ids.orgId, name: "Roadmap", color: "#aB10Ef" });
    expect(created.body).not.toHaveProperty("extra");
    const id = created.body.id as string;
    const resource = `/api/labels/${id}`;
    const legacyId = randomUUID();
    await fixture.db.insert(labels).values({ id: legacyId, orgId: ids.orgId, name: "Legacy", color: "#abcdef" });
    const issueId = randomUUID();
    await fixture.db.insert(issues).values({ id: issueId, orgId: ids.orgId, title: "Fixture Issue" });
    await fixture.db.insert(issueLabels).values({ issueId, labelId: id, orgId: ids.orgId });

    const duplicate = await client.patch(resource).set("authorization", agent).send({ name: " Legacy " });
    expect(duplicate.status, duplicate.text).toBe(409);
    const updated = await client.patch(resource).set("authorization", agent).send({ name: "Next" });
    expect(updated.status, updated.text).toBe(200);
    expect(updated.body).toMatchObject({ id, name: "Next", color: "#aB10Ef" });
    const removed = await client.delete(resource).set("authorization", agent);
    expect(removed.status, removed.text).toBe(200);
    expect(removed.body).toEqual(updated.body);
    expect(await fixture.db.select().from(issueLabels).where(eq(issueLabels.issueId, issueId))).toEqual([]);
    expect(await fixture.db.select().from(labels).where(eq(labels.id, id))).toEqual([]);
    expect(await fixture.db.select().from(labels).where(eq(labels.id, legacyId))).toHaveLength(1);

    const effects = await fixture.db.select({ action: activityLog.action, actorId: activityLog.actorId,
      outbox: organizationMutationOutbox.eventType }).from(activityLog)
      .leftJoin(organizationMutationOutbox, eq(organizationMutationOutbox.activityId, activityLog.id))
      .where(eq(activityLog.entityId, id)).orderBy(activityLog.action);
    expect(effects).toEqual([
      { action: "label.created", actorId: ids.userId, outbox: "activity.logged" },
      { action: "label.deleted", actorId: ids.agentId, outbox: "activity.logged" },
      { action: "label.updated", actorId: ids.agentId, outbox: "activity.logged" },
    ]);
    expect(privateWrite.mock.calls.length - beforeCalls).toBe(ingress === "off" ? 4 : 0);
  });

  it("validates changes and keeps another organization's existing Label intact", async () => {
    const client = request(server.target);
    const agent = `Bearer ${ids.agentToken}`;
    const foreignId = randomUUID();
    await fixture.db.insert(labels).values({ id: foreignId, orgId: ids.foreign, name: "Foreign", color: "#abcdef" });
    const invalid = await client.patch(`/api/labels/${randomUUID()}`).set("authorization", agent).send({ extra: true });
    expect(invalid.status, invalid.text).toBe(400);
    expect(invalid.body).toEqual({ error: "Validation error", details: [
      { code: "custom", message: "At least one label field must be provided", path: [] },
    ] });
    const foreign = await client.delete(`/api/labels/${foreignId}`).set("authorization", agent);
    expect(foreign.status, foreign.text).toBe(403);
    const missing = await client.delete(`/api/labels/${randomUUID()}`).set("authorization", agent);
    expect(missing.status, missing.text).toBe(404);
    expect(await fixture.db.select().from(labels).where(eq(labels.id, foreignId))).toHaveLength(1);
    expect(await fixture.db.select().from(activityLog).where(eq(activityLog.entityId, foreignId))).toEqual([]);
  });

  if (ingress === "off") {
    it("keeps accepting ignored JSON members under the legacy Express transport", async () => {
      const created = await request(server.target).post(`/api/orgs/${ids.orgId}/labels`)
        .set("authorization", `Bearer ${ids.boardToken}`).type("json")
        .send(String.raw`{"name":"Legacy body","color":"#123456","ignored":"\ud800"}`);
      expect(created.status, created.text).toBe(201);
      expect(created.body).toMatchObject({ name: "Legacy body", color: "#123456" });
    });
  }
});

const cases = JSON.parse(readFileSync(new URL("../../../native/crates/d1-persistence/src/label_writes-validation-cases.json", import.meta.url), "utf8")) as Array<{ operation: string; input?: unknown; output?: unknown; issues?: unknown[] }>;
describe("Label Rust validation oracle against the existing shared schemas", () => {
  it.each(cases)("pins $operation input $input", ({ operation, input, output, issues }) => {
    const result = (operation === "create" ? createIssueLabelSchema : updateIssueLabelSchema).safeParse(input);
    if (issues) expect(result).toMatchObject({ success: false, error: { issues } });
    else expect(result).toEqual({ success: true, data: output });
  });
});
