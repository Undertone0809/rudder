import { agents, heartbeatRuns, instanceSettings } from "@rudderhq/db";
import { eq, sql } from "drizzle-orm";
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalAgentJwt, localAgentJwtAuthSettings } from "../agent-auth-jwt.js";
import { createHttpApp, type HttpAppHandle } from "../bootstrap/create-http-app.js";
import { nativeIdentityIngressFixture } from "./helpers/native-identity-ingress.js";
import { database, identities, snapshot, type Database } from "./visibility-read-fixture.js";

const pathname = "/api/browser/liveness";
const explicitBinary = process.env.RUDDER_SERVER_FOUNDATION_PATH;
const binary = explicitBinary || fileURLToPath(new URL(
  `../../../native/target/debug/rudder-server-foundation${process.platform === "win32" ? ".exe" : ""}`,
  import.meta.url,
));
const cli = fileURLToPath(new URL("../../../cli/dist/index.js", import.meta.url));
const realEntry = process.env.RUDDER_BROWSER_LIVENESS_REAL_ENTRY === "1";

function expiredToken(token: string) {
  const [header, claims] = token.split(".");
  const payload = JSON.parse(Buffer.from(claims!, "base64url").toString("utf8"));
  const signingInput = `${header}.${Buffer.from(JSON.stringify({ ...payload, iat: 1, exp: 2 })).toString("base64url")}`;
  const signature = createHmac("sha256", localAgentJwtAuthSettings().secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

async function withBrowserMcp(
  env: Record<string, string>,
  run: (waitForExit: () => Promise<void>, isAlive: () => boolean) => Promise<void>,
) {
  const child = spawn(process.execPath, [cli, "mcp-server", "--server", "browser"], {
    env: { PATH: process.env.PATH, RUDDER_BROWSER_ENABLED: "true", ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let exited = false;
  child.once("exit", () => { exited = true; });
  const output = createInterface({ input: child.stdout });
  try {
    const call = async (id: number, method: string, params: Record<string, unknown>) => {
      const result = once(output, "line", { signal: AbortSignal.timeout(10_000) });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      const [line] = await result;
      const response = JSON.parse(line);
      expect(response.id).toBe(id);
      expect(response.error).toBeUndefined();
      return response.result;
    };
    await call(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {},
      clientInfo: { name: "Rudder Browser liveness CI", version: "1" } });
    const tools = await call(2, "tools/list", {});
    expect(tools.tools).toContainEqual(expect.objectContaining({ name: "rudder_browser_open" }));
    await run(async () => {
      if (!exited) await once(child, "exit", { signal: AbortSignal.timeout(12_000) });
      expect(child.exitCode).toBe(0);
    }, () => !exited);
  } finally {
    output.close();
    child.stdin.destroy();
    if (!exited) {
      const exit = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
      child.kill("SIGKILL");
      await exit;
    }
  }
}

describe.skipIf(!realEntry)("Browser liveness through both public ingress modes and PostgreSQL", () => {
  let fixture: Database | undefined;

  afterEach(async () => {
    try {
      await fixture?.close();
    } finally {
      fixture = undefined;
      vi.unstubAllEnvs();
    }
  });

  it.each(["off", "required"] as const)("preserves the shipped %s liveness contract and durable state", async (mode) => {
    expect(existsSync(binary), "Build or select the candidate Foundation before real-entry verification.").toBe(true);
    expect(existsSync(cli), "Build the first-party CLI before real-entry verification.").toBe(true);
    vi.stubEnv("RUDDER_AGENT_JWT_SECRET", randomBytes(32).toString("hex"));
    fixture = await database();
    const { db, url } = fixture;
    const ids = await identities(db);
    const runId = randomUUID(), otherRunId = randomUUID(), otherAgentId = randomUUID();
    await db.insert(agents).values({ id: otherAgentId, orgId: ids.foreign, name: "Browser fixture foreign agent", role: "general" });
    await db.insert(heartbeatRuns).values([
      { id: runId, orgId: ids.orgId, agentId: ids.agentId, status: "running", invocationSource: "on_demand" },
      { id: otherRunId, orgId: ids.foreign, agentId: otherAgentId, status: "running", invocationSource: "on_demand" },
    ]);
    const token = (run = runId, runtime = "codex_local") => createLocalAgentJwt(ids.agentId, ids.orgId, runtime, run)!;
    const pathsSeenInNode: string[] = [];
    let handle: HttpAppHandle | undefined;
    let server: Server | undefined;
    try {
      const identity = nativeIdentityIngressFixture(true).identityAuth;
      const jwt = localAgentJwtAuthSettings();
      const authKey = randomBytes(32).toString("hex");
      server = createServer((req, res) => {
        pathsSeenInNode.push(req.url ?? "");
        if (handle) handle.app(req, res);
        else res.writeHead(503).end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const nodePort = (server.address() as AddressInfo).port;
      handle = await createHttpApp(db, {
        uiMode: "none",
        serverPort: nodePort,
        storageService: {} as never,
        deploymentMode: "local_trusted",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
        authReady: true,
        companyDeletionEnabled: false,
        databaseUrl: url,
        rustFoundationBinaryPath: binary,
        rustFoundationActorEnvelopeKey: randomBytes(32).toString("hex"),
        ...(mode === "required" ? {
          rustPublicIngressAuthKey: authKey,
          rustPublicIngress: {
            listenAddr: "127.0.0.1:0",
            nodeUpstream: `http://127.0.0.1:${nodePort}`,
            authorizationKey: authKey,
            deploymentMode: "local_trusted",
            identityAuth: { ...identity, agentJwtSecret: jwt.secret, agentJwtIssuer: jwt.issuer, agentJwtAudience: jwt.audience },
          },
        } : {}),
      });
      if (mode === "required") await handle.waitForPublicIngressReady?.();
      const target = mode === "required" ? handle.publicIngressBaseUrl! : `http://127.0.0.1:${nodePort}`;
      const probe = (bearer = token()) => request(target).post(pathname).set("authorization", `Bearer ${bearer}`);
      // A public readiness probe can initialize settings through the ordinary
      // health route. Reset only this disposable database before the first poll.
      await db.delete(instanceSettings).where(eq(instanceSettings.singletonKey, "default"));
      const initialSettings = await db.select().from(instanceSettings);
      expect(initialSettings).toHaveLength(0);
      const live = await probe().send({});
      expect(live.status, live.text).toBe(204);
      expect(live.text).toBe("");
      const [settings] = await db.select().from(instanceSettings);
      expect(settings).toMatchObject({ singletonKey: "default", browser: {}, general: {}, notifications: {} });
      const alias = "/api/BROWSER/LIVENESS/?ignored=1";
      const viaAlias = await request(target).post(alias).set("authorization", `Bearer ${token()}`).send({});
      expect(viaAlias.status).toBe(204);
      expect(viaAlias.text).toBe("");
      const malformed = await probe().type("application/json").send('{"missing":');
      expect(malformed).toMatchObject({ status: 500, body: { error: "Internal server error" } });
      const oversized = await probe().send({ text: "x".repeat(10 * 1024 * 1024) });
      expect(oversized).toMatchObject({ status: 413, body: { error: "Request body too large" } });
      expect(pathsSeenInNode.includes(alias)).toBe(mode === "off");

      for (const invalid of [{ enabled: false, openLinksIn: "external" }, { enabled: false, obsolete: true }, { enabled: "false" }]) {
        await db.update(instanceSettings).set({ browser: invalid }).where(eq(instanceSettings.id, settings!.id));
        const before = await snapshot(db, ["instance_settings", "heartbeat_runs", "activity_log"]);
        expect((await probe().send({ ignored: true })).status).toBe(204);
        expect(await snapshot(db, ["instance_settings", "heartbeat_runs", "activity_log"])).toEqual(before);
      }
      await db.update(instanceSettings).set({ browser: { enabled: false, openLinksIn: "default_browser" } })
        .where(eq(instanceSettings.id, settings!.id));
      expect((await probe().send({}))).toMatchObject({ status: 409, body: {
        code: "browser_disabled", error: "Rudder Browser is disabled in Settings.",
      } });
      // Already-stored JSONB string documents receive Drizzle's second parse.
      const historical = JSON.stringify(JSON.stringify({ enabled: false }));
      await db.update(instanceSettings).set({ browser: sql`${historical}::jsonb` }).where(eq(instanceSettings.id, settings!.id));
      const historicalSnapshot = await snapshot(db, ["instance_settings", "heartbeat_runs", "activity_log"]);
      expect((await probe().send({}))).toMatchObject({ status: 409, body: {
        code: "browser_disabled", error: "Rudder Browser is disabled in Settings.",
      } });
      expect(await snapshot(db, ["instance_settings", "heartbeat_runs", "activity_log"])).toEqual(historicalSnapshot);
      await db.update(instanceSettings).set({ browser: { enabled: true } }).where(eq(instanceSettings.id, settings!.id));
      expect((await probe(token(runId, "openclaw_gateway")).send({}))).toMatchObject({ status: 403, body: {
        code: "browser_runtime_unsupported", error: "The current Agent runtime does not support Rudder Browser tools.",
      } });
      expect((await probe(token(otherRunId)).send({}))).toMatchObject({ status: 403, body: {
        code: "browser_run_forbidden", error: "The current run does not own this Browser session.",
      } });
      expect((await probe(ids.agentToken).send({}))).toMatchObject({ status: 403, body: {
        code: "browser_run_credential_required", error: "Rudder Browser tools require a run-scoped runtime credential.",
      } });
      const expired = await probe(expiredToken(token())).send({});
      if (mode === "required") {
        expect(expired).toMatchObject({ status: 401, body: { reason: "unauthorized" } });
      } else {
        expect(expired).toMatchObject({ status: 403, body: { error: "Agent access required" } });
      }
      expect((await probe().set("x-rudder-run-id", otherRunId).send({}))).toMatchObject({
        status: 403, body: { code: "agent_run_context_mismatch" },
      });
      const mcpEnv = { RUDDER_API_URL: target, RUDDER_API_KEY: token(),
        RUDDER_AGENT_ID: ids.agentId, RUDDER_ORG_ID: ids.orgId, RUDDER_RUN_ID: runId };
      const setBrowserEnabled = (enabled: boolean) => request(target).patch("/api/instance/settings/browser").send({ enabled });
      await withBrowserMcp(mcpEnv, async (waitForExit, isAlive) => {
        await delay(5_500);
        expect(isAlive()).toBe(true);
        expect((await setBrowserEnabled(false)).status).toBe(200);
        await waitForExit();
      });
      expect((await setBrowserEnabled(true)).status).toBe(200);
      await withBrowserMcp(mcpEnv, async (waitForExit) => {
        await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, runId));
        await waitForExit();
      });
      const stoppedSnapshot = await snapshot(db, ["instance_settings", "heartbeat_runs", "activity_log"]);
      expect((await probe().send({}))).toMatchObject({ status: 409, body: {
        code: "browser_run_inactive", error: "The current run is no longer active.",
      } });
      expect(await snapshot(db, ["instance_settings", "heartbeat_runs", "activity_log"])).toEqual(stoppedSnapshot);
      const nodeProbes = pathsSeenInNode.filter((candidate) => candidate === pathname);
      if (mode === "required") expect(nodeProbes).toHaveLength(0);
      else expect(nodeProbes.length).toBeGreaterThanOrEqual(16);
    } finally {
      if (server?.listening) {
        const active = server;
        await new Promise<void>((resolve, reject) => {
          active.close((error) => error ? reject(error) : resolve());
          active.closeAllConnections();
        });
      }
      await handle?.close();
    }
  }, 120_000);
});
