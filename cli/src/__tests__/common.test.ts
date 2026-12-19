import { Command } from "commander";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeContext } from "../client/context.js";
import { ApiRequestError } from "../client/http.js";
import {
  addClientAction,
  addClientResult,
  formatCliAgentId,
  formatInlineRecord,
  handleCommandError,
  parseCsv,
  parseOptionalCsv,
  printClientRows,
  printOutput,
  resolveCommandContext,
  toCliShortIdOutput,
} from "../commands/client/common.js";

const ORIGINAL_ENV = { ...process.env };

function createTempPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-cli-common-"));
  return path.join(dir, name);
}

describe("resolveCommandContext", () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.RUDDER_API_URL;
    delete process.env.RUDDER_API_KEY;
    delete process.env.RUDDER_ORG_ID;
    delete process.env.RUDDER_AGENT_ID;
    delete process.env.RUDDER_RUN_ID;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it("keeps variadic arguments separate from client options and awaits the handler", async () => {
    const command = new Command().argument("<agent>").argument("<skills...>").option("--enable");
    const received: unknown[] = [];
    addClientAction(
      command,
      async (ctx, agent: string, skills: string[], opts: { enable?: boolean }) => {
        await new Promise((resolve) => setImmediate(resolve));
        received.push(ctx.orgId, ctx.json, agent, skills, opts.enable);
      },
      { includeCompany: true, requireCompany: true },
    );

    await command.parseAsync([
      "agent-1", "one", "two", "--enable", "--org-id", "org-1", "--json",
      "--api-base", "http://localhost:3100", "--api-key", "fixture", "--context", createTempPath("context.json"),
    ], { from: "user" });
    expect(received).toEqual(["org-1", true, "agent-1", ["one", "two"], true]);
  });

  it.each([true, false])("reports context and asynchronous errors once (requireCompany=%s)", async (requireCompany) => {
    const command = new Command().argument("[agent]");
    const action = vi.fn(async () => {
      throw new Error("Rejected action");
    });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("exit"); });
    addClientAction(command, action, { requireCompany });

    await expect(command.parseAsync([
      "--api-base", "http://localhost:3100", "--api-key", "fixture", "--context", createTempPath("context.json"),
    ], { from: "user" })).rejects.toThrow("exit");
    expect(action).toHaveBeenCalledTimes(requireCompany ? 0 : 1);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(requireCompany ? "Organization ID is required" : "Rejected action"));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("awaits a client result before printing a single JSON response", async () => {
    const command = new Command().argument("<ref>");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    addClientResult(command, async (ctx, ref: string) => {
      await new Promise((resolve) => setImmediate(resolve));
      return { orgId: ctx.orgId, ref, values: [null, false, 0] };
    }, { includeCompany: true, requireCompany: true });
    await command.parseAsync([
      "demo", "--org-id", "org-1", "--json",
      "--api-base", "http://localhost:3100", "--api-key", "fixture", "--context", createTempPath("context.json"),
    ], { from: "user" });
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0][0]))).toEqual({ orgId: "org-1", ref: "demo", values: [null, false, 0] });
  });

  it("only selects display columns for populated human-readable lists", () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const rows = [{ name: "A", extra: true }];
    const columns = vi.fn((row: typeof rows[number]) => ({ name: row.name }));
    printClientRows(rows, true, columns);
    expect(JSON.parse(String(stdout.mock.calls[0][0]))).toEqual(rows);
    printClientRows([], false, columns);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("(empty)"));
    expect(columns).not.toHaveBeenCalled();
    printClientRows(rows, false, columns);
    expect(columns).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenLastCalledWith("name=A");
  });

  it("preserves empty lists separately from omitted CSV options", () => {
    for (const input of [undefined, "", " , "]) {
      expect(parseCsv(input)).toEqual([]);
      expect(parseOptionalCsv(input)).toBeUndefined();
    }
    expect(parseOptionalCsv("one, two, ,one")).toEqual(["one", "two", "one"]);
  });

  it("uses profile defaults when options/env are not provided", () => {
    const contextPath = createTempPath("context.json");

    writeContext(
      {
        version: 1,
        currentProfile: "ops",
        profiles: {
          ops: {
            apiBase: "http://127.0.0.1:9999",
            orgId: "org-profile",
            apiKeyEnvVarName: "AGENT_KEY",
          },
        },
      },
      contextPath,
    );
    process.env.AGENT_KEY = "key-from-env";

    const resolved = resolveCommandContext({ context: contextPath }, { requireCompany: true });
    expect(resolved.api.apiBase).toBe("http://127.0.0.1:9999");
    expect(resolved.orgId).toBe("org-profile");
    expect(resolved.api.apiKey).toBe("key-from-env");
  });

  it("prefers explicit options over profile values", () => {
    const contextPath = createTempPath("context.json");
    writeContext(
      {
        version: 1,
        currentProfile: "default",
        profiles: {
          default: {
            apiBase: "http://profile:3100",
            orgId: "org-profile",
          },
        },
      },
      contextPath,
    );

    const resolved = resolveCommandContext(
      {
        context: contextPath,
        apiBase: "http://override:3200",
        apiKey: "direct-token",
        orgId: "org-override",
      },
      { requireCompany: true },
    );

    expect(resolved.api.apiBase).toBe("http://override:3200");
    expect(resolved.orgId).toBe("org-override");
    expect(resolved.api.apiKey).toBe("direct-token");
  });

  it("uses RUDDER_ORG_ID when provided", () => {
    const contextPath = createTempPath("context.json");
    writeContext(
      {
        version: 1,
        currentProfile: "default",
        profiles: { default: {} },
      },
      contextPath,
    );
    process.env.RUDDER_ORG_ID = "org-from-env";

    const resolved = resolveCommandContext({ context: contextPath, apiBase: "http://localhost:3100" }, { requireCompany: true });

    expect(resolved.orgId).toBe("org-from-env");
  });

  it("uses RUDDER_AGENT_ID and RUDDER_RUN_ID when provided", () => {
    const contextPath = createTempPath("context.json");
    writeContext(
      {
        version: 1,
        currentProfile: "default",
        profiles: { default: {} },
      },
      contextPath,
    );
    process.env.RUDDER_AGENT_ID = "agent-from-env";
    process.env.RUDDER_RUN_ID = "run-from-env";

    const resolved = resolveCommandContext({ context: contextPath, apiBase: "http://localhost:3100" });

    expect(resolved.agentId).toBe("agent-from-env");
    expect(resolved.api.agentId).toBe("agent-from-env");
    expect(resolved.runId).toBe("run-from-env");
    expect(resolved.api.runId).toBe("run-from-env");
  });

  it("throws when organization is required but unresolved", () => {
    const contextPath = createTempPath("context.json");
    writeContext(
      {
        version: 1,
        currentProfile: "default",
        profiles: { default: {} },
      },
      contextPath,
    );

    expect(() =>
      resolveCommandContext({ context: contextPath, apiBase: "http://localhost:3100" }, { requireCompany: true }),
    ).toThrow(/Organization ID is required/);
  });

  it("writes structured json errors to stderr when --json is present", () => {
    const originalArgv = process.argv;
    process.argv = ["node", "rudder", "issue", "done", "issue-1", "--json"];

    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);

    try {
      expect(() =>
        handleCommandError(
          new ApiRequestError(
            409,
            "Issue checkout conflict",
            { issueId: "issue-1" },
            { error: "Issue checkout conflict", details: { issueId: "issue-1" } },
            "issue_checkout_conflict",
          ),
        ),
      ).toThrow("process.exit:1");
    } finally {
      process.argv = originalArgv;
    }

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining('"code": "issue_checkout_conflict"'),
    );
    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining('"status": 409'),
    );
  });
});

describe("CLI short ID output", () => {
  const activityRow = {
    id: "b3c85ce0-d7b4-407d-b071-478d6e2d337d",
    orgId: "87e2f140-3876-4d47-b1e0-71d1bcd772ac",
    actorType: "agent",
    actorId: "d573266f-af95-44e6-9303-e903a54662b8",
    action: "issue.checked_out",
    entityType: "issue",
    entityId: "8daeadc9-3ea2-49b6-984a-fc2a4101b59c",
    agentId: "d573266f-af95-44e6-9303-e903a54662b8",
    runId: "021814b8-6691-4351-a286-ad33caec1272",
    details: {
      agentId: "d573266f-af95-44e6-9303-e903a54662b8",
      issueIdentifier: "ZST-369",
      title: "把 chat 整合进 Agent run",
    },
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shortens UUID fields for CLI-facing JSON by default", () => {
    expect(toCliShortIdOutput(activityRow)).toEqual({
      id: "b3c85ce0d7b4",
      orgId: "87e2f1403876",
      actorType: "agent",
      actorId: "agt_d573266f",
      action: "issue.checked_out",
      entityType: "issue",
      entityId: "ZST-369",
      agentId: "agt_d573266f",
      runId: "run_021814b8",
      details: {
        agentId: "agt_d573266f",
        issueIdentifier: "ZST-369",
        title: "把 chat 整合进 Agent run",
      },
    });
  });

  it("uses the agent prefix when formatting an agent reference", () => {
    expect(formatCliAgentId("d573266f-af95-44e6-9303-e903a54662b8")).toBe("agt_d573266f");
    expect(formatCliAgentId("agent-legacy")).toBe("agent-legacy");
  });

  it("shortens UUIDs embedded in CLI-facing reference strings", () => {
    const output = toCliShortIdOutput({
      logRef: "87e2f140-3876-4d47-b1e0-71d1bcd772ac/d573266f-af95-44e6-9303-e903a54662b8/021814b8-6691-4351-a286-ad33caec1272.ndjson",
    });

    expect(output).toEqual({
      logRef: "87e2f1403876/d573266faf95/021814b86691.ndjson",
    });
  });

  it("uses short IDs in inline record rendering", () => {
    expect(formatInlineRecord(activityRow)).toContain("id=b3c85ce0d7b4");
    expect(formatInlineRecord(activityRow)).toContain("actorId=agt_d573266f");
    expect(formatInlineRecord(activityRow)).toContain("entityId=ZST-369");
    expect(formatInlineRecord(activityRow)).not.toContain("d573266f-af95-44e6-9303-e903a54662b8");
  });

  it("uses a typed issue ref when an activity row has no issue identifier", () => {
    expect(toCliShortIdOutput({
      entityType: "issue",
      entityId: "8daeadc9-3ea2-49b6-984a-fc2a4101b59c",
    })).toEqual({
      entityType: "issue",
      entityId: "iss_8daeadc9",
    });
  });

  it("uses the target entity type when formatting nested target ids", () => {
    expect(toCliShortIdOutput({
      target: {
        type: "chat_conversation",
        id: "53d6e1b2-7d3e-4cf0-9f6c-0a5e8c8d1a11",
      },
    })).toEqual({
      target: {
        type: "chat_conversation",
        id: "cht_53d6e1b2",
      },
    });
  });

  it("preserves full UUID output when requested", () => {
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    printOutput(activityRow, { json: true, fullIds: true });

    const payload = JSON.parse(stdoutWrite.mock.calls.map((call) => String(call[0])).join(""));
    expect(payload.id).toBe("b3c85ce0-d7b4-407d-b071-478d6e2d337d");
    expect(payload.agentId).toBe("d573266f-af95-44e6-9303-e903a54662b8");
  });

  it("preserves full UUIDs in inline record rendering when requested", () => {
    const output = formatInlineRecord(activityRow, { fullIds: true });

    expect(output).toContain("id=b3c85ce0-d7b4-407d-b071-478d6e2d337d");
    expect(output).toContain("actorId=d573266f-af95-44e6-9303-e903a54662b8");
    expect(output).toContain("entityId=8daeadc9-3ea2-49b6-984a-fc2a4101b59c");
  });
});
