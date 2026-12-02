import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMcpServerEnv,
  runAgentV1McpJsonRpcMessage,
} from "../agent-v1-mcp-server.js";
import { runCli } from "../program.js";

const seededOrganizationId = "org-seeded";
const seededAgentId = "11111111-1111-4111-8111-111111111111";
const seededAgentToken = "seeded-directory-agent-key";
const seededDirectory = [
  { orgId: seededOrganizationId, name: "Ada Lovelace", type: "human", role: "operator", ref: "usr_14ff96a7", active: true },
  { orgId: seededOrganizationId, name: "Ada Byron", type: "human", role: "operator", ref: "usr_24ff96a7", active: true },
  { orgId: seededOrganizationId, name: "Ada Agent", type: "agent", role: "builder", ref: "agt_34ff96a7", active: true },
  { orgId: seededOrganizationId, name: "Ada Inactive", type: "human", role: "operator", ref: "usr_44ff96a7", active: false },
  { orgId: "org-foreign", name: "Ada Foreign", type: "human", role: "operator", ref: "usr_54ff96a7", active: true },
];
const secondPageCursor = "fixture/page?2";

function writeJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function createSeededDirectoryServer(observations: Array<Record<string, unknown>>) {
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const match = url.pathname.match(/^\/api\/orgs\/([^/]+)\/members\/directory$/u);
    if (!match) return writeJson(response, 404, { error: "not_found" });
    const orgId = decodeURIComponent(match[1]!);
    observations.push({
      method: request.method,
      orgId,
      authorization: request.headers.authorization,
      query: Object.fromEntries(url.searchParams),
    });
    if (request.method !== "GET") return writeJson(response, 405, { error: "method_not_allowed" });
    if (request.headers.authorization !== `Bearer ${seededAgentToken}`) {
      return writeJson(response, 401, { error: "unauthorized" });
    }
    if (orgId !== seededOrganizationId) return writeJson(response, 403, { error: "organization_forbidden" });

    const query = (url.searchParams.get("query") ?? "").toLocaleLowerCase();
    const type = url.searchParams.get("type") ?? "all";
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const cursor = url.searchParams.get("cursor");
    const offset = cursor === secondPageCursor ? 1 : cursor ? -1 : 0;
    if (offset < 0 || !Number.isInteger(limit) || limit < 1) {
      return writeJson(response, 400, { error: "invalid_page" });
    }

    const matching = seededDirectory.filter((row) => row.orgId === orgId && row.active
      && (type === "all" || row.type === type)
      && row.name.toLocaleLowerCase().includes(query));
    const items = matching.slice(offset, offset + limit).map(({ name, type: memberType, role, ref }) => ({
      name,
      type: memberType,
      role,
      ref,
    }));
    const nextOffset = offset + items.length;
    return writeJson(response, 200, {
      total: matching.length,
      items,
      nextCursor: nextOffset < matching.length ? secondPageCursor : null,
      hasMore: nextOffset < matching.length,
    });
  });
}

async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

const { spawnNative } = vi.hoisted(() => ({ spawnNative: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: spawnNative,
}));

describe("organization members command", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    spawnNative.mockReset();
  });

  it("preserves the Commander profile hook and hands only member arguments to Rust", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rudder-members-test-"));
    try {
      const config = path.join(dir, "fixture.json");
      await writeFile(path.join(dir, ".env"), "MEMBERS_TEST_KEY=loaded-by-pre-action\n");
      vi.stubEnv("RUDDER_HOME", undefined);
      vi.stubEnv("RUDDER_CONTEXT", undefined);
      vi.stubEnv("RUDDER_CONFIG", undefined);
      vi.stubEnv("RUDDER_INSTANCE_ID", undefined);
      vi.stubEnv("RUDDER_LOCAL_ENV", undefined);
      vi.stubEnv("RUDDER_EMBEDDED_POSTGRES_PORT", undefined);
      vi.stubEnv("PORT", undefined);
      vi.stubEnv("MEMBERS_TEST_KEY", undefined);
      vi.stubEnv("CARGO_TARGET_DIR", dir);
      const child = new EventEmitter();
      spawnNative.mockImplementationOnce(() => {
        queueMicrotask(() => child.emit("close", 0));
        return child;
      });
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(runCli([
        process.execPath, "rudder", "--local-env", "e2e", "org", "members",
        "-d", dir, "-c", config, "-O", seededOrganizationId, "--profile", "staff",
        "--api-key", seededAgentToken, "--run-id", "ignored", "--query", "Ada", "--limit", "1",
        "--cursor", secondPageCursor, "--json", "--full-ids",
      ])).resolves.toBe(0);
      const binary = process.platform === "win32" ? "rudder-cli.exe" : "rudder-cli";
      expect(spawnNative).toHaveBeenCalledTimes(1);
      expect(spawnNative).toHaveBeenCalledWith(
        path.join(dir, "debug", binary),
        [
          "org", "members", `--org-id=${seededOrganizationId}`, "--profile=staff",
          `--config=${config}`, "--query=Ada", "--type=all", "--limit=1",
          `--cursor=${secondPageCursor}`, "--json", "--full-ids",
        ],
        {
          env: expect.objectContaining({
            MEMBERS_TEST_KEY: "loaded-by-pre-action",
            RUDDER_API_KEY: seededAgentToken,
            RUDDER_CONTEXT: path.join(dir, "context.json"),
            RUDDER_HOME: dir,
            RUDDER_INSTANCE_ID: "e2e",
          }),
          stdio: "inherit",
        },
      );
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns the native failure without a second transport or duplicate error", async () => {
    const child = new EventEmitter();
    spawnNative.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit("close", 1));
      return child;
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runCli([
      process.execPath, "rudder", "org", "members", "-O", seededOrganizationId, "--json",
    ])).resolves.toBe(1);
    expect(spawnNative).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("reports startup errors in the existing JSON envelope", async () => {
    const child = new EventEmitter();
    spawnNative.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit("error", new Error("fixture executable unavailable")));
      return child;
    });
    const argv = process.argv;
    process.argv = [process.execPath, "rudder", "org", "members", "-O", seededOrganizationId, "--json"];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((status) => {
      throw new CommanderError(Number(status), "fixture.exit", "");
    });
    try {
      await expect(runCli()).resolves.toBe(1);
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual(expect.objectContaining({
        error: expect.stringContaining("fixture executable unavailable"),
      }));
    } finally {
      process.argv = argv;
    }
  });

  it("keeps the existing Node MCP member read scoped and paginated", async () => {
    const observations: Array<Record<string, unknown>> = [];
    const server = createSeededDirectoryServer(observations);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Seeded directory fixture did not bind a TCP port");
    const apiBase = `http://127.0.0.1:${address.port}`;

    const runMcpPage = async (cursor?: string) => {
      const response = await runAgentV1McpJsonRpcMessage({
        jsonrpc: "2.0",
        id: cursor ? "organization-members-next" : "organization-members-first",
        method: "tools/call",
        params: {
          name: "rudder_organization_members_list",
          arguments: { query: "Ada", type: "human", limit: 1, ...(cursor ? { cursor } : {}) },
        },
      }, buildMcpServerEnv({
        RUDDER_API_URL: apiBase,
        RUDDER_API_KEY: seededAgentToken,
        RUDDER_ORG_ID: seededOrganizationId,
        RUDDER_AGENT_ID: seededAgentId,
      }));
      expect(response?.result).toMatchObject({ isError: false });
      const result = response?.result;
      if (!result || typeof result !== "object" || !("structuredContent" in result)) return null;
      return result.structuredContent as Record<string, unknown>;
    };

    try {
      const mcpFirst = await runMcpPage();
      expect(mcpFirst).toMatchObject({
        total: 2,
        items: [{ name: "Ada Lovelace", type: "human", role: "operator", ref: "usr_14ff96a7" }],
        nextCursor: secondPageCursor,
        hasMore: true,
      });

      const mcpSecond = await runMcpPage(secondPageCursor);
      expect(mcpSecond).toMatchObject({
        total: 2,
        items: [{ name: "Ada Byron", type: "human", role: "operator", ref: "usr_24ff96a7" }],
        nextCursor: null,
        hasMore: false,
      });

      const foreignOrganization = await fetch(`${apiBase}/api/orgs/org-foreign/members/directory`, {
        headers: { authorization: `Bearer ${seededAgentToken}` },
      });
      expect(foreignOrganization.status).toBe(403);
      expect(await foreignOrganization.json()).toEqual({ error: "organization_forbidden" });
      expect(observations).toHaveLength(3);
      expect(observations.slice(0, 2).every((observation) => (
        observation.method === "GET"
        && observation.orgId === seededOrganizationId
        && observation.authorization === `Bearer ${seededAgentToken}`
      ))).toBe(true);
      const queries = observations.slice(0, 2).map((observation) => observation.query);
      expect(queries.filter((query) => (
        query !== null && typeof query === "object" && "cursor" in query
      ))).toHaveLength(1);
      expect(queries).toEqual(expect.arrayContaining([
        expect.objectContaining({ query: "Ada", type: "human", limit: "1" }),
        expect.objectContaining({ query: "Ada", type: "human", limit: "1", cursor: secondPageCursor }),
      ]));
      expect(observations[2]).toMatchObject({ method: "GET", orgId: "org-foreign" });
      expect(JSON.stringify([mcpFirst, mcpSecond])).not.toContain("Ada Foreign");
      expect(JSON.stringify([mcpFirst, mcpSecond])).not.toContain("Ada Inactive");
    } finally {
      await closeServer(server);
    }
  });
});
