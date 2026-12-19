import { resolveRudderNativeTarget } from "@rudderhq/shared";
import type { Request } from "express";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAutomationChatTerminalBridge } from "./automation-chat-terminal-bridge.js";
import {
  buildRustAgentCreateCommand,
  createRustActorEnvelope,
  createRustFoundationBridge,
  type RustFoundationBridge,
  type RustPublicIngressOptions,
} from "./rust-foundation-bridge.js";

describe("Rust Agent create command boundary", () => {
  it("copies only server-owned AgentCore fields and never forwards client pseudo-fields", () => {
    const command = buildRustAgentCreateCommand("org-1", {
      name: "Prepared",
      role: "engineer",
      title: null,
      capabilities: null,
      agentRuntimeType: "claude_local",
      agentRuntimeConfig: { model: "safe" },
      runtimeConfig: {},
      budgetMonthlyCents: 100,
      permissions: { canCreateAgents: true, canManageSkills: true },
      metadata: { source: "test" },
      desiredSkills: ["org:org-1/skill"],
      nodeOwned: {
        normalizedAgentRuntimeConfig: { model: "safe" },
        avatarIcon: "oreo:bloom:rose-milk:10000000-0000-4000-8000-000000000001",
        instructionsBundle: {
          entryFile: "SOUL.md",
          files: { "SOUL.md": "# prepared" },
          clearLegacyPromptTemplate: true,
        },
      },
    });

    expect(command).toEqual({
      operation: "create",
      orgId: "org-1",
      input: expect.objectContaining({
        name: "Prepared",
        role: "engineer",
        desiredSkills: ["org:org-1/skill"],
        nodeOwned: expect.objectContaining({ avatarIcon: expect.stringContaining("oreo:") }),
      }),
    });
    expect(command.input).not.toHaveProperty("icon");
    expect(command.input).not.toHaveProperty("status");
    expect(command.input).not.toHaveProperty("secret");
    expect(command.input.nodeOwned).not.toHaveProperty("secret");
  });
});

vi.mock("node:url", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:url")>();
  return { ...actual, fileURLToPath: vi.fn(actual.fileURLToPath) };
});

type FixtureMode = "invalid" | "not-ready" | "ready" | "ignore-term" | "public-ready" | "public-local-account" | "delayed"
  | "recovery-complete" | "recovery-failed" | "old-oauth-expiry" | "old-automation-terminal"
  | "old-private" | "old-public" | "old-browser-private" | "old-browser-public" | "old-automation-delete" | "old-trigger-update" | "old-trigger-delete" | "old-trigger-rotate" | "old-approval-public" | "old-outbox-public"
  | "stream-missing-terminal" | "stream-bad-checksum" | "stream-transport-error"
  | "stream-invalid-json" | "stream-invalid-frame" | "stream-invalid-utf8"
  | "stream-wrong-content-type" | "stream-count-mismatch";

type Fixture = {
  binaryPath: string;
  modePath: string;
  pidPath: string;
  envPath: string;
  requestPath: string;
  setMode(mode: FixtureMode): Promise<void>;
  readEnv(): Promise<Record<string, string>>;
  readPid(): Promise<number>;
  readRequest(): Promise<{
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }>;
  remove(): Promise<void>;
};

const activeBridges = new Set<RustFoundationBridge>();
const activeFixtures = new Set<Fixture>();

function fixtureSource(modePath: string, pidPath: string, envPath: string, requestPath: string) {
  return `#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const crypto = require("node:crypto");
const mode = fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim();
fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(envPath)}, JSON.stringify(process.env));
let server = null;
let publicServer = null;
const shutdown = () => {
  publicServer?.closeAllConnections?.();
  publicServer?.close();
  if (!server) {
    process.exit(0);
    return;
  }
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", () => {
  if (mode !== "ignore-term") shutdown();
});
if (mode === "invalid") {
  process.stdout.write("not-json\\n");
} else {
  server = http.createServer((req, res) => {
    if (req.url?.endsWith("/mcp-oauth-expiry")) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        fs.writeFileSync(${JSON.stringify(requestPath)}, JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }));
        res.statusCode = 204;
        res.end();
      });
      return;
    }
    if (req.url === "/readyz") {
      res.statusCode = mode === "not-ready" ? 503 : 200;
      res.end(mode === "not-ready" ? "not ready" : "ready");
      return;
    }
    const automationDelete = req.url === "/internal/automation-delete" || req.url === "/internal/automation-trigger-delete";
    if (req.url === "/internal/browser/liveness" || req.url === "/internal/run-workspace-ordinary-update" || req.url === "/internal/agent-core" || req.url?.includes("/goal-reads") || req.url?.includes("/workspace/backup-reads") || req.url?.includes("/cost-reads") || req.url?.includes("/project-reads") || req.url?.includes("/members") || req.url?.includes("/workspace/backups") || req.url?.includes("/branding") || req.url?.includes("/goal-set") || req.url?.includes("/resources/") || req.url?.endsWith("/activity-create") || automationDelete || req.url === "/internal/automation-trigger-update" || req.url === "/internal/automation-trigger-rotate-secret" || req.method === "DELETE" || (req.method === "POST" && req.url?.endsWith("/projects"))) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        fs.writeFileSync(${JSON.stringify(requestPath)}, JSON.stringify({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
        if (req.url?.includes("/workspace/backups")) {
          const rowFrame = JSON.stringify({ type: "backup", backup: { id: "fixture-backup" } }) + "\\n";
          const checksum = crypto.createHash("sha256").update(rowFrame, "utf8").digest("hex");
          res.setHeader("content-type", "application/x-rudder-workspace-backup-list+ndjson");
          if (mode === "stream-wrong-content-type") {
            res.setHeader("content-type", "application/json");
            res.end(rowFrame);
            return;
          }
          if (mode === "stream-invalid-json") {
            res.end("{not-json}\\n");
            return;
          }
          if (mode === "stream-invalid-frame") {
            res.end(JSON.stringify({ type: "backup", backup: [] }) + "\\n");
            return;
          }
          if (mode === "stream-invalid-utf8") {
            res.end(Buffer.from([0xff, 0x0a]));
            return;
          }
          if (mode === "stream-transport-error") {
            res.write(rowFrame);
            res.destroy();
            return;
          }
          if (mode === "stream-missing-terminal") {
            res.end(rowFrame);
            return;
          }
          const terminalChecksum = mode === "stream-bad-checksum" ? "0".repeat(64) : checksum;
          const terminalCount = mode === "stream-count-mismatch" ? 2 : 1;
          const finish = () => res.end(rowFrame + JSON.stringify({ type: "end", count: terminalCount, sha256: terminalChecksum }) + "\\n");
          if (mode === "delayed") setTimeout(finish, 75);
          else finish();
          return;
        }
        if (req.url === "/internal/automation-trigger-rotate-secret") {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ trigger: { id: "fixture-trigger" } }));
          return;
        }
        if (automationDelete) {
          const finish = () => { res.statusCode = 204; res.end(); };
          if (mode === "delayed") setTimeout(finish, 75);
          else finish();
          return;
        }
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && !req.url?.includes("/project-reads") && !req.url?.includes("/cost-reads") && !req.url?.includes("/workspace/backup-reads") && !req.url?.includes("/goal-reads")) res.statusCode = 201;
        const finish = () => res.end(JSON.stringify({ status: "accepted" }));
        if (mode === "delayed") setTimeout(finish, 75);
        else finish();
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") process.exit(2);
    const receipt = {
      boundAddr: "127.0.0.1:" + address.port,
      publicListener: false,
      productWriteAuthority: false,
      ...(mode === "old-private" || mode === "old-public" ? {} : {
        privateMutationAuthorities: [
          "activity_create",
          ...(mode === "old-automation-terminal" ? [] : ["automation_chat_terminal"]),
          ...(mode === "old-oauth-expiry" ? [] : ["mcp_oauth_session_expiry"]),
          ...(mode === "old-automation-delete" ? [] : ["automation_delete"]),
          ...(mode === "old-trigger-update" ? [] : ["automation_trigger_update"]),
          ...(mode === "old-trigger-delete" ? [] : ["automation_trigger_delete"]),
          ...(mode === "old-trigger-rotate" ? [] : ["automation_trigger_rotate_secret"]),
        ],
      }),
      ...(mode.startsWith("old-browser-") ? {} : { readOnlyAuthorities: ["browser_liveness"] }),
      ...(process.env.RUDDER_NATIVE_RECONCILE_STARTUP_WORKSPACE_SERVICES === "true" && mode.startsWith("recovery-")
        ? { startupWorkspaceServicesReconciled: mode === "recovery-complete" ? 2 : null }
        : {}),
    };
    const emit = () => process.stdout.write(JSON.stringify(receipt) + "\\n");
    if (["public-ready", "public-local-account", "old-public", "old-browser-public", "old-approval-public", "old-outbox-public"].includes(mode)) {
      publicServer = http.createServer((req, res) => res.end("ready"));
      publicServer.listen(0, "127.0.0.1", () => {
        receipt.publicIngress = { boundAddr: "127.0.0.1:" + publicServer.address().port, publicListener: true };
        if (mode !== "old-approval-public") receipt.publicIngress.approvalLifecycleWrites = true;
        if (mode !== "old-outbox-public") receipt.publicIngress.organizationMutationOutbox = true;
        if (mode === "public-local-account") {
          receipt.publicIngress.localAccountLifecycle = {
            authority: "rust", protocolVersion: 1,
            routes: ["/api/auth/local-exchange", "/api/auth/local-offline", "/api/auth/local-claim", "/api/auth/local-signout-all"],
          };
        }
        emit();
      });
    } else emit();
  });
}
setInterval(() => {}, 1000);
`;
}

async function createFixture(initialMode: FixtureMode, executable = true): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "rudder-rust-foundation-bridge-"));
  const binaryPath = join(root, "fixture-server-foundation");
  const modePath = join(root, "mode");
  const pidPath = join(root, "pid");
  const envPath = join(root, "env.json");
  const requestPath = join(root, "request.json");
  await writeFile(modePath, `${initialMode}\n`, "utf8");
  await writeFile(binaryPath, fixtureSource(modePath, pidPath, envPath, requestPath), "utf8");
  await chmod(binaryPath, executable ? 0o755 : 0o644);
  const fixture: Fixture = {
    binaryPath,
    modePath,
    pidPath,
    envPath,
    requestPath,
    setMode: (mode) => writeFile(modePath, `${mode}\n`, "utf8"),
    readEnv: async () => JSON.parse(await readFile(envPath, "utf8")) as Record<string, string>,
    readPid: async () => Number((await readFile(pidPath, "utf8")).trim()),
    readRequest: async () => JSON.parse(await readFile(requestPath, "utf8")) as {
      method: string;
      url: string;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    },
    remove: () => rm(root, { recursive: true, force: true }),
  };
  activeFixtures.add(fixture);
  return fixture;
}

function createBridge(
  fixture: Fixture,
  options: {
    mode?: "off" | "shadow" | "required";
    organizationBrandingMode?: "off" | "shadow" | "required";
    projectGoalSetMode?: "off" | "shadow" | "required";
    publicIngress?: RustPublicIngressOptions;
    requestTimeoutMs?: number;
    workspaceBackupListTimeoutMs?: number;
  } = {},
) {
  const bridge = createRustFoundationBridge({
    databaseUrl: "postgres://bridge-test",
    mode: options.mode ?? "required",
    organizationBrandingMode: options.organizationBrandingMode ?? "off",
    projectGoalSetMode: options.projectGoalSetMode ?? "off",
    binaryPath: fixture.binaryPath,
    actorEnvelopeKey: "bridge-test-secret",
    requestTimeoutMs: options.requestTimeoutMs ?? 25,
    workspaceBackupListTimeoutMs: options.workspaceBackupListTimeoutMs,
    publicIngress: options.publicIngress,
  });
  activeBridges.add(bridge);
  return bridge;
}

type ExpectedEnvelopeInput = Omit<
  Parameters<typeof createRustActorEnvelope>[0],
  "secret" | "requestId" | "nonce" | "nowSeconds"
>;

function expectEnvelopeSignedWith(
  captured: Awaited<ReturnType<Fixture["readRequest"]>>,
  expected: ExpectedEnvelopeInput,
  secret: string,
) {
  const envelope = JSON.parse(String(captured.headers["x-rudder-actor-envelope"]));
  expect(envelope).toEqual(createRustActorEnvelope({
    ...expected,
    secret,
    requestId: envelope.requestId,
    nonce: envelope.nonce,
    nowSeconds: envelope.expiresAt - 60,
  }));
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`process ${pid} did not exit within ${timeoutMs}ms`);
}

afterEach(async () => {
  await Promise.allSettled([...activeBridges].map((bridge) => bridge.close()));
  activeBridges.clear();
  await Promise.all([...activeFixtures].map((fixture) => fixture.remove()));
  activeFixtures.clear();
});

describe("rust foundation bridge lifecycle", () => {

  it("sends typed Agent create commands through the private AgentCore route", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture);
    const actor = { type: "board" as const, userId: "local-board", source: "local_implicit" as const, sessionId: "local-implicit" };
    const command = buildRustAgentCreateCommand("org-1", {
      role: "engineer",
      agentRuntimeType: "claude_local",
      agentRuntimeConfig: {},
      runtimeConfig: {},
      budgetMonthlyCents: 0,
      permissions: { canCreateAgents: true, canManageSkills: true },
      nodeOwned: { normalizedAgentRuntimeConfig: {}, avatarIcon: "oreo:bloom:rose-milk:10000000-0000-4000-8000-000000000001" },
    });

    const response = await bridge.agentCreate!(actor, command);
    const captured = await fixture.readRequest();
    expect(response.status).toBe(201);
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/internal/agent-core");
    const body = JSON.parse(captured.body);
    expect(body.operation).toBe("create");
    expect(body.orgId).toBe("org-1");
    expect(body.input.nodeOwned.avatarIcon).toContain("oreo:");
    expect(body.homeDirectory).toBe(homedir());
    expect(body.processWorkingDirectory).toBe(process.cwd());
    expect(body.instructionsHost).toMatchObject({
      instanceRoot: expect.any(String),
      workspaceHome: expect.any(String),
      previousDocumentsRoot: expect.any(String),
      hostname: hostname(),
    });
    expectEnvelopeSignedWith(captured, {
      actor,
      organizationId: "agent-core",
      method: "POST",
      path: "/internal/agent-core",
      action: "agent.core.execute",
      body: Buffer.from(captured.body),
      allowAnonymous: true,
    }, "bridge-test-secret");
  });

  it("sends typed Agent instruction operations with signed host facts", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture);
    const actor = {
      type: "board" as const,
      userId: "local-board",
      source: "local_implicit" as const,
      sessionId: "local-implicit",
    };

    const response = await bridge.agentInstructions!(actor, {
      operation: "instructions-file-put",
      orgId: "org-1",
      id: "agent-1",
      query: { path: "SOUL.md" },
      input: { path: "SOUL.md", content: "# Agent\n" },
    });

    const captured = await fixture.readRequest();
    expect(response.status).toBe(201);
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/internal/agent-core");
    const body = JSON.parse(captured.body);
    expect(body).toMatchObject({
      operation: "instructions-file-put",
      orgId: "org-1",
      id: "agent-1",
      query: { path: "SOUL.md" },
      input: { path: "SOUL.md", content: "# Agent\n" },
      deploymentMode: "authenticated",
    });
    expect(body.homeDirectory).toBe(homedir());
    expect(body.processWorkingDirectory).toBe(process.cwd());
    expect(body.instructionsHost).toMatchObject({
      instanceRoot: expect.any(String),
      workspaceHome: expect.any(String),
      previousDocumentsRoot: expect.any(String),
      hostname: hostname(),
    });
    expectEnvelopeSignedWith(captured, {
      actor,
      organizationId: "agent-core",
      method: "POST",
      path: "/internal/agent-core",
      action: "agent.core.execute",
      body: Buffer.from(captured.body),
      allowAnonymous: true,
    }, "bridge-test-secret");
  });

  it("signs only a metadata stringify RangeError as a deferred encoding failure", async () => {
    const fixture = await createFixture("ready"); const bridge = createBridge(fixture);
    const actor = { type: "board" as const, userId: "local-board", source: "local_implicit" as const, sessionId: "local-implicit" };
    const metadata = JSON.parse('{"deep":' + '['.repeat(10_000) + '0' + ']'.repeat(10_000) + '}');
    expect(() => JSON.stringify(metadata)).toThrow(RangeError);
    await bridge.runWorkspaceOrdinaryUpdate!(actor, { id: "workspace", input: { metadata } });
    const captured = await fixture.readRequest(); const body = JSON.parse(captured.body);
    expect(body.input.metadata).toBeNull(); expect(body.metadataSerializationFailed).toBe(true);
    expect(Object.hasOwn(body, "metadataJsonBase64")).toBe(false);
    expect(() => JSON.stringify(metadata)).toThrow(RangeError);
    expectEnvelopeSignedWith(captured, { actor, organizationId: "run-workspace-ordinary-update", method: "POST",
      path: "/internal/run-workspace-ordinary-update", action: "run_workspace.ordinary_update", body: Buffer.from(captured.body), allowAnonymous: true }, "bridge-test-secret");
    const broken = { toJSON() { throw new TypeError("synthetic non-RangeError"); } };
    await expect(bridge.runWorkspaceOrdinaryUpdate!(actor, { id: "workspace", input: { metadata: broken } })).rejects.toThrow(TypeError);
  });


  it.each([null, {}, { value: "\ud800", literal: "\\ud800", pair: "😀", number: 1e20 }])(
    "signs the exact ordinary metadata sidecar and legacy TEXT encoding: %j", async (metadata) => {
      const fixture = await createFixture("ready"); const bridge = createBridge(fixture);
      const actor = { type: "board" as const, userId: "local-board", source: "local_implicit" as const, sessionId: "local-implicit" };
      const input = { id: "workspace", input: { cleanupReason: "\ud800\udfff\ud800", metadata } };
      await bridge.runWorkspaceOrdinaryUpdate!(actor, input);
      const captured = await fixture.readRequest(); const body = JSON.parse(captured.body);
      expect(body.input.metadata).toBeNull();
      expect(body.input.cleanupReason).toBe(Buffer.from(input.input.cleanupReason, "utf8").toString("utf8"));
      expect(Buffer.from(body.metadataJsonBase64, "base64").toString("utf8")).toBe(JSON.stringify(metadata));
      expect(input.input.metadata).toEqual(metadata);
      expectEnvelopeSignedWith(captured, { actor, organizationId: "run-workspace-ordinary-update", method: "POST",
        path: "/internal/run-workspace-ordinary-update", action: "run_workspace.ordinary_update", body: Buffer.from(captured.body), allowAnonymous: true }, "bridge-test-secret");
    });

  it("binds workspace backup listing to the Board actor, organization and private Rust route", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture);
    const orgId = "organization-backup-list";
    const actor = {
      type: "board" as const,
      userId: "board-user",
      source: "local_implicit" as const,
      sessionId: "board-session",
      authEpoch: 7,
    };
    const req = { actor } as unknown as Request;

    await bridge.start();
    const response = await bridge.workspaceBackupList(req, orgId);
    const captured = await fixture.readRequest();
    const requestPath = `/internal/orgs/${encodeURIComponent(orgId)}/workspace/backups`;

    expect(response.status).toBe(200);
    expect(response.contentType).toBe("application/json");
    expect(JSON.parse(response.body.toString("utf8"))).toEqual({ backups: [{ id: "fixture-backup" }] });
    expect(captured.method).toBe("GET");
    expect(captured.url).toBe(requestPath);
    expectEnvelopeSignedWith(captured, {
      actor,
      organizationId: orgId,
      method: "GET",
      path: requestPath,
      action: "organization.workspace.backups.list",
      body: Buffer.alloc(0),
    }, "bridge-test-secret");
  });

  it.each([
    "stream-missing-terminal",
    "stream-bad-checksum",
    "stream-transport-error",
    "stream-invalid-json",
    "stream-invalid-frame",
    "stream-invalid-utf8",
    "stream-wrong-content-type",
    "stream-count-mismatch",
  ] as const)("rejects %s before exposing a partial public response", async (mode) => {
    const fixture = await createFixture(mode);
    const bridge = createBridge(fixture, { requestTimeoutMs: 1_000 });
    const req = {
      actor: {
        type: "board" as const,
        userId: "board-user",
        source: "local_implicit" as const,
        sessionId: "board-session",
        authEpoch: 7,
      },
    } as unknown as Request;

    await bridge.start();
    await expect(bridge.workspaceBackupList(req, "organization-backup-list"))
      .rejects.toMatchObject({ code: "request_failed" });
  });

  it("uses the dedicated workspace-backup-list timeout without extending Project creation", async () => {
    const fixture = await createFixture("delayed");
    const bridge = createBridge(fixture, {
      projectGoalSetMode: "required",
      requestTimeoutMs: 20,
      workspaceBackupListTimeoutMs: 500,
    });
    const actor = {
      type: "board" as const,
      userId: "board-user",
      source: "local_implicit" as const,
      sessionId: "board-session",
      authEpoch: 7,
    };

    await bridge.start();
    await expect(bridge.workspaceBackupList({ actor } as unknown as Request, "organization-backup-list"))
      .resolves.toMatchObject({ status: 200 });
    await expect(bridge.projectCreate(
      actor,
      "organization-project-create",
      { name: "slow project" },
      "idempotency-key",
      {},
      { organizationWorkspaceRoot: "/tmp/org", projectCreateStateRoot: "/tmp/state" },
    )).rejects.toMatchObject({ code: "request_failed" });
  });

  it("fails delayed workspace-backup-list requests at their configured timeout", async () => {
    const fixture = await createFixture("delayed");
    const bridge = createBridge(fixture, { requestTimeoutMs: 500, workspaceBackupListTimeoutMs: 20 });
    const req = {
      actor: {
        type: "board" as const,
        userId: "board-user",
        source: "local_implicit" as const,
        sessionId: "board-session",
        authEpoch: 7,
      },
    } as unknown as Request;

    await bridge.start();
    await expect(bridge.workspaceBackupList(req, "organization-backup-list"))
      .rejects.toMatchObject({ code: "request_failed" });
  });

  it("does not abort delayed Agent create commits at the bridge request timeout", async () => {
    const fixture = await createFixture("delayed");
    const bridge = createBridge(fixture, { requestTimeoutMs: 20 });
    const actor = {
      type: "board" as const,
      userId: "board-user",
      source: "local_implicit" as const,
      sessionId: "board-session",
      authEpoch: 7,
    };

    await expect(bridge.agentCreate!(actor, buildRustAgentCreateCommand("organization-1", {
      name: "Delayed create",
      role: "general",
      agentRuntimeType: "claude_local",
      agentRuntimeConfig: {},
      runtimeConfig: {},
      budgetMonthlyCents: 0,
      permissions: { canCreateAgents: true, canManageSkills: true },
    }))).resolves.toMatchObject({ status: 201 });
  });

  it("waits for an admitted Activity insert beyond the general bridge deadline", async () => {
    const fixture = await createFixture("delayed");
    const bridge = createBridge(fixture, { requestTimeoutMs: 25 });
    const actor = { type: "board", source: "session", userId: "fixture-user", sessionId: "fixture-session" } as const;
    const input = { credential: { kind: "session" } as const, event: { actorId: "fixture", action: "project.updated" } };
    const response = await bridge.activityCreate!(actor, "fixture-org", input);
    expect(response.status).toBe(201);
    const captured = await fixture.readRequest();
    expect(captured.url).toBe("/internal/orgs/fixture-org/activity-create");
    expect(JSON.parse(captured.body)).toEqual(input);
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "fixture-org", method: "POST", path: captured.url,
      action: "activity.create", body: Buffer.from(captured.body),
    }, "bridge-test-secret");
  });

  it("rejects a Foundation without the Automation terminal writer", async () => {
    const fixture = await createFixture("old-automation-terminal");
    const bridge = createBridge(fixture);
    await expect(bridge.start()).rejects.toMatchObject({
      code: "startup_failed", message: "Rust Automation terminal settlement authority was not confirmed",
    });
    await waitForProcessExit(await fixture.readPid());
  });

  it("reacquires the Foundation listener when retrying the same Automation terminal receipt", async () => {
    const listeners = ["http://127.0.0.1:40100", "http://127.0.0.1:40101"];
    let starts = 0;
    const send = createAutomationChatTerminalBridge({
      ensureStarted: async () => { starts += 1; },
      getBaseUrl: () => listeners[starts - 1] ?? null,
      actorEnvelopeKey: "bridge-test-secret",
    });
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("Foundation exited"))
      .mockResolvedValueOnce(new Response('{"outcome":"applied"}'));
    try {
      const input = {
        orgId: "fixture-org", runId: "fixture-run",
        sourceChatMessageId: "fixture-source", terminalChatMessageId: "fixture-terminal",
      };
      await send(input);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(listeners.map((url) => `${url}/internal/automation-chat-terminal`));
      const [first, second] = fetch.mock.calls.map(([, init]) => init!);
      expect(first!.body).toEqual(second!.body);
      const firstHeaders = new Headers(first!.headers);
      const secondHeaders = new Headers(second!.headers);
      expect(firstHeaders.get("x-rudder-request-id")).not.toBe(secondHeaders.get("x-rudder-request-id"));
    } finally {
      fetch.mockRestore();
    }
  });

  it("binds the Automation deletion command and waits for its outcome", async () => {
    const fixture = await createFixture("delayed");
    const bridge = createBridge(fixture, { requestTimeoutMs: 25 });
    const actor = { type: "agent", source: "agent_key", agentId: "fixture-agent", sessionId: "agent-key:fixture" } as const;
    const input = { automationId: "fixture-automation", credential: { kind: "bearerKey", tokenHash: "a".repeat(64) } as const };
    await expect(bridge.automationDelete!(actor, input)).resolves.toMatchObject({ status: 204, body: Buffer.alloc(0) });
    const captured = await fixture.readRequest();
    expect(captured.url).toBe("/internal/automation-delete");
    expect(JSON.parse(captured.body)).toEqual(input);
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "automation-delete", method: "POST", path: captured.url,
      action: "automation.delete", body: Buffer.from(captured.body),
    }, "bridge-test-secret");
  });

  it("binds trigger deletion to its own signed scope and waits for the result", async () => {
    const fixture = await createFixture("delayed");
    const bridge = createBridge(fixture, { requestTimeoutMs: 25 });
    const actor = { type: "agent", source: "agent_key", agentId: "fixture-agent", sessionId: "agent-key:fixture" } as const;
    const input = { triggerId: "fixture-trigger", credential: { kind: "bearerKey", tokenHash: "a".repeat(64) } as const };
    await expect(bridge.automationTriggerDelete!(actor, input)).resolves.toMatchObject({ status: 204, body: Buffer.alloc(0) });
    const captured = await fixture.readRequest();
    expect(captured.url).toBe("/internal/automation-trigger-delete");
    expect(JSON.parse(captured.body)).toEqual(input);
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "automation-trigger-delete", method: "POST", path: captured.url,
      action: "automation.trigger.delete", body: Buffer.from(captured.body),
    }, "bridge-test-secret");
  });

  it("only withholds trigger deletion when the paired Foundation lacks its private command", async () => {
    const fixture = await createFixture("old-trigger-delete");
    const bridge = createBridge(fixture);
    const actor = { type: "board", source: "local_implicit", userId: "local-board", sessionId: "local-implicit" } as const;
    const credential = { kind: "localImplicit" } as const;
    await expect(bridge.automationTriggerDelete!(actor, { triggerId: "fixture-trigger", credential }))
      .rejects.toThrow("Rust Automation trigger deletion authority was not confirmed");
    await expect(fixture.readRequest()).rejects.toMatchObject({ code: "ENOENT" });
    await expect(bridge.automationTriggerUpdate!(actor, { triggerId: "fixture-trigger", credential, patch: { enabled: false } }))
      .resolves.toMatchObject({ status: 201 });
    await expect(bridge.automationDelete!(actor, { automationId: "fixture-automation", credential }))
      .resolves.toMatchObject({ status: 204 });
  });

  it("binds webhook rotation to the signed operation and the current public URL", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture);
    const actor = { type: "board", source: "local_implicit", userId: "local-board", sessionId: "local-implicit" } as const;
    const input = { triggerId: "fixture-trigger", credential: { kind: "localImplicit" } as const };
    try {
      await bridge.start();
      vi.stubEnv("RUDDER_API_URL", "https://current.example.test");
      await expect(bridge.automationTriggerRotateSecret!(actor, input)).resolves.toMatchObject({ status: 200 });
      const captured = await fixture.readRequest();
      expect(captured.url).toBe("/internal/automation-trigger-rotate-secret");
      expect(JSON.parse(captured.body)).toEqual({ ...input, apiUrl: "https://current.example.test" });
      expectEnvelopeSignedWith(captured, {
        actor, organizationId: "automation-trigger-rotate-secret", method: "POST", path: captured.url,
        action: "automation.trigger.rotate_secret", body: Buffer.from(captured.body),
      }, "bridge-test-secret");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the older Foundation available when only trigger rotation is missing", async () => {
    const fixture = await createFixture("old-trigger-rotate");
    const bridge = createBridge(fixture);
    const actor = { type: "board", source: "local_implicit", userId: "local-board", sessionId: "local-implicit" } as const;
    const input = { triggerId: "fixture-trigger", credential: { kind: "localImplicit" } as const };
    await expect(bridge.automationTriggerRotateSecret!(actor, input))
      .rejects.toThrow("Rust Automation trigger secret rotation authority was not confirmed");
    await expect(fixture.readRequest()).rejects.toMatchObject({ code: "ENOENT" });
    await expect(bridge.automationTriggerDelete!(actor, input)).resolves.toMatchObject({ status: 204 });
  });

  it("rejects a prior private Foundation without Automation deletion authority", async () => {
    const fixture = await createFixture("old-automation-delete");
    const bridge = createBridge(fixture);
    await expect(bridge.start()).rejects.toMatchObject({ code: "startup_failed", message: "Rust Automation deletion authority was not confirmed" });
    await expect(fixture.readRequest()).rejects.toMatchObject({ code: "ENOENT" });
    await waitForProcessExit(await fixture.readPid());
  });

  it("signs the trigger update and waits for its outcome beyond the general bridge deadline", async () => {
    const fixture = await createFixture("delayed");
    const bridge = createBridge(fixture, { requestTimeoutMs: 25 });
    const actor = { type: "board", source: "session", userId: "fixture-user", sessionId: "fixture-session" } as const;
    const input = { triggerId: "fixture-trigger", credential: { kind: "session" } as const, patch: { enabled: false } };

    await expect(bridge.automationTriggerUpdate!(actor, input)).resolves.toMatchObject({ status: 201 });
    const captured = await fixture.readRequest();
    expect(captured.url).toBe("/internal/automation-trigger-update");
    expect(JSON.parse(captured.body)).toEqual(input);
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "automation-trigger-update", method: "POST", path: captured.url,
      action: "automation.trigger_update", body: Buffer.from(captured.body),
    }, "bridge-test-secret");
  });

  it("rejects a stale Foundation before off-ingress trigger updates can write", async () => {
    const fixture = await createFixture("old-trigger-update");
    const bridge = createBridge(fixture);
    await expect(bridge.start()).rejects.toMatchObject({
      code: "startup_failed", message: "Rust Automation trigger update authority was not confirmed",
    });
    await expect(fixture.readRequest()).rejects.toMatchObject({ code: "ENOENT" });
    await waitForProcessExit(await fixture.readPid());
  });

  it.each(["old-private", "old-public"] as const)("rejects a stale %s Foundation before Activity can write", async (mode) => {
    const fixture = await createFixture(mode);
    const bridge = createBridge(fixture, mode === "old-public" ? { publicIngress: {
      listenAddr: "127.0.0.1:0", nodeUpstream: "http://127.0.0.1:3100", authorizationKey: "public-activity-fixture-key-32-bytes",
    } } : {});
    await expect(bridge.start()).rejects.toMatchObject({ code: "startup_failed", message: "Rust Activity write authority was not confirmed" });
    expect(bridge.publicIngressBaseUrl).toBeNull();
    await expect(fixture.readRequest()).rejects.toMatchObject({ code: "ENOENT" });
    await waitForProcessExit(await fixture.readPid());
  });

  it("rejects a Foundation without OAuth expiry authority on its ordinary launch path", async () => {
    const fixture = await createFixture("old-oauth-expiry");
    await expect(createBridge(fixture).start()).rejects.toMatchObject({
      code: "startup_failed",
      message: "Rust managed MCP OAuth session cleanup was not confirmed",
    });
    await waitForProcessExit(await fixture.readPid());
  });

  it("signs an organization-scoped OAuth expiry request with no credential payload", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture);
    const actor = { type: "board", userId: "local-board", source: "local_implicit" } as const;
    await expect(bridge.expireMcpOAuthSessions!(actor, "org-1")).resolves.toBeUndefined();
    const captured = await fixture.readRequest();
    expect(captured.url).toBe("/internal/orgs/org-1/mcp-oauth-expiry");
    expect(captured.body).toBe("");
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "org-1", method: "POST", path: captured.url,
      action: "mcp_oauth.expire_sessions", body: Buffer.alloc(0),
    }, "bridge-test-secret");
  });

  it("restores a crashed Foundation without API traffic or rerunning workspace recovery", async () => {
    const fixture = await createFixture("recovery-complete");
    const bridge = createBridge(fixture);
    await bridge.start(true);
    expect((await fixture.readEnv()).RUDDER_NATIVE_RECONCILE_STARTUP_WORKSPACE_SERVICES).toBe("true");

    const pid = await fixture.readPid();
    process.kill(pid, "SIGKILL");
    await waitForProcessExit(pid);
    await vi.waitFor(async () => expect(await fixture.readPid()).not.toBe(pid), { timeout: 5_000 });

    const actor = { type: "agent", source: "agent_jwt", agentId: "fixture-agent", orgId: "fixture-org",
      runId: "fixture-run", adapterType: "codex_local", credentialExpiresAt: 2_000_000_000 } as const;
    await bridge.browserLiveness!(actor, "local_trusted");
    expect((await fixture.readRequest()).url).toBe("/internal/browser/liveness");
    expect(await fixture.readPid()).not.toBe(pid);
    expect((await fixture.readEnv()).RUDDER_NATIVE_RECONCILE_STARTUP_WORKSPACE_SERVICES).toBeUndefined();
  });

  it("continues when Foundation reports a workspace service recovery failure", async () => {
    const fixture = await createFixture("recovery-failed");
    await expect(createBridge(fixture).start(true)).resolves.toBeUndefined();
  });

  it("rejects a stale Foundation that did not acknowledge workspace service recovery", async () => {
    const fixture = await createFixture("ready");
    await expect(createBridge(fixture).start(true)).rejects.toMatchObject({
      code: "startup_failed",
      message: "Rust startup workspace service recovery was not confirmed",
    });
    await waitForProcessExit(await fixture.readPid());
  });

  it("binds Browser liveness to the verified runtime identity with a fixed private request", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture);
    const actor = { type: "agent", source: "agent_jwt", agentId: "fixture-agent", orgId: "fixture-org",
      runId: "fixture-run", adapterType: "codex_local", credentialExpiresAt: 2_000_000_000 } as const;
    await bridge.browserLiveness!(actor, "local_trusted");
    const captured = await fixture.readRequest();
    expect(captured.url).toBe("/internal/browser/liveness");
    expect(JSON.parse(captured.body)).toEqual({
      deploymentMode: "local_trusted",
      credential: { kind: "agentJwt", orgId: "fixture-org", runId: "fixture-run", adapterType: "codex_local", expiresAt: 2_000_000_000 },
    });
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "browser-liveness", method: "POST", path: captured.url,
      action: "browser.liveness", body: Buffer.from(captured.body),
    }, "bridge-test-secret");
  });

  it.each(["old-browser-private", "old-browser-public"] as const)(
    "rejects a stale %s Foundation before serving Browser liveness",
    async (mode) => {
      const fixture = await createFixture(mode);
      const publicIngress = mode === "old-browser-public"
        ? { listenAddr: "127.0.0.1:0", nodeUpstream: "http://127.0.0.1:3100", authorizationKey: "public-browser-fixture-key-32-bytes" }
        : undefined;
      const bridge = createBridge(fixture, { publicIngress });
      await expect(bridge.start()).rejects.toMatchObject({
        code: "startup_failed",
        message: "Rust Browser liveness authority was not confirmed",
      });
      expect(bridge.publicIngressBaseUrl).toBeNull();
      await expect(fixture.readRequest()).rejects.toMatchObject({ code: "ENOENT" });
      await waitForProcessExit(await fixture.readPid());
    },
  );

  it("requires Approval lifecycle writes only when public identity owns those routes", async () => {
    const fixture = await createFixture("old-approval-public");
    const publicIngress = {
      listenAddr: "127.0.0.1:0",
      nodeUpstream: "http://127.0.0.1:3101",
      authorizationKey: "0123456789abcdef0123456789abcdef",
    };
    const bearerOnly = createBridge(fixture, { publicIngress });
    await bearerOnly.start();
    await bearerOnly.close();

    const managed = createBridge(fixture, { publicIngress: {
      ...publicIngress,
      identityAuth: {
        assertionKey: publicIngress.authorizationKey,
        agentJwtSecret: "test-agent-jwt-secret",
        agentJwtIssuer: "test-issuer",
        agentJwtAudience: "test-audience",
        localImplicitEnabled: true,
      },
    } });
    await expect(managed.start()).rejects.toMatchObject({
      code: "startup_failed",
      message: "Rust public Approval lifecycle authority was not confirmed",
    });
    expect(managed.publicIngressBaseUrl).toBeNull();
    await waitForProcessExit(await fixture.readPid());
    await fixture.setMode("public-ready");
    await managed.start();
    expect(managed.publicIngressBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  it("owns an explicitly requested public listener and clears its identity on shutdown", async () => {
    const fixture = await createFixture("public-ready");
    const publicIngress = {
      listenAddr: "127.0.0.1:0",
      nodeUpstream: "http://127.0.0.1:3101",
      authorizationKey: "0123456789abcdef0123456789abcdef",
      trustedProxies: "192.0.2.1,::1",
      sessionAuth: {
        kind: "better_auth" as const,
        secret: "test-session-secret",
        secureCookie: true,
        assertionKey: "0123456789abcdef0123456789abcdef",
      },
      issueAssetStorage: {
        provider: "local_disk" as const,
        localDiskBaseDir: "/tmp/rudder-issue-assets",
      },
    };
    const bridge = createBridge(fixture, { mode: "off", publicIngress });
    expect(bridge.requiresStartup).toBe(true);
    await bridge.start();
    expect(bridge.publicIngressBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await expect(bridge.waitForPublicIngressReady!()).resolves.toBeUndefined();
    expect(await fixture.readEnv()).toMatchObject({
      RUDDER_NATIVE_PUBLIC_LISTEN: publicIngress.listenAddr,
      RUDDER_NATIVE_NODE_UPSTREAM: publicIngress.nodeUpstream,
      RUDDER_NATIVE_INGRESS_AUTH_KEY: publicIngress.authorizationKey,
      RUDDER_NATIVE_INGRESS_TRUSTED_PROXIES: publicIngress.trustedProxies,
      RUDDER_NATIVE_SESSION_AUTH_MODE: "required",
      RUDDER_NATIVE_SESSION_AUTH_KIND: "better_auth",
      RUDDER_NATIVE_SESSION_AUTH_SECRET: publicIngress.sessionAuth.secret,
      RUDDER_NATIVE_SESSION_COOKIE_SECURE: "true",
      RUDDER_NATIVE_SESSION_ASSERTION_KEY: publicIngress.sessionAuth.assertionKey,
      RUDDER_NATIVE_ISSUE_ASSET_STORAGE_CONFIG: JSON.stringify(publicIngress.issueAssetStorage),
    });
    await bridge.close();
    expect(bridge.publicIngressBaseUrl).toBeNull();
    await expect(bridge.waitForPublicIngressReady!()).rejects.toMatchObject({ code: "not_ready" });
  });

  it("requires the native lifecycle receipt before accepting the selected account writer", async () => {
    for (const mode of ["public-ready", "public-local-account"] as const) {
      const fixture = await createFixture(mode);
      const bridge = createBridge(fixture, { publicIngress: {
        listenAddr: "127.0.0.1:0", nodeUpstream: "http://127.0.0.1:3101",
        authorizationKey: "0123456789abcdef0123456789abcdef",
        sessionAuth: {
          kind: "local_account", secret: "test-session-secret", secureCookie: false,
          assertionKey: "0123456789abcdef0123456789abcdef", websocketCookieFallback: "session",
        },
        localAccountLifecycle: {
          installationId: "test-installation", audience: "test-audience",
          expectedIssuer: "https://identity.example", identityOrigin: "https://identity.example",
        },
      } });
      if (mode === "public-ready") {
        await expect(bridge.start()).rejects.toMatchObject({ code: "startup_failed" });
        expect(bridge.publicIngressBaseUrl).toBeNull();
      } else {
        await expect(bridge.start()).resolves.toBeUndefined();
        expect(bridge.publicIngressBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
      }
      await bridge.close();
    }
  });

  it("rejects a public listener that has not confirmed native runtime health", async () => {
    const fixture = await createFixture("public-ready");
    const bridge = createBridge(fixture, { publicIngress: {
      listenAddr: "127.0.0.1:0", nodeUpstream: "http://127.0.0.1:3101",
      authorizationKey: "0123456789abcdef0123456789abcdef",
      runtimeHealth: {
        version: "1.2.3", instanceId: "default", localEnv: "prod_local",
        runtimeOwnerKind: "cli", deploymentExposure: "private", authReady: true,
        companyDeletionEnabled: false, previewHost: "preview.localhost:3100",
      },
    } });
    await expect(bridge.start()).rejects.toMatchObject({
      code: "startup_failed",
      message: "Rust public runtime health authority was not confirmed",
    });
    expect(bridge.publicIngressBaseUrl).toBeNull();
    await bridge.close();
  });

  it("rejects an older public Foundation before turning off the Node outbox", async () => {
    const fixture = await createFixture("old-outbox-public");
    const bridge = createBridge(fixture, { publicIngress: {
      listenAddr: "127.0.0.1:0", nodeUpstream: "http://127.0.0.1:3101",
      authorizationKey: "0123456789abcdef0123456789abcdef",
      identityAuth: {
        assertionKey: "0123456789abcdef0123456789abcdef",
        agentJwtSecret: "fixture-agent-jwt-secret",
        agentJwtIssuer: "fixture-issuer",
        agentJwtAudience: "fixture-audience",
        localImplicitEnabled: true,
      },
    } });
    await expect(bridge.start()).rejects.toMatchObject({
      code: "startup_failed",
      message: "Rust organization mutation outbox authority was not confirmed",
    });
    expect(bridge.publicIngressBaseUrl).toBeNull();
    await waitForProcessExit(await fixture.readPid());
  });

  it("rejects a listener that did not take ownership of the configured Issue schedule", async () => {
    const fixture = await createFixture("public-ready");
    const bridge = createBridge(fixture, { publicIngress: {
      listenAddr: "127.0.0.1:0", nodeUpstream: "http://127.0.0.1:3101",
      authorizationKey: "0123456789abcdef0123456789abcdef",
      issueScheduleIntervalMs: 30_000,
      identityAuth: {
        assertionKey: "0123456789abcdef0123456789abcdef",
        agentJwtSecret: "fixture-agent-jwt-secret",
        agentJwtIssuer: "fixture-issuer",
        agentJwtAudience: "fixture-audience",
        localImplicitEnabled: true,
      },
    } });
    await expect(bridge.start()).rejects.toMatchObject({
      code: "startup_failed",
      message: "Rust Issue scheduler ownership was not confirmed",
    });
    expect((await fixture.readEnv()).RUDDER_NATIVE_ISSUE_SCHEDULE_INTERVAL_MS).toBe("30000");
    expect(bridge.publicIngressBaseUrl).toBeNull();
    await waitForProcessExit(await fixture.readPid());
  });

  it("rejects a missing, unexpected or wrong public listener instead of accepting private readiness", async () => {
    for (const [mode, listenAddr] of [["ready", "127.0.0.1:0"], ["public-ready", "127.0.0.1:1"]] as const) {
      const fixture = await createFixture(mode);
      const bridge = createBridge(fixture, { publicIngress: {
        listenAddr, nodeUpstream: "http://127.0.0.1:3101",
        authorizationKey: "0123456789abcdef0123456789abcdef",
      } });
      await expect(bridge.start()).rejects.toMatchObject({ code: "startup_failed" });
      expect(bridge.publicIngressBaseUrl).toBeNull();
    }
    const fixture = await createFixture("public-ready");
    await expect(createBridge(fixture).start()).rejects.toMatchObject({ code: "startup_failed" });
  });

  it("defaults member reads and Project-Goal writes to required while Project reads always require startup", () => {
    const names = [
      "RUDDER_RUST_MEMBER_DIRECTORY_MODE",
      "RUDDER_RUST_ORGANIZATION_BRANDING_MODE",
      "RUDDER_RUST_PROJECT_GOAL_SET_MODE",
    ] as const;
    const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    for (const name of names) delete process.env[name];

    try {
      const defaultBridge = createRustFoundationBridge({ databaseUrl: "postgres://bridge-test" });
      activeBridges.add(defaultBridge);
      expect(defaultBridge.mode).toBe("required");
      expect(defaultBridge.organizationBrandingMode).toBe("off");
      expect(defaultBridge.projectGoalSetMode).toBe("required");
      expect(defaultBridge.requiresStartup).toBe(true);

      const disabledBridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "off",
        projectGoalSetMode: "off",
      });
      activeBridges.add(disabledBridge);
      expect(disabledBridge.mode).toBe("off");
      expect(disabledBridge.requiresStartup).toBe(true);
    } finally {
      for (const name of names) {
        const value = previous[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("passes only the foundation startup environment to the child", async () => {
    const previousEnv = {
      TZ: process.env.TZ,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      DATABASE_URL: process.env.DATABASE_URL,
      RUDDER_PRIVATE_TEST_SECRET: process.env.RUDDER_PRIVATE_TEST_SECRET,
      RUDDER_SECRETS_MASTER_KEY: process.env.RUDDER_SECRETS_MASTER_KEY,
      RUDDER_SECRETS_MASTER_KEY_FILE: process.env.RUDDER_SECRETS_MASTER_KEY_FILE,
      RUDDER_SECRETS_PROVIDER: process.env.RUDDER_SECRETS_PROVIDER,
      RUDDER_API_URL: process.env.RUDDER_API_URL,
      RUDDER_AGENT_CREATE_RUST_ENABLED: process.env.RUDDER_AGENT_CREATE_RUST_ENABLED,
      RUDDER_AGENT_CREATE_INSTRUCTIONS_DURABLE_ENABLED: process.env.RUDDER_AGENT_CREATE_INSTRUCTIONS_DURABLE_ENABLED,
      RUDDER_AGENT_CREATE_RUST_MANAGED_MCP_ENABLED: process.env.RUDDER_AGENT_CREATE_RUST_MANAGED_MCP_ENABLED,
      RUDDER_AGENT_CREATE_INTELLIGENCE_AVATAR_RUST_ENABLED: process.env.RUDDER_AGENT_CREATE_INTELLIGENCE_AVATAR_RUST_ENABLED,
      RUDDER_AGENT_CREATE_RUST_PUBLIC_ENABLED: process.env.RUDDER_AGENT_CREATE_RUST_PUBLIC_ENABLED,
      RUDDER_INSTANCE_ID: process.env.RUDDER_INSTANCE_ID,
    };
    process.env.TZ = "Asia/Shanghai";
    process.env.RUDDER_AGENT_CREATE_RUST_ENABLED = "true";
    process.env.RUDDER_AGENT_CREATE_INSTRUCTIONS_DURABLE_ENABLED = "true";
    process.env.RUDDER_AGENT_CREATE_RUST_MANAGED_MCP_ENABLED = "true";
    process.env.RUDDER_AGENT_CREATE_INTELLIGENCE_AVATAR_RUST_ENABLED = "true";
    process.env.RUDDER_AGENT_CREATE_RUST_PUBLIC_ENABLED = "true";
    process.env.RUDDER_INSTANCE_ID = "bridge-test-instance";
    process.env.RUDDER_SECRETS_PROVIDER = "local_encrypted";
    process.env.RUDDER_API_URL = "https://automation.invalid/prefix/";
    process.env.AWS_SECRET_ACCESS_KEY = "should-not-reach-rust";
    process.env.DATABASE_URL = "postgres://unrelated-parent-secret";
    process.env.RUDDER_PRIVATE_TEST_SECRET = "should-not-reach-rust-either";
    delete process.env.RUDDER_SECRETS_MASTER_KEY;
    delete process.env.RUDDER_SECRETS_MASTER_KEY_FILE;

    try {
      const fixture = await createFixture("ready");
      const bridge = createBridge(fixture);

      await expect(bridge.start()).resolves.toBeUndefined();
      const childEnv = await fixture.readEnv();
      const requiredEnv = {
        TZ: "Asia/Shanghai",
        RUDDER_AGENT_CREATE_RUST_ENABLED: "true",
        RUDDER_AGENT_CREATE_INSTRUCTIONS_DURABLE_ENABLED: "true",
        RUDDER_AGENT_CREATE_RUST_MANAGED_MCP_ENABLED: "true",
        RUDDER_AGENT_CREATE_INTELLIGENCE_AVATAR_RUST_ENABLED: "true",
        RUDDER_NATIVE_ACTOR_ENVELOPE_KEY: "bridge-test-secret",
        RUDDER_NATIVE_DATABASE_REQUIRED: "true",
        RUDDER_NATIVE_DATABASE_URL: "postgres://bridge-test",
        RUDDER_NATIVE_LISTEN: "127.0.0.1:0",
        ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
        RUDDER_NATIVE_HOST_HOME_DIRECTORY: homedir(),
        RUDDER_NATIVE_HOST_PROCESS_WORKING_DIRECTORY: process.cwd(),
        RUDDER_NATIVE_HOST_HOSTNAME: hostname(),
        RUDDER_NATIVE_HOST_INSTANCE_ID: "bridge-test-instance",
        RUDDER_SECRETS_MASTER_KEY_FILE: resolve(process.cwd(), "data/secrets/master.key"),
        RUDDER_SECRETS_PROVIDER: "local_encrypted",
        RUDDER_NATIVE_HOST_API_URL: "https://automation.invalid/prefix/",
      };
      expect(childEnv).toMatchObject(requiredEnv);
      const hostFacts = new Set([
        "USER", "LOGNAME", "USERNAME", "HOME", "USERPROFILE",
        "RUDDER_NATIVE_HOST_USERNAME", "RUDDER_NATIVE_HOST_LOCALE",
        "RUN_LOG_BASE_PATH", "WORKSPACE_OPERATION_LOG_BASE_PATH",
      ]);
      expect(Object.keys(childEnv).filter((name) => (
        !(name in requiredEnv) && !hostFacts.has(name) && name !== "__CF_USER_TEXT_ENCODING"
      ))).toEqual([]);
      for (const name of ["USER", "LOGNAME", "USERNAME", "HOME", "USERPROFILE"]) {
        if (process.env[name] !== undefined) expect(childEnv[name]).toBe(process.env[name]);
      }
      expect(childEnv.RUDDER_NATIVE_HOST_LOCALE).toBe(new Intl.Collator().resolvedOptions().locale);
      expect(childEnv).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
      expect(childEnv).not.toHaveProperty("DATABASE_URL");
      expect(childEnv).not.toHaveProperty("RUDDER_PRIVATE_TEST_SECRET");
    } finally {
      for (const [name, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("cleans up an invalid receipt and allows the same bridge to retry", async () => {
    const fixture = await createFixture("invalid");
    const bridge = createBridge(fixture);

    await expect(bridge.start()).rejects.toMatchObject({ code: "startup_failed" });
    const failedPid = await fixture.readPid();
    await waitForProcessExit(failedPid);

    await fixture.setMode("ready");
    await expect(bridge.start()).resolves.toBeUndefined();
    const readyPid = await fixture.readPid();
    expect(readyPid).not.toBe(failedPid);
    await bridge.close();
    await waitForProcessExit(readyPid);
  });

  it("cleans up after a ready timeout and allows a retry", async () => {
    const fixture = await createFixture("not-ready");
    const bridge = createBridge(fixture);

    await expect(bridge.start()).rejects.toMatchObject({ code: "not_ready" });
    const failedPid = await fixture.readPid();
    await waitForProcessExit(failedPid);

    await fixture.setMode("ready");
    await expect(bridge.start()).resolves.toBeUndefined();
    const readyPid = await fixture.readPid();
    await bridge.close();
    await waitForProcessExit(readyPid);
  }, 15_000);

  it("fails closed for a non-executable binary and allows a retry", async () => {
    const fixture = await createFixture("ready", false);
    const bridge = createBridge(fixture);

    await expect(bridge.start()).rejects.toMatchObject({ code: "binary_unavailable" });

    await chmod(fixture.binaryPath, 0o755);
    await expect(bridge.start()).resolves.toBeUndefined();
    const readyPid = await fixture.readPid();
    await bridge.close();
    await waitForProcessExit(readyPid);
  });

  it("fails closed for a missing explicit path even when the default debug binary exists", async () => {
    const fixture = await createFixture("ready");
    const root = dirname(fixture.binaryPath);
    const debugDirectory = join(root, "native", "target", "debug");
    const defaultDebugBinary = join(debugDirectory, "rudder-server-foundation");
    await mkdir(debugDirectory, { recursive: true });
    await copyFile(fixture.binaryPath, defaultDebugBinary);
    await chmod(defaultDebugBinary, 0o755);
    const target = resolveRudderNativeTarget();
    expect(target).not.toBeNull();
    const installedDirectory = join(root, "server", "resources", "native", target!);
    await mkdir(installedDirectory, { recursive: true });
    const installedBinaryPath = join(
      installedDirectory,
      process.platform === "win32" ? "rudder-server-foundation.exe" : "rudder-server-foundation",
    );
    await copyFile(fixture.binaryPath, installedBinaryPath);
    await chmod(installedBinaryPath, 0o755);

    const originalFileURLToPath = vi.mocked(fileURLToPath).getMockImplementation()!;
    const bridgeModuleUrl = new URL("./rust-foundation-bridge.ts", import.meta.url).href;
    vi.mocked(fileURLToPath).mockImplementation((path, options) => (
      path.toString() === bridgeModuleUrl
        ? join(root, "server", "src", "services", "rust-foundation-bridge.ts")
        : originalFileURLToPath(path, options)
    ));
    const previousPath = process.env.RUDDER_SERVER_FOUNDATION_PATH;

    try {
      delete process.env.RUDDER_SERVER_FOUNDATION_PATH;
      await rm(installedBinaryPath);
      const fallbackBridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "required",
        actorEnvelopeKey: "bridge-test-secret",
      });
      activeBridges.add(fallbackBridge);
      await expect(fallbackBridge.start()).resolves.toBeUndefined();
      expect(fileURLToPath).toHaveBeenCalledWith(bridgeModuleUrl);
      const fallbackPid = await fixture.readPid();
      await fallbackBridge.close();
      await waitForProcessExit(fallbackPid);

      await copyFile(fixture.binaryPath, installedBinaryPath);
      await chmod(installedBinaryPath, 0o755);
      vi.mocked(fileURLToPath).mockClear();
      process.env.RUDDER_SERVER_FOUNDATION_PATH = join(root, "rudder-server-foundation-missing");
      const bridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "required",
        actorEnvelopeKey: "bridge-test-secret",
      });
      activeBridges.add(bridge);

      await expect(bridge.start()).rejects.toMatchObject({ code: "binary_unavailable" });
      // An explicit path must not even resolve the repository's default binary paths.
      expect(fileURLToPath).not.toHaveBeenCalledWith(bridgeModuleUrl);
    } finally {
      vi.mocked(fileURLToPath).mockImplementation(originalFileURLToPath);
      if (previousPath === undefined) delete process.env.RUDDER_SERVER_FOUNDATION_PATH;
      else process.env.RUDDER_SERVER_FOUNDATION_PATH = previousPath;
    }
  });

  it("uses only the packaged asset in compiled server layouts and fails closed without it", async () => {
    const fixture = await createFixture("ready");
    const target = resolveRudderNativeTarget();
    expect(target).not.toBeNull();
    const serverPackageRoot = join(dirname(fixture.binaryPath), "bundle", "server");
    const serverTsconfig = JSON.parse(await readFile(new URL("../../tsconfig.json", import.meta.url), "utf8")) as {
      compilerOptions: { outDir: string };
    };
    const bundledModulePath = join(
      serverPackageRoot,
      serverTsconfig.compilerOptions.outDir,
      "services",
      "rust-foundation-bridge.js",
    );
    const binaryName = process.platform === "win32"
      ? "rudder-server-foundation.exe"
      : "rudder-server-foundation";
    const installedBinaryPath = join(serverPackageRoot, "resources", "native", target!, binaryName);
    await mkdir(dirname(installedBinaryPath), { recursive: true });
    await copyFile(fixture.binaryPath, installedBinaryPath);
    await chmod(installedBinaryPath, 0o755);
    const ancestorDebugBinaryPath = join(
      dirname(serverPackageRoot),
      "native",
      "target",
      "debug",
      binaryName,
    );
    const ancestorFixture = await createFixture("ready");
    await mkdir(dirname(ancestorDebugBinaryPath), { recursive: true });
    await copyFile(ancestorFixture.binaryPath, ancestorDebugBinaryPath);
    await chmod(ancestorDebugBinaryPath, 0o755);

    const originalFileURLToPath = vi.mocked(fileURLToPath).getMockImplementation()!;
    const bridgeModuleUrl = new URL("./rust-foundation-bridge.ts", import.meta.url).href;
    const previousPath = process.env.RUDDER_SERVER_FOUNDATION_PATH;

    try {
      delete process.env.RUDDER_SERVER_FOUNDATION_PATH;
      vi.mocked(fileURLToPath).mockImplementation((path, options) => (
        path.toString() === bridgeModuleUrl
          ? bundledModulePath
          : originalFileURLToPath(path, options)
      ));

      const bridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "required",
        actorEnvelopeKey: "bridge-test-secret",
      });
      activeBridges.add(bridge);
      await expect(bridge.start()).resolves.toBeUndefined();
      const pid = await fixture.readPid();
      await expect(readFile(ancestorFixture.pidPath, "utf8")).rejects.toThrow();
      await bridge.close();
      await waitForProcessExit(pid);
      expect(fileURLToPath).toHaveBeenCalledWith(bridgeModuleUrl);

      await rm(installedBinaryPath);
      const missingAssetBridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "required",
        actorEnvelopeKey: "bridge-test-secret",
      });
      activeBridges.add(missingAssetBridge);
      await expect(missingAssetBridge.start()).rejects.toMatchObject({ code: "binary_unavailable" });
      await expect(readFile(ancestorFixture.pidPath, "utf8")).rejects.toThrow();
    } finally {
      vi.mocked(fileURLToPath).mockImplementation(originalFileURLToPath);
      if (previousPath === undefined) delete process.env.RUDDER_SERVER_FOUNDATION_PATH;
      else process.env.RUDDER_SERVER_FOUNDATION_PATH = previousPath;
    }
  });

  it("captures one generated signer for child startup and every signed request", async () => {
    const previousKey = process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
    delete process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;

    try {
      const fixture = await createFixture("ready");
      const bridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "required",
        organizationBrandingMode: "required",
        projectGoalSetMode: "required",
        binaryPath: fixture.binaryPath,
        requestTimeoutMs: 1_000,
      });
      activeBridges.add(bridge);
      process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY = "changed-after-bridge-creation";

      await bridge.start();
      const signer = (await fixture.readEnv()).RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
      expect(signer).toMatch(/^[a-f0-9]{64}$/);
      expect(signer).not.toBe(process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY);

      const readActor = {
        type: "agent" as const,
        source: "agent_key" as const,
        agentId: "agent-1",
        orgId: "org-1",
        sessionId: "member-directory-session",
        authEpoch: 3,
      };
      const memberPath = "/api/orgs/org-1/members/directory?limit=25";
      const readResponse = await bridge.memberDirectory({
        actor: readActor,
        originalUrl: memberPath,
        header: () => undefined,
      } as unknown as Request, "org-1");
      expect(readResponse.status).toBe(200);
      expectEnvelopeSignedWith(await fixture.readRequest(), {
        actor: readActor,
        organizationId: "org-1",
        method: "GET",
        path: memberPath,
        action: "organization.members.directory.read",
        body: Buffer.alloc(0),
      }, signer);

      const brandingBody = Buffer.from(JSON.stringify({ name: "Rudder" }), "utf8");
      const brandingPath = "/api/orgs/org-1/branding";
      const brandingActor = {
        type: "board" as const,
        source: "local_implicit" as const,
        userId: "user-1",
        sessionId: "branding-session",
        authEpoch: 4,
      };
      const brandingRequest = {
        actor: brandingActor,
        originalUrl: brandingPath,
        header(name: string) {
          return name.toLowerCase() === "x-rudder-idempotency-key"
            ? "branding-client-key"
            : "application/json";
        },
      } as unknown as Request;
      await bridge.organizationBranding(brandingRequest, "org-1", brandingBody);
      expectEnvelopeSignedWith(await fixture.readRequest(), {
        actor: brandingActor,
        organizationId: "org-1",
        method: "PATCH",
        path: brandingPath,
        action: "organization.branding.update",
        body: brandingBody,
        idempotencyKey: "branding-client-key",
      }, signer);

      const goalSetBody = Buffer.from(JSON.stringify({ goalIds: ["goal-1"] }), "utf8");
      const goalSetPath = "/api/orgs/org-1/projects/project-1/goal-set";
      const goalSetActor = {
        type: "agent" as const,
        source: "agent_key" as const,
        agentId: "agent-1",
        orgId: "org-1",
        sessionId: "goal-set-session",
        authEpoch: 5,
      };
      const goalSetRequest = {
        actor: goalSetActor,
        originalUrl: "/api/projects/project-1",
        header(name: string) {
          return name.toLowerCase() === "x-rudder-idempotency-key"
            ? "goal-set-client-key"
            : "application/json";
        },
      } as unknown as Request;
      await bridge.projectGoalSet(
        goalSetRequest,
        "org-1",
        "project-1",
        goalSetBody,
        goalSetPath,
      );
      expectEnvelopeSignedWith(await fixture.readRequest(), {
        actor: goalSetActor,
        organizationId: "org-1",
        method: "PATCH",
        path: goalSetPath,
        action: "project.goal_set.replace",
        body: goalSetBody,
        idempotencyKey: "goal-set-client-key",
      }, signer);

      const createData = { name: "Project", goalIds: [] };
      const createRoots = { organizationWorkspaceRoot: "/fixture/org", projectCreateStateRoot: "/fixture/instance/data" };
      const createResponse = await bridge.projectCreate(goalSetActor, "org-1", createData, "create-key", {}, createRoots);
      expect(createResponse.status).toBe(201);
      expectEnvelopeSignedWith(await fixture.readRequest(), {
        actor: goalSetActor,
        organizationId: "org-1",
        method: "POST",
        path: "/api/orgs/org-1/projects",
        action: "project.create",
        body: Buffer.from(JSON.stringify({ runId: null, data: createData, activityDetails: {}, ...createRoots })),
        idempotencyKey: "create-key",
      }, signer);

      process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY = "changed-before-bridge-restart";
      await bridge.close();
      await bridge.start();
      expect((await fixture.readEnv()).RUDDER_NATIVE_ACTOR_ENVELOPE_KEY).toBe(signer);
    } finally {
      if (previousKey === undefined) delete process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
      else process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY = previousKey;
    }
  });

  it("rotates the generated signer for each bridge instance", async () => {
    const previousKey = process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
    delete process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;

    try {
      const fixture = await createFixture("ready");
      const firstBridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "required",
        binaryPath: fixture.binaryPath,
      });
      activeBridges.add(firstBridge);
      process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY = "late-first-instance-key";
      await firstBridge.start();
      const firstSigner = (await fixture.readEnv()).RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
      expect(firstSigner).not.toBe("late-first-instance-key");
      await firstBridge.close();

      delete process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
      const secondBridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "required",
        binaryPath: fixture.binaryPath,
      });
      activeBridges.add(secondBridge);
      process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY = "late-second-instance-key";
      await secondBridge.start();
      const secondSigner = (await fixture.readEnv()).RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
      expect(secondSigner).toMatch(/^[a-f0-9]{64}$/);
      expect(secondSigner).not.toBe(firstSigner);
      expect(secondSigner).not.toBe("late-second-instance-key");
    } finally {
      if (previousKey === undefined) delete process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY;
      else process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY = previousKey;
    }
  });

  it("serializes close behind start and waits for SIGKILL exit", async () => {
    const fixture = await createFixture("ignore-term");
    const bridge = createBridge(fixture);

    const startPromise = bridge.start();
    const closePromise = bridge.close();
    await expect(startPromise).resolves.toBeUndefined();
    const pid = await fixture.readPid();

    const closeResult = await Promise.race([
      closePromise.then(() => "closed"),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 100)),
    ]);
    expect(closeResult).toBe("pending");
    await expect(closePromise).resolves.toBeUndefined();
    await waitForProcessExit(pid);
  }, 10_000);

  it.each([
    { projectId: null, resourcesOnly: false },
    { projectId: "old-node-owned-project", resourcesOnly: false },
    { projectId: "new-rust-created-project", resourcesOnly: true },
  ])("signs API-wide Project reads with mutation modes disabled: %j", async (selection) => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "off" });
    const actor = { type: "agent", agentId: "agent-1", orgId: "org-1", source: "agent_key" } as const;
    const input = { ...selection, organizationWorkspaceRoot: "/trusted/organization" };
    const response = await bridge.projectRead(actor, "org-1", input);
    expect(response.status).toBe(200);
    expect(bridge.requiresStartup).toBe(true);
    const captured = await fixture.readRequest();
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/internal/orgs/org-1/project-reads");
    expect(JSON.parse(captured.body)).toEqual(input);
    expect(captured.headers["x-rudder-idempotency-key"]).toBeUndefined();
    expectEnvelopeSignedWith(captured, {
      actor,
      organizationId: "org-1",
      method: "POST",
      path: captured.url,
      action: "project.read",
      body: Buffer.from(JSON.stringify(input)),
    }, "bridge-test-secret");
  });

  it("signs Cost reads with every mutation mode disabled", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "off", organizationBrandingMode: "off" });
    const actor = { type: "agent", agentId: "agent-1", orgId: "org-1", source: "agent_key" } as const;
    const input = { operation: "trend", fromMs: 1709164800000, granularity: "hour", projectId: "project" } as const;
    expect((await bridge.costRead(actor, "org-1", input)).status).toBe(200);
    const captured = await fixture.readRequest();
    expect(captured.url).toBe("/internal/orgs/org-1/cost-reads");
    expect(JSON.parse(captured.body)).toEqual(input);
    expectEnvelopeSignedWith(captured, { actor, organizationId: "org-1", method: "POST", path: captured.url,
      action: "cost.read", body: Buffer.from(JSON.stringify(input)),
    }, "bridge-test-secret");
  });

  it.each(["files", "file", "download"] as const)("signs default backup %s reads with mutation pilots off", async (operation) => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "off" });
    const actor = { type: "board", source: "local_implicit", userId: "user-1" } as const;
    const input = { backupId: "backup-1", operation, path: "notes/中文.md" };
    const response = await bridge.workspaceBackupRead!({ actor } as unknown as Request, "org-1", input);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    const captured = await fixture.readRequest();
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/internal/orgs/org-1/workspace/backup-reads");
    expect(JSON.parse(captured.body)).toEqual(input);
    expectEnvelopeSignedWith(captured, { actor, organizationId: "org-1", method: "POST", path: captured.url,
      action: "organization.workspace.backup.read", body: Buffer.from(JSON.stringify(input)) }, "bridge-test-secret");
  });

  it.each([
    { goalId: null, view: "list" as const },
    { goalId: "old-node-owned-goal", view: "detail" as const },
    { goalId: "goal", view: "history" as const, limit: "7", cursor: "page-two" },
  ])("signs API-wide Goal reads with mutation modes disabled: %j", async (selection) => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "off" });
    const actor = { type: "agent", agentId: "agent-1", orgId: "org-1", source: "agent_key" } as const;
    const input = selection;
    const response = await bridge.goalRead(actor, "org-1", input);
    expect(response.status).toBe(200);
    expect(bridge.requiresStartup).toBe(true);
    const captured = await fixture.readRequest();
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/internal/orgs/org-1/goal-reads");
    expect(JSON.parse(captured.body)).toEqual(input);
    expect(captured.headers["x-rudder-idempotency-key"]).toBeUndefined();
    expectEnvelopeSignedWith(captured, {
      actor,
      organizationId: "org-1",
      method: "POST",
      path: captured.url,
      action: "goal.read",
      body: Buffer.from(JSON.stringify(input)),
    }, "bridge-test-secret");
  });

  it("binds branding requests to the private Actix contract", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", organizationBrandingMode: "required" });
    const body = Buffer.from(JSON.stringify({ name: "Renamed Rudder", brandColor: "#abcdef" }), "utf8");
    const req = {
      actor: {
        type: "board",
        source: "local_implicit",
        userId: "user-1",
        sessionId: "session-1",
        authEpoch: 4,
      },
      originalUrl: "/api/orgs/org-1/branding",
      header(name: string) {
        return name.toLowerCase() === "content-type"
          ? "application/json"
          : name.toLowerCase() === "x-rudder-idempotency-key"
            ? "branding-client-key"
            : undefined;
      },
    } as unknown as Request;

    const response = await bridge.organizationBranding(req, "org-1", body);
    expect(response.status).toBe(200);
    expect(bridge.requiresStartup).toBe(true);
    const captured = await fixture.readRequest();
    expect(captured.method).toBe("PATCH");
    expect(captured.url).toBe("/api/orgs/org-1/branding");
    expect(captured.body).toBe(body.toString("utf8"));
    expect(captured.headers["x-rudder-idempotency-key"]).toBe("branding-client-key");
    expect(captured.headers["content-type"]).toBe("application/json");
    const envelope = JSON.parse(String(captured.headers["x-rudder-actor-envelope"]));
    expect(envelope).toMatchObject({
      action: "organization.branding.update",
      method: "PATCH",
      organizationId: "org-1",
      actor: { kind: "user", id: "user-1" },
      sessionId: "session-1",
      authEpoch: 4,
    });
    expect(envelope.bodySha256).toBe(createHash("sha256").update(body).digest("hex"));
    expect(envelope.idempotencyKey).toBe("branding-client-key");
    expect(captured.headers["x-rudder-request-id"]).toBe(envelope.requestId);
  });

  it("signs Chat branding with the authenticated actor and stable idempotency key", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", organizationBrandingMode: "required" });
    const actor = {
      type: "board" as const,
      source: "local_implicit" as const,
      userId: "user-1",
      sessionId: "chat-approval-session",
      authEpoch: 9,
    };
    const body = Buffer.from(JSON.stringify({ brandColor: "#123456" }), "utf8");
    const idempotencyKey = "approval-stable-key";

    const response = await bridge.organizationBrandingForActor(
      actor,
      "org-1",
      body,
      idempotencyKey,
    );

    expect(response.status).toBe(200);
    expect(bridge.requiresStartup).toBe(true);
    const captured = await fixture.readRequest();
    expect(captured.method).toBe("PATCH");
    expect(captured.url).toBe("/api/orgs/org-1/branding");
    expect(captured.body).toBe(body.toString("utf8"));
    expect(captured.headers["x-rudder-idempotency-key"]).toBe(idempotencyKey);
    expectEnvelopeSignedWith(captured, {
      actor,
      organizationId: "org-1",
      method: "PATCH",
      path: "/api/orgs/org-1/branding",
      action: "organization.branding.update",
      body,
      idempotencyKey,
    }, "bridge-test-secret");
  });

  it("identifies an invalid organization branding mode with its own environment variable", () => {
    expect(() => createRustFoundationBridge({
      databaseUrl: "postgres://bridge-test",
      mode: "off",
      organizationBrandingMode: "invalid" as never,
    })).toThrow("RUDDER_RUST_ORGANIZATION_BRANDING_MODE");
  });

  it("binds Project-Goal replacement requests to the private Actix contract", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "required" });
    const body = Buffer.from(JSON.stringify({
      goalIds: ["goal-1", "goal-2"],
      primaryGoalId: "goal-2",
    }), "utf8");
    const req = {
      actor: {
        type: "agent",
        source: "agent_key",
        agentId: "agent-1",
        orgId: "org-1",
        sessionId: "session-1",
        authEpoch: 3,
      },
      originalUrl: "/api/projects/project-1",
      header(name: string) {
        return name.toLowerCase() === "content-type"
          ? "application/json"
          : name.toLowerCase() === "x-rudder-idempotency-key"
            ? "project-goal-client-key"
            : undefined;
      },
    } as unknown as Request;

    const response = await bridge.projectGoalSet(
      req,
      "org-1",
      "project-1",
      body,
      "/api/orgs/org-1/projects/project-1/goal-set",
    );
    expect(response.status).toBe(200);
    expect(bridge.projectGoalSetMode).toBe("required");
    const captured = await fixture.readRequest();
    expect(captured.method).toBe("PATCH");
    expect(captured.url).toBe("/api/orgs/org-1/projects/project-1/goal-set");
    expect(captured.body).toBe(body.toString("utf8"));
    expect(captured.headers["x-rudder-idempotency-key"]).toBe("project-goal-client-key");
    const envelope = JSON.parse(String(captured.headers["x-rudder-actor-envelope"]));
    expect(envelope).toMatchObject({
      action: "project.goal_set.replace",
      method: "PATCH",
      organizationId: "org-1",
      actor: { kind: "agent", id: "agent-1" },
      sessionId: "session-1",
      authEpoch: 3,
    });
    expect(envelope.bodySha256).toBe(createHash("sha256").update(body).digest("hex"));
    expect(envelope.idempotencyKey).toBe("project-goal-client-key");
  });

  it("identifies an invalid Project-Goal mode with its own environment variable", () => {
    expect(() => createRustFoundationBridge({
      databaseUrl: "postgres://bridge-test",
      mode: "off",
      projectGoalSetMode: "invalid" as never,
    })).toThrow("RUDDER_RUST_PROJECT_GOAL_SET_MODE");
  });

  it.each(["update", "delete"] as const)("signs resource %s method, scope, payload and replay key", async (operation) => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "required" });
    const actor = { type: "board", source: "session", userId: "user-1", sessionId: "session-1", authEpoch: 3 } as const;
    const req = { actor } as unknown as Request;
    const body = Buffer.from(JSON.stringify({ data: operation === "update" ? { title: "Updated resource" } : {}, runId: null }));
    const response = await bridge.organizationResourceMutation!(req, "org-1", "resource-1", operation, body, " resource-key ");
    expect(response.status).toBe(200);
    const captured = await fixture.readRequest();
    const method = operation === "update" ? "PATCH" : "DELETE";
    expect(captured.method).toBe(method);
    expect(captured.url).toBe("/api/orgs/org-1/resources/resource-1");
    expect(captured.body).toBe(body.toString());
    expect(captured.headers["x-rudder-idempotency-key"]).toBe("resource-key");
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "org-1", method, path: captured.url,
      action: "organization.resource.mutate", body, idempotencyKey: "resource-key",
    }, "bridge-test-secret");
  });

  it.each(["off", "shadow"] as const)("rejects resource writes in %s mode before startup", async (projectGoalSetMode) => {
    const bridge = createRustFoundationBridge({ databaseUrl: "", mode: "off", projectGoalSetMode });
    await expect(bridge.organizationResourceMutation!({ actor: { type: "board", source: "local_implicit" } } as unknown as Request,
      "org-1", "resource-1", "delete", Buffer.from(JSON.stringify({ data: {}, runId: null })), "resource-key"))
      .rejects.toMatchObject({ code: "request_failed" });
  });

  it("binds Project creation actor/run, payload, trusted roots and key to the captured signer", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "required" });
    const actor = { type: "agent", source: "agent_key", agentId: "agent-1", orgId: "org-1", runId: "run-1" } as const;
    const data = { name: "Release", goalIds: [], organizationWorkspaceRoot: "/untrusted" };
    const roots = { organizationWorkspaceRoot: "/trusted/org", projectCreateStateRoot: "/trusted/instance/data" };
    const activityDetails = { source: "fixture" };
    const response = await bridge.projectCreate(actor, "org-1", data, " create-key ", activityDetails, roots);
    expect(response.status).toBe(201);
    const captured = await fixture.readRequest();
    const body = Buffer.from(JSON.stringify({ runId: "run-1", data, activityDetails, ...roots }));
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/api/orgs/org-1/projects");
    expect(captured.body).toBe(body.toString());
    expect(captured.headers["x-rudder-idempotency-key"]).toBe("create-key");
    expectEnvelopeSignedWith(captured, {
      actor, organizationId: "org-1", method: "POST", path: captured.url,
      action: "project.create", body, idempotencyKey: "create-key",
    }, "bridge-test-secret");
  });

  it.each(["off", "shadow"] as const)("rejects Project creation in %s mode before startup", async (projectGoalSetMode) => {
    const bridge = createRustFoundationBridge({ databaseUrl: "", mode: "off", projectGoalSetMode });
    await expect(bridge.projectCreate({ type: "board", source: "local_implicit" }, "org-1", { name: "Release" }, "key", {},
      { organizationWorkspaceRoot: "/trusted/org", projectCreateStateRoot: "/trusted/data" }))
      .rejects.toMatchObject({ code: "request_failed" });
  });

  it("propagates Project creation startup failure", async () => {
    const bridge = createRustFoundationBridge({ databaseUrl: "", mode: "off", projectGoalSetMode: "required" });
    await expect(bridge.projectCreate({ type: "board", source: "local_implicit" }, "org-1", { name: "Release" }, "key", {},
      { organizationWorkspaceRoot: "/trusted/org", projectCreateStateRoot: "/trusted/data" }))
      .rejects.toMatchObject({ code: "database_unconfigured" });
  });

  it("binds Project DELETE to the signed private bridge contract", async () => {
    const fixture = await createFixture("ready");
    const bridge = createBridge(fixture, { mode: "off", projectGoalSetMode: "required" });
    const body = Buffer.from(JSON.stringify({ runId: "run-1" }), "utf8");
    const req = {
      actor: {
        type: "agent",
        source: "agent_key",
        agentId: "agent-1",
        orgId: "org-1",
        runId: "run-1",
        sessionId: "session-1",
        authEpoch: 3,
      },
      originalUrl: "/api/projects/project-1",
      header(name: string) {
        return name.toLowerCase() === "content-type" ? "application/json" : undefined;
      },
    } as unknown as Request;
    const requestPath = "/api/orgs/org-1/projects/project-1";

    const response = await bridge.projectDelete(
      req,
      "org-1",
      "project-1",
      body,
      "project-delete-client-key",
      requestPath,
    );

    expect(response.status).toBe(200);
    expect(bridge.projectGoalSetMode).toBe("required");
    expect(bridge.requiresStartup).toBe(true);
    const captured = await fixture.readRequest();
    expect(captured.method).toBe("DELETE");
    expect(captured.url).toBe(requestPath);
    expect(captured.body).toBe(body.toString("utf8"));
    expect(captured.headers["x-rudder-idempotency-key"]).toBe("project-delete-client-key");
    expect(captured.headers["content-type"]).toBe("application/json");
    expectEnvelopeSignedWith(captured, {
      actor: req.actor,
      organizationId: "org-1",
      method: "DELETE",
      path: requestPath,
      action: "project.delete",
      body,
      idempotencyKey: "project-delete-client-key",
    }, "bridge-test-secret");
  });

  it("does not activate Project DELETE from an independent undocumented mode", () => {
    const previousMode = process.env.RUDDER_RUST_PROJECT_DELETE_MODE;
    process.env.RUDDER_RUST_PROJECT_DELETE_MODE = "required";
    try {
      const bridge = createRustFoundationBridge({
        databaseUrl: "postgres://bridge-test",
        mode: "off",
        projectGoalSetMode: "off",
      });
      activeBridges.add(bridge);
      expect(bridge.projectGoalSetMode).toBe("off");
      expect(bridge.requiresStartup).toBe(true);
    } finally {
      if (previousMode === undefined) delete process.env.RUDDER_RUST_PROJECT_DELETE_MODE;
      else process.env.RUDDER_RUST_PROJECT_DELETE_MODE = previousMode;
    }
  });
});
