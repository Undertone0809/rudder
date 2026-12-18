import { createAutomationSchema, createAutomationTriggerSchema, rotateAutomationTriggerSecretSchema, updateAutomationSchema, updateAutomationTriggerSchema } from "@rudderhq/shared";
import express from "express";
import { readFileSync } from "node:fs";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { automationRoutes } from "../routes/automations.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";

const org = "22222222-2222-4222-8222-222222222222";
const agent = "11111111-1111-4111-8111-111111111111";
const id = "33333333-3333-4333-8333-333333333333";
const trigger = "44444444-4444-4444-8444-444444444444";
const mocks = vi.hoisted(() => Object.fromEntries(["get", "getTrigger", "automationCreate", "automationUpdate", "automationDelete", "automationTriggerCreate", "automationTriggerUpdate", "automationTriggerDelete", "automationTriggerRotateSecret", "runAutomation", "firePublicTrigger", "audit", "canUser"].map((key) => [key, vi.fn()])));
vi.mock("../services/index.js", () => ({ automationService: () => mocks, accessService: () => ({ canUser: mocks.canUser }), logActivity: (...args: unknown[]) => mocks.audit(...args) }));
const writes = [
  { method: "post", path: `/api/orgs/${org}/automations`, body: { title: "Synthetic automation", assigneeAgentId: agent } },
  { method: "patch", path: `/api/automations/${id}`, body: { title: "Updated" } },
  { method: "delete", path: `/api/automations/${id}`, body: undefined },
  { method: "post", path: `/api/automations/${id}/triggers`, body: { kind: "api" } },
  { method: "patch", path: `/api/automation-triggers/${trigger}`, body: { enabled: false } },
  { method: "delete", path: `/api/automation-triggers/${trigger}`, body: undefined },
  { method: "post", path: `/api/automation-triggers/${trigger}/rotate-secret`, body: {} },
] as const;
function app(selected: boolean) {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit", userId: "local-board", sessionId: "local-implicit" }; next(); });
  app.use("/api", automationRoutes({} as never, { publicIngressEnabled: selected, automationCreate: mocks.automationCreate, automationUpdate: mocks.automationUpdate, automationDelete: mocks.automationDelete, automationTriggerCreate: mocks.automationTriggerCreate, automationTriggerUpdate: mocks.automationTriggerUpdate, automationTriggerDelete: mocks.automationTriggerDelete, automationTriggerRotateSecret: mocks.automationTriggerRotateSecret } as RustFoundationBridge));
  app.use(errorHandler); return app;
}
beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue({ id, orgId: org, assigneeAgentId: agent, status: "active" });
  mocks.getTrigger.mockResolvedValue({ id: trigger, orgId: org, automationId: id, kind: "webhook" });
  mocks.automationTriggerCreate.mockResolvedValue({
    status: 201,
    contentType: "application/json",
    body: Buffer.from(JSON.stringify({ trigger: { id: trigger, kind: "api" }, secretMaterial: null })),
  });
  mocks.canUser.mockResolvedValue(true);
  mocks.automationCreate.mockResolvedValue({
    status: 201, contentType: "application/json", body: Buffer.from(JSON.stringify({ id, title: "Synthetic automation" })),
  });
  mocks.automationUpdate.mockResolvedValue({
    status: 200, contentType: "application/json", body: Buffer.from(JSON.stringify({ id, title: "Updated" })),
  });
  mocks.automationTriggerUpdate.mockResolvedValue({
    status: 200,
    contentType: "application/json",
    body: Buffer.from(JSON.stringify({ id: trigger, enabled: false })),
  });
  mocks.automationDelete.mockResolvedValue({ status: 204, contentType: "application/json", body: Buffer.alloc(0) });
  mocks.automationTriggerDelete.mockResolvedValue({ status: 204, contentType: "application/json", body: Buffer.alloc(0) });
  mocks.automationTriggerRotateSecret.mockResolvedValue({ status: 200, contentType: "application/json", body: Buffer.from(JSON.stringify({ trigger: { id: trigger } })) });
});
describe("Automation management authority at public native ingress", () => {
  it.each(writes)("omits $method $path before Node validation, lookup, effects and audit", async ({ method, path, body }) => {
    for (const value of [body, { forged: true }]) expect((await request(app(true))[method](path).send(value)).status).toBe(404);
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
  });
  it.each(writes)("retains explicit unselected $method $path behavior", async ({ method, path, body }) => {
    const response = await request(app(false))[method](path).send(body);
    expect(response.status).toBe(method === "delete" ? 204 : path.endsWith("/triggers") || path.endsWith("/automations") ? 201 : 200);
  });
  it("relays the normalized Automation definition patch and does not fall back when Rust is unavailable", async () => {
    const server = app(false);
    const path = `/api/automations/${id}`;
    expect((await request(server).patch(path).send({ title: 30 })).status).toBe(400);
    expect(mocks.automationUpdate).not.toHaveBeenCalled();
    const changed = await request(server).patch(path).send({ title: " Updated ", instructions: "Update rollup", forgedOrgId: org });
    expect(changed.body).toEqual({ id, title: "Updated" });
    expect(mocks.automationUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "board", userId: "local-board" }),
      { automationId: id, credential: { kind: "localImplicit" }, runId: undefined, patch: { title: "Updated", description: "Update rollup" } },
    );
    mocks.automationUpdate.mockRejectedValueOnce(new Error("foundation unavailable"));
    expect((await request(server).patch(path).send({ title: "Another title" })).status).toBe(503);
    for (const mock of Object.values(mocks).filter((mock) => mock !== mocks.automationUpdate)) {
      expect(mock).not.toHaveBeenCalled();
    }
  });
  it("only forwards the validated patch to Rust and fails closed on transport failure", async () => {
    const server = app(false);
    const url = `/api/automation-triggers/${trigger}`;
    expect((await request(server).patch(url).send({ enabled: "invalid" })).status).toBe(400);
    expect(mocks.automationTriggerUpdate).not.toHaveBeenCalled();

    expect((await request(server).patch(url).send({ enabled: false, actorId: "forged" })).body)
      .toEqual({ id: trigger, enabled: false });
    expect(mocks.automationTriggerUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "board", userId: "local-board" }),
      { triggerId: trigger, credential: { kind: "localImplicit" }, runId: undefined, patch: { enabled: false } },
    );

    mocks.automationTriggerUpdate.mockRejectedValueOnce(new Error("foundation unavailable"));
    expect((await request(server).patch(url).send({ enabled: true })).status).toBe(503);
    for (const mock of Object.values(mocks).filter((mock) => mock !== mocks.automationTriggerUpdate)) {
      expect(mock).not.toHaveBeenCalled();
    }
  });
  it("forwards rotation without a Node lookup or a separate audit", async () => {
    const response = await request(app(false)).post(`/api/automation-triggers/${trigger}/rotate-secret`).send({});
    expect(response.status).toBe(200);
    expect(mocks.automationTriggerRotateSecret).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "board", userId: "local-board" }),
      { triggerId: trigger, credential: { kind: "localImplicit" }, runId: undefined },
    );
    expect(mocks.getTrigger).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("forwards validated trigger creation without a Node lookup or audit", async () => {
    const path = `/api/automations/${id}/triggers`;
    const server = app(false);
    expect((await request(server).post(path).send({ kind: "invalid" })).status).toBe(400);
    expect(mocks.automationTriggerCreate).not.toHaveBeenCalled();
    const response = await request(server).post(path).send({ kind: "api", actorId: "ignored" });
    expect(response.status).toBe(201);
    expect(mocks.automationTriggerCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "board", userId: "local-board" }),
      { automationId: id, credential: { kind: "localImplicit" }, runId: undefined, trigger: { kind: "api", enabled: true } },
    );
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("leaves both Node execution entrypoints selected with their existing owner", async () => {
    const server = app(true);
    expect((await request(server).post(`/api/automations/${id}/run`).send({})).status).toBe(202);
    expect((await request(server).post("/api/automation-triggers/public/synthetic/fire").send({ synthetic: true })).status).toBe(202);
    expect(mocks.runAutomation).toHaveBeenCalledOnce(); expect(mocks.firePublicTrigger).toHaveBeenCalledOnce();
    expect(mocks.automationCreate).not.toHaveBeenCalled(); expect(mocks.automationTriggerCreate).not.toHaveBeenCalled();
  });
});

const schemas = { create: createAutomationSchema, update: updateAutomationSchema, "trigger-create": createAutomationTriggerSchema, "trigger-update": updateAutomationTriggerSchema, rotate: rotateAutomationTriggerSecretSchema };
const validationCases = JSON.parse(readFileSync(new URL("../../../native/crates/server-foundation/src/public_ingress/automation_writes/validation-cases.json", import.meta.url), "utf8")) as Array<{ operation: keyof typeof schemas; input: unknown; output?: unknown; issues?: unknown[] }>;
describe("Automation public validation oracle shared with Rust", () => {
  it.each(validationCases)("pins $operation body $input", ({ operation, input, output, issues }) => {
    const result = schemas[operation].safeParse(input);
    if (issues) { expect(result.success).toBe(false); if (!result.success) expect(result.error.issues).toEqual(issues); }
    else { expect(result.success).toBe(true); if (result.success) expect(result.data).toEqual(output); }
  });
});
