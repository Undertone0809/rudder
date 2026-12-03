import {
  preflightManagedExternalMcpBindings,
  RUDDER_MCP_CLIENT_CAPABILITIES_META_KEY,
  RUDDER_MCP_MODERN_PROTOCOL_VERSION,
  RUDDER_MCP_PROTOCOL_VERSION_META_KEY,
} from "@rudderhq/agent-runtime-utils";
import {
  agentCustomIntegrationBindings, agents, customIntegrationTools, heartbeatRuns, mcpConnections,
  mcpOAuthGrants, organizationMemberships, organizationSecrets,
} from "@rudderhq/db";
import { eq, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createLocalAgentJwt, localAgentJwtAuthSettings } from "../agent-auth-jwt.js";
import { createHttpApp, type HttpAppHandle } from "../bootstrap/create-http-app.js";
import { nativeIdentityIngressFixture } from "./helpers/native-identity-ingress.js";
import { database, identities, snapshot } from "./visibility-read-fixture.js";

const modern = { _meta: {
  [RUDDER_MCP_PROTOCOL_VERSION_META_KEY]: RUDDER_MCP_MODERN_PROTOCOL_VERSION,
  [RUDDER_MCP_CLIENT_CAPABILITIES_META_KEY]: {},
} };
const toolPrefix = "external.synthetic-catalog.tool_";

it.skipIf(process.env.RUDDER_MANAGED_MCP_TOOLS_REAL_ENTRY !== "1").each(["off", "required"] as const)(
  "lists the current scoped Managed MCP catalog through the %s public API",
  async (mode) => {
    const home = await mkdtemp(join(tmpdir(), "rudder-managed-mcp-tools-"));
    vi.stubEnv("RUDDER_HOME", home);
    vi.stubEnv("RUDDER_AGENT_JWT_SECRET", randomBytes(32).toString("hex"));
    let fixture: Awaited<ReturnType<typeof database>> | undefined;
    let handle: HttpAppHandle | undefined;
    let server: Server | undefined;
    try {
      fixture = await database();
      const { db } = fixture;
      const { orgId, agentId, agentToken, boardToken, userId, foreign } = await identities(db);
      const stdioFixture = fileURLToPath(new URL("../services/mcp/__fixtures__/stdio-server.mjs", import.meta.url));
      const [connection] = await db.insert(mcpConnections).values({
        orgId, name: "synthetic-catalog", displayName: "Synthetic Catalog",
        provider: "custom", transport: "stdio", status: "active",
        safeConfig: { command: process.execPath, args: [stdioFixture], toolAllowlist: ["inspect"] },
      }).returning();
      const tools = await db.insert(customIntegrationTools).values(Array.from({ length: 53 }, (_, order) => {
        const index = (order * 17) % 53;
        const name = `${toolPrefix}${String(index).padStart(2, "0")}`;
        return { ...(index === 51 ? { id: "abcdef00-0000-4000-8000-000000000051" } : {}),
          orgId, connectionId: connection!.id, externalToolName: index === 0 ? "inspect" : name, rudderToolName: name,
          inputSchema: { type: "object" }, capabilityClass: index === 50 ? "normal_write" : "read" };
      })).returning();
      tools.sort((left, right) => left.rudderToolName.localeCompare(right.rudderToolName));
      const [binding] = await db.insert(agentCustomIntegrationBindings).values({
        orgId, agentId, connectionId: connection!.id, accessMode: "full",
        enabledToolIds: tools.map(({ id }) => id),
      }).returning();
      const policy = { bindingId: binding!.id, accessMode: "full",
        toolPolicy: { mode: "allowlist", allowedToolNames: tools.slice(0, 52).map(({ rudderToolName }) => rudderToolName) } };
      const [run] = await db.insert(heartbeatRuns).values({
        orgId, agentId, status: "running", invocationSource: "on_demand",
        contextSnapshot: { managedMcpPolicySnapshot: [policy] },
      }).returning();
      const [foreignAgent] = await db.insert(agents).values({ orgId: foreign, name: "Other Agent", role: "general" }).returning();
      const [foreignRun] = await db.insert(heartbeatRuns).values({
        orgId: foreign, agentId: foreignAgent!.id, status: "running", invocationSource: "on_demand",
      }).returning();
      const jwt = localAgentJwtAuthSettings();
      server = createServer((req, res) => {
        if (handle) handle.app(req, res);
        else res.writeHead(503).end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const serverPort = (server.address() as AddressInfo).port;
      const nodeUpstream = `http://127.0.0.1:${serverPort}`;
      const authorizationKey = randomBytes(32).toString("hex");
      const options: Parameters<typeof createHttpApp>[1] = {
        uiMode: "none",
        serverPort,
        storageService: {} as never,
        deploymentMode: "local_trusted",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
        authReady: true,
        companyDeletionEnabled: false,
        databaseUrl: fixture.url,
        rustFoundationBinaryPath: process.env.RUDDER_SERVER_FOUNDATION_PATH,
        rustFoundationActorEnvelopeKey: randomBytes(32).toString("hex"),
        ...(mode === "required" ? {
          rustPublicIngressAuthKey: authorizationKey,
          rustPublicIngress: {
            listenAddr: "127.0.0.1:0",
            nodeUpstream,
            authorizationKey,
            deploymentMode: "local_trusted",
            identityAuth: { ...nativeIdentityIngressFixture(true).identityAuth,
              agentJwtSecret: jwt.secret, agentJwtIssuer: jwt.issuer, agentJwtAudience: jwt.audience },
          },
        } : {}),
      };
      handle = await createHttpApp(db, options);
      if (mode === "required") await handle.waitForPublicIngressReady?.();
      const publicUrl = mode === "required" ? handle.publicIngressBaseUrl! : nodeUpstream;
      const token = createLocalAgentJwt(agentId, orgId, "codex_local", run!.id)!;
      const preflight = () => preflightManagedExternalMcpBindings({ managedExternalMcpBindings: [{
        ...policy, serverName: "synthetic-catalog", required: true, startupTimeoutMs: 5_000, toolTimeoutMs: 5_000,
      }] }, { RUDDER_API_URL: publicUrl, RUDDER_API_KEY: token });
      const rpc = (method: string, params: Record<string, unknown>, bearer = token) =>
        request(publicUrl).post(`/api/mcp/runtime/bindings/${binding!.id}`)
          .set("authorization", `Bearer ${bearer}`)
          .send({ jsonrpc: "2.0", ...(method === "notifications/initialized" ? {} : { id: 1 }), method, params });

      expect((await rpc("initialize", { protocolVersion: "2025-06-18" })).body.result.protocolVersion).toBe("2025-06-18");
      expect((await rpc("notifications/initialized", {})).status).toBe(202);
      expect(await preflight()).toMatchObject([{ bindingId: binding!.id }]);
      expect((await rpc("tools/list", {})).body.result.tools).toHaveLength(52);
      const first = (await rpc("tools/list", modern)).body.result;
      expect(first.tools).toHaveLength(50);
      expect(first.tools.map(({ name }: { name: string }) => name)).toEqual(tools.slice(0, 50).map(({ rudderToolName }) => rudderToolName));
      expect(first.cacheScope).toBe("private");
      const second = (await rpc("tools/list", { ...modern, cursor: first.nextCursor })).body.result;
      expect(second.tools.map(({ name }: { name: string }) => name)).toEqual([`${toolPrefix}50`, `${toolPrefix}51`]);
      expect(second.nextCursor).toBeUndefined();
      expect((await rpc("tools/list", { ...modern, cursor: "invalid" })).body.error.code).toBe(-32602);
      expect((await rpc("tools/list", { cursor: "invalid" })).body.result.tools).toHaveLength(52);
      expect((await rpc("tools/call", { name: `${toolPrefix}00`, arguments: {} })).body.result.content)
        .toEqual([{ type: "text", text: "ok" }]);
      expect((await rpc("tools/list", {}, agentToken)).status).toBe(403);
      const foreignContext = createLocalAgentJwt(agentId, orgId, "codex_local", foreignRun!.id)!;
      expect((await rpc("tools/list", {}, foreignContext)).body.error.code).toBe(-32001);

      const storedToolIds = tools.map(({ id }) => id);
      await db.update(agentCustomIntegrationBindings).set({
        enabledToolIds: storedToolIds.map((id, index) => index === 51 ? id.toUpperCase() : id),
      }).where(eq(agentCustomIntegrationBindings.id, binding!.id));
      expect((await rpc("tools/list", {})).body.result.tools).toHaveLength(51);
      await db.update(agentCustomIntegrationBindings).set({ enabledToolIds: [...storedToolIds, "invalid-uuid"] })
        .where(eq(agentCustomIntegrationBindings.id, binding!.id));
      expect((await rpc("tools/list", {})).body.error).toEqual({ code: -32603, message: "Internal error" });
      await db.update(agentCustomIntegrationBindings).set({ enabledToolIds: storedToolIds })
        .where(eq(agentCustomIntegrationBindings.id, binding!.id));

      await db.update(customIntegrationTools).set({ removedAt: new Date() }).where(eq(customIntegrationTools.id, tools[51]!.id));
      expect((await rpc("tools/list", {})).body.result.tools).toHaveLength(51);

      const catalogTransaction = async () => {
        const [row] = await db.execute(sql`SELECT wait_event_type FROM pg_stat_activity
          WHERE xact_start IS NOT NULL AND query LIKE 'SELECT c.id::text AS connection_id%'`);
        return row;
      };
      await db.update(organizationMemberships).set({ membershipRole: "owner" }).where(eq(organizationMemberships.orgId, orgId));
      const auditLocked = Promise.withResolvers<void>();
      const releaseAudit = Promise.withResolvers<void>();
      const auditBarrier = db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE activity_log IN SHARE MODE`);
        auditLocked.resolve();
        await releaseAudit.promise;
      });
      await Promise.race([auditLocked.promise, auditBarrier]);
      const rename = request(publicUrl).patch(`/api/orgs/${orgId}/mcp/connections/${connection!.id}`)
        .set("authorization", `Bearer ${boardToken}`).send({ displayName: "Renamed Synthetic Catalog" })
        .then((response) => response);
      try {
        // The normal rename holds the connection lock while inserting its audit event.
        await vi.waitFor(async () => {
          const [writer] = await db.execute(sql`SELECT wait_event_type FROM pg_stat_activity
            WHERE wait_event_type='Lock' AND query LIKE 'insert into "activity_log"%'`);
          expect(writer?.wait_event_type).toBe("Lock");
        });
        const blocked = rpc("tools/list", {}).then((response) => response.body);
        await vi.waitFor(async () => expect((await catalogTransaction())?.wait_event_type).toBe("Lock"));
        expect((await blocked).error).toEqual({ code: -32603, message: "Internal error" });
        await vi.waitFor(async () => expect(await catalogTransaction()).toBeUndefined());
      } finally {
        releaseAudit.resolve();
        await Promise.all([auditBarrier, rename]);
      }
      const renamed = await rename;
      expect(renamed.status, renamed.text).toBe(200);
      expect(renamed.body.displayName).toBe("Renamed Synthetic Catalog");
      expect((await rpc("tools/list", {})).body.result.tools).toHaveLength(51);

      const [secret] = await db.insert(organizationSecrets).values({ orgId, name: "synthetic-catalog", provider: "local_encrypted" }).returning();
      await db.update(mcpConnections).set({ provider: "linear", accessMode: "read_only" }).where(eq(mcpConnections.id, connection!.id));
      await db.update(agentCustomIntegrationBindings).set({ accessMode: "read_only" }).where(eq(agentCustomIntegrationBindings.id, binding!.id));
      await db.insert(mcpOAuthGrants).values({ orgId, connectionId: connection!.id, authorizingUserId: userId, credentialSecretId: secret!.id });
      const together = await Promise.all([rpc("tools/list", {}), rpc("tools/list", {})]);
      for (const listed of together) expect(listed.body.result.tools).toHaveLength(50);

      await db.update(organizationMemberships).set({ membershipRole: "member" }).where(eq(organizationMemberships.orgId, orgId));
      const tables = ["mcp_connections", "mcp_oauth_grants", "organization_secrets", "activity_log"];
      const before = await snapshot(db, tables);
      expect((await rpc("tools/list", {})).body.error.code).toBe(-32001);
      expect(await snapshot(db, tables)).toEqual(before);
      await db.update(organizationMemberships).set({ membershipRole: "owner" }).where(eq(organizationMemberships.orgId, orgId));
      expect((await rpc("tools/list", {})).body.result.tools).toHaveLength(50);

      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const revoke = db.transaction(async (tx) => {
        await tx.update(mcpConnections).set({ status: "disabled", enabled: false })
          .where(eq(mcpConnections.id, connection!.id));
        locked.resolve();
        await release.promise;
      });
      await Promise.race([locked.promise, revoke]);
      const concurrent = rpc("tools/list", {}).then((response) => response.body);
      try {
        await vi.waitFor(async () => expect((await catalogTransaction())?.wait_event_type).toBe("Lock"));
      } finally {
        release.resolve();
        await revoke;
      }
      expect((await concurrent).error.code).toBe(-32001);
      expect(await snapshot(db, ["mcp_oauth_grants", "organization_secrets", "activity_log"]))
        .toEqual(Object.fromEntries(Object.entries(before).filter(([key]) => key !== "mcp_connections")));
      await db.update(mcpConnections).set({ status: "active", enabled: true }).where(eq(mcpConnections.id, connection!.id));
      expect((await rpc("tools/list", {})).body.result.tools).toHaveLength(50);
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run!.id));
      expect((await rpc("tools/list", {})).body.error.code).toBe(-32001);
      await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run!.id));
      expect((await rpc("tools/list", {})).body.result.tools).toHaveLength(50);
      const revoked = await request(publicUrl).delete(`/api/agents/${agentId}/mcp-connections/${connection!.id}`)
        .set("authorization", `Bearer ${boardToken}`);
      expect(revoked.status, revoked.text).toBe(200);
      const tracked = [...tables, "agent_custom_integration_bindings"];
      const afterRevocation = await snapshot(db, tracked);
      expect((await rpc("tools/list", {})).body.error.code).toBe(-32001);
      expect(await preflight()).toEqual([]);
      expect(await snapshot(db, tracked)).toEqual(afterRevocation);

      const staleFoundation = process.env.RUDDER_MANAGED_MCP_STALE_FOUNDATION_PATH;
      if (staleFoundation) {
        await handle.close();
        handle = undefined;
        await expect(createHttpApp(db, { ...options, rustFoundationBinaryPath: staleFoundation }))
          .rejects.toThrow("Rust Managed MCP catalog authority was not confirmed");
        expect(await snapshot(db, tracked)).toEqual(afterRevocation);
      }
    } finally {
      try {
        if (server?.listening) {
          const active = server;
          await new Promise<void>((resolve, reject) => {
            active.close((error) => error ? reject(error) : resolve());
            active.closeAllConnections();
          });
        }
        await handle?.close();
      } finally {
        try {
          await fixture?.close();
        } finally {
          vi.unstubAllEnvs();
          await rm(home, { recursive: true, force: true });
        }
      }
    }
  },
  60_000,
);
