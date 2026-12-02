import {
  agentApiKeys,
  agents,
  applyPendingMigrations,
  authUsers,
  boardApiKeys,
  chatConversations,
  chatConversationUserStates,
  createDb,
  ensurePostgresDatabase,
  issueFollows,
  issues,
  messengerCustomGroupEntries,
  messengerCustomGroups,
  messengerSavedViews,
  messengerThreadUserStates,
  organizationMemberships,
  organizations,
} from "@rudderhq/db";
import { deriveOrganizationUrlKey, type KeepMessengerSavedView, type MessengerSavedViewTarget } from "@rudderhq/shared";
import { eq, sql } from "drizzle-orm";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { messengerRoutes } from "../routes/messenger.js";
import { chatService } from "../services/chats.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { messengerService } from "../services/messenger.js";
import { startOrganizationMutationOutboxPublisher } from "../services/organization-mutation-outbox.js";
import { createRustFoundationBridge, type RustFoundationBridge } from "../services/rust-foundation-bridge.js";

// Intentionally not conditional/skipped: a real candidate binary and disposable
// PostgreSQL are prerequisites. No bridge, route, service, fetch, or DB mocks.
// RUDDER_HOME=/tmp/rudder-messenger-state-test RUDDER_SERVER_FOUNDATION_PATH=/tmp/rudder-messenger-state-foundation \
//   pnpm exec vitest run --root server --config vitest.config.ts \
//   src/__tests__/messenger-state-rust.integration.test.ts

type EmbeddedPostgresInstance = { initialise(): Promise<void>; start(): Promise<void>; stop(): Promise<void> };
type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string; user: string; password: string; port: number; persistent: boolean;
  initdbFlags: string[]; postgresFlags: string[]; onLog: () => void; onError: () => void;
}) => EmbeddedPostgresInstance;
type JsonRow = Record<string, unknown>;
type Snapshot = Record<string, JsonRow[]>;
type Result = { status: number; body: unknown };
type Method = "get" | "post" | "patch" | "delete";
const tables = [
  "messenger_custom_groups", "messenger_saved_views", "messenger_custom_group_entries",
  "messenger_saved_view_mutations", "messenger_thread_user_states", "chat_conversation_user_states", "activity_log",
] as const;
const timestampKeys = new Set([
  "createdAt", "updatedAt", "pinnedAt", "primaryRailPinnedAt", "hiddenAt", "lastReadAt",
  "created_at", "updated_at", "pinned_at", "primary_rail_pinned_at", "hidden_at", "last_read_at",
]);
const jsonKeys = new Set(["targetPayload", "target_payload", "details", "payload"]);
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  return JSON.stringify(value);
};
async function port() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No disposable test port");
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return address.port;
}
async function closeServer(server?: Server) {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

describe("Messenger state through public HTTP, real Rust and disposable PostgreSQL", () => {
  let db: ReturnType<typeof createDb>;
  let database: EmbeddedPostgresInstance | undefined;
  let bridge: RustFoundationBridge | undefined;
  let server: Server | undefined;
  let home = "";
  let dataDir = "";
  let connectionString = "";
  let nativeBinary = "";
  let baseline: Snapshot;
  let baselineIds = new Set<string>();
  const originalHome = process.env.RUDDER_HOME;
  const originalInstance = process.env.RUDDER_INSTANCE_ID;
  const orgId = randomUUID();
  const foreignOrgId = randomUUID();
  const userId = `messenger-owner-${randomUUID()}`;
  const otherUserId = `messenger-other-${randomUUID()}`;
  const agentId = randomUUID();
  const token = `messenger-board-${randomUUID()}`;
  const otherToken = `messenger-other-${randomUUID()}`;
  const agentToken = `messenger-agent-${randomUUID()}`;
  const groupId = randomUUID();
  const singletonGroupId = randomUUID();
  const foreignGroupId = randomUUID();
  const otherGroupId = randomUUID();
  const viewIds = Array.from({ length: 7 }, () => randomUUID());
  const chatId = randomUUID();
  const hiddenChatId = randomUUID();
  const foreignChatId = randomUUID();
  const issueId = randomUUID();
  const privateIssueId = randomUUID();
  const untrackedAutomationIssueId = randomUUID();
  const followedIssueId = randomUUID();
  const notificationIssueId = randomUUID();
  const foreignIssueId = randomUUID();
  const early = new Date("2024-02-29T12:34:56.123+08:00");
  const later = new Date("2024-03-01T01:02:03.456-07:00");
  const prefix = `/api/orgs/${orgId}/messenger`;
  const fixed = { createdAt: early, updatedAt: later };
  const baseTarget: MessengerSavedViewTarget = { kind: "browser", tabId: "浏览器-☃", url: "https://例子.测试/a?b=%E2%98%83#片段", viewInstanceId: "existing-browser" };

  async function startApp(selectedBridge: RustFoundationBridge) {
    const app = express();
    app.use(express.json());
    app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", authRequirement: "required" }));
    app.use("/api", messengerRoutes(db, selectedBridge));
    app.use("/api", issueRoutes(db, {} as any, selectedBridge));
    app.use(errorHandler);
    const result = app.listen(0, "127.0.0.1");
    await once(result, "listening");
    return result;
  }
  async function http(method: Method, suffix: string, body?: unknown, selectedToken = token, target = server!) {
    const req = request(target)[method](suffix.startsWith("/api/") ? suffix : `${prefix}${suffix}`);
    if (selectedToken) req.set("authorization", `Bearer ${selectedToken}`);
    const result = await (body === undefined ? req : req.send(body));
    return { status: result.status, body: result.body };
  }
  async function legacy(action: () => Promise<unknown>, status = 200): Promise<Result> {
    try { return { status, body: wire(await action()) }; }
    catch (error) {
      if (error instanceof HttpError) return { status: error.status, body: { error: error.message, ...(error.details ? { details: error.details } : {}) } };
      throw error;
    }
  }
  async function snapshot(): Promise<Snapshot> {
    const state: Snapshot = {};
    for (const table of tables) {
      const result = await db.execute(sql.raw(`SELECT to_jsonb(t) AS value FROM "${table}" t ORDER BY id`));
      state[table] = result.map((row) => row.value as JsonRow);
    }
    return state;
  }
  async function reset() {
    // Only this suite's private, newly created database is ever reset.
    await db.transaction(async (tx) => {
      await tx.execute(sql`DELETE FROM organization_mutation_outbox`);
      for (const table of [...tables].reverse()) await tx.execute(sql.raw(`DELETE FROM "${table}"`));
      for (const table of tables) {
        await tx.execute(sql`INSERT INTO ${sql.identifier(table)} SELECT * FROM ${sql.identifier(`_messenger_test_baseline_${table}`)}`);
      }
    });
  }
  function canonical(result: unknown, state: Snapshot, events: unknown[]) {
    const aliases = new Map<string, string>();
    const replace = (input: string) => {
      let value = input;
      for (const [id, alias] of aliases) value = value.replaceAll(id, alias);
      return value;
    };
    // UUID normalization is confined to generated row primary keys. Existing
    // IDs, user IDs, client mutation IDs and arbitrary JSON values stay exact.
    const identity: Record<string, (r: JsonRow) => unknown> = {
      messenger_custom_groups: (r) => [r.org_id, r.user_id, r.name, r.sort_order],
      messenger_saved_views: (r) => [r.org_id, r.user_id, r.instance_id],
      messenger_custom_group_entries: (r) => [r.org_id, r.user_id, r.thread_key],
      messenger_saved_view_mutations: (r) => [r.org_id, r.user_id, r.client_mutation_id],
      messenger_thread_user_states: (r) => [r.org_id, r.user_id, r.thread_key],
      chat_conversation_user_states: (r) => [r.org_id, r.user_id, r.conversation_id],
      activity_log: (r) => [r.org_id, r.action, r.entity_id, r.details, r.idempotency_key],
    };
    for (const table of tables) {
      const counts = new Map<string, number>();
      for (const row of state[table]) {
        const id = String(row.id);
        if (baselineIds.has(id)) continue;
        const key = replace(stable(identity[table](row)));
        const occurrence = counts.get(key) ?? 0;
        counts.set(key, occurrence + 1);
        aliases.set(id, `<${table}:${key}:${occurrence}>`);
      }
    }
    // Deleted generated rows can survive only in an earlier response. Bind
    // those generated IDs by their response position, retaining all references.
    const collect = (value: unknown, location = "response") => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) { value.forEach((item, index) => collect(item, `${location}[${index}]`)); return; }
      const row = value as JsonRow;
      if (typeof row.id === "string" && !baselineIds.has(row.id) && !aliases.has(row.id)) aliases.set(row.id, `<${location}.id>`);
      for (const [key, entry] of Object.entries(row)) if (!jsonKeys.has(key)) collect(entry, `${location}.${key}`);
    };
    collect(result);
    const normalize = (value: unknown, inJson = false): unknown => {
      if (typeof value === "string") return replace(value);
      if (Array.isArray(value)) return value.map((entry) => normalize(entry, inJson));
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
        if (!inJson && timestampKeys.has(key) && typeof entry === "string") {
          const date = new Date(entry);
          expect(Number.isFinite(date.getTime()), `valid timestamp ${key}`).toBe(true);
          // Only mutation-time timestamps are volatile. Fixture dates, epoch
          // read positions, nulls and JSON-embedded dates are never discarded.
          if (date.getTime() > later.getTime()) {
            expect(Math.abs(Date.now() - date.getTime()), `recent mutation timestamp ${key}`).toBeLessThan(120_000);
            return [key, "<mutation-time>"];
          }
          return [key, date.toISOString()];
        }
        return [key, normalize(entry, inJson || jsonKeys.has(key))];
      }));
    };
    const normalizedState = Object.fromEntries(tables.map((table) => [table, (normalize(state[table]) as unknown[]).sort((a, b) => stable(a).localeCompare(stable(b)))]));
    return { result: normalize(result), state: normalizedState, events: (normalize(events) as unknown[]).sort((a, b) => stable(a).localeCompare(stable(b))) };
  }
  async function capture(action: () => Promise<unknown>, native: boolean) {
    const events: unknown[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(orgId, (event) => {
      if (event.type === "activity.logged") events.push({ orgId: event.orgId, type: event.type, payload: event.payload });
    });
    try {
      const result = await action();
      if (native) {
        const publisher = startOrganizationMutationOutboxPublisher(db, { intervalMs: 60_000, batchSize: 500 });
        try { await publisher.drain(); } finally { await publisher.close(); }
        const pending = await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox WHERE state <> 'published'`);
        expect(pending[0].count).toBe(0);
      }
      const state = await snapshot();
      if (native) {
        const receipts = await db.execute(sql`SELECT id::text,org_id::text,activity_id::text,event_type,payload,state,attempts,published_at FROM organization_mutation_outbox ORDER BY id`);
        expect(receipts).toHaveLength(events.length);
        expect(new Set(receipts.map((row) => row.activity_id)).size).toBe(receipts.length);
        for (const receipt of receipts) {
          const activity = state.activity_log.find((row) => row.id === receipt.activity_id);
          expect(activity, "outbox references a persisted activity").toBeDefined();
          expect(receipt.org_id).toBe(orgId);
          expect(receipt.event_type).toBe("activity.logged");
          expect(receipt.state).toBe("published");
          expect(receipt.attempts).toBe(1);
          expect(receipt.published_at).not.toBeNull();
          const payload = {
            actorType: activity!.actor_type, actorId: activity!.actor_id,
            action: activity!.action, entityType: activity!.entity_type, entityId: activity!.entity_id,
            agentId: activity!.agent_id, runId: activity!.run_id, details: activity!.details,
          };
          expect(receipt.payload).toEqual(payload);
          expect(events).toContainEqual({ orgId, type: "activity.logged", payload });
        }
      }
      return { result, state, events };
    } finally { unsubscribe(); }
  }
  type NativeReceipt = { action: string; entityType: string; entityId: string; details: JsonRow; createActivity?: boolean };
  type Captured = Awaited<ReturnType<typeof capture>>;
  async function differential(
    old: () => Promise<unknown>, native: () => Promise<unknown>,
    nativeReceipts: NativeReceipt[] | ((expected: Captured) => NativeReceipt[]) = [],
  ) {
    const expected = await capture(old, false);
    await reset();
    const actual = await capture(native, true);
    // These are the explicit M21 audit/outbox additions. Retain the complete
    // legacy response, domain-state, activity and event comparison; add only
    // the named new receipt rows/payloads, never discard native audit effects.
    for (const receipt of typeof nativeReceipts === "function" ? nativeReceipts(expected) : nativeReceipts) {
      const payload = {
        actorType: "user", actorId: userId, action: receipt.action,
        entityType: receipt.entityType, entityId: receipt.entityId,
        agentId: null, runId: null, details: receipt.details,
      };
      if (receipt.createActivity !== false) {
        expected.state.activity_log.push({
          id: randomUUID(), org_id: orgId, actor_type: "user", actor_id: userId,
          action: receipt.action, entity_type: receipt.entityType, entity_id: receipt.entityId,
          agent_id: null, run_id: null, details: receipt.details, idempotency_key: null,
          created_at: new Date().toISOString(),
        });
      }
      expected.events.push({ orgId, type: "activity.logged", payload });
    }
    const normalized = canonical(actual.result, actual.state, actual.events);
    expect(normalized).toEqual(canonical(expected.result, expected.state, expected.events));
    return normalized;
  }
  function keepInput(overrides: Partial<KeepMessengerSavedView> = {}): KeepMessengerSavedView {
    return {
      target: { kind: "browser", tabId: "new-tab-雪", url: "https://example.test/a?q=雪#☃", viewInstanceId: "new-browser-雪" },
      title: "资料 🧭 e\u0301", subtitle: null, favicon: "data:image/svg+xml,<svg>☃</svg>",
      clientMutationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", placement: { kind: "group", groupId }, ...overrides,
    };
  }

  beforeAll(async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const target = path.resolve(root, process.env.CARGO_TARGET_DIR ?? "native/target");
    const name = process.platform === "win32" ? "rudder-server-foundation.exe" : "rudder-server-foundation";
    const explicit = process.env.RUDDER_SERVER_FOUNDATION_PATH?.trim();
    const candidates = explicit ? [path.resolve(root, explicit)] : [path.join(target, "debug", name), path.join(target, "release", name)];
    nativeBinary = candidates.find((candidate) => {
      try { fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(candidate).isFile(); }
      catch { return false; }
    }) ?? candidates[0]!;
    if (!fs.existsSync(nativeBinary)) throw new Error(`Real Messenger state integration requires a built foundation binary at ${nativeBinary}. Build rudder-server-foundation or set RUDDER_SERVER_FOUNDATION_PATH.`);
    fs.accessSync(nativeBinary, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-messenger-state-home-"));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-messenger-state-pg-"));
    process.env.RUDDER_HOME = home;
    process.env.RUDDER_INSTANCE_ID = "messenger-state-test";
    const databasePort = await port();
    const EmbeddedPostgres = (await import("embedded-postgres")).default as EmbeddedPostgresCtor;
    database = new EmbeddedPostgres({ databaseDir: dataDir, user: "rudder", password: "rudder", port: databasePort, persistent: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], postgresFlags: ["-k", ""], onLog: () => {}, onError: () => {} });
    await database.initialise();
    await database.start();
    process.stdout.write(`[messenger-state-test-db] ${JSON.stringify({ database: "rudder", host: "127.0.0.1", port: databasePort, dataDir, home, nativeBinary })}\n`);
    await ensurePostgresDatabase(`postgres://rudder:rudder@127.0.0.1:${databasePort}/postgres`, "rudder");
    connectionString = `postgres://rudder:rudder@127.0.0.1:${databasePort}/rudder`;
    await applyPendingMigrations(connectionString);
    db = createDb(connectionString);
    await db.execute(sql`ALTER DATABASE rudder SET timezone TO 'Pacific/Honolulu'`);
    await db.$client.end({ timeout: 5 });
    db = createDb(connectionString);
    await db.insert(organizations).values([
      { id: orgId, name: "Messenger state", urlKey: deriveOrganizationUrlKey("Messenger state"), issuePrefix: "MSG" },
      { id: foreignOrgId, name: "Foreign messenger", urlKey: deriveOrganizationUrlKey("Foreign messenger"), issuePrefix: "FOR" },
    ]);
    await db.insert(authUsers).values([
      { id: userId, name: "State owner", email: "state-owner@example.test", ...fixed },
      { id: otherUserId, name: "Other owner", email: "state-other@example.test", ...fixed },
    ]);
    await db.insert(organizationMemberships).values([userId, otherUserId].map((id) => ({ orgId, principalId: id, principalType: "user", status: "active", membershipRole: "member" })));
    await db.insert(boardApiKeys).values([{ userId, name: "State test", keyHash: createHash("sha256").update(token).digest("hex") }, { userId: otherUserId, name: "Other state test", keyHash: createHash("sha256").update(otherToken).digest("hex") }]);
    await db.insert(agents).values({ id: agentId, orgId, name: "Agent", role: "general", status: "idle" });
    await db.insert(agentApiKeys).values({ orgId, agentId, name: "Agent state test", keyHash: createHash("sha256").update(agentToken).digest("hex") });
    await db.insert(chatConversations).values([
      { id: chatId, orgId, title: "聊天 🧭 e\u0301", createdByUserId: userId, lastMessageAt: early, ...fixed },
      { id: hiddenChatId, orgId, title: "Private side chat", createdByUserId: otherUserId, messengerVisible: false, ...fixed },
      { id: foreignChatId, orgId: foreignOrgId, title: "Foreign chat", ...fixed },
    ]);
    await db.insert(issues).values([
      { id: issueId, orgId, title: "Assigned", assigneeUserId: userId, ...fixed },
      { id: privateIssueId, orgId, title: "Someone else's issue", createdByUserId: otherUserId, ...fixed },
      { id: untrackedAutomationIssueId, orgId, title: "Untracked automation", originKind: "automation_execution", ...fixed },
      { id: followedIssueId, orgId, title: "Followed automation", originKind: "automation_execution", ...fixed },
      { id: notificationIssueId, orgId, title: "Notified automation", originKind: "automation_execution", ...fixed },
      { id: foreignIssueId, orgId: foreignOrgId, title: "Foreign", assigneeUserId: userId, ...fixed },
    ]);
    await db.insert(issueFollows).values({ orgId, issueId: followedIssueId, userId, ...fixed });
    await db.execute(sql`INSERT INTO activity_log (id,org_id,actor_type,actor_id,action,entity_type,entity_id,details,created_at) VALUES (${randomUUID()}::uuid,${orgId}::uuid,'system','test','automation.issue_created_notification','issue',${notificationIssueId},${JSON.stringify({ userId })}::jsonb,${early.toISOString()}::timestamptz)`);
    await db.insert(messengerCustomGroups).values([
      { id: groupId, orgId, userId, name: "项目组 🧭", icon: "folder", sortOrder: 4, pinnedAt: early, ...fixed },
      { id: singletonGroupId, orgId, userId, name: "Single", sortOrder: 8, ...fixed },
      { id: foreignGroupId, orgId: foreignOrgId, userId, name: "Foreign", sortOrder: 0, ...fixed },
      { id: otherGroupId, orgId, userId: otherUserId, name: "Other", sortOrder: 0, ...fixed },
    ]);
    const singletonDocumentId = randomUUID();
    const targets: MessengerSavedViewTarget[] = [
      baseTarget,
      { kind: "library_file", filePath: "资料/隐藏.md", viewInstanceId: "hidden-library" },
      { kind: "local_app", desktopInstallationId: "desktop-雪", appPublicId: "终端", localBindingId: "binding-☃", viewInstanceId: "local-app" },
      { kind: "library_directory", directoryPath: "", viewInstanceId: "root-library" },
      { kind: "browser", tabId: "foreign", url: "https://example.test/foreign", viewInstanceId: "foreign" },
      { kind: "browser", tabId: "other", url: "https://example.test/other", viewInstanceId: "other" },
      { kind: "library_document", documentId: singletonDocumentId, viewInstanceId: "singleton-document" },
    ];
    const canonicalKeys = [
      "browser:浏览器-☃", "library-file:资料/隐藏.md", 'local-app:["desktop-雪","终端","binding-☃"]',
      "library-directory:", "browser:foreign", "browser:other", `library-document:${singletonDocumentId}`,
    ];
    await db.insert(messengerSavedViews).values(targets.map((target, index) => ({
      id: viewIds[index], orgId: index === 4 ? foreignOrgId : orgId, userId: index === 5 ? otherUserId : userId,
      targetKind: target.kind, targetPayload: target, resourceKey: `view-instance:${target.viewInstanceId}`, instanceId: target.viewInstanceId,
      canonicalResourceKey: canonicalKeys[index], title: `视图 ${index} 🧭 e\u0301`, subtitle: index === 0 ? "" : null, favicon: index === 0 ? "data:image/svg+xml,<svg>☃</svg>" : null,
      sortOrder: [3, 7, 11, 19, 0, 0, 23][index], hiddenAt: index === 1 ? early : null, primaryRailPinnedAt: index === 2 ? early : null, ...fixed,
    })));
    // Read compatibility must preserve historical payloads even though new
    // writes now have a strict target schema. Keep raw PG numeric values too.
    await db.execute(sql`UPDATE messenger_saved_views SET target_payload = target_payload || ${'{"legacy":{"null":null,"array":[true,false,"雪",{"id":"keep-this-id","updatedAt":"2024-01-01T00:00:00.000Z"}],"big":9007199254740993,"overflow":1e400,"negativeZero":-0.0,"tiny":1e-400}}'}::jsonb WHERE id=${viewIds[0]}::uuid`);
    const deepPayload = `${"[".repeat(192)}{"snow":"雪","empty":{},"array":[],"null":null}${"]".repeat(192)}`;
    await db.execute(sql`UPDATE messenger_saved_views SET target_payload=${deepPayload}::jsonb WHERE id=${viewIds[3]}::uuid`);
    await db.execute(sql`UPDATE messenger_saved_views SET target_payload='null'::jsonb WHERE id=${viewIds[6]}::uuid`);
    await db.insert(messengerCustomGroupEntries).values([
      { id: randomUUID(), orgId, userId, groupId, threadKey: `saved-view:${viewIds[0]}`, sortOrder: 2, ...fixed },
      { id: randomUUID(), orgId, userId, groupId, threadKey: `saved-view:${viewIds[1]}`, sortOrder: 9, ...fixed },
      { id: randomUUID(), orgId, userId, groupId, threadKey: `chat:${chatId}`, sortOrder: 14, ...fixed },
      { id: randomUUID(), orgId, userId, groupId: singletonGroupId, threadKey: `saved-view:${viewIds[6]}`, sortOrder: 3, ...fixed },
    ]);
    await db.insert(messengerThreadUserStates).values({ id: randomUUID(), orgId, userId, threadKey: "issues", lastReadAt: early, pinnedAt: early, ...fixed });
    await db.insert(chatConversationUserStates).values({ id: randomUUID(), orgId, userId, conversationId: chatId, lastReadAt: early, pinnedAt: early, ...fixed });
    baseline = await snapshot();
    for (const table of tables) {
      // Database-native copies preserve JSONB null versus SQL NULL, deep JSON,
      // numeric tokens and sub-millisecond timestamps without a JSON roundtrip.
      await db.execute(sql`CREATE TABLE ${sql.identifier(`_messenger_test_baseline_${table}`)} AS TABLE ${sql.identifier(table)}`);
    }
    baselineIds = new Set(Object.values(baseline).flatMap((rows) => rows.map((row) => String(row.id))));
    bridge = createRustFoundationBridge({ databaseUrl: connectionString, binaryPath: nativeBinary, mode: "off", organizationBrandingMode: "off", projectGoalSetMode: "off", requestTimeoutMs: 10_000 });
    await bridge.start();
    server = await startApp(bridge);
  }, 120_000);

  beforeEach(async () => { await reset(); });
  afterAll(async () => {
    try { await closeServer(server); await bridge?.close(); await db?.$client.end({ timeout: 5 }); await database?.stop(); }
    finally {
      if (home) fs.rmSync(home, { recursive: true, force: true });
      if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
      if (originalHome === undefined) delete process.env.RUDDER_HOME; else process.env.RUDDER_HOME = originalHome;
      if (originalInstance === undefined) delete process.env.RUDDER_INSTANCE_ID; else process.env.RUDDER_INSTANCE_ID = originalInstance;
    }
  }, 30_000);

  async function storedView(id: string) {
    const [row] = await db.select().from(messengerSavedViews).where(eq(messengerSavedViews.id, id));
    expect(row, `persisted saved view ${id}`).toBeDefined();
    return wire(row);
  }
  function expectActivity(state: Snapshot, action: string, id: string, details: JsonRow) {
    expect(state.activity_log.filter((row) => row.action === action)).toEqual([expect.objectContaining({
      org_id: orgId, actor_type: "user", actor_id: userId, entity_type: "messenger_saved_view",
      entity_id: id, details, agent_id: null, run_id: null,
    })]);
  }

  function expectOtherRowsUnchanged(state: Snapshot, affected: Partial<Record<typeof tables[number], (row: JsonRow) => boolean>>) {
    for (const table of tables) {
      const keep = (row: JsonRow) => !affected[table]?.(row);
      expect(state[table].filter(keep), table).toEqual(baseline[table].filter(keep));
    }
  }

  it("returns exact stored metadata, nested JSON, nulls, Unicode, filters and pagination without mutation", async () => {
    const pages = [
      { query: "", indexes: [0, 2, 3, 6], limit: 50, offset: 0, total: 4, nextOffset: null },
      { query: "visibility=all&limit=2&offset=1", indexes: [1, 2], limit: 2, offset: 1, total: 5, nextOffset: 3 },
      { query: "visibility=hidden", indexes: [1], limit: 50, offset: 0, total: 1, nextOffset: null },
      { query: "primaryRailPinned=true", indexes: [2], limit: 50, offset: 0, total: 1, nextOffset: null },
      { query: "limit=1&offset=50", indexes: [], limit: 1, offset: 50, total: 4, nextOffset: null },
    ];
    for (const { query, indexes, limit, offset, total, nextOffset } of pages) {
      const items = await Promise.all(indexes.map((i) => storedView(viewIds[i])));
      expect(await http("get", `/saved-views?${query}`)).toEqual({
        status: 200, body: { items, pageInfo: { limit, offset, total, hasMore: nextOffset !== null, nextOffset } },
      });
    }
    for (const i of [0, 1, 2, 3, 6]) {
      expect(await http("get", `/saved-views/${viewIds[i]}`)).toEqual({ status: 200, body: await storedView(viewIds[i]) });
    }
    expect(await snapshot()).toEqual(baseline);
  });

  it("keeps all seven target kinds with durable released fingerprints and matching audit events", async () => {
    const targets: MessengerSavedViewTarget[] = [
      keepInput().target,
      { kind: "automation", automationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", viewInstanceId: "new-automation" },
      { kind: "library_document", documentId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", viewInstanceId: "new-document" },
      { kind: "library_entry", entryId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", path: "资料/entry", viewInstanceId: "new-entry" },
      { kind: "library_file", filePath: "资料/e\u0301.md", viewInstanceId: "new-file" },
      { kind: "library_directory", directoryPath: "", viewInstanceId: "new-directory" },
      { kind: "local_app", desktopInstallationId: "机\"器", appPublicId: "app\\☃", localBindingId: "绑定", viewInstanceId: "new-app" },
    ];
    const canonicalKeys = [
      "browser:new-tab-雪", "automation:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "library-document:cccccccc-cccc-4ccc-8ccc-cccccccccccc", "library-entry:dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      "library-file:资料/e\u0301.md", "library-directory:", 'local-app:["机\\"器","app\\\\☃","绑定"]',
    ];
    // Values produced by the shipped 0.7.24 serializer, including the v2 pinned Local App.
    const fingerprints = [
      "531f55329fb755f7bb207970373c4eb5bb8d1a6fd8c88003adaa2438e52164af",
      "ff0c15a2b4cad29ac44728cdf8ee87f66cd281c241d71ad3a2b2c9ca6feb638a",
      "01f113adc7c19f8b3ffddd4ca2608148975012165d55b83ecf962f3f07f6339f",
      "6c77660766ebf9c82d87644a25fdf2c1a795da0c2e7dada55a2b6d6f1410e9f6",
      "fa174077dc5508a79ed5a66abd6823754b9dd5e26bc7f2f84c77bd2cb1106e97",
      "22cfc8dcba6e2827815daf552b7149aefdf836c70cf3cd17d54d0a256ba36a9f",
      "99576f051d0aefb0387bb66bee5ad7180a1f0ce1f16932cdf374a49137ab06e2",
    ];
    for (const [i, target] of targets.entries()) {
      await reset();
      const pinned = target.kind === "local_app";
      const input = keepInput({ target, placement: { kind: "loose" }, ...(pinned ? { primaryRailPinned: true } : {}) });
      const startedAt = Date.now();
      const { result, state, events } = await capture(() => http("post", "/saved-views/keep", input), true);
      const finishedAt = Date.now();
      const { savedView } = (result as Result).body as { savedView: { id: string } };
      const row = await storedView(savedView.id);
      expect(result).toEqual({ status: 201, body: { savedView: row, group: null } });
      expect(row).toMatchObject({ orgId, userId, instanceId: target.viewInstanceId, targetKind: target.kind,
        targetPayload: target, title: input.title, subtitle: null, favicon: input.favicon,
        resourceKey: `view-instance:${target.viewInstanceId}`, clientMutationId: input.clientMutationId,
        canonicalResourceKey: canonicalKeys[i], hiddenAt: null, sortOrder: 24, primaryRailPinnedAt: pinned ? row.updatedAt : null });
      expect(row.id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(baselineIds.has(row.id)).toBe(false);
      for (const timestamp of [row.createdAt, row.updatedAt]) {
        const milliseconds = Date.parse(String(timestamp));
        expect(milliseconds).toBeGreaterThanOrEqual(startedAt);
        expect(milliseconds).toBeLessThanOrEqual(finishedAt);
      }
      expectOtherRowsUnchanged(state, {
        messenger_saved_views: (r) => r.id === row.id,
        messenger_saved_view_mutations: (r) => r.saved_view_id === row.id,
        activity_log: (r) => r.entity_id === row.id,
      });
      expect(state.messenger_saved_view_mutations).toEqual([expect.objectContaining({ org_id: orgId, user_id: userId,
        saved_view_id: row.id, group_id: null, client_mutation_id: input.clientMutationId, request_fingerprint: fingerprints[i] })]);
      expectActivity(state, "messenger.saved_view_created", row.id, { targetKind: target.kind, resourceKey: row.resourceKey,
        source: "keep", ...(pinned ? { primaryRailPinned: true } : {}) });
      expect(events).toHaveLength(1);
    }
  }, 30_000);

  it("preserves distinct opaque Local App identity tuples containing delimiters", async () => {
    for (const [desktop, app] of [["desktop:a", "app"], ["desktop", "a:app"]]) {
      const target = { kind: "local_app" as const, desktopInstallationId: desktop, appPublicId: app, localBindingId: "binding", viewInstanceId: randomUUID() };
      const result = await http("post", "/saved-views/keep", keepInput({ target, placement: { kind: "loose" }, clientMutationId: randomUUID() }));
      expect(result.status).toBe(201);
      const row = await storedView((result.body as { savedView: { id: string } }).savedView.id);
      expect(row.canonicalResourceKey).toBe(`local-app:${JSON.stringify([desktop, app, "binding"])}`);
    }
  });

  it.each(["group", "chat", "issue"] as const)("keeps with %s placement and replays once without duplicate audit", async (placement) => {
    const input = keepInput({ placement: placement === "group" ? { kind: "group", groupId } : {
      kind: "anchor", anchor: placement === "chat" ? { kind: "chat", conversationId: chatId } : { kind: "issue", issueId },
    } });
    const { result, state } = await capture(() => http("post", "/saved-views/keep", input), true);
    const { savedView, group } = (result as Result).body as { savedView: { id: string }, group: { id: string, name: string } };
    expect(result).toEqual({ status: 201, body: { savedView: await storedView(savedView.id), group } });
    if (placement === "issue") {
      expect(group.id).not.toBe(groupId);
      expect(state.messenger_custom_group_entries).toContainEqual(expect.objectContaining({ group_id: group.id, thread_key: `issue:${issueId}` }));
    } else expect(group.id).toBe(groupId);
    expect(state.messenger_custom_groups).toContainEqual(expect.objectContaining({ id: group.id, name: group.name, user_id: userId, org_id: orgId }));
    expect(state.messenger_custom_group_entries).toContainEqual(expect.objectContaining({ group_id: group.id, thread_key: `saved-view:${savedView.id}` }));
    expectActivity(state, "messenger.saved_view_group_assigned", savedView.id, {
      targetKind: input.target.kind, resourceKey: `view-instance:${input.target.viewInstanceId}`, groupId: group.id, source: "keep",
    });
    expect(await http("post", "/saved-views/keep", input)).toEqual(result);
    expect(await http("post", "/saved-views/keep", { ...input, title: "Changed mutation" })).toEqual({
      status: 409, body: { error: "This Saved View mutation id was already used with different input" },
    });
    expect(await snapshot()).toEqual(state);
    expect(await db.execute(sql`SELECT id FROM organization_mutation_outbox WHERE state <> 'published'`)).toHaveLength(0);
  });

  it.each([
    { censorUsernameInLogs: true, locale: "zh-CN" },
    { censorUsernameInLogs: true, unknownLegacyOption: true },
    { censorUsernameInLogs: true, gitIdentity: { name: "ignored legacy value" } },
  ])("preserves activity censorship and malformed-settings fallback: %j", async (general) => {
    const previous = await db.execute(sql`SELECT general::text AS general FROM instance_settings WHERE singleton_key='default'`);
    await db.execute(sql`INSERT INTO instance_settings(singleton_key,general) VALUES('default',${JSON.stringify(general)}::jsonb) ON CONFLICT(singleton_key) DO UPDATE SET general=EXCLUDED.general`);
    try {
      const username = os.userInfo().username;
      const input = keepInput({ target: { ...baseTarget, viewInstanceId: `${username} /home/${username} /Users/${username} é 雪` }, placement: { kind: "loose" } });
      const { result, state, events } = await capture(() => http("post", "/saved-views/keep", input), true);
      const { savedView } = (result as Result).body as { savedView: { id: string } };
      const row = await storedView(savedView.id);
      expect(result).toEqual({ status: 201, body: { savedView: row, group: null } });
      expect(row.resourceKey).toBe(`view-instance:${input.target.viewInstanceId}`);
      const chars = [...username];
      const visible = "unknownLegacyOption" in general ? username : chars[0] + "*".repeat(Math.max(1, chars.length - 1));
      expectActivity(state, "messenger.saved_view_created", row.id, {
        resourceKey: `view-instance:${visible} /home/${visible} /Users/${visible} é 雪`, targetKind: "browser", source: "keep",
      });
      expect(events).toHaveLength(1);
    } finally {
      if (previous.length) await db.execute(sql`UPDATE instance_settings SET general=${previous[0].general as string}::jsonb WHERE singleton_key='default'`);
      else await db.execute(sql`DELETE FROM instance_settings WHERE singleton_key='default'`);
    }
  });

  it("retains consumed mutation identity after deleting its result", async () => {
    const input = keepInput();
    const kept = await http("post", "/saved-views/keep", input);
    expect(kept.status).toBe(201);
    const id = (kept.body as { savedView: { id: string } }).savedView.id;
    expect((await http("delete", `/saved-views/${id}`)).status).toBe(200);
    const afterDelete = await snapshot();
    expect((await http("post", "/saved-views/keep", input)).status).toBe(409);
    expect((await http("post", "/saved-views/keep", { ...input, title: "New intent" })).status).toBe(409);
    expect(await snapshot()).toEqual(afterDelete);
    expect(afterDelete.messenger_saved_view_mutations).toHaveLength(1);
  });

  it.each([
    { index: 0, patch: { title: "更新 🧭", subtitle: null, favicon: null }, fields: { title: "更新 🧭", subtitle: null, favicon: null } },
    { index: 1, patch: { hidden: false }, fields: { hiddenAt: null } },
    { index: 2, patch: { primaryRailPinned: false }, fields: { primaryRailPinnedAt: null } },
    { index: 2, patch: { primaryRailPinned: true }, fields: {} },
    { index: 0, patch: { target: { ...baseTarget, url: "https://example.test/new#雪" } }, fields: { targetPayload: { ...baseTarget, url: "https://example.test/new#雪" } } },
  ])("persists $patch with the matching audit event for view $index", async ({ index, patch, fields }) => {
    const id = viewIds[index];
    const before = await storedView(id);
    const { result, state, events } = await capture(() => http("patch", `/saved-views/${id}`, patch), true);
    const row = await storedView(id);
    expect(result).toEqual({ status: 200, body: row });
    expectOtherRowsUnchanged(state, {
      messenger_saved_views: (r) => r.id === id,
      activity_log: (r) => r.entity_id === id,
    });
    expect(row.updatedAt).not.toEqual(before.updatedAt);
    expect(row).toEqual({ ...before, ...fields, updatedAt: row.updatedAt, ...(patch.primaryRailPinned ? { primaryRailPinnedAt: row.updatedAt } : {}) });
    expectActivity(state, index === 1 ? "messenger.saved_view_restored" : "messenger.saved_view_updated", id, {
      targetKind: row.targetKind, resourceKey: row.resourceKey, ...("primaryRailPinned" in patch ? { primaryRailPinned: patch.primaryRailPinned } : {}),
    });
    expect(events).toHaveLength(1);
  });

  it.each([
    { patch: { target: { ...baseTarget, tabId: "changed-identity" } }, error: "Saved View target identity cannot be changed" },
    { patch: { primaryRailPinned: true }, error: "Only Local App Saved Views can be pinned to the Primary Rail" },
  ])("rejects invalid edits atomically: $error", async ({ patch, error }) => {
    const { result, state, events } = await capture(() => http("patch", `/saved-views/${viewIds[0]}`, patch), true);
    expect(result).toEqual({ status: 400, body: { error } });
    expect(state).toEqual(baseline);
    expect(events).toEqual([]);
  });

  it("reorders only visible slots, keeps hidden positions and appends omitted views", async () => {
    const ids = [viewIds[3], viewIds[0]];
    const { result, state, events } = await capture(() => http("patch", "/saved-views/reorder", { ids }), true);
    const ordered = [...ids, viewIds[2], viewIds[6]];
    const items = await Promise.all(ordered.map(storedView));
    expect(result).toEqual({ status: 200, body: { items, pageInfo: { limit: 50, offset: 0, total: 4, hasMore: false, nextOffset: null } } });
    expect(items.map((item) => item.sortOrder)).toEqual([3, 11, 19, 23]);
    expectOtherRowsUnchanged(state, {
      messenger_saved_views: (r) => ordered.includes(String(r.id)),
      activity_log: (r) => r.entity_id === ordered[0],
    });
    expect((await storedView(viewIds[1])).sortOrder).toBe(7);
    expectActivity(state, "messenger.saved_views_reordered", ordered[0], { targetKind: items[0].targetKind, resourceKey: items[0].resourceKey, ids: ordered });
    expect(events).toHaveLength(1);
    expect((await http("patch", "/saved-views/reorder", { ids: [viewIds[1]] })).status).toBe(404);
    expect(await snapshot()).toEqual(state);
  });

  it.each([0, 6])("deletes saved view %s, removes membership and cleans an empty group", async (index) => {
    const id = viewIds[index];
    const before = await storedView(id);
    const { result, state, events } = await capture(() => http("delete", `/saved-views/${id}`), true);
    expect(result).toEqual({ status: 200, body: before });
    expectOtherRowsUnchanged(state, {
      messenger_saved_views: (r) => r.id === id,
      messenger_custom_group_entries: (r) => r.thread_key === `saved-view:${id}`,
      messenger_custom_groups: (r) => index === 6 && r.id === singletonGroupId,
      activity_log: (r) => r.entity_id === id,
    });
    expect(state.messenger_saved_views.some((row) => row.id === id)).toBe(false);
    expect(state.messenger_custom_group_entries.some((row) => row.thread_key === `saved-view:${id}`)).toBe(false);
    expect(state.messenger_custom_groups.some((row) => row.id === groupId)).toBe(true);
    expect(state.messenger_custom_groups.some((row) => row.id === singletonGroupId)).toBe(index !== 6);
    expectActivity(state, "messenger.saved_view_deleted", id, { targetKind: before.targetKind, resourceKey: before.resourceKey });
    expect(events).toHaveLength(1);
    expect((await http("delete", `/saved-views/${id}`)).status).toBe(404);
    expect(await snapshot()).toEqual(state);
  });

  it("creates and updates custom group metadata, pinning, collapse and sort order", async () => {
    await differential(() => legacy(() => messengerService(db).createCustomGroup(orgId, userId, "新组 🧭", "folder"), 201), () => http("post", "/groups", { name: "新组 🧭", icon: "folder" }), (expected) => [{ action: "messenger.custom_group_created", entityType: "messenger_custom_group", entityId: ((expected.result as Result).body as { id: string }).id, details: {} }]);
    await reset();
    const patch = { name: "改名 e\u0301", icon: null, pinned: false, collapsed: true, sortOrder: 37 };
    await differential(() => legacy(() => messengerService(db).updateCustomGroup(orgId, userId, groupId, patch)), () => http("patch", `/groups/${groupId}`, patch), [{ action: "messenger.custom_group_updated", entityType: "messenger_custom_group", entityId: groupId, details: {} }]);
  });

  it.each(["delete", "separate"] as const)("%s group preserves saved views and exact per-view/group activity", async (operation) => {
    await differential(() => legacy(() => operation === "delete" ? messengerService(db).deleteCustomGroup(orgId, userId, groupId) : messengerService(db).separateCustomGroup(orgId, userId, groupId)), () => http(operation === "delete" ? "delete" : "post", `/groups/${groupId}${operation === "separate" ? "/separate" : ""}`), [{ action: "messenger.custom_group_removed", entityType: "messenger_custom_group", entityId: groupId, details: { source: `group_${operation}` }, createActivity: false }]);
    const state = await snapshot();
    expect(state.messenger_saved_views).toEqual(baseline.messenger_saved_views);
    const activity = state.activity_log.filter((row) => row.action === "messenger.custom_group_removed");
    expect(activity).toHaveLength(1);
    expect(activity[0].details).toEqual({ source: `group_${operation}` });
    expect(activity[0].idempotency_key).toBe(`messenger-custom-group-removed:${userId}:${groupId}`);
  });

  it.each([0, 6, "chat", "absent"] as const)("removes entry %s with legacy itemKey and empty-group semantics", async (entry) => {
    const key = entry === "chat" ? `chat:${chatId}` : entry === "absent" ? "issues" : `saved-view:${viewIds[entry]}`;
    await differential(() => legacy(() => messengerService(db).removeThreadFromCustomGroups(orgId, userId, key)), () => http("delete", `/groups/entries/${encodeURIComponent(key)}`), typeof entry === "string" ? [{ action: "messenger.group_entry_removed", entityType: "messenger_thread", entityId: key, details: {} }] : []);
  });

  it.each([
    ["issues", "issues", early], ["approvals", "approvals", new Date(0)],
    ["budget-alerts", "budget-alerts", new Date(0)],
    ["chat", `chat:${chatId}`, early], ["hidden chat", `chat:${hiddenChatId}`, later],
    ["assigned issue", `issue:${issueId}`, new Date(0)],
    ["followed automation", `issue:${followedIssueId}`, new Date(0)],
    ["notified automation", `issue:${notificationIssueId}`, new Date(0)],
  ] as const)("pins and unpins %s while preserving the owner's read position", async (_, key, readAt) => {
    const chat = key.startsWith("chat:");
    const table = chat ? "chat_conversation_user_states" : "messenger_thread_user_states";
    const matches = (row: JsonRow) => row.org_id === orgId && row.user_id === userId
      && (chat ? row.conversation_id === key.slice("chat:".length) : row.thread_key === key);
    let previous = baseline[table].find(matches);
    const { events, state } = await capture(async () => {
      for (const pinned of [true, false]) {
        expect(await http("post", `/threads/${encodeURIComponent(key)}/user-state`, { pinned }))
          .toEqual({ status: 200, body: { threadKey: key, pinned } });
        const rows = (await snapshot())[table].filter(matches);
        expect(rows).toHaveLength(1);
        const [row] = rows;
        expect(new Date(String(row.last_read_at))).toEqual(readAt);
        expect(row.pinned_at).toEqual(pinned ? row.updated_at : null);
        const updatedAt = Date.parse(String(row.updated_at));
        expect(Math.abs(Date.now() - updatedAt)).toBeLessThan(120_000);
        if (previous) {
          expect(row.id).toBe(previous.id);
          expect(row.created_at).toBe(previous.created_at);
          expect(updatedAt).toBeGreaterThanOrEqual(Date.parse(String(previous.updated_at)));
          expect(row.updated_at).not.toBe(previous.updated_at);
        } else {
          expect(row.id).toEqual(expect.any(String));
          expect(Math.abs(Date.now() - Date.parse(String(row.created_at)))).toBeLessThan(120_000);
        }
        previous = row;
      }
    }, true);
    expect(state).toEqual({
      ...baseline,
      [table]: state[table],
      activity_log: state.activity_log,
    });
    expect(state[table].filter((row) => !matches(row))).toEqual(baseline[table].filter((row) => !matches(row)));
    expect(state.activity_log).toEqual(expect.arrayContaining(baseline.activity_log));
    expect(state.activity_log).toHaveLength(baseline.activity_log.length + 2);
    const event = {
      orgId, type: "activity.logged", payload: {
        actorType: "user", actorId: userId, action: "messenger.thread_user_state_updated",
        entityType: "messenger_thread", entityId: key, agentId: null, runId: null, details: {},
      },
    };
    expect(events).toEqual([event, event]);
  });

  it.each([
    ["private issue", `issue:${privateIssueId}`],
    ["untracked automation", `issue:${untrackedAutomationIssueId}`],
    ["foreign issue", `issue:${foreignIssueId}`],
    ["foreign chat", `chat:${foreignChatId}`],
  ])("rejects pin and unpin for a %s without creating state or events", async (_, key) => {
    for (const pinned of [true, false]) {
      expect(await http("post", `/threads/${encodeURIComponent(key)}/user-state`, { pinned }))
        .toEqual({ status: 404, body: { error: "Messenger thread not found" } });
      expect(await snapshot()).toEqual(baseline);
      const outbox = await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`);
      expect(outbox[0].count).toBe(0);
    }
  });

  it("rejects cross-organization, other-owner, agent and anonymous access without effects", async () => {
    const calls: [Method, string, unknown?][] = [
      ["get", "/saved-views"], ["get", `/saved-views/${viewIds[0]}`], ["post", "/saved-views/keep", keepInput()],
      ["patch", `/saved-views/${viewIds[0]}`, { title: "attack" }], ["delete", `/saved-views/${viewIds[0]}`], ["patch", "/saved-views/reorder", { ids: [viewIds[0]] }],
      ["post", "/groups", { name: "attack" }], ["patch", `/groups/${groupId}`, { name: "attack" }], ["delete", `/groups/${groupId}`], ["post", `/groups/${groupId}/separate`],
      ["delete", `/groups/entries/${encodeURIComponent(`saved-view:${viewIds[0]}`)}`], ["post", "/threads/issues/user-state", { pinned: true }],
    ];
    for (const [method, suffix, body] of calls) {
      expect((await http(method, suffix, body, agentToken)).status).toBe(403);
      expect((await http(method, suffix, body, "")).status).toBe(401);
      expect((await http(method, `/api/orgs/${foreignOrgId}/messenger${suffix}`, body)).status).toBe(403);
    }
    for (const [method, suffix, body] of calls.filter(([, suffix]) => suffix.includes(viewIds[0]) || suffix.includes(groupId) || suffix === "/saved-views/reorder")) expect((await http(method, suffix, body, otherToken)).status).toBe(404);
    expect((await http("post", "/saved-views/keep", keepInput({ placement: { kind: "group", groupId: otherGroupId } }))).status).toBe(404);
    expect((await http("post", "/saved-views/keep", keepInput({ placement: { kind: "group", groupId: foreignGroupId } }))).status).toBe(404);
    expect((await http("post", "/saved-views/keep", keepInput({ placement: { kind: "anchor", anchor: { kind: "chat", conversationId: hiddenChatId } } }))).status).toBe(404);
    expect(await snapshot()).toEqual(baseline);
  }, 30_000);

  it("isolates identical mutation and view-instance identities across organizations and users", async () => {
    await db.insert(organizationMemberships).values({ orgId: foreignOrgId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    try {
      const input = keepInput({ placement: { kind: "loose" } });
      const first = await http("post", "/saved-views/keep", input);
      const second = await http("post", `/api/orgs/${foreignOrgId}/messenger/saved-views/keep`, input);
      const other = await http("post", "/saved-views/keep", input, otherToken);
      expect([first.status, second.status, other.status]).toEqual([201, 201, 201]);
      const ids = [first, second, other].map((result) => (result.body as { savedView: { id: string } }).savedView.id);
      expect(new Set(ids).size).toBe(3);
      expect((await http("get", `/saved-views/${ids[1]}`)).status).toBe(404);
      expect((await http("get", `/saved-views/${ids[2]}`)).status).toBe(404);
      expect((await http("get", `/api/orgs/${foreignOrgId}/messenger/saved-views/${ids[0]}`)).status).toBe(404);
      const receipts = await db.execute(sql`SELECT org_id::text,user_id FROM messenger_saved_view_mutations WHERE client_mutation_id=${input.clientMutationId}::uuid`);
      expect(receipts).toHaveLength(3);
    } finally {
      await db.execute(sql`DELETE FROM organization_memberships WHERE org_id=${foreignOrgId}::uuid AND principal_type='user' AND principal_id=${userId}`);
    }
  });

  it("validates IDs, strict fields, targets, pagination and duplicate reorder input before writes", async () => {
    for (const [method, suffix, body] of [
      ["get", "/saved-views/not-a-uuid"], ["get", "/saved-views?visibility=private"], ["get", "/saved-views?limit=101"], ["get", "/saved-views?offset=-1"], ["get", "/saved-views?unexpected=true"],
      ["patch", "/saved-views/reorder", { ids: [viewIds[0], viewIds[0]] }], ["patch", `/saved-views/${viewIds[0]}`, { hidden: true }],
      ["post", "/saved-views/keep", { ...keepInput(), userId: otherUserId }], ["post", "/saved-views/keep", keepInput({ target: { ...baseTarget, url: "file:///tmp/secret" } })],
      ["post", "/saved-views/keep", keepInput({ target: { kind: "library_file", filePath: "../escape", viewInstanceId: "escape" } })],
    ] as [Method, string, unknown?][]) expect((await http(method, suffix, body)).status).toBe(400);
    expect((await http("post", "/threads/unknown/user-state", { pinned: true })).status).toBe(404);
    expect((await http("post", "/threads/issues/user-state", {})).body).toEqual({ threadKey: "issues" });
    expect(await snapshot()).toEqual(baseline);
  });

  it("enforces the 100-pin limit atomically under concurrent keep requests", async () => {
    await db.execute(sql`INSERT INTO messenger_saved_views(org_id,user_id,target_kind,target_payload,resource_key,instance_id,canonical_resource_key,title,sort_order,primary_rail_pinned_at)
      SELECT ${orgId}::uuid,${userId},'local_app',jsonb_build_object('kind','local_app','desktopInstallationId','test','appPublicId','app','localBindingId',i::text,'viewInstanceId','pin-'||i), 'view-instance:pin-'||i,'pin-'||i,'pin-resource-'||i,'Pinned',100+i,now() FROM generate_series(1,98) i`);
    const inputs = ["a", "b"].map((suffix) => keepInput({ clientMutationId: randomUUID(), title: `Pin ${suffix}`, target: { kind: "local_app", desktopInstallationId: "test", appPublicId: "app", localBindingId: suffix, viewInstanceId: `last-pin-${suffix}` }, placement: { kind: "loose" }, primaryRailPinned: true }));
    const result = await Promise.all(inputs.map((input) => http("post", "/saved-views/keep", input)));
    expect(result.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(result.find((r) => r.status === 400)?.body).toEqual({ error: "Primary Rail supports up to 100 pinned Local Apps" });
    const rows = await db.execute(sql`SELECT count(*)::int AS count FROM messenger_saved_views WHERE org_id=${orgId}::uuid AND user_id=${userId} AND primary_rail_pinned_at IS NOT NULL`);
    expect(rows[0].count).toBe(100);
    expect((await snapshot()).messenger_saved_view_mutations).toHaveLength(1);
  });

  it("serializes concurrent keep requests and owner reorder against the PostgreSQL advisory lock", async () => {
    let release!: () => void;
    let acquired!: () => void;
    const locked = new Promise<void>((resolve) => { acquired = resolve; });
    const unblock = new Promise<void>((resolve) => { release = resolve; });
    const held = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`messenger-saved-views:${orgId}:${userId}`}))`);
      acquired();
      await unblock;
    });
    await locked;
    let finished = 0;
    let releasedAt = 0;
    const input = keepInput();
    const pending = [
      ...Array.from({ length: 6 }, () => http("post", "/saved-views/keep", input).then((value) => { finished += 1; return value; })),
      http("patch", "/saved-views/reorder", { ids: [viewIds[3], viewIds[0]] }).then((value) => { finished += 1; return value; }),
    ];
    try {
      // Observe the actual competing database sessions, rather than treating
      // a fast Promise resolution or a sleep alone as evidence of locking.
      const deadline = Date.now() + 5_000;
      let blocked = 0;
      do {
        const sessions = await db.execute(sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`);
        blocked = Number(sessions[0].count);
        if (blocked >= 2) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      expect(blocked).toBeGreaterThanOrEqual(2);
      expect(finished).toBe(0);
    } finally { releasedAt = Date.now(); release(); await held; }
    const result = await Promise.all(pending);
    expect(result.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 201, 200]);
    const ids = result.slice(0, 6).map((r) => (r.body as { savedView: { id: string } }).savedView.id);
    expect(new Set(ids).size).toBe(1);
    const state = await snapshot();
    expect(state.messenger_saved_view_mutations).toHaveLength(1);
    expect(state.messenger_saved_views.filter((row) => row.instance_id === input.target.viewInstanceId)).toHaveLength(1);
    const committedView = state.messenger_saved_views.find((row) => row.instance_id === input.target.viewInstanceId)!;
    expect(new Date(String(committedView.updated_at)).getTime()).toBeGreaterThanOrEqual(releasedAt);
    expect(state.activity_log.filter((row) => row.action === "messenger.saved_view_created")).toHaveLength(1);
    expect(state.messenger_saved_views.find((row) => row.id === viewIds[1])?.sort_order).toBe(7);
  }, 20_000);

  it.each([
    { first: "delete", existingState: false },
    { first: "delete", existingState: true },
    { first: "pin", existingState: false },
    { first: "pin", existingState: true },
  ] as const)("serializes real Chat delete × pin with $first first and existing state=$existingState", async ({ first, existingState }) => {
    const conversationId = randomUUID();
    const threadKey = `chat:${conversationId}`;
    const gateKey = `messenger-delete-pin-test:${randomUUID()}`;
    await db.insert(chatConversations).values({ id: conversationId, orgId, title: "Concurrent Chat", createdByUserId: userId, ...fixed });
    await db.insert(messengerCustomGroupEntries).values({ orgId, userId, groupId, threadKey, sortOrder: 99, ...fixed });
    if (existingState) await db.insert(chatConversationUserStates).values({ orgId, userId, conversationId, lastReadAt: early, ...fixed });

    // Both competitors are real writers: Node chatService.remove performs its
    // DELETE/cascade before owner-locked Messenger cleanup; the pin uses the
    // actual public HTTP -> signed Rust path. A database trigger pauses the
    // first writer at a known point, rather than relying on timing or mocks.
    await db.execute(sql.raw(`CREATE FUNCTION messenger_test_pause_chat_race() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext(TG_ARGV[0])); IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END $$`));
    if (first === "delete") {
      await db.execute(sql.raw(`CREATE TRIGGER zz_messenger_test_pause_chat_race AFTER DELETE ON chat_conversations FOR EACH ROW WHEN (OLD.id='${conversationId}'::uuid) EXECUTE FUNCTION messenger_test_pause_chat_race('${gateKey}')`));
    } else {
      await db.execute(sql.raw(`CREATE TRIGGER zz_messenger_test_pause_chat_race BEFORE INSERT ON chat_conversation_user_states FOR EACH ROW WHEN (NEW.conversation_id='${conversationId}'::uuid) EXECUTE FUNCTION messenger_test_pause_chat_race('${gateKey}')`));
    }
    let release!: () => void;
    let ready!: (pid: number) => void;
    const gateReady = new Promise<number>((resolve) => { ready = resolve; });
    const gateRelease = new Promise<void>((resolve) => { release = resolve; });
    const heldGate = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${gateKey}))`);
      const rows = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      ready(Number(rows[0].pid));
      await gateRelease;
    });
    const gatePid = await gateReady;
    const settle = <T,>(promise: Promise<T>) => promise.then((value) => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    type Blocked = { pid: number; query: string; wait_event_type: string; wait_event: string };
    async function waitBlockedBy(blockerPid: number): Promise<Blocked> {
      const deadline = Date.now() + 5_000;
      do {
        const rows = await db.execute(sql`SELECT pid,query,wait_event_type,wait_event FROM pg_stat_activity WHERE datname=current_database() AND ${blockerPid}::int=ANY(pg_blocking_pids(pid))`);
        if (rows.length > 0) return rows[0] as unknown as Blocked;
        await new Promise((resolve) => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
      throw new Error(`No database session blocked by expected writer PID ${blockerPid}`);
    }
    let deletion: Promise<{ value: { id: string } | null; error: unknown }> | undefined;
    let pin: Promise<{ value: Result | null; error: unknown }> | undefined;
    try {
      if (first === "delete") deletion = settle(chatService(db).remove(conversationId));
      else pin = settle(http("post", `/threads/${encodeURIComponent(threadKey)}/user-state`, { pinned: true }));
      const firstWriter = await waitBlockedBy(gatePid);
      expect(firstWriter.wait_event).toBe("advisory");
      if (first === "delete") {
        const cascadeLocks = await db.execute(sql`SELECT 1 FROM pg_locks WHERE pid=${firstWriter.pid} AND relation='chat_conversation_user_states'::regclass AND mode='RowExclusiveLock' AND granted`);
        expect(cascadeLocks.length).toBeGreaterThan(0);
      }
      if (first === "delete") pin = settle(http("post", `/threads/${encodeURIComponent(threadKey)}/user-state`, { pinned: true }));
      else deletion = settle(chatService(db).remove(conversationId));
      const secondWriter = await waitBlockedBy(firstWriter.pid);
      expect(secondWriter.pid).not.toBe(firstWriter.pid);
      expect(secondWriter.wait_event_type).toBe("Lock");
      expect(secondWriter.query.toLowerCase()).toContain("chat_conversations");
      expect(secondWriter.query.toLowerCase()).not.toContain("pg_advisory_xact_lock");
      release();
      await heldGate;
      const [deleted, pinned] = await Promise.all([deletion!, pin!]);
      expect(deleted.error).toBeNull();
      expect(pinned.error).toBeNull();
      expect(deleted.value?.id).toBe(conversationId);
      expect(pinned.value).toEqual(first === "delete"
        ? { status: 404, body: { error: "Messenger thread not found" } }
        : { status: 200, body: { threadKey, pinned: true } });
      const remnants = await db.execute(sql`SELECT
        (SELECT count(*)::int FROM chat_conversations WHERE id=${conversationId}::uuid) AS chats,
        (SELECT count(*)::int FROM chat_conversation_user_states WHERE conversation_id=${conversationId}::uuid) AS states,
        (SELECT count(*)::int FROM messenger_custom_group_entries WHERE thread_key=${threadKey}) AS memberships`);
      expect(remnants[0]).toEqual({ chats: 0, states: 0, memberships: 0 });
    } finally {
      release();
      await heldGate;
      await Promise.allSettled([deletion, pin].filter(Boolean));
      const table = first === "delete" ? "chat_conversations" : "chat_conversation_user_states";
      await db.execute(sql.raw(`DROP TRIGGER zz_messenger_test_pause_chat_race ON ${table}`));
      await db.execute(sql`DROP FUNCTION messenger_test_pause_chat_race()`);
      // Clean up a rejected-candidate run too; this is the test's own new Chat.
      await chatService(db).remove(conversationId);
    }
  }, 20_000);

  it("rolls back view, anchor group, membership, audit and outbox when durable receipt insertion fails", async () => {
    const input = keepInput({ placement: { kind: "anchor", anchor: { kind: "issue", issueId } } });
    const before = await snapshot();
    await db.execute(sql`CREATE FUNCTION messenger_test_fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test receipt failure'; END $$`);
    await db.execute(sql`CREATE TRIGGER messenger_test_fail_receipt BEFORE INSERT ON messenger_saved_view_mutations FOR EACH ROW EXECUTE FUNCTION messenger_test_fail_receipt()`);
    try {
      expect((await http("post", "/saved-views/keep", input)).status).toBe(500);
      expect(await snapshot()).toEqual(before);
      const outbox = await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`);
      expect(outbox[0].count).toBe(0);
    } finally {
      await db.execute(sql`DROP TRIGGER messenger_test_fail_receipt ON messenger_saved_view_mutations`);
      await db.execute(sql`DROP FUNCTION messenger_test_fail_receipt()`);
    }
    expect((await http("post", "/saved-views/keep", input)).status).toBe(201);
  });

  it("persists activity while the publisher is stopped and drains exactly once after restart", async () => {
    const events: unknown[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(orgId, (event) => { if (event.type === "activity.logged") events.push(event.payload); });
    let publisher: ReturnType<typeof startOrganizationMutationOutboxPublisher> | undefined;
    try {
      expect((await http("post", "/saved-views/keep", keepInput())).status).toBe(201);
      expect(events).toEqual([]);
      const pending = await db.execute(sql`SELECT state, payload FROM organization_mutation_outbox ORDER BY id`);
      expect(pending).toHaveLength(2);
      expect(pending.every((row) => row.state === "pending")).toBe(true);
      publisher = startOrganizationMutationOutboxPublisher(db, { intervalMs: 60_000 });
      await publisher.drain();
      expect(events.map(stable).sort()).toEqual(pending.map((row) => stable(row.payload)).sort());
      await publisher.close();
      publisher = startOrganizationMutationOutboxPublisher(db, { intervalMs: 60_000 });
      await publisher.drain();
      expect(events).toHaveLength(2);
      const published = await db.execute(sql`SELECT state, attempts, published_at FROM organization_mutation_outbox`);
      expect(published.every((row) => row.state === "published" && row.attempts === 1 && row.published_at)).toBe(true);
    } finally { await publisher?.close(); unsubscribe(); }
  });

  it("retries a failed durable event publication with the same dedupe key", async () => {
    const deliveries: string[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(orgId, (event) => { if (event.type === "activity.logged") deliveries.push(event.dedupeKey!); });
    const fail = subscribeCompanyLiveEvents(orgId, () => { throw new Error("synthetic transport failure"); });
    let publisher: ReturnType<typeof startOrganizationMutationOutboxPublisher> | undefined;
    try {
      expect((await http("patch", `/saved-views/${viewIds[0]}`, { title: "retry event" })).status).toBe(200);
      publisher = startOrganizationMutationOutboxPublisher(db, { intervalMs: 60_000 });
      await publisher.drain();
      await publisher.close();
      const failed = await db.execute(sql`SELECT state,attempts,last_error FROM organization_mutation_outbox`);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ state: "pending", attempts: 1 });
      expect(failed[0].last_error).toContain("synthetic transport failure");
      fail();
      await db.execute(sql`UPDATE organization_mutation_outbox SET next_attempt_at=now()`);
      publisher = startOrganizationMutationOutboxPublisher(db, { intervalMs: 60_000 });
      await publisher.drain();
      const published = await db.execute(sql`SELECT state,attempts,last_error FROM organization_mutation_outbox`);
      expect(published[0]).toEqual({ state: "published", attempts: 2, last_error: null });
      expect(deliveries).toHaveLength(2);
      expect(deliveries[0]).toMatch(/^organization-mutation-outbox:[0-9a-f-]{36}$/);
      expect(deliveries[0]).toBe(deliveries[1]);
      await publisher.drain();
      expect(deliveries).toHaveLength(2);
    } finally { fail(); unsubscribe(); await publisher?.close(); }
  });

  it("rejects signed unknown operations and owner injection, and derives the owner only from the verified actor", async () => {
    const actor = { type: "board" as const, source: "session" as const, userId };
    for (const input of [
      { operation: "rawSql", sql: "SELECT 1" },
      { operation: "savedViewList", query: {}, userId: otherUserId },
      { operation: "savedViewList", query: { unknown: true } },
      { operation: "savedViewUpdate", id: viewIds[0], patch: { userId: otherUserId } },
    ]) {
      expect((await bridge!.messengerState!(actor, orgId, input as never)).status).toBe(422);
    }
    expect((await bridge!.messengerState!({ type: "agent", source: "api_key", agentId, orgId }, orgId, { operation: "savedViewList", query: {} })).status).toBe(403);
    const response = await bridge!.messengerState!({ ...actor, userId: otherUserId }, orgId, { operation: "savedViewList", query: {} });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body.toString()).items.map((item: { id: string }) => item.id)).toEqual([viewIds[5]]);
    expect(await snapshot()).toEqual(baseline);
  });

  it("routes public Issue follow mutations through Rust with organization and repeat-effect parity", async () => {
    await db.execute(sql`DELETE FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`);
    await db.execute(sql`DELETE FROM issue_follows WHERE org_id=${foreignOrgId}::uuid AND issue_id=${foreignIssueId}::uuid AND user_id=${userId}`);
    await db.execute(sql`DELETE FROM organization_mutation_outbox`);
    await db.execute(sql`DELETE FROM activity_log WHERE org_id=${orgId}::uuid AND entity_id=${followedIssueId} AND action IN ('issue.followed','issue.unfollowed')`);
    await db.execute(sql`DELETE FROM activity_log WHERE org_id=${foreignOrgId}::uuid AND entity_id=${foreignIssueId} AND action IN ('issue.followed','issue.unfollowed')`);

    const foreign = await http("post", `/api/issues/${foreignIssueId}/follow`);
    expect(foreign.status).toBe(403);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM issue_follows WHERE org_id=${foreignOrgId}::uuid AND issue_id=${foreignIssueId}::uuid AND user_id=${userId}`))[0].count).toBe(0);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM activity_log WHERE org_id=${foreignOrgId}::uuid AND entity_id=${foreignIssueId} AND action IN ('issue.followed','issue.unfollowed')`))[0].count).toBe(0);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`))[0].count).toBe(0);

    const firstFollow = await http("post", `/api/issues/${followedIssueId}/follow`);
    expect(firstFollow.status).toBe(201);
    expect(firstFollow.body).toMatchObject({ orgId, issueId: followedIssueId, userId });
    const firstRelation = await db.execute(sql`SELECT id FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`);
    expect(firstRelation).toHaveLength(1);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM activity_log WHERE org_id=${orgId}::uuid AND entity_id=${followedIssueId} AND action='issue.followed'`))[0].count).toBe(1);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`))[0].count).toBe(1);

    const repeatedFollow = await http("post", `/api/issues/${followedIssueId}/follow`);
    expect(repeatedFollow.status).toBe(201);
    expect(repeatedFollow.body).toMatchObject({ orgId, issueId: followedIssueId, userId, id: firstFollow.body.id });
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`))[0].count).toBe(1);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM activity_log WHERE org_id=${orgId}::uuid AND entity_id=${followedIssueId} AND action='issue.followed'`))[0].count).toBe(2);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`))[0].count).toBe(2);

    const unfollowed = await http("delete", `/api/issues/${followedIssueId}/follow`);
    expect(unfollowed.status).toBe(200);
    expect(unfollowed.body).toEqual({ ok: true });
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`))[0].count).toBe(0);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM activity_log WHERE org_id=${orgId}::uuid AND entity_id=${followedIssueId} AND action='issue.unfollowed'`))[0].count).toBe(1);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`))[0].count).toBe(3);

    const repeatedUnfollow = await http("delete", `/api/issues/${followedIssueId}/follow`);
    expect(repeatedUnfollow.status).toBe(200);
    expect(repeatedUnfollow.body).toEqual({ ok: true });
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`))[0].count).toBe(0);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM activity_log WHERE org_id=${orgId}::uuid AND entity_id=${followedIssueId} AND action='issue.unfollowed'`))[0].count).toBe(1);
    expect((await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`))[0].count).toBe(3);
  }, 30_000);

  it.each(["follow", "unfollow"] as const)("rolls back public Issue %s when durable event insertion fails, then retries once", async (operation) => {
    const targetIssueId = operation === "follow" ? issueId : privateIssueId;
    const action = operation === "follow" ? "issue.followed" : "issue.unfollowed";
    const method: Method = operation === "follow" ? "post" : "delete";
    await db.execute(sql`DELETE FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${targetIssueId}::uuid AND user_id=${userId}`);
    if (operation === "unfollow") await db.insert(issueFollows).values({ orgId, issueId: targetIssueId, userId, ...fixed });
    await db.execute(sql`DELETE FROM activity_log WHERE org_id=${orgId}::uuid AND entity_id=${targetIssueId} AND action IN ('issue.followed','issue.unfollowed')`);
    await db.execute(sql`DELETE FROM organization_mutation_outbox`);

    const effects = async () => ({
      relations: await db.execute(sql`SELECT id::text FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${targetIssueId}::uuid AND user_id=${userId} ORDER BY id`),
      activity: await db.execute(sql`SELECT id::text, action FROM activity_log WHERE org_id=${orgId}::uuid AND entity_id=${targetIssueId} AND action IN ('issue.followed','issue.unfollowed') ORDER BY id`),
      outbox: await db.execute(sql`SELECT id::text, activity_id::text, event_type, payload FROM organization_mutation_outbox WHERE payload->>'entityId'=${targetIssueId} ORDER BY id`),
    });
    const before = await effects();

    try {
      await db.execute(sql`CREATE FUNCTION messenger_test_fail_issue_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test issue outbox failure'; END $$`);
      await db.execute(sql.raw(`CREATE TRIGGER messenger_test_fail_issue_outbox BEFORE INSERT ON organization_mutation_outbox FOR EACH ROW WHEN (NEW.payload->>'action' = '${action}' AND NEW.payload->>'entityId' = '${targetIssueId}') EXECUTE FUNCTION messenger_test_fail_issue_outbox()`));
      const failed = await http(method, `/api/issues/${targetIssueId}/follow`);
      expect(failed.status).toBe(500);
      expect(await effects()).toEqual(before);
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS messenger_test_fail_issue_outbox ON organization_mutation_outbox`);
      await db.execute(sql`DROP FUNCTION IF EXISTS messenger_test_fail_issue_outbox()`);
    }

    const retried = await http(method, `/api/issues/${targetIssueId}/follow`);
    if (operation === "follow") {
      expect(retried.status).toBe(201);
      expect(retried.body).toMatchObject({ orgId, issueId: targetIssueId, userId });
      expect((await effects()).relations).toHaveLength(1);
    } else {
      expect(retried.status).toBe(200);
      expect(retried.body).toEqual({ ok: true });
      expect((await effects()).relations).toHaveLength(0);
    }
    const afterRetry = await effects();
    expect(afterRetry.activity).toHaveLength(1);
    expect(afterRetry.activity[0]).toMatchObject({ action });
    expect(afterRetry.outbox).toHaveLength(1);
    expect(afterRetry.outbox[0]?.payload).toMatchObject({ action, entityType: "issue", entityId: targetIssueId });
  }, 20_000);

  it("keeps Node healthy and fails every migrated endpoint when the actual native binary cannot start", async () => {
    const unavailable = createRustFoundationBridge({ databaseUrl: connectionString, binaryPath: path.join(home, "foundation-does-not-exist"), mode: "off", organizationBrandingMode: "off", projectGoalSetMode: "off" });
    const failingServer = await startApp(unavailable);
    await db.execute(sql`DELETE FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`);
    await db.insert(issueFollows).values({ orgId, issueId: followedIssueId, userId, ...fixed });
    const followBefore = await db.execute(sql`SELECT id FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`);
    const before = await snapshot();
    try {
      expect((await request(failingServer).get("/api/health")).body).toEqual({ status: "ok" });
      for (const [method, suffix, body] of [
        ["get", "/saved-views"], ["get", `/saved-views/${viewIds[0]}`], ["post", "/saved-views/keep", keepInput()],
        ["patch", `/saved-views/${viewIds[0]}`, { title: "must not write" }], ["delete", `/saved-views/${viewIds[0]}`], ["patch", "/saved-views/reorder", { ids: [viewIds[0]] }],
        ["post", "/groups", { name: "must not write" }], ["patch", `/groups/${groupId}`, { name: "must not write" }], ["delete", `/groups/${groupId}`], ["post", `/groups/${groupId}/separate`],
        ["delete", `/groups/entries/${encodeURIComponent(`saved-view:${viewIds[0]}`)}`], ["post", "/threads/issues/user-state", { pinned: true }],
        ["post", `/api/issues/${followedIssueId}/follow`], ["delete", `/api/issues/${followedIssueId}/follow`],
      ] as [Method, string, unknown?][]) {
        const response = await http(method, suffix, body, token, failingServer);
        expect(response.status, `${method} ${suffix}`).toBe(503);
      }
      expect(await snapshot()).toEqual(before);
      expect(await db.execute(sql`SELECT id FROM issue_follows WHERE org_id=${orgId}::uuid AND issue_id=${followedIssueId}::uuid AND user_id=${userId}`)).toEqual(followBefore);
      expect((await db.execute(sql`SELECT count(*)::int AS count FROM organization_mutation_outbox`))[0].count).toBe(0);
      expect((await request(failingServer).get("/api/health")).status).toBe(200);
    } finally { await closeServer(failingServer); await unavailable.close(); }
  });
});
