import { activityLog, agentApiKeys, agents, applyPendingMigrations, authAccounts, authSessions, authUsers, authVerifications, boardApiKeys, chatConversations, createDb, issues, organizationMemberships, organizations, resolveOfficialPostgresBinDir, resolveOfficialPostgresBinaries } from "@rudderhq/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { and, eq, or, sql } from "drizzle-orm";
import express from "express";
import { execFile as execFileCallback } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBetterAuthSession } from "../auth/better-auth.js";
import { accountSessionRequired } from "../middleware/account-session-required.js";
import { actorMiddleware } from "../middleware/auth.js";
import { boardMutationGuard } from "../middleware/board-mutation-guard.js";
import { errorHandler } from "../middleware/error-handler.js";
import { activityRoutes } from "../routes/activity.js";
import { createRustFoundationBridge, type RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { nativeIdentityIngressFixture } from "./helpers/native-identity-ingress.js";

const execFile = promisify(execFileCallback);
const wire = (value: unknown) => JSON.parse(JSON.stringify(value));
async function port() {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return server.close(() => reject(new Error("No test port")));
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function database() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-activity-read-"));
  const data = path.join(root, "data"), dbPort = await port();
  const binDir = resolveOfficialPostgresBinDir();
  const timezone = process.env.RUDDER_ACTIVITY_TEST_TIMEZONE ?? "UTC";
  let stop: () => Promise<void>;
  if (binDir) {
    const binary = resolveOfficialPostgresBinaries(binDir);
    await execFile(binary.initdb, ["-D", data, "--encoding=UTF8", "--locale=C", "--auth=trust", "--username=postgres", "--no-sync"]);
    await execFile(binary.pgCtl, ["-D", data, "-l", path.join(root, "postgres.log"), "-o",
      `-h 127.0.0.1 -p ${dbPort} -k '' -c shared_buffers=16MB -c max_connections=24 -c dynamic_shared_memory_type=mmap -c timezone=${timezone}`, "-w", "start"]);
    stop = async () => { await execFile(binary.pgCtl, ["-D", data, "-m", "immediate", "-w", "stop"]); };
  } else {
    // CI installs the repository's embedded provider; PostgreSQL need not be on
    // PATH. Keep the same TCP-only fixture and timezone in either provider.
    const EmbeddedPostgres = (await import("embedded-postgres")).default;
    const postgres = new EmbeddedPostgres({ databaseDir: data, user: "postgres", password: "synthetic", port: dbPort,
      persistent: true, initdbFlags: ["--encoding=UTF8", "--locale=C"],
      postgresFlags: ["-h", "127.0.0.1", "-c", "unix_socket_directories=", "-c", "shared_buffers=16MB",
        "-c", "max_connections=24", "-c", "dynamic_shared_memory_type=mmap", "-c", `timezone=${timezone}`],
      onLog: () => {}, onError: () => {},
    });
    await postgres.initialise(); await postgres.start();
    stop = async () => { await postgres.stop(); };
  }
  const url = `postgres://postgres:synthetic@127.0.0.1:${dbPort}/postgres`;
  await applyPendingMigrations(url);
  const db = createDb(url);
  return { db, url, close: async () => {
    await db.$client.end({ timeout: 5 });
    await stop();
    fs.rmSync(root, { recursive: true, force: true });
  } };
}

type Database = Awaited<ReturnType<typeof database>>;
async function organization(db: Database["db"], suffix: string) {
  const orgId = randomUUID();
  await db.insert(organizations).values({ id: orgId, name: suffix, urlKey: `${suffix}-${orgId}`, issuePrefix: suffix });
  return orgId;
}
async function event(db: Database["db"], orgId: string, options: Record<string, unknown>) {
  const id = typeof options.id === "string" ? options.id : randomUUID();
  await db.insert(activityLog).values({ id, orgId, actorType: "system", actorId: "fixture", action: "project.updated",
    entityType: "project", entityId: "fixture", ...options } as typeof activityLog.$inferInsert);
  return id;
}

describe.each(["off", "required"] as const)("Activity native public ingress %s", (ingress) => {
  let fixture: Database, bridge: RustFoundationBridge, server: Server, target: Server | string;
  let orgId: string, foreign: string, empty: string, volume: string, agentId: string, issueId: string, hiddenId: string, foreignIssue: string, dateIssue: string;
  const agentToken = `activity-agent-${randomUUID()}`, boardToken = `activity-board-${randomUUID()}`, userId = randomUUID();
  const sessionSecret = "local-activity-session-fixture-secret-only";
  const contaminated: string[] = [], eventIds: string[] = [], jsonIds: string[] = [], surrogateIds: string[] = [];
  const volumeIds = Array.from({ length: 130 }, (_, index) => `90000000-0000-4000-8000-${index.toString().padStart(12, "0")}`);
  let dateChat: string;
  const historicalIds: string[][] = [[], []];
  const historicalYears = [
    ["2027","2027","0099","0099","0099","0049","0049","0032","0032","0032","0031","0001","0001","0001"],
    ["2027","2027","0099","0049","0049","0032","BC"],
  ];
  const canonical = { identifier: "ACT-1", title: "Canonical", issueIdentifier: "ACT-1", issueTitle: "Canonical" };
  const nested = '{"nested":' + "[".repeat(600) + "9007199254740993" + "]".repeat(600) + "}";
  const encodedTitle = { title: "Encoded", status: "done" };
  const primitiveArray = [1, true, { "$serde_json::private::RawValue": "literal" }];
  const lone = String.fromCharCode(0xd800);
  const nativeIdentity = nativeIdentityIngressFixture();
  let activeIssueReadHook: null | (() => Promise<void>) = null;
  let baseline: Record<string, unknown>;
  async function snapshot() {
    const values: Record<string, unknown> = {};
    for (const table of ["activity_log", "issues", "chat_conversations", "chat_context_links", "organization_mutation_state", "organization_mutation_receipts"]) {
      const [row] = await fixture.db.execute(sql.raw(`SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb)::text AS value FROM ${table} t`));
      values[table] = row?.value;
    }
    return values;
  }
  async function startApp(selectedBridge?: RustFoundationBridge, listenPort = 0, beforeIssueRead: null | (() => Promise<void>) = null) {
    const app = express(); if (ingress === "required") app.use(nativeIdentity.middleware()); app.use(express.json({ limit: "10mb" }));
    app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
    const auth = betterAuth({
      baseURL: "http://127.0.0.1:3100", secret: sessionSecret,
      database: drizzleAdapter(fixture.db, { provider: "pg", schema: {
        user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications,
      } }),
      session: { disableSessionRefresh: true },
    });
    app.use(actorMiddleware(fixture.db, {
      deploymentMode: "authenticated", authRequirement: "required",
      ...(ingress === "off" ? { resolveSession: (req: express.Request) => resolveBetterAuthSession(auth, req) } : {}),
    }));
    app.use(accountSessionRequired("required"));
    app.use("/api", boardMutationGuard());
    const dispatcher = selectedBridge ? { ...selectedBridge,
      activityRead: async (...args: Parameters<NonNullable<RustFoundationBridge["activityRead"]>>) => {
        if (args[2].operation === "issue") {
          await activeIssueReadHook?.();
          await beforeIssueRead?.();
        }
        return selectedBridge.activityRead!(...args);
      },
    } : selectedBridge;
    app.use("/api", activityRoutes(fixture.db, dispatcher));
    app.use(errorHandler);
    const listening = app.listen(listenPort, "127.0.0.1"); await once(listening, "listening"); return listening;
  }
  async function close(listening?: Server) {
    if (listening) await new Promise<void>((resolve, reject) => { listening.close((error) => error ? reject(error) : resolve()); listening.closeAllConnections(); });
  }
  function publicUrl(pathname: string) {
    if (typeof target === "string") return new URL(pathname, target);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Activity fixture failed to bind");
    return new URL(pathname, `http://127.0.0.1:${address.port}`);
  }
  function get(url: string, token = agentToken, selected = target) {
    return request(selected).get(`/api/${url}`).set("authorization", `Bearer ${token}`);
  }
  async function orderingFixture(rows: Array<{ source: "issue" | "chat"; stamp: string; label: string; id?: string; payload?: string }>, verify: (issue: string) => Promise<void>) {
    const orderingIssue = randomUUID(), orderingChat = randomUUID();
    const { db } = fixture;
    await db.insert(issues).values({ id: orderingIssue, orgId, title: "Ordering contract" });
    await db.insert(chatConversations).values({ id: orderingChat, orgId, title: "Ordering chat" });
    try {
      for (const row of rows) {
        await db.insert(activityLog).values({ id: row.id ?? randomUUID(), orgId, actorType: "system", actorId: "ordering",
          action: row.source === "chat" ? "chat.issue_converted" : "issue.created", entityType: row.source,
          entityId: row.source === "chat" ? orderingChat : orderingIssue,
          createdAt: sql`${row.stamp}::timestamptz`, details: { issueId: orderingIssue, label: row.label, ...(row.payload ? { payload: row.payload } : {}) } });
      }
      await verify(orderingIssue);
    } finally {
      await db.delete(activityLog).where(and(eq(activityLog.orgId, orgId), or(eq(activityLog.entityId, orderingIssue), eq(activityLog.entityId, orderingChat))));
      await db.delete(chatConversations).where(eq(chatConversations.id, orderingChat));
      await db.delete(issues).where(eq(issues.id, orderingIssue));
    }
    expect(await snapshot()).toEqual(baseline);
  }
  beforeAll(async () => {
    fixture = await database();
    const { db } = fixture;
    orgId = await organization(db, "ACT"); foreign = await organization(db, "EXT"); empty = await organization(db, "EMP"); volume = await organization(db, "VOL");
    agentId = randomUUID(); issueId = randomUUID(); hiddenId = randomUUID(); foreignIssue = randomUUID(); dateIssue = randomUUID();
    await db.insert(agents).values({ id: agentId, orgId, name: "Reader", role: "general" });
    await db.insert(agentApiKeys).values({ orgId, agentId, name: "Activity reader", keyHash: createHash("sha256").update(agentToken).digest("hex") });
    await db.insert(authUsers).values({ id: userId, name: "Activity reader", email: `activity-${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(organizationMemberships).values([orgId, empty, volume].map((orgId) => ({ orgId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" })));
    await db.insert(boardApiKeys).values({ userId, name: "Activity reader", keyHash: createHash("sha256").update(boardToken).digest("hex") });
    await db.insert(issues).values([
      { id: issueId, orgId, title: "Canonical", identifier: "ACT-1", issueNumber: 1 },
      { id: hiddenId, orgId, title: "Hidden", identifier: "ACT-2", issueNumber: 2, hiddenAt: new Date() },
      { id: foreignIssue, orgId: foreign, title: "Foreign", identifier: "EXT-1", issueNumber: 1 },
      { id: dateIssue, orgId, title: "Historical ordering", identifier: "ACT-3", issueNumber: 3 },
    ]);
    await db.execute(sql`INSERT INTO organization_issue_prefix_aliases(org_id,prefix) VALUES (${orgId}::uuid,'OLD')`);
    const local = [randomUUID(), randomUUID(), randomUUID()], foreignChat = randomUUID(), badLink = randomUUID();
    for (const id of [...local, badLink]) await db.execute(sql`INSERT INTO chat_conversations(id,org_id,title) VALUES (${id}::uuid,${orgId}::uuid,'Current title')`);
    await db.execute(sql`INSERT INTO chat_conversations(id,org_id,title) VALUES (${foreignChat}::uuid,${foreign}::uuid,'Foreign title')`);
    await db.execute(sql`INSERT INTO chat_context_links(org_id,conversation_id,entity_type,entity_id) VALUES
      (${orgId}::uuid,${local[0]}::uuid,'issue',${issueId}),(${foreign}::uuid,${badLink}::uuid,'issue',${issueId})`);
    const events = [
      { entityType: "issue", entityId: issueId, action: "issue.created", details: { identifier: "", title: 123, nested: true } },
      { entityType: "chat", entityId: local[0], action: "chat.created", details: { contextLinkCount: 1, conversationTitle: "Old" } },
      { entityType: "chat", entityId: local[1], action: "chat.context_linked", details: { entityType: "issue", entityId: issueId } },
      { entityType: "chat", entityId: local[2], action: "chat.issue_converted", details: { issueId } },
      { entityType: "issue", entityId: issueId, action: "issue.updated", details: { title: "Low", executionWorkspaceId: "internal" } },
      { entityType: "issue", entityId: randomUUID(), action: "issue.updated", details: { title: "Low orphan", executionWorkspaceId: "internal" } },
      { entityType: "issue", entityId: issueId, action: "issue.document_updated", details: { title: "Document" } },
      ...["issue.read_marked", "issue.execution_released"].map((action) => ({ entityType: "issue", entityId: issueId, action })),
      { entityType: "issue", entityId: hiddenId, action: "issue.created" },
      { entityType: "issue", entityId: randomUUID(), action: "issue.created" },
      { actorType: "agent", actorId: agentId, entityType: "agent", entityId: agentId },
      { actorType: "system", actorId: "associated", agentId },
      { actorType: "user", actorId: " reader " },
    ];
    for (let index = 0; index < events.length; index++) {
      const id = await event(db, orgId, events[index]!);
      eventIds.push(id);
      await db.execute(sql`UPDATE activity_log SET created_at=${`2026-04-01T10:00:00.${String(100+index*50).padStart(6,"0")}Z`}::timestamptz WHERE id=${id}::uuid`);
    }
    contaminated.push(await event(db, foreign, { entityType: "issue", entityId: issueId, action: "issue.created" }));
    contaminated.push(await event(db, foreign, { entityType: "chat", entityId: foreignChat, action: "chat.issue_converted", details: { issueId } }));
    contaminated.push(await event(db, orgId, { entityType: "chat", entityId: foreignChat, action: "chat.context_linked", details: { entityType: "issue", entityId: issueId } }));
    contaminated.push(await event(db, foreign, { entityType: "chat", entityId: local[1], action: "chat.issue_converted", details: { issueId } }));
    contaminated.push(await event(db, orgId, { entityType: "chat", entityId: badLink, action: "chat.created", details: { contextLinkCount: 1 } }));
    for (const [i, value] of [nested, JSON.stringify(JSON.stringify(encodedTitle)), JSON.stringify(primitiveArray), '"😀x"', "null"].entries()) {
      const id = await event(db, orgId, { entityType: "issue", entityId: issueId, action: "issue.comment_added", createdAt: new Date(Date.UTC(2033, 0, 1, 0, 0, i)) });
      jsonIds.push(id);
      await db.execute(sql`UPDATE activity_log SET details=${value}::jsonb WHERE id=${id}::uuid`);
    }
    for (const [i, value] of [lone, { [lone]: "value" }].entries()) {
      const id = await event(db, orgId, { actorId: "surrogate", entityType: "issue", entityId: issueId, action: "issue.comment_added", createdAt: new Date(Date.UTC(2034, 0, 1, 0, 0, i)) });
      surrogateIds.push(id);
      await db.execute(sql`UPDATE activity_log SET details=${JSON.stringify(JSON.stringify(value))}::jsonb WHERE id=${id}::uuid`);
    }
    await db.insert(activityLog).values(volumeIds.map((id, index) => ({ id, orgId: volume, actorType: "system", actorId: "volume", action: "project.updated", entityType: "project", entityId: String(index), createdAt: new Date("2026-04-01T10:00:00Z"), details: index === 0 ? { payload: "x".repeat(1_050_000) } : null })));
    dateChat = randomUUID();
    await db.execute(sql`INSERT INTO chat_conversations(id,org_id,title) VALUES (${dateChat}::uuid,${orgId}::uuid,'Historical')`);
    for (const [source, years] of historicalYears.entries()) for (const [index, year] of years.entries()) {
      const fraction = String(900000-index).padStart(6,"0");
      const timestamp = year === "BC" ? `0001-01-01 00:00:00.${fraction}+00 BC` : `${year}-01-01T00:00:00.${fraction}Z`;
      const id = await event(db, orgId, { entityType: source ? "chat" : "issue", entityId: source ? dateChat : dateIssue,
        action: source ? "chat.issue_converted" : "issue.created", details: { issueId: dateIssue, position: `${source}:${index}` } });
      historicalIds[source]!.push(id);
      await db.execute(sql`UPDATE activity_log SET created_at=${timestamp}::timestamptz WHERE id=${id}::uuid`);
    }
    baseline = await snapshot();
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const binaryName = process.platform === "win32" ? "rudder-server-foundation.exe" : "rudder-server-foundation";
    const buildTarget = path.resolve(repo, process.env.CARGO_TARGET_DIR ?? "native/target");
    const explicitBinary = process.env.RUDDER_SERVER_FOUNDATION_PATH?.trim();
    const candidates = explicitBinary ? [path.resolve(repo, explicitBinary)]
      : [path.join(buildTarget, "debug", binaryName), path.join(buildTarget, "release", binaryName)];
    const binary = candidates.find((candidate) => {
      try { fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(candidate).isFile(); }
      catch { return false; }
    }) ?? candidates[0]!;
    fs.accessSync(binary, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    const listenPort = ingress === "required" ? await port() : 0;
    bridge = createRustFoundationBridge({ databaseUrl: fixture.url, binaryPath: binary, mode: "off", organizationBrandingMode: "off", projectGoalSetMode: "off", requestTimeoutMs: 10000,
      ...(ingress === "required" ? { publicIngress: {
        identityAuth: nativeIdentity.identityAuth, listenAddr: "127.0.0.1:0", nodeUpstream: `http://127.0.0.1:${listenPort}`, authorizationKey: "activity-read-ingress-synthetic-key-32-bytes",
        sessionAuth: { kind: "better_auth", secret: sessionSecret, secureCookie: false, assertionKey: nativeIdentity.identityAuth.assertionKey },
      } } : {}) });
    server = await startApp(bridge, listenPort); await bridge.start(); target = server;
    if (ingress === "required") { await bridge.waitForPublicIngressReady!(); target = bridge.publicIngressBaseUrl!; }
  }, 120000);
  afterAll(async () => { await close(server); await bridge?.close(); await fixture?.close(); });

  it("persists a new event for a board member in their organization", async () => {
    const entityId = randomUUID();
    const event = { actorId: userId, action: "project.updated", entityType: "project", entityId };
    const details = { apiKey: "synthetic", nested: { visible: "kept", password: "synthetic" } };
    const eventScope = and(eq(activityLog.orgId, orgId), eq(activityLog.entityId, entityId));
    try {
      const response = await request(target).post(`/api/orgs/${orgId}/activity`)
        .set("authorization", `Bearer ${boardToken}`).send({ ...event, orgId: foreign, details, runId: "ignored" });
      expect(response.status, response.text).toBe(201);
      expect(response.body).toMatchObject({
        ...event, orgId, actorType: "system", runId: null, idempotencyKey: null,
        details: { apiKey: "***REDACTED***", nested: { visible: "kept", password: "***REDACTED***" } },
      });
      const rows = await fixture.db.select().from(activityLog).where(eventScope);
      expect(rows).toHaveLength(1);
      expect(wire(rows[0])).toEqual(response.body);
    } finally {
      await fixture.db.delete(activityLog).where(eventScope);
    }
  });

  it("denies invalid Activity inputs and unauthorized actors without inserting rows", async () => {
    const entityId = randomUUID();
    const event = { actorId: userId, action: "project.updated", entityType: "project", entityId };
    const post = (org: string, token: string) => request(target).post(`/api/orgs/${org}/activity`)
      .set("authorization", `Bearer ${token}`);

    const invalid = await post(orgId, boardToken).send({ ...event, actorType: "invalid", details: [] });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({
      error: "Validation error",
      details: [
        { code: "invalid_enum_value", options: ["agent", "user", "system"], path: ["actorType"], received: "invalid", message: "Invalid enum value. Expected 'agent' | 'user' | 'system', received 'invalid'" },
        { code: "invalid_type", expected: "object", received: "array", path: ["details"], message: "Expected object, received array" },
      ],
    });
    const wrongOrg = await post(foreign, boardToken).send(event);
    expect(wrongOrg.status).toBe(403);
    expect(wrongOrg.body).toEqual({ error: "User does not have access to this organization" });
    const agent = await post(orgId, agentToken).send(event);
    expect(agent.status).toBe(403);
    expect(agent.body).toEqual({ error: "Board access required" });
    expect(await fixture.db.select({ id: activityLog.id }).from(activityLog).where(eq(activityLog.entityId, entityId))).toEqual([]);
  });

  it("requires a trusted browser origin and current session for Activity writes", async () => {
    const entityId = randomUUID();
    const session = { id: randomUUID(), token: randomUUID(), userId, expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(), updatedAt: new Date() };
    await fixture.db.insert(authSessions).values(session);
    const signature = createHmac("sha256", sessionSecret).update(session.token).digest("base64");
    const cookie = `better-auth.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`;
    const event = { actorId: userId, action: "project.updated", entityType: "project", entityId };
    const post = () => request(target).post(`/api/orgs/${orgId}/activity`).set("cookie", cookie);
    const eventScope = and(eq(activityLog.orgId, orgId), eq(activityLog.entityId, entityId));
    try {
      const denied = await post().set("origin", "https://untrusted.example.test").send(event);
      expect(denied.status, denied.text).toBe(403);
      expect(denied.body).toEqual({ error: "Board mutation requires trusted browser origin" });
      const created = await post().set("origin", "http://127.0.0.1:3100").send(event);
      expect(created.status, created.text).toBe(201);
      await fixture.db.delete(authSessions).where(eq(authSessions.id, session.id));
      const expired = await post().set("origin", "http://127.0.0.1:3100").send(event);
      expect(expired.status, expired.text).toBe(401);
      expect(await fixture.db.select({ id: activityLog.id }).from(activityLog).where(eventScope)).toEqual([{ id: created.body.id }]);
    } finally {
      await fixture.db.delete(authSessions).where(eq(authSessions.id, session.id));
      await fixture.db.delete(activityLog).where(eventScope);
    }
  });

  it("applies the public Activity size limit after gzip decompression", async () => {
    const entityId = randomUUID();
    const event = { actorId: userId, action: "project.updated", entityType: "project", entityId };
    const eventScope = and(eq(activityLog.orgId, orgId), eq(activityLog.entityId, entityId));
    const post = (size: number) => fetch(publicUrl(`/API/ORGS/${orgId}/ACTIVITY/`), {
      method: "POST",
      headers: { authorization: `Bearer ${boardToken}`, "content-type": "application/json", "content-encoding": "gzip" },
      body: gzipSync(JSON.stringify({ ...event, details: { text: "x".repeat(size) } })) as unknown as BodyInit,
    });
    try {
      const response = await post(1_100_000);
      const text = await response.text();
      expect(response.status, text.slice(0, 300)).toBe(201);
      const row = JSON.parse(text);
      expect(row.details.text).toHaveLength(1_100_000);
      const oversized = await post(10 * 1024 * 1024);
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toEqual({ error: "Request body too large" });
      expect(await fixture.db.select({ id: activityLog.id }).from(activityLog).where(eventScope)).toEqual([{ id: row.id }]);
    } finally {
      await fixture.db.delete(activityLog).where(eventScope);
    }
  });

  it("keeps Activity's Unicode text and ignores unknown JSON properties", async () => {
    const entityId = randomUUID();
    const event = { actorId: "Synthetic\ud800雪", action: "project.updated", entityType: "project", entityId, ["\ud800"]: true };
    const eventScope = and(eq(activityLog.orgId, orgId), eq(activityLog.entityId, entityId));
    try {
      const response = await request(target).post(`/api/orgs/${orgId}/activity`).set("authorization", `Bearer ${boardToken}`).send(event);
      expect(response.status, response.text).toBe(201);
      expect(response.body.actorId).toBe("Synthetic\ufffd雪");
      expect(await fixture.db.select({ actorId: activityLog.actorId }).from(activityLog).where(eventScope)).toEqual([{ actorId: "Synthetic\ufffd雪" }]);
    } finally {
      await fixture.db.delete(activityLog).where(eventScope);
    }
  });

  it("accepts Activity JSON encoded as UTF-32LE", async () => {
    const entityId = randomUUID();
    const event = { actorId: "Synthetic UTF32 雪", action: "project.updated", entityType: "project", entityId };
    function post(text: string) {
      const characters = Array.from(text);
      const body = Buffer.alloc(characters.length * 4);
      characters.forEach((character, index) => body.writeUInt32LE(character.codePointAt(0)!, index * 4));
      return fetch(publicUrl(`/api/orgs/${orgId}/activity`), {
        method: "POST",
        headers: { authorization: `Bearer ${boardToken}`, "content-type": "application/json; charset=utf-32le" },
        body: body as unknown as BodyInit,
      });
    }
    const eventScope = and(eq(activityLog.orgId, orgId), eq(activityLog.entityId, entityId));
    try {
      const json = JSON.stringify(event);
      const response = await post(json);
      const activity = await response.json();
      expect(response.status).toBe(201);
      expect(activity.actorId).toBe(event.actorId);
      const invalid = await post(json.replace(event.actorId, String.fromCharCode(0x5c, 0xd800)));
      expect(invalid.status).toBe(500);
      expect(await invalid.json()).toEqual({ error: "Internal server error" });
      expect(await fixture.db.select({ actorId: activityLog.actorId }).from(activityLog).where(eventScope)).toEqual([{ actorId: event.actorId }]);
    } finally {
      await fixture.db.delete(activityLog).where(eventScope);
    }
  });

  it("matches the released JSON charset gate and aliases for Activity writes", async () => {
    const localRequire = createRequire(import.meta.url);
    const expressRequire = createRequire(localRequire.resolve("express"));
    const bodyParserRequire = createRequire(expressRequire.resolve("body-parser"));
    const rawBodyRequire = createRequire(bodyParserRequire.resolve("raw-body"));
    const iconv = rawBodyRequire("iconv-lite") as { encode(text: string, charset: string): Buffer };
    const entityId = randomUUID();
    const event = { actorId: "Synthetic 雪 + & 𐐷 \u4fff", action: "project.updated", entityType: "project", entityId };
    const eventScope = and(eq(activityLog.orgId, orgId), eq(activityLog.entityId, entityId));
    const bodyText = JSON.stringify(event);
    const supported = [
      ["utf-8", "utf8"], ["UTF-8:2000", "utf8"],
      ["utf-16", "utf16"], ["utf-16le", "utf16le"], ["utf-16-be", "utf16be"], ["utf-16_be", "utf16be"],
      ["utf-32", "utf32"], ["utf-32le", "utf32le"], ["utf-32-be", "utf32be"],
      ["utf-7", "utf7"], ["utf-7-imap", "utf7imap"], ["utf-7imap", "utf7imap"], ["UTF-7:1994", "utf7"],
    ] as const;
    const unsupported = [
      ["utf8", "utf8"], ["unicode-1-1-utf-7", "utf7"], ["ucs-2", "utf16le"], ["utf-7-unknown", "utf7"],
    ] as const;
    const post = (charset: string, body: Buffer) => fetch(publicUrl(`/api/orgs/${orgId}/activity`), {
      method: "POST",
      headers: { authorization: `Bearer ${boardToken}`, "content-type": `application/json; charset="${charset}"` },
      body: body as unknown as BodyInit,
    });

    try {
      for (const [charset, codec] of supported) {
        const response = await post(charset, iconv.encode(bodyText, codec));
        expect(response.status, charset).toBe(201);
        expect(await response.json()).toMatchObject({ actorId: event.actorId, entityId });
        const invalid = await post(charset, iconv.encode(bodyText.slice(0, -1), codec));
        expect(invalid.status, charset).toBe(500);
        expect(await invalid.json()).toEqual({ error: "Internal server error" });
      }
      for (const [charset, codec] of unsupported) {
        for (const body of [iconv.encode(bodyText, codec), Buffer.alloc(0)]) {
          const response = await post(charset, body);
          expect(response.status, charset).toBe(500);
          expect(await response.json()).toEqual({ error: "Internal server error" });
        }
      }
      const stored = await fixture.db.select({ actorId: activityLog.actorId }).from(activityLog).where(eventScope);
      expect(stored).toEqual(supported.map(() => ({ actorId: event.actorId })));
    } finally {
      await fixture.db.delete(activityLog).where(eventScope);
    }
  });

  it.skipIf(!process.env.RUDDER_ACTIVITY_CREATE_OLD_FOUNDATION_PATH)("rejects a released Foundation without Activity write authority", async () => {
    const oldBridge = createRustFoundationBridge({
      databaseUrl: fixture.url, binaryPath: process.env.RUDDER_ACTIVITY_CREATE_OLD_FOUNDATION_PATH,
      ...(ingress === "required" ? { publicIngress: {
        identityAuth: nativeIdentity.identityAuth,
        listenAddr: "127.0.0.1:0", nodeUpstream: "http://127.0.0.1:3100", authorizationKey: "old-activity-writer-synthetic-key-32-bytes",
      } } : {}),
    });
    const original = await snapshot();
    try {
      await expect(oldBridge.start()).rejects.toMatchObject({ code: "startup_failed", message: "Rust Activity write authority was not confirmed" });
      expect(oldBridge.publicIngressBaseUrl).toBeNull();
      expect(await snapshot()).toEqual(original);
    } finally {
      await oldBridge.close();
    }
  });

  it.skipIf(ingress !== "off")("waits for a blocked Activity insert beyond the bridge deadline", async () => {
    const delayedBridge = createRustFoundationBridge({
      databaseUrl: fixture.url, binaryPath: process.env.RUDDER_SERVER_FOUNDATION_PATH, requestTimeoutMs: 50,
    });
    const delayedServer = await startApp(delayedBridge);
    const reserved = await fixture.db.$client.reserve();
    const entityId = randomUUID();
    const eventScope = and(eq(activityLog.orgId, orgId), eq(activityLog.entityId, entityId));
    let pending: Promise<request.Response> | undefined;
    let transactionOpen = false;
    try {
      await delayedBridge.start();
      await reserved`BEGIN`;
      transactionOpen = true;
      await reserved`LOCK TABLE activity_log IN ACCESS EXCLUSIVE MODE`;
      const event = { actorId: userId, action: "project.updated", entityType: "project", entityId };
      let settled = false;
      pending = request(delayedServer).post(`/api/orgs/${orgId}/activity`).set("authorization", `Bearer ${boardToken}`)
        .send(event).then((response) => { settled = true; return response; });
      await expect.poll(async () => {
        const [row] = await fixture.db.execute(sql`SELECT EXISTS (SELECT FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO activity_log%') AS waiting`);
        return row?.waiting;
      }).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 110));
      expect(settled).toBe(false);
      await reserved`COMMIT`;
      transactionOpen = false;
      const response = await pending;
      expect(response.status, response.text).toBe(201);
      expect(await fixture.db.select({ id: activityLog.id }).from(activityLog).where(eventScope)).toEqual([{ id: response.body.id }]);
    } finally {
      if (transactionOpen) await reserved`ROLLBACK`;
      reserved.release();
      await pending?.catch(() => {});
      await close(delayedServer);
      await delayedBridge.close();
      await fixture.db.delete(activityLog).where(eventScope);
    }
  });

  it("hydrates historical JSONB records and primitives with issue metadata", async () => {
    const response = await get(`orgs/${orgId}/activity`).query({ entityType: "issue", entityId: issueId });
    expect(response.status, response.text).toBe(200);
    const expected = [
      { ...canonical, ...JSON.parse(nested) }, { ...canonical, ...encodedTitle },
      { ...canonical, 0: 1, 1: true, 2: primitiveArray[2] },
      { ...canonical, 0: String.fromCharCode(0xd83d), 1: String.fromCharCode(0xde00), 2: "x" }, canonical,
    ];
    for (const [i, id] of jsonIds.entries()) {
      const row = response.body.find((entry: {id: string}) => entry.id === id);
      expect(row).toEqual({ id, orgId, actorType: "system", actorId: "fixture", action: "issue.comment_added",
        entityType: "issue", entityId: issueId, agentId: null, runId: null, idempotencyKey: null, details: expected[i],
        createdAt: new Date(Date.UTC(2033, 0, 1, 0, 0, i)).toISOString() });
    }
  });

  it("preserves reparsed JSONB lone UTF-16 surrogate values and property names", async () => {
    const response = await get(`orgs/${orgId}/activity`).query({ actorId: "surrogate" });
    expect(response.status, response.text).toBe(200);
    expect(response.body.map((row: {id: string}) => row.id)).toEqual([...surrogateIds].reverse());
    expect(response.body.map((row: {details: unknown}) => row.details)).toEqual([{ ...canonical, [lone]: "value" }, { ...canonical, 0: lone }]);
  });

  it("truncates sub-millisecond dates before applying the maximum TimeClip boundary", async () => {
    const { db } = fixture;
    const actorId = `timeclip-${randomUUID()}`;
    const before = await snapshot();
    try {
      for (const stamp of ["275760-09-12T23:59:59.999999Z", "275760-09-13T00:00:00.000000Z", "275760-09-13T00:00:00.000001Z", "275760-09-13T00:00:00.000999Z", "275760-09-13T00:00:00.001000Z"]) {
        await db.insert(activityLog).values({ orgId, actorType: "system", actorId, action: "project.updated", entityType: "project", entityId: stamp, createdAt: sql`${stamp}::timestamptz` });
      }
      const response = await get(`orgs/${orgId}/activity`).query({ actorId });
      expect(response.status, response.text).toBe(200);
      expect(response.body.map((row: {createdAt: string | null, entityId: string}) => [row.entityId, row.createdAt])).toEqual([
        ["275760-09-13T00:00:00.001000Z", null], ["275760-09-13T00:00:00.000999Z", "+275760-09-13T00:00:00.000Z"],
        ["275760-09-13T00:00:00.000001Z", "+275760-09-13T00:00:00.000Z"], ["275760-09-13T00:00:00.000000Z", "+275760-09-13T00:00:00.000Z"],
        ["275760-09-12T23:59:59.999999Z", "+275760-09-12T23:59:59.999Z"],
      ]);
    } finally {
      await db.delete(activityLog).where(and(eq(activityLog.orgId, orgId), eq(activityLog.actorId, actorId)));
    }
    expect(await snapshot()).toEqual(before);
  });

  it("orders historical activity by canonical UTC milliseconds and stable source rank", async () => {
    const expectedPositions = ["0:0", "1:0", "0:1", "1:1", "0:2", "0:3", "0:4", "1:2", "0:5", "0:6", "1:3", "1:4", "0:7", "0:8", "0:9", "1:5", "0:10", "0:11", "0:12", "0:13", "1:6"];
    for (let repeat = 0; repeat < 3; repeat++) {
      const response = await get(`issues/${dateIssue}/activity`);
      expect(response.status, response.text).toBe(200);
      expect(response.body.map((row: { details: { position: string } }) => row.details.position)).toEqual(expectedPositions);
      for (const row of response.body as Array<{ details: { position: string }; createdAt: string | null }>) {
        const [source, index] = row.details.position.split(":").map(Number) as [number, number];
        const year = historicalYears[source]![index]!;
        const millis = String(Math.floor((900000 - index) / 1000)).padStart(3, "0");
        expect(row.createdAt).toBe(year === "BC" ? null : `${year}-01-01T00:00:00.${millis}Z`);
      }
    }
  });

  it("preserves historical org timestamps and six-digit raw cursors across every page", async () => {
    for (const [source, entityId] of [dateIssue, dateChat].entries()) {
      const ids = historicalIds[source]!;
      const years = historicalYears[source]!;
      const stamps = years.map((year, index) => year === "BC" ? null : `${year}-01-01T00:00:00.${index === 0 ? "900" : "899"}Z`);
      const path = `orgs/${orgId}/activity`;
      const list = await get(path).query({ entityId });
      expect(list.status).toBe(200);
      expect(list.body.map((row: { id: string }) => row.id)).toEqual(ids);
      expect(list.body.map((row: { createdAt: string | null }) => row.createdAt)).toEqual(stamps);
      let cursor: string | null = null;
      for (let offset = 0; offset < ids.length; offset += 2) {
        const page = await get(path).query({ entityId, limit: 2, ...(cursor ? { cursor } : {}) });
        expect(page.status).toBe(200);
        expect(page.body.items.map((row: {id: string}) => row.id)).toEqual(ids.slice(offset, offset + 2));
        expect(page.body.items.map((row: {createdAt: string | null}) => row.createdAt)).toEqual(stamps.slice(offset, offset + 2));
        cursor = page.body.nextCursor;
        if (offset + 2 < ids.length) {
          const index = offset + 1;
          expect(JSON.parse(Buffer.from(cursor!, "base64url").toString())).toEqual({
            id: ids[index], createdAt: `${years[index]}-01-01T00:00:00.${900000 - index}Z`,
          });
        } else {
          expect(cursor).toBeNull();
        }
      }
    }
  });

  it("retains canonical historical timestamps and source precedence for millisecond ties", async () => {
    await orderingFixture([
      { source: "issue", stamp: "2032-01-01T00:00:00.000100Z", label: "modern" },
      { source: "issue", stamp: "0032-01-01T00:00:00.000900Z", label: "ancient" },
      { source: "chat", stamp: "2032-01-01T00:00:00.000999Z", label: "chat" },
    ], async (issue) => {
      const response = await get(`issues/${issue}/activity`);
      expect(response.status, response.text).toBe(200);
      const expected = ["modern", "chat", "ancient"];
      expect(response.body.map((row: { details: { label: string } }) => row.details.label)).toEqual(expected);
      const canonicalDates: Record<string, string> = {
        modern: "2032-01-01T00:00:00.000Z",
        chat: "2032-01-01T00:00:00.000Z",
        ancient: "0032-01-01T00:00:00.000Z",
      };
      expect(response.body.map((row: { createdAt: string }) => row.createdAt)).toEqual(expected.map(label => canonicalDates[label]));
    });
  });

  it("keeps invalid dates after canonical finite years without dropping rows", async () => {
    const stamps = ["infinity", "294276-01-01T00:00:00Z", "0031-01-01T00:00:00Z", "0001-01-01 00:00:00+00 BC", "-infinity"];
    const rows = (["issue", "chat"] as const).flatMap((source) => stamps.map((stamp, index) => ({ source, stamp, label: `${source}:${index}` })));
    await orderingFixture(rows, async (issue) => {
      for (let repeat = 0; repeat < 3; repeat++) {
        const response = await get(`issues/${issue}/activity`);
        expect(response.status, response.text).toBe(200);
        expect(response.body.map((row: { details: { label: string } }) => row.details.label)).toEqual([
          "issue:2", "chat:2", "issue:0", "issue:1", "issue:3", "issue:4", "chat:0", "chat:1", "chat:3", "chat:4",
        ]);
        expect(response.body.map((row: { createdAt: string | null }) => row.createdAt)).toEqual([
          "0031-01-01T00:00:00.000Z", "0031-01-01T00:00:00.000Z", null, null, null, null, null, null, null, null,
        ]);
      }
    });
  });

  it("uses descending UUID only after exact raw timestamps and source rank tie", async () => {
    const stamp = "2032-01-01T00:00:00.000100Z";
    await orderingFixture([
      { source: "issue", stamp, label: "issue-low", id: "85000000-0000-4000-8000-000000000001" },
      { source: "chat", stamp, label: "chat-high", id: "85000000-0000-4000-8000-000000000004" },
      { source: "issue", stamp, label: "issue-high", id: "85000000-0000-4000-8000-000000000003" },
      { source: "chat", stamp, label: "chat-low", id: "85000000-0000-4000-8000-000000000002" },
    ], async (issue) => {
      const response = await get(`issues/${issue}/activity`);
      expect(response.status, response.text).toBe(200);
      expect(response.body.map((row: { details: { label: string } }) => row.details.label)).toEqual(["issue-high", "issue-low", "chat-high", "chat-low"]);
    });
  });

  it("keeps large unbounded multi-source Issue responses complete", async () => {
    const rows = Array.from({ length: 130 }, (_, index) => ({ source: index % 2 ? "chat" as const : "issue" as const,
      stamp: "2032-01-01T00:00:00.000100Z", label: String(index), id: randomUUID(), ...(index === 0 ? { payload: "x".repeat(1_050_000) } : {}) }));
    const expected = (["issue", "chat"] as const).flatMap((source) => rows.filter((row) => row.source === source).sort((a, b) => b.id.localeCompare(a.id)).map((row) => row.id));
    await orderingFixture(rows, async (issue) => {
      const response = await get(`issues/${issue}/activity`);
      expect(response.status, response.text.slice(0, 200)).toBe(200);
      expect(response.text.length).toBeGreaterThan(1024 * 1024);
      expect(response.body.map((row: { id: string }) => row.id)).toEqual(expected);
    });
  });

  it("uses the raw page boundary even when post-hydration filtering empties a page", async () => {
    const actorId = randomUUID(), db = fixture.db;
    const visible = await event(db, orgId, { actorId, createdAt: new Date("2036-01-01T00:00:01Z") });
    const details = { title: "Low signal", executionWorkspaceId: "internal" };
    const filtered = await event(db, orgId, { actorId, action: "issue.updated", entityType: "issue", entityId: randomUUID(), details,
      createdAt: new Date("2036-01-01T00:00:02Z") });
    try {
      const read = (cursor?: string) => get(`orgs/${orgId}/activity`).query({ actorId, limit: 1, ...(cursor ? { cursor } : {}) });
      const first = await read();
      expect(first.status).toBe(200);
      expect(first.body.items).toEqual([]);
      expect(JSON.parse(Buffer.from(first.body.nextCursor, "base64url").toString())).toEqual({ id: filtered, createdAt: "2036-01-01T00:00:02.000000Z" });
      const second = await read(first.body.nextCursor);
      expect(second.status).toBe(200);
      expect(second.body.items.map((row: {id: string}) => row.id)).toEqual([visible]);
      expect(second.body.nextCursor).toBeNull();
      const hydrated = await event(db, orgId, { actorId, entityType: "issue", entityId: issueId, action: "issue.updated", details,
        createdAt: new Date("2036-01-01T00:00:03Z") });
      const withIssue = await read();
      expect(withIssue.status).toBe(200);
      expect(withIssue.body.items.map((row: {id: string}) => row.id)).toEqual([hydrated]);
      expect(withIssue.body.items[0].details).toEqual({ ...details, issueTitle: "Canonical", issueIdentifier: "ACT-1", identifier: "ACT-1" });
      const issue = await get(`issues/${issueId}/activity`);
      expect(issue.status).toBe(200);
      expect(issue.body.map((row: {id: string}) => row.id)).not.toContain(hydrated);
    } finally {
      await db.delete(activityLog).where(and(eq(activityLog.orgId, orgId), eq(activityLog.actorId, actorId)));
    }
    expect(await snapshot()).toEqual(baseline);
  });

  it("intersects caller-supplied agent, user, actor and entity filters", async () => {
    for (const [query, ids] of [
      [{ agentId }, [eventIds[12], eventIds[11]]],
      [{ userId: " reader " }, [eventIds[13]]], [{ actorId: " reader " }, [eventIds[13]]],
      [{ agentId, userId: " reader " }, []], [{ actorType: "system", actorId: "associated", agentId }, [eventIds[12]]],
      [{ entityType: "agent", entityId: agentId }, [eventIds[11]]], [{ actorType: "agent", actorId: agentId }, [eventIds[11]]],
    ] as const) {
      const response = await get(`orgs/${orgId}/activity`).query(query);
      expect(response.status, response.text).toBe(200);
      expect(response.body.map((row: {id: string}) => row.id)).toEqual(ids);
    }
  });

  it("scopes Issue activity and joins only its same-org chats on all reference aliases", async () => {
    const expected = [...surrogateIds].reverse().concat([...jsonIds].reverse(), [eventIds[0]!, eventIds[3]!, eventIds[2]!, eventIds[1]!]);
    for (const ref of [issueId, "act-1", "OLD-1"]) {
      const response = await get(`issues/${ref}/activity`);
      expect(response.status, response.text).toBe(200);
      expect(response.body.map((row: {id: string}) => row.id)).toEqual(expected);
      const chats = response.body.filter((row: {entityType: string}) => row.entityType === "chat");
      expect(chats.map((row: {action: string}) => row.action)).toEqual(["chat.issue_converted", "chat.context_linked", "chat.created"]);
      expect(chats.map((row: {details: {conversationTitle: string}}) => row.details.conversationTitle)).toEqual(Array(3).fill("Current title"));
      expect(response.body.every((row: {id: string; orgId: string}) => row.orgId === orgId && !contaminated.includes(row.id))).toBe(true);
    }
    const hidden = await get(`issues/${hiddenId}/activity`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.map((row: {id: string}) => row.id)).toEqual([eventIds[9]]);
  });

  it("keeps public auth, empty/missing results, query acceptance and fail-closed ownership", async () => {
    expect((await request(target).get(`/api/orgs/${orgId}/activity`)).status).toBe(401);
    for (const token of [agentToken, boardToken]) expect((await get(`orgs/${foreign}/activity`, token)).status).toBe(403);
    for (const token of [agentToken, boardToken]) expect((await get(`issues/${foreignIssue}/activity`, token)).status).toBe(403);
    expect((await get(`orgs/${empty}/activity`, boardToken)).body).toEqual([]);
    expect((await get(`issues/${randomUUID()}/activity`)).body).toEqual({ error: "Issue not found" });
    for (const limit of ["0x10", "1e1", "100"]) {
      const response = await get(`orgs/${orgId}/activity`).query({ limit });
      expect(response.status).toBe(200); expect(response.body.items).toBeInstanceOf(Array);
    }
    for (const cursor of [" ", ["one","two"]]) expect((await get(`orgs/${orgId}/activity`).query({ cursor })).body).toBeInstanceOf(Array);
    expect((await get(`orgs/${orgId}/activity`).query({ limit: ["1","2"] })).status).toBe(400);
    expect((await get(`orgs/${orgId}/activity`).query({ limit: "101" })).status).toBe(400);
    expect((await get(`orgs/${orgId}/activity`).query({ cursor: "invalid" })).body.error).toBe("Activity cursor is invalid or expired");
    if (ingress === "required") {
      // Native public reads remain available without the Node read adapter.
      const nativeActivityRead = bridge.activityRead;
      bridge.activityRead = undefined;
      try {
        expect((await get(`orgs/${orgId}/activity`)).status).toBe(200);
        expect((await get(`issues/${issueId}/activity`)).status).toBe(200);
      } finally { bridge.activityRead = nativeActivityRead; }
    } else {
      const unavailable = await startApp();
      try {
        expect((await get(`orgs/${orgId}/activity`,agentToken,unavailable)).status).toBe(503);
        expect((await get(`issues/${issueId}/activity`,agentToken,unavailable)).status).toBe(503);
      } finally { await close(unavailable); }
    }
    expect(await snapshot()).toEqual(baseline);
  });

  it("preserves unbounded large responses, exact timestamp UUID ties, and cursor-only default pages", async () => {
    const ids = [...volumeIds].reverse();
    const response = await get(`orgs/${volume}/activity`, boardToken);
    expect(response.status, response.text.slice(0,300)).toBe(200);
    expect(response.text.length).toBeGreaterThan(1024*1024);
    expect(response.body).toHaveLength(130);
    expect(response.body.map((row: {id: string}) => row.id)).toEqual(ids);
    expect(response.body.at(-1).details.payload).toBe("x".repeat(1_050_000));
    const first = await get(`orgs/${volume}/activity`, boardToken).query({ limit: "100" });
    expect(first.status).toBe(200);
    expect(first.body.items.map((row: {id: string}) => row.id)).toEqual(ids.slice(0, 100));
    expect(JSON.parse(Buffer.from(first.body.nextCursor, "base64url").toString())).toEqual({ createdAt: "2026-04-01T10:00:00.000000Z", id: ids[99] });
    const next = await get(`orgs/${volume}/activity`, boardToken).query({ cursor: first.body.nextCursor });
    expect(next.status).toBe(200);
    expect(next.body.items.map((row: {id: string}) => row.id)).toEqual(ids.slice(100));
    expect(next.body.items).toHaveLength(30);
    expect(next.body.nextCursor).toBeNull();
  });

  it("rechecks the signed organization for private Issue reads", async () => {
    const wrongScope = await bridge.activityRead!({ type: "agent", agentId, orgId }, orgId, { operation: "issue", issueId: foreignIssue });
    expect(wrongScope.status).toBe(200);
    expect(JSON.parse(wrongScope.body.toString())).toEqual([]);
    const missing = await bridge.activityRead!({ type: "agent", agentId, orgId }, orgId, { operation: "issue", issueId: randomUUID() });
    expect(missing.status).toBe(200);
    expect(JSON.parse(missing.body.toString())).toEqual([]);
    expect((await get(`orgs/${orgId}/activity`)).status).toBe(200);
  });

  it("checks live Board membership on every Activity read", async () => {
    const membership = and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.principalType, "user"), eq(organizationMemberships.principalId, userId));
    const routes = [`orgs/${orgId}/activity`, `issues/${issueId}/activity`];
    for (const route of routes) expect((await get(route, boardToken)).status).toBe(200);
    try {
      await fixture.db.update(organizationMemberships).set({ status: "inactive" }).where(membership);
      for (const route of routes) {
        expect((await get(route, boardToken)).status).toBe(403);
        expect((await get(route, agentToken)).status).toBe(200);
      }
    } finally {
      await fixture.db.update(organizationMemberships).set({ status: "active" }).where(membership);
    }
    for (const route of routes) expect((await get(route, boardToken)).status).toBe(200);
    expect(await snapshot()).toEqual(baseline);
  });

  // These mutation hooks exercise the private Node-to-Rust adapter boundary.
  it.runIf(ingress === "off").each(["delete", "move"] as const)("rechecks the current issue after route resolution and a %s before native dispatch", async (mutation) => {
    const { db } = fixture;
    const racedIssue = randomUUID();
    await db.insert(issues).values({ id: racedIssue, orgId, title: "Deleted after reference resolution" });
    const racedEvent = await event(db, orgId, { entityType: "issue", entityId: racedIssue, action: "issue.created" });
    let intercepted = false;
    const mutateAfterResolution = async () => {
      intercepted = true;
      if (mutation === "delete") await db.delete(issues).where(eq(issues.id, racedIssue));
      else await db.update(issues).set({ orgId: foreign }).where(eq(issues.id, racedIssue));
    };
    const raced = ingress === "required" ? undefined : await startApp(bridge, 0, mutateAfterResolution);
    try {
      activeIssueReadHook = ingress === "required" ? mutateAfterResolution : null;
      const response = await get(`issues/${racedIssue}/activity`, agentToken, raced ?? target);
      expect(intercepted).toBe(true);
      expect(response.status, response.text).toBe(200);
      expect(response.body).toEqual([]);
      expect(await db.select({ id: activityLog.id }).from(activityLog).where(eq(activityLog.id, racedEvent))).toEqual([{ id: racedEvent }]);
    } finally {
      activeIssueReadHook = null;
      await close(raced);
      await db.delete(activityLog).where(eq(activityLog.id, racedEvent));
      await db.delete(issues).where(eq(issues.id, racedIssue));
    }
    expect(await snapshot()).toEqual(baseline);
  });

});
