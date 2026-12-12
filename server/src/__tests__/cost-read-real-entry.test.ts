import {
  activityLog, agentApiKeys, agents, applyPendingMigrations, authUsers, boardApiKeys,
  costEvents, createDb, ensurePostgresDatabase, financeEvents, heartbeatRuns, issues,
  organizationMemberships, organizations, projects,
} from "@rudderhq/db";
import { sql } from "drizzle-orm";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { costRoutes } from "../routes/costs.js";
import { createRustFoundationBridge, type CostReadOperation, type RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { foundationTestBinary } from "./helpers/foundation-test-binary.js";
import { nativeIdentityIngressFixture } from "./helpers/native-identity-ingress.js";

type EmbeddedPostgresInstance = { initialise(): Promise<void>; start(): Promise<void>; stop(): Promise<void> };
type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string; user: string; password: string; port: number; persistent: boolean;
  initdbFlags: string[]; postgresFlags?: string[]; onLog: () => void; onError: () => void;
}) => EmbeddedPostgresInstance;
const operations: CostReadOperation[] = ["summary", "by-agent", "trend", "by-agent-model", "by-provider", "by-biller", "by-project", "window-spend", "finance-summary", "finance-by-biller", "finance-by-kind", "finance-events"];
const hourMs = 60 * 60 * 1000;

function costAmounts(costCents: number, inputTokens: number, cachedInputTokens = 0, outputTokens = 0) {
  return { costCents, inputTokens, cachedInputTokens, outputTokens };
}

function trendBucket(date: string, amounts: ReturnType<typeof costAmounts>, eventCount = 1) {
  return { date, ...amounts, totalTokens: amounts.inputTokens + amounts.outputTokens, eventCount };
}

function billingUsage(
  apiRunCount = 0,
  subscriptionRunCount = 0,
  subscriptionInputTokens = 0,
  subscriptionCachedInputTokens = 0,
  subscriptionOutputTokens = 0,
) {
  return { apiRunCount, subscriptionRunCount, subscriptionInputTokens, subscriptionCachedInputTokens, subscriptionOutputTokens };
}

function financeAmounts(debitCents: number, creditCents: number, estimatedDebitCents: number, eventCount: number) {
  return { debitCents, creditCents, netCents: debitCents - creditCents, estimatedDebitCents, eventCount };
}

function financeWire(event: {
  id: string;
  orgId: string;
  biller: string;
  eventKind: string;
  amountCents: number;
  direction: string;
  estimated: boolean;
  occurredAt: string | null;
  createdAt: string;
  metadataJson: unknown;
}) {
  return {
    agentId: null, issueId: null, projectId: null, goalId: null, heartbeatRunId: null, costEventId: null,
    billingCode: null, description: null, provider: null, executionAgentRuntimeType: null, pricingTier: null,
    region: null, model: null, quantity: null, unit: null, currency: "USD", externalInvoiceId: null,
    ...event,
  };
}

async function port() {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer(); server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { server.close(); reject(new Error("No test port")); return; }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}
async function close(server?: Server) {
  if (!server) return;
  await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); });
}

// Real Express actor authentication -> signed private Rust capability -> SQLx
// PostgreSQL, with both default ingress and actual Rust public ingress.
describe.each(["off", "required"] as const)("Cost read real public workflow (ingress %s)", (ingressMode) => {
  const nativeIdentity = nativeIdentityIngressFixture();
  let db: ReturnType<typeof createDb>;
  let database: EmbeddedPostgresInstance | undefined;
  let dataDir = "";
  let bridge: RustFoundationBridge | undefined;
  let server: Server | undefined;
  let target: Server | string;
  let baseline: Record<string, unknown>;
  const orgId = randomUUID(), foreignOrgId = randomUUID(), emptyOrgId = randomUUID(), volumeOrgId = randomUUID(), dateOrgId = randomUUID();
  const agentId = randomUUID(), foreignAgentId = randomUUID(), volumeAgentId = randomUUID();
  const projectIds = [randomUUID(), randomUUID()];
  const runIds = [randomUUID(), randomUUID(), randomUUID()];
  const issueIds = [randomUUID(), randomUUID()];
  const agentToken = `cost-agent-${randomUUID()}`, boardToken = `cost-board-${randomUUID()}`, userId = randomUUID();
  const from = new Date("2024-02-29T00:00:00.000Z"), to = new Date("2024-03-01T00:00:00.000Z");
  const runningSince = from.getTime() + 2 * hourMs;
  const cachedInputTokenSemantics = "included_in_input";
  const financeEntries = Array.from({ length: 110 }, (_, index) => ({
    id: randomUUID(),
    orgId,
    biller: index % 2 ? "openai" : "claude",
    eventKind: index % 3 ? "usage" : "subscription",
    direction: index % 7 ? "debit" : "credit",
    amountCents: index + 1,
    estimated: index % 2 === 0,
    occurredAt: index < 3 ? from : to,
    createdAt: new Date(from.getTime() + index),
    metadataJson: index === 0 ? { nested: { snake_key: [true, null] } } : null,
  }));
  const orderedFinanceEvents = financeEntries.slice().reverse().map((event) => financeWire({
    ...event, occurredAt: event.occurredAt.toISOString(), createdAt: event.createdAt.toISOString(),
  }));
  const deepMetadata = `${"[".repeat(600)}9007199254740993${"]".repeat(600)}`;
  const timestampEdges = [
    ["year-infinity", "infinity", null],
    ["year-10000", "10000-01-01 00:00:00Z", "+010000-01-01T00:00:00.000Z"],
    ["year-2026", "2026-01-02 03:04:05.123456Z", "2026-01-02T03:04:05.123Z"],
    ["year-1969", "1969-12-31 23:59:59.999999Z", "1969-12-31T23:59:59.999Z"],
    ["year-0099", "0099-01-01 00:00:00Z", "0099-01-01T00:00:00.000Z"],
    ["year-0044", "0044-01-02 03:04:05.123456Z", "0044-01-02T03:04:05.123Z", "0044-01-03 04:05:06.654321Z", "0044-01-03T04:05:06.654Z"],
    ["year-0032", "0032-01-01 00:00:00Z", "0032-01-01T00:00:00.000Z"],
    ["utc-projection-probe", "0012-02-01 00:00:00Z", "0012-02-01T00:00:00.000Z", "2024-01-02Z", "2024-01-02T00:00:00.000Z"],
    ["year-0012", "0012-02-01 00:00:00Z", "0012-02-01T00:00:00.000Z"],
    ["year-0001", "0001-01-01 00:00:00Z", "0001-01-01T00:00:00.000Z"],
    ["year-bc", "0001-01-01 00:00:00Z BC", null],
  ] as const;
  const historicalFinance = timestampEdges.map(([eventKind, timestamp, occurredAt, createdTimestamp = "2024-01-01Z", createdAt = "2024-01-01T00:00:00.000Z"]) => {
    const metadata = eventKind === "utc-projection-probe" ? '{"utcProjectionProbe":true}' : deepMetadata;
    return {
      timestamp, createdTimestamp, metadata,
      expected: financeWire({
        id: randomUUID(), orgId: dateOrgId, biller: "date", eventKind, amountCents: 1, direction: "debit",
        estimated: false, occurredAt, createdAt, metadataJson: JSON.parse(metadata) as unknown,
      }),
    };
  });
  let recentCosts: { hours: number; occurredAt: Date }[];

  function expectedCostReads(inRange: boolean): Record<CostReadOperation, unknown> {
    const anthropic = costAmounts(101, 120, 20, 10);
    const openai = costAmounts(202, 200, 30, 40);
    const overage = costAmounts(53, 0);
    const unknown = costAmounts(17, 500, 0, 10);
    const newerProject = { projectId: projectIds[1], projectName: "Project 1", ...anthropic };
    const explicitProject = { projectId: projectIds[0], projectName: "Project 0", ...openai };
    const modelRows = [
      { provider: "Anthropic", biller: "claude", billingType: "subscription_included", model: "a", ...anthropic },
      { provider: "claude", biller: "claude", billingType: "subscription_overage", model: "c", ...overage },
      { provider: "openai", biller: "azure", billingType: "metered_api", model: "recent", ...costAmounts(231, 231) },
      { provider: "openai", biller: "azure", billingType: "unknown", model: "d", ...unknown },
      { provider: "openai", biller: "openai", billingType: "metered_api", model: "b", ...openai },
      { provider: "openai", biller: "openai", billingType: "metered_api", model: "recent", ...costAmounts(1, 1) },
    ];
    const subscription = billingUsage(0, 1, 120, 20, 10);
    const providerRows = [
      { ...modelRows[2], ...billingUsage() },
      { ...modelRows[4], ...billingUsage(1) },
      { ...modelRows[0], ...subscription },
      { ...modelRows[1], ...billingUsage(0, 1) },
      { ...modelRows[3], ...billingUsage() },
      { ...modelRows[5], ...billingUsage() },
    ];

    // The window fixtures age relative to startup and may share a UTC day.
    const recentDays = new Map<string, { amount: number; count: number }>();
    for (const { hours, occurredAt } of recentCosts) {
      const day = occurredAt.toISOString().slice(0, 10);
      const bucket = recentDays.get(day) ?? { amount: 0, count: 0 };
      bucket.amount += hours;
      bucket.count++;
      recentDays.set(day, bucket);
    }
    const recentTrend = Array.from(recentDays, ([date, { amount, count }]) =>
      trendBucket(date, costAmounts(amount, amount), count));
    const leapDay = trendBucket("2024-02-29", anthropic);

    return {
      summary: {
        orgId, budgetCents: 10000, spendCents: inRange ? 303 : 605, utilizationPercent: inRange ? 3.03 : 6.05,
        inputTokens: inRange ? 320 : 1052, cachedInputTokens: 50, outputTokens: inRange ? 50 : 60,
        totalTokens: inRange ? 370 : 1112, eventCount: inRange ? 2 : 8, tokenEventCount: inRange ? 2 : 7,
        activeDurationMs: inRange ? 94 * hourMs : expect.any(Number),
      },
      "by-agent": [{
        agentId, agentName: "Reader", agentIcon: null, agentRole: "general", agentStatus: "idle", cachedInputTokenSemantics,
        ...(inRange ? costAmounts(303, 320, 50, 50) : costAmounts(605, 1052, 50, 60)),
        ...billingUsage(1, inRange ? 1 : 2, 120, 20, 10),
      }],
      trend: inRange
        ? [leapDay, trendBucket("2024-03-01", openai)]
        : [trendBucket("2024-02-28", unknown), leapDay, trendBucket("2024-03-01", costAmounts(255, 200, 30, 40), 2), ...recentTrend],
      "by-agent-model": (inRange ? [modelRows[0], modelRows[4]] : modelRows)
        .map((row) => ({ agentId, agentName: "Reader", cachedInputTokenSemantics, ...row })),
      "by-provider": (inRange ? [providerRows[1], providerRows[2]] : providerRows)
        .map((row) => ({ cachedInputTokenSemantics, ...row })),
      "by-biller": [
        ...(!inRange ? [{ biller: "azure", ...costAmounts(248, 731, 0, 10), ...billingUsage(), providerCount: 1, modelCount: 2 }] : []),
        { biller: "openai", ...(inRange ? openai : costAmounts(203, 201, 30, 40)), ...billingUsage(1), providerCount: 1, modelCount: inRange ? 1 : 2 },
        { biller: "claude", ...(inRange ? anthropic : costAmounts(154, 120, 20, 10)), ...billingUsage(0, inRange ? 1 : 2, 120, 20, 10), providerCount: inRange ? 1 : 2, modelCount: inRange ? 1 : 2 },
      ],
      "by-project": [
        ...(!inRange ? [{ projectId: null, projectName: null, ...costAmounts(302, 732, 0, 10) }] : []),
        explicitProject, newerProject,
      ],
      "window-spend": [
        { provider: "openai", biller: "openai", window: "5h", windowHours: 5, cachedInputTokenSemantics, ...costAmounts(1, 1) },
        { provider: "openai", biller: "mixed", window: "24h", windowHours: 24, cachedInputTokenSemantics, ...costAmounts(7, 7) },
        { provider: "openai", biller: "mixed", window: "7d", windowHours: 168, cachedInputTokenSemantics, ...costAmounts(32, 32) },
      ],
      "finance-summary": { orgId, ...financeAmounts(5249, 856, 2625, 110) },
      "finance-by-biller": [
        { biller: "claude", kindCount: 2, ...financeAmounts(2625, 400, 2625, 55) },
        { biller: "openai", kindCount: 2, ...financeAmounts(2624, 456, 0, 55) },
      ],
      "finance-by-kind": [
        { eventKind: "usage", billerCount: 2, ...financeAmounts(3535, 535, 1709, 73) },
        { eventKind: "subscription", billerCount: 2, ...financeAmounts(1714, 321, 916, 37) },
      ],
      "finance-events": orderedFinanceEvents.slice(0, 100),
    };
  }

  async function startApp(
    selectedBridge?: RustFoundationBridge,
    listenPort = 0,
    publicIngressEnabled = selectedBridge?.publicIngressEnabled ?? false,
  ) {
    const app = express();
    if (ingressMode === "required" && selectedBridge) app.use(nativeIdentity.middleware());
    app.use(express.json());
    app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", authRequirement: "required" }));
    const routeBridge = selectedBridge ?? (
      publicIngressEnabled ? { publicIngressEnabled: true } as RustFoundationBridge : undefined
    );
    app.use("/api", costRoutes(db, routeBridge)); app.use(errorHandler);
    const result = app.listen(listenPort, "127.0.0.1"); await once(result, "listening"); return result;
  }
  function get(operation: string, org = orgId, token = agentToken, selected = target) {
    return request(selected).get(`/api/orgs/${org}/costs/${operation}`).set("authorization", `Bearer ${token}`);
  }
  async function snapshot() {
    const result: Record<string, unknown> = {};
    for (const table of ["cost_events", "finance_events", "cost_monthly_spend_rollups", "organizations", "agents", "heartbeat_runs", "activity_log", "organization_mutation_state", "organization_mutation_receipts"]) {
      const rows = await db.execute(sql.raw(`SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text),'[]'::jsonb)::text AS value FROM ${table} x`));
      result[table] = rows[0]?.value;
    }
    return result;
  }
  beforeAll(async () => {
    const binary = foundationTestBinary();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-cost-read-postgres-"));
    const dbPort = await port();
    const EmbeddedPostgres = (await import("embedded-postgres")).default as EmbeddedPostgresCtor;
    database = new EmbeddedPostgres({ databaseDir: dataDir, user: "rudder", password: "rudder", port: dbPort,
      persistent: true, initdbFlags: ["--encoding=UTF8", "--locale=C"],
      postgresFlags: ["-c", "unix_socket_directories="], onLog: () => {}, onError: () => {},
    });
    await database.initialise(); await database.start();
    await ensurePostgresDatabase(`postgres://rudder:rudder@127.0.0.1:${dbPort}/postgres`, "rudder");
    const databaseUrl = `postgres://rudder:rudder@127.0.0.1:${dbPort}/rudder`;
    await applyPendingMigrations(databaseUrl);
    db = createDb(databaseUrl);
    await db.execute(sql`ALTER DATABASE rudder SET timezone TO 'Pacific/Honolulu'`);
    await db.$client.end({ timeout: 5 }); db = createDb(databaseUrl);
    await db.insert(organizations).values([
      { id: orgId, name: "Costs", urlKey: "costs", issuePrefix: "CST", budgetMonthlyCents: 10000 },
      { id: foreignOrgId, name: "Foreign", urlKey: "foreign", issuePrefix: "FRN" },
      { id: emptyOrgId, name: "Empty", urlKey: "empty", issuePrefix: "EMP" },
      { id: volumeOrgId, name: "Volume", urlKey: "volume", issuePrefix: "VOL" },
      { id: dateOrgId, name: "Date boundaries", urlKey: "date-boundaries", issuePrefix: "DTE" },
    ]);
    await db.insert(agents).values([
      { id: agentId, orgId, name: "Reader", role: "general", status: "idle" },
      { id: foreignAgentId, orgId: foreignOrgId, name: "Foreign secret", role: "general", status: "idle" },
      { id: volumeAgentId, orgId: volumeOrgId, name: "Big totals", role: "general", status: "idle" },
    ]);
    await db.insert(agentApiKeys).values({ orgId, agentId, name: "Cost read", keyHash: createHash("sha256").update(agentToken).digest("hex") });
    await db.insert(authUsers).values({ id: userId, name: "Cost reader", email: "cost-read@example.test", createdAt: from, updatedAt: to });
    await db.insert(organizationMemberships).values([orgId, emptyOrgId, volumeOrgId, dateOrgId].map((orgId) => ({ orgId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" })));
    await db.insert(boardApiKeys).values({ userId, name: "Cost reader", keyHash: createHash("sha256").update(boardToken).digest("hex") });
    await db.insert(projects).values(projectIds.map((id, index) => ({ id, orgId, name: `Project ${index}` })));
    await db.insert(heartbeatRuns).values(runIds.map((id, index) => ({ id, orgId, agentId, status: "succeeded", startedAt: new Date(from.getTime() - 3600000 * (index + 1)), finishedAt: new Date(to.getTime() + 3600000 * index) })));
    await db.insert(heartbeatRuns).values([
      { orgId, agentId, status: "running", startedAt: new Date(runningSince), finishedAt: null },
      { orgId, agentId, status: "queued", startedAt: null, finishedAt: null },
      { orgId, agentId, status: "running", startedAt: new Date(Date.now() + 86400000), finishedAt: null },
    ]);
    await db.insert(issues).values(issueIds.map((id, index) => ({ id, orgId, projectId: projectIds[index], title: `Attribution ${index}` })));
    await db.insert(activityLog).values(issueIds.map((entityId, index) => ({ orgId, actorType: "agent", actorId: agentId, action: "issue.updated", entityType: "issue", entityId, runId: runIds[0], createdAt: new Date(from.getTime() + index * 1000) })));
    const now = Date.now();
    recentCosts = [200, 25, 6, 1].map((hours) => ({ hours, occurredAt: new Date(now - hours * hourMs) }));
    const common = { orgId, agentId, createdAt: from };
    await db.insert(costEvents).values([
      { ...common, provider: "Anthropic", biller: "claude", billingType: "subscription_included", model: "a", inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, costCents: 101, occurredAt: from, heartbeatRunId: runIds[0] },
      { ...common, provider: "openai", biller: "openai", billingType: "metered_api", model: "b", inputTokens: 200, cachedInputTokens: 30, outputTokens: 40, costCents: 202, occurredAt: to, heartbeatRunId: runIds[0], projectId: projectIds[0] },
      { ...common, provider: "claude", biller: "claude", billingType: "subscription_overage", model: "c", costCents: 53, occurredAt: new Date(to.getTime() + 1), heartbeatRunId: runIds[1] },
      { ...common, provider: "openai", biller: "azure", billingType: "unknown", model: "d", inputTokens: 500, outputTokens: 10, costCents: 17, occurredAt: new Date(from.getTime() - 1) },
      ...recentCosts.map(({ hours, occurredAt }) => ({ ...common, provider: "openai", biller: hours === 1 ? "openai" : "azure", billingType: "metered_api", model: "recent", inputTokens: hours, costCents: hours, occurredAt })),
      { ...common, orgId: foreignOrgId, agentId: foreignAgentId, provider: "foreign", model: "secret", costCents: 99999, occurredAt: from },
    ]);
    await db.insert(financeEvents).values(financeEntries);
    await db.insert(financeEvents).values({ orgId: foreignOrgId, biller: "foreign", eventKind: "secret", amountCents: 99999, occurredAt: from });
    await db.insert(costEvents).values(Array.from({ length: 3 }, () => ({ orgId: volumeOrgId, agentId: volumeAgentId, provider: "anthropic", biller: "anthropic", model: "big", inputTokens: 2_000_000_000, cachedInputTokens: 2_000_000_000, outputTokens: 2_000_000_000, costCents: 2_000_000_000, occurredAt: from })));
    await db.insert(financeEvents).values(Array.from({ length: 3 }, () => ({ orgId: volumeOrgId, biller: "big", eventKind: "usage", amountCents: 2_000_000_000, occurredAt: from })));
    for (const { timestamp, createdTimestamp, metadata, expected } of historicalFinance) {
      await db.execute(sql`INSERT INTO finance_events (id,org_id,biller,event_kind,amount_cents,occurred_at,created_at,metadata_json)
        VALUES (${expected.id}::uuid,${dateOrgId}::uuid,'date',${expected.eventKind},1,${timestamp}::timestamptz,${createdTimestamp}::timestamptz,${metadata}::jsonb)`);
    }
    baseline = await snapshot();
    const listenPort = ingressMode === "required" ? await port() : 0;
    bridge = createRustFoundationBridge({ databaseUrl, binaryPath: binary, mode: "off", organizationBrandingMode: "off", projectGoalSetMode: "off", requestTimeoutMs: 10000,
      ...(ingressMode === "required" ? { publicIngress: { identityAuth: nativeIdentity.identityAuth, listenAddr: "127.0.0.1:0", nodeUpstream: `http://127.0.0.1:${listenPort}`, authorizationKey: "cost-read-test-ingress-authorization-key-32bytes" } } : {}),
    });
    server = await startApp(bridge, listenPort); await bridge.start(); target = server;
    if (ingressMode === "required") { await bridge.waitForPublicIngressReady!(); target = bridge.publicIngressBaseUrl!; }
  }, 120000);

  afterAll(async () => {
    try { await close(server); await bridge?.close(); await db?.$client.end({ timeout: 5 }); await database?.stop(); }
    finally { if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true }); }
  });

  if (ingressMode === "required") {
    it("authenticates identity-only readiness without admitting unsigned private health", async () => {
      expect((await request(server).get("/api/health")).status).toBe(401);
      expect((await request(server).get("/api/health").set("x-rudder-native-session-proof", "forged")).status).toBe(401);
      await bridge!.waitForPublicIngressReady!();
      await bridge!.waitForPublicIngressReady!();
    });
  }

  it.each(operations)("preserves %s legacy JSON through the native authority", async (operation) => {
    const beforeRequest = Date.now();
    const response = await get(operation);
    const afterRequest = Date.now();
    expect(response.status, response.text).toBe(200);
    expect(response.body).toEqual(expectedCostReads(false)[operation]);
    if (operation === "summary") {
      // The three finished runs total 81 hours. The only other started run
      // contributes through the response time.
      const completedDurationMs = 81 * hourMs;
      expect(response.body.activeDurationMs).toBeGreaterThanOrEqual(completedDurationMs + beforeRequest - runningSince);
      expect(response.body.activeDurationMs).toBeLessThanOrEqual(completedDurationMs + afterRequest - runningSince);
    }
    const empty = await get(operation, emptyOrgId, boardToken);
    expect(empty.status, empty.text).toBe(200);
    const emptyBodies: Partial<Record<CostReadOperation, unknown>> = {
      summary: {
        orgId: emptyOrgId, spendCents: 0, budgetCents: 0, utilizationPercent: 0, inputTokens: 0, cachedInputTokens: 0,
        outputTokens: 0, totalTokens: 0, eventCount: 0, tokenEventCount: 0, activeDurationMs: 0,
      },
      "finance-summary": { orgId: emptyOrgId, ...financeAmounts(0, 0, 0, 0) },
    };
    expect(empty.body).toEqual(emptyBodies[operation] ?? []);
  });

  it.each(operations.filter((operation) => operation !== "window-spend"))("honors inclusive offset date bounds for %s", async (operation) => {
    const response = await get(operation).query({ from: "2024-02-29T08:00:00+08:00", to: "2024-03-01T01:00:00+01:00" });
    expect(response.status, response.text).toBe(200);
    expect(response.body).toEqual(expectedCostReads(true)[operation]);
  });

  it("preserves latest run attribution, explicit project precedence and hourly filter combination", async () => {
    const projectTrends = [
      [trendBucket(to.toISOString(), costAmounts(202, 200, 30, 40))],
      [trendBucket(from.toISOString(), costAmounts(101, 120, 20, 10))],
    ];
    for (const [index, projectId] of projectIds.entries()) {
      const response = await get("trend").query({ agentId, projectId, granularity: "hour", from: from.toISOString(), to: to.toISOString() });
      expect(response.status, response.text).toBe(200);
      expect(response.body).toEqual(projectTrends[index]);
    }
    const compactId = agentId.replaceAll("-", "");
    const compact = await get("trend").query({ agentId: compactId });
    expect(compact.status, compact.text).toBe(200);
    expect(compact.body).toEqual(expectedCostReads(false).trend);
  });

  it("preserves finance ordering, defaults and limits", async () => {
    for (const limit of [1, 25, 100, 500]) {
      const response = await get("finance-events").query({ limit });
      expect(response.status, response.text).toBe(200);
      expect(response.body).toEqual(orderedFinanceEvents.slice(0, limit));
      expect(response.body.length).toBe(Math.min(limit, 110));
    }
  });

  it("serializes historical finance timestamps as UTC, independent of the database timezone", async () => {
    const response = await get("finance-events", dateOrgId, boardToken);
    expect(response.status, response.text).toBe(200);
    expect(response.body).toEqual(historicalFinance.map(({ expected }) => expected));
  });

  it("widens token and finance aggregation past signed 32-bit limits", async () => {
    const summary = await get("summary", volumeOrgId, boardToken);
    expect(summary.status, summary.text).toBe(200);
    expect(summary.body).toMatchObject({ spendCents: 6_000_000_000, inputTokens: 12_000_000_000, totalTokens: 18_000_000_000 });
    const finance = await get("finance-summary", volumeOrgId, boardToken);
    expect(finance.status, finance.text).toBe(200);
    expect(finance.body).toMatchObject({ debitCents: 6_000_000_000, netCents: 6_000_000_000 });
  });

  it("rejects cross-org and anonymous requests, validates inputs and fails closed", async () => {
    for (const operation of operations) {
      expect((await get(operation, foreignOrgId)).status).toBe(403);
      expect((await get(operation, foreignOrgId, boardToken)).status).toBe(403);
      expect((await get(operation, orgId, "bad-token")).status).toBe(401);
    }
    for (const query of [{ from: "invalid" }, { to: "invalid" }, { from: to.toISOString(), to: from.toISOString() }]) expect((await get("summary").query(query)).status).toBe(400);
    expect((await get("trend").query({ granularity: "minute" })).status).toBe(400);
    expect((await get("finance-events").query({ limit: 501 })).status).toBe(400);
    const unavailable = await startApp(undefined, 0, ingressMode === "required");
    try {
      for (const operation of operations) {
        expect((await get(operation, orgId, agentToken, unavailable)).status)
          .toBe(ingressMode === "required" ? 404 : 503);
      }
    }
    finally { await close(unavailable); }
    expect(await snapshot()).toEqual(baseline);
  });
});
