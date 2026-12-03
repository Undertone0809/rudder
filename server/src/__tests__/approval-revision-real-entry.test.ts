import { activityLog, approvals, boardApiKeys, organizationMutationOutbox } from "@rudderhq/db";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { approvalRoutes } from "../routes/approvals.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

it.each(["off", "required"] as const)("requests Approval changes and reads them back through %s", async (ingress) => {
  const fixture = await database();
  const db = fixture.db;
  let http: Awaited<ReturnType<typeof publicServer>> | undefined;
  try {
    const { orgId, agentId, userId, agentToken, boardToken, foreign } = await identities(db);
    const originalPayload = { plan: "Original plan", password: "synthetic-value" };
    const [pending, goal, other, revoked, rollback] = await db.insert(approvals).values([
      { orgId, type: "approve_ceo_strategy", requestedByAgentId: agentId, payload: originalPayload },
      { orgId, type: "goal_change", payload: {} },
      { orgId: foreign, type: "approve_ceo_strategy", payload: {} },
      { orgId, type: "approve_ceo_strategy", payload: {} },
      { orgId, type: "approve_ceo_strategy", payload: {} },
    ]).returning({ id: approvals.id });
    http = await publicServer(fixture, ingress, (app, bridge) => {
      app.use("/api", approvalRoutes(db, bridge, { nativeApprovalReads: ingress === "required" }));
    });
    const target = http.target;
    const revise = (id: string, bearer = boardToken) =>
      request(target).post(`/api/approvals/${id}/request-revision`).set("Authorization", `Bearer ${bearer}`);
    const status = async (id: string) =>
      (await db.select({ status: approvals.status }).from(approvals).where(eq(approvals.id, id)))[0]?.status;
    const audits = async (id: string) => db.select().from(activityLog).where(and(
      eq(activityLog.orgId, orgId), eq(activityLog.entityId, id), eq(activityLog.action, "approval.revision_requested"),
    ));

    expect((await revise(pending!.id).send({ decisionNote: 99 })).body).toMatchObject({ error: "Validation error" });
    expect((await revise(pending!.id, agentToken).send({})).status).toBe(403);
    expect((await revise(other!.id).send({})).status).toBe(403);
    expect(await status(other!.id)).toBe("pending");
    expect((await revise(goal!.id).send({})).body).toEqual({
      error: "Reject this Goal update with feedback so the Owner can submit a new proposal",
    });
    expect(await status(goal!.id)).toBe("pending");

    const note = "Please clarify the milestone. 雪\uD800";
    const results = await Promise.all([1, 2].map(() => revise(pending!.id).send({
      decisionNote: note,
      payload: { plan: "This is not a resubmission" },
    })));
    expect(results.map(({ status }) => status).sort()).toEqual([200, 422]);
    const revised = results.find(({ status }) => status === 200)!.body;
    expect(revised).toMatchObject({
      id: pending!.id,
      orgId,
      status: "revision_requested",
      decidedByUserId: "board",
      decisionNote: "Please clarify the milestone. 雪\uFFFD",
      payload: { plan: "Original plan" },
    });
    expect(JSON.stringify(revised)).not.toContain("synthetic-value");
    const [stored] = await db.select().from(approvals).where(eq(approvals.id, pending!.id));
    expect(stored?.payload).toEqual(originalPayload);
    expect(stored?.decisionNote).toBe(revised.decisionNote);
    const detail = await request(target).get(`/api/approvals/${pending!.id}`).set("Authorization", `Bearer ${boardToken}`);
    expect(detail.body).toEqual(revised);
    const audit = await audits(pending!.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "user", actorId: userId, details: { type: "approve_ceo_strategy" } });
    expect(await db.select().from(organizationMutationOutbox).where(eq(organizationMutationOutbox.activityId, audit[0]!.id)))
      .toMatchObject([{ eventType: "activity.logged" }]);

    const resubmitted = await request(target).post(`/api/approvals/${pending!.id}/resubmit`)
      .set("Authorization", `Bearer ${agentToken}`).send({ payload: { plan: "Updated plan" } });
    expect(resubmitted.status, resubmitted.text).toBe(200);
    expect(resubmitted.body).toMatchObject({
      status: "pending", decisionNote: null, decidedByUserId: null, payload: { plan: "Updated plan" },
    });

    await db.execute(sql`CREATE FUNCTION reject_revision_outbox() RETURNS trigger LANGUAGE plpgsql AS
      $$BEGIN RAISE EXCEPTION 'synthetic approval revision audit failure'; END;$$`);
    await db.execute(sql`CREATE TRIGGER reject_revision_outbox BEFORE INSERT ON organization_mutation_outbox
      FOR EACH ROW EXECUTE FUNCTION reject_revision_outbox()`);
    try {
      expect((await revise(rollback!.id).send({ decisionNote: "Retried after failure" })).status).toBe(500);
      expect(await status(rollback!.id)).toBe("pending");
      expect(await audits(rollback!.id)).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER reject_revision_outbox ON organization_mutation_outbox`);
      await db.execute(sql`DROP FUNCTION reject_revision_outbox()`);
    }
    expect((await revise(rollback!.id).send({ decisionNote: "Retried after failure" })).status).toBe(200);
    expect(await audits(rollback!.id)).toHaveLength(1);

    const originalRevision = http.bridge.requestApprovalRevision!.bind(http.bridge);
    const replaceCredential = vi.spyOn(http.bridge, "requestApprovalRevision").mockImplementationOnce(async (...args) => {
      await db.update(boardApiKeys).set({ revokedAt: new Date() }).where(eq(boardApiKeys.userId, userId));
      return originalRevision(...args);
    });
    try {
      expect((await revise(revoked!.id).send({})).status).toBe(401);
      expect(replaceCredential).toHaveBeenCalledTimes(1);
      expect(await status(revoked!.id)).toBe("pending");
      expect(await audits(revoked!.id)).toHaveLength(0);
    } finally {
      replaceCredential.mockRestore();
    }
  } finally {
    try {
      await http?.close();
    } finally {
      await fixture.close();
    }
  }
}, 60_000);
