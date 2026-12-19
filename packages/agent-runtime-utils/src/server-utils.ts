import path from "node:path";
import { preflightRudderBrowserMcpServer, preflightRudderMcpServer } from "./rudder-mcp-preflight.js";
import { resolveRudderBrowserMcpCliCommand, resolveRudderMcpCliCommand } from "./rudder-mcp-server.js";
import { pickRudderMcpManagedEnv, type RudderMcpCliCommand, type RudderMcpPreflightResult } from "./rudder-mcp.js";
import { ensureAbsoluteDirectory, ensureCommandResolvable } from "./server-utils.cli.js";
import { asString, firstNonEmptyLine, parseObject } from "./server-utils.process.js";
import type {
  AgentRuntimeEnvironmentCheck,
  AgentRuntimeEnvironmentTestContext,
  AgentRuntimeEnvironmentTestResult,
} from "./types.js";

export { configureBundledNativeProcessHost } from "./native-process-runner.js";
export * from "./server-utils.cli.js";
export * from "./server-utils.instructions.js";
export * from "./server-utils.process.js";
export * from "./server-utils.prompts.js";
export * from "./server-utils.skills.js";

type ProbeRuntime = "claude" | "codex" | "cursor" | "opencode" | "pi";

export async function startRuntimeProbe(ctx: AgentRuntimeEnvironmentTestContext, provider: ProbeRuntime) {
  const checks: AgentRuntimeEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const command = asString(config.command, provider === "cursor" ? "cursor-agent" : provider);
  const cwd = asString(config.cwd, process.cwd());
  const requireExistingDirectory = provider === "opencode" || provider === "pi";
  try {
    await ensureAbsoluteDirectory(cwd, { createIfMissing: !requireExistingDirectory });
    checks.push({
      code: `${provider}_cwd_valid`,
      level: "info",
      message: `Working directory is valid: ${cwd}`,
    });
  } catch (err) {
    checks.push({
      code: `${provider}_cwd_invalid`,
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
  }

  async function checkCommand(runtimeEnv: NodeJS.ProcessEnv, executable = command): Promise<boolean> {
    const cwdValid = !checks.some((check) => check.code === `${provider}_cwd_invalid`);
    if (!cwdValid && requireExistingDirectory) {
      checks.push({
        code: `${provider}_command_skipped`,
        level: "warn",
        message: "Skipped command check because working directory validation failed.",
        detail: command,
      });
      return false;
    }
    try {
      await ensureCommandResolvable(executable, cwd, runtimeEnv);
      checks.push({
        code: `${provider}_command_resolvable`,
        level: "info",
        message: `Command is executable: ${executable}`,
      });
      return cwdValid;
    } catch (err) {
      checks.push({
        code: `${provider}_command_unresolvable`,
        level: "error",
        message: err instanceof Error ? err.message : "Command is not executable",
        detail: command,
      });
      return false;
    }
  }

  function finish(): AgentRuntimeEnvironmentTestResult {
    const hasErrors = checks.some((check) => check.level === "error");
    return {
      agentRuntimeType: ctx.agentRuntimeType,
      status: hasErrors ? "fail" : checks.some((check) => check.level === "warn") ? "warn" : "pass",
      checks,
      testedAt: new Date().toISOString(),
    };
  }

  return { config, command, cwd, checks, checkCommand, finish };
}

export function commandLooksLike(command: string, ...expected: string[]): boolean {
  const base = path.basename(command).toLowerCase();
  return expected.some((name) => base === name || base === `${name}.cmd` || base === `${name}.exe`);
}

export function summarizeProbeDetail(
  stdout: string,
  stderr: string,
  parsedError?: string | null,
  ellipsis: "…" | "..." = "…",
): string | null {
  const raw = parsedError?.trim() || firstNonEmptyLine(stderr) || firstNonEmptyLine(stdout);
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > 240 ? `${clean.slice(0, 239)}${ellipsis}` : clean;
}

// Resolve each surface separately. OpenCode removes its desktop-only overrides
// from runtimeEnv between the two handshakes.
export async function prepareCoreMcp(moduleDir: string, env: NodeJS.ProcessEnv, runtimeEnv: NodeJS.ProcessEnv) {
  let rudderMcpCommand: RudderMcpCliCommand | undefined;
  let rudderMcpPreflight: RudderMcpPreflightResult;
  try {
    rudderMcpCommand = await resolveRudderMcpCliCommand(moduleDir);
    rudderMcpPreflight = await preflightRudderMcpServer({
      command: rudderMcpCommand,
      runtimeEnv,
      managedEnv: pickRudderMcpManagedEnv(env),
      browserEnabled: false,
    });
  } catch {
    rudderMcpPreflight = {
      available: false,
      provenance: "repo",
      version: null,
      contractVersion: null,
      coreContractHash: null,
      diagnosticCode: "core_bundle_handshake_failed",
      diagnostic: "Rudder MCP capability preparation failed.",
      tools: [],
    };
  }
  return { rudderMcpCommand, rudderMcpPreflight };
}

export async function prepareBrowserMcp(
  moduleDir: string,
  env: NodeJS.ProcessEnv,
  runtimeEnv: NodeJS.ProcessEnv,
  browserEnabled: boolean,
) {
  const browserMcpCommand = browserEnabled
    ? await resolveRudderBrowserMcpCliCommand(moduleDir).catch(() => null)
    : null;
  const browserMcpPreflight = browserMcpCommand
    ? await preflightRudderBrowserMcpServer({
        command: browserMcpCommand,
        runtimeEnv,
        managedEnv: pickRudderMcpManagedEnv(env),
      }).catch(() => null)
    : null;
  return { browserMcpCommand, browserMcpPreflight };
}
