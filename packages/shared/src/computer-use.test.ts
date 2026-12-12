import { describe, expect, it } from "vitest";
import {
  COMPUTER_USE_ACTIONS,
  COMPUTER_USE_AGENT_INSTRUCTION,
  COMPUTER_USE_MCP_SERVER_NAME,
  COMPUTER_USE_MCP_TOOLS,
  computerUseActionForToolName,
  computerUseActionSchemas,
} from "./computer-use.js";

describe("Computer Use contract", () => {
  it("publishes one strict MCP tool for every action", () => {
    expect(COMPUTER_USE_MCP_SERVER_NAME).toBe("rudder-computer");
    expect(COMPUTER_USE_MCP_TOOLS.map((tool) => computerUseActionForToolName(tool.name)))
      .toEqual(COMPUTER_USE_ACTIONS);
    for (const tool of COMPUTER_USE_MCP_TOOLS) {
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("requires a fresh observation for every mutating action", () => {
    for (const action of COMPUTER_USE_ACTIONS.filter((name) => !["list_apps", "launch_app", "list_windows", "get_app_state", "verify_state", "stop"].includes(name))) {
      expect(computerUseActionSchemas[action].safeParse({}).success, action).toBe(false);
    }
  });

  it("requires an exact app target before launching", () => {
    expect(computerUseActionSchemas.launch_app.safeParse({ name: "Calculator" }).success).toBe(true);
    expect(computerUseActionSchemas.launch_app.safeParse({ bundleId: "com.apple.calculator" }).success).toBe(true);
    expect(computerUseActionSchemas.launch_app.safeParse({}).success).toBe(false);
  });

  it("requires an exact verification target and restricts it to one bounded criterion", () => {
    const schema = computerUseActionSchemas.verify_state;
    const target = { pid: 42, windowId: 7, labelContains: "Status" };
    expect(schema.parse(target)).toEqual(target);
    expect(schema.parse({ ...target, labelContains: " Status ", role: "AXStaticText", valueEquals: "", timeoutMs: 0 }))
      .toMatchObject({ labelContains: " Status ", role: "AXStaticText", valueEquals: "", timeoutMs: 0 });
    expect(schema.safeParse({ ...target, timeoutMs: 10_000 }).success).toBe(true);

    for (const invalid of [
      { labelContains: "Status" },
      { pid: 42, labelContains: "Status" },
      { pid: 42, windowId: 7 },
      { ...target, pid: 0 },
      { ...target, windowId: Number.MAX_SAFE_INTEGER + 1 },
      { ...target, labelContains: "   " },
      { ...target, labelContains: "x".repeat(257) },
      { ...target, role: "x".repeat(65) },
      { ...target, valueEquals: "x".repeat(257) },
      { ...target, timeoutMs: 10_001 },
      { ...target, timeoutMs: -1 },
      { ...target, timeoutMs: 0.5 },
      { ...target, expect: [] },
      { ...target, includeScreenshot: true },
      { ...target, observationId: "observation" },
    ]) {
      expect(schema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });

  it("inherits the Codex confirmation taxonomy without gating ordinary actions", () => {
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("Changing a password or another authentication credential");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("browser-generated security warnings");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("consequential financial actions");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("Permanently deleting data");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("legally binding agreement");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("Changing security-sensitive system or network settings");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("Deleting recoverable data");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("ordinary purchase, donation, or subscription");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("Routine, low-impact communications");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("Actions not otherwise listed in this taxonomy");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("no route is preferred by policy");
    expect(COMPUTER_USE_AGENT_INSTRUCTION).toContain("Do not ask early");
  });
});
