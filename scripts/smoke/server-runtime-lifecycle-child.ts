import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { createDb, organizations, workspaceRuntimeServices } from "../../packages/db/src/index.js";

const SUCCESS_MARKER = "SERVER_RUNTIME_LIFECYCLE_OK";

function requiredPort(name: string): number {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
        timeout.unref();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function assertPortBindable(port: number): Promise<void> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => {
      probe.off("error", reject);
      resolve();
    });
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

type RuntimeService = typeof workspaceRuntimeServices.$inferSelect;

async function seedRuntimeServices(db: ReturnType<typeof createDb>): Promise<RuntimeService[]> {
  const [first, second] = await db.insert(organizations).values([
    { name: "Lifecycle recovery test", urlKey: "lifecycle-recovery", issuePrefix: "REC" },
    { name: "Lifecycle recovery second organization", urlKey: "lifecycle-recovery-second", issuePrefix: "RES" },
  ]).returning();
  const timestamp = new Date("2025-01-01T00:00:00.000Z");
  const local = {
    scopeType: "project_workspace",
    lifecycle: "persistent",
    provider: "local_process",
    providerRef: "previous-process",
    stopPolicy: { type: "manual" },
    healthStatus: "healthy",
    lastUsedAt: timestamp,
    updatedAt: timestamp,
  };
  return db.insert(workspaceRuntimeServices).values([
    { ...local, id: randomUUID(), orgId: first.id, serviceName: "starting", status: "starting" },
    { ...local, id: randomUUID(), orgId: second.id, serviceName: "running", status: "running" },
    { ...local, id: randomUUID(), orgId: first.id, serviceName: "stopped", status: "stopped", stoppedAt: timestamp },
    { ...local, id: randomUUID(), orgId: first.id, serviceName: "failed", status: "failed", stoppedAt: timestamp },
    { ...local, id: randomUUID(), orgId: second.id, serviceName: "adapter", status: "running", provider: "adapter_managed" },
  ]).returning();
}

async function assertRuntimeServicesRecovered(db: ReturnType<typeof createDb>, seeded: RuntimeService[]): Promise<void> {
  const persisted = await db.select().from(workspaceRuntimeServices);
  for (const previous of seeded) {
    const row = persisted.find(({ id }) => id === previous.id);
    assert.ok(row, `Missing runtime service ${previous.serviceName}`);
    if (previous.provider !== "local_process" || !["starting", "running"].includes(previous.status)) {
      assert.deepEqual(row, previous);
      continue;
    }
    assert.ok(row.stoppedAt && row.stoppedAt > previous.updatedAt, `Missing recovery time for ${row.serviceName}`);
    assert.deepEqual(row, {
      ...previous,
      status: "stopped",
      healthStatus: "unknown",
      stoppedAt: row.stoppedAt,
      lastUsedAt: row.stoppedAt,
      updatedAt: row.stoppedAt,
    });
  }
}

async function main(): Promise<void> {
  assert.equal(process.env.DATABASE_URL ?? "", "", "Lifecycle smoke requires a disposable database");
  const apiPort = requiredPort("RUDDER_LIFECYCLE_API_PORT");
  const configuredDbPort = requiredPort("RUDDER_EMBEDDED_POSTGRES_PORT");
  const instanceId = process.env.RUDDER_INSTANCE_ID ?? "runtime-lifecycle-smoke";
  const signalListenerBaseline = {
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
  };
  let stoppedSignalListenerCounts: typeof signalListenerBaseline | null = null;
  let seededRuntimeServices: RuntimeService[] | undefined;

  const [{ startServer }, { resolveLocalRuntimePaths }] = await Promise.all([
    import("../../server/src/index.js"),
    import("../../server/src/local-runtime.js"),
  ]);
  const descriptorPath = resolveLocalRuntimePaths(instanceId).descriptorPath;

  async function runOnce(): Promise<void> {
    const handle = await startServer({
      runtimeOwnerKind: "server",
      openOnListen: false,
      printBanner: false,
      runtimeOverrides: {
        host: "127.0.0.1",
        port: apiPort,
        serveUi: false,
        uiDevMiddleware: false,
        heartbeatSchedulerEnabled: false,
        databaseBackupEnabled: false,
      },
    });

    const health = await fetch(`${handle.apiUrl}/api/health`).then(async (response) => {
      assert.equal(response.status, 200);
      return response.json() as Promise<{ status: string }>;
    });
    assert.equal(health.status, "ok");
    assert.equal(existsSync(descriptorPath), true);
    const databasePort = Number(new URL(handle.databaseUrl).port);
    assert.equal(databasePort, configuredDbPort);
    const db = createDb(handle.databaseUrl);
    try {
      if (seededRuntimeServices) {
        await assertRuntimeServicesRecovered(db, seededRuntimeServices);
        console.log("WORKSPACE_RUNTIME_RECOVERY_OK");
      } else {
        seededRuntimeServices = await seedRuntimeServices(db);
      }
    } finally {
      await db.$client.end();
    }

    const orgId = seededRuntimeServices[0]?.orgId;
    assert.ok(orgId);
    const socket = new WebSocket(
      `ws://127.0.0.1:${handle.listenPort}/api/orgs/${orgId}/events/ws`,
    );
    await withTimeout(once(socket, "open"), 5_000, "WebSocket open");
    const socketClosed = once(socket, "close");

    await Promise.all([handle.stop(), handle.dispose(), handle.stop()]);
    await withTimeout(socketClosed, 5_000, "WebSocket close");

    assert.equal(existsSync(descriptorPath), false);
    const signalListenerCounts = {
      SIGINT: process.listenerCount("SIGINT"),
      SIGTERM: process.listenerCount("SIGTERM"),
    };
    assert.equal(
      process.listeners("SIGINT").some((listener) => listener.name === "handleSigint"),
      false,
    );
    assert.equal(
      process.listeners("SIGTERM").some((listener) => listener.name === "handleSigterm"),
      false,
    );
    if (!stoppedSignalListenerCounts) {
      assert.ok(signalListenerCounts.SIGINT <= signalListenerBaseline.SIGINT + 1);
      assert.ok(signalListenerCounts.SIGTERM <= signalListenerBaseline.SIGTERM + 1);
      stoppedSignalListenerCounts = signalListenerCounts;
    } else {
      assert.deepEqual(signalListenerCounts, stoppedSignalListenerCounts);
    }

    await assertPortBindable(handle.listenPort);
    await assertPortBindable(databasePort);
  }

  await runOnce();
  await runOnce();
  await assertPortBindable(apiPort);
  await assertPortBindable(configuredDbPort);

  console.log(SUCCESS_MARKER);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  setTimeout(() => {
    process.kill(process.pid, "SIGTERM");
  }, 0);
});
