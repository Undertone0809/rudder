import path from "node:path";
import { preflightManagedExternalMcpBindings } from "./managed-external-mcp.js";
import { preflightRudderBrowserMcpServer, preflightRudderMcpServer } from "./rudder-mcp-preflight.js";
import { resolveRudderBrowserMcpCliCommand, resolveRudderMcpCliCommand } from "./rudder-mcp-server.js";
import { RUDDER_BROWSER_MCP_SERVER_NAME, RUDDER_MCP_SERVER_NAME, pickRudderMcpManagedEnv, type RudderMcpCliCommand, type RudderMcpManagedEnv, type RudderMcpPreflightResult } from "./rudder-mcp.js";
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

/** The ordinary CLI hello checks share the same precedence: timeout, successful
 * process, provider-specific failure, and generic failure. Claude's probe has
 * different login/timeout precedence and uses its own classifier. */
export function classifyLocalHelloProbe(
  probe: { timedOut: boolean; exitCode: number | null; stdout: string; stderr: string },
  options: {
    provider: "codex" | "cursor" | "opencode" | "pi";
    displayName: string;
    summary: string;
    parsedError?: string | null;
    authEvidence?: string;
    validResult?: boolean;
    ellipsis?: "…" | "...";
    timeoutHint: string;
    unexpectedHint: string;
    failureHint: string;
    providerErrors: Array<{
      pattern: RegExp;
      code: string;
      message: string;
      hint: string;
    }>;
  },
): AgentRuntimeEnvironmentCheck {
  const { provider, displayName, timeoutHint, unexpectedHint, failureHint } = options;
  const code = `${provider}_hello_probe_`;
  if (probe.timedOut) {
    return { code: code + "timed_out", level: "warn", message: `${displayName} hello probe timed out.`, hint: timeoutHint };
  }
  if ((probe.exitCode ?? 1) === 0 && options.validResult !== false) {
    const summary = options.summary.trim();
    const hasHello = /\bhello\b/i.test(summary);
    return {
      code: code + (hasHello ? "passed" : "unexpected_output"),
      level: hasHello ? "info" : "warn",
      message: hasHello ? `${displayName} hello probe succeeded.` : `${displayName} probe ran but did not return \`hello\` as expected.`,
      ...(summary ? { detail: summary.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
      ...(hasHello ? {} : { hint: unexpectedHint }),
    };
  }

  const detail = summarizeProbeDetail(probe.stdout, probe.stderr, options.parsedError, options.ellipsis);
  const evidence = `${options.authEvidence ?? options.parsedError ?? ""}\n${probe.stdout}\n${probe.stderr}`.trim();
  const matched = options.providerErrors.find(({ pattern }) => pattern.test(evidence));
  return matched
    ? { code: code + matched.code, level: "warn", message: matched.message, ...(detail ? { detail } : {}), hint: matched.hint }
    : { code: code + "failed", level: "error", message: `${displayName} hello probe failed.`, ...(detail ? { detail } : {}), hint: failureHint };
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

type McpConfigs = Record<string, Record<string, unknown>>;
type OnFailure = (serverName: string | null, error: Error) => void | Promise<void>;

export function createLocalMcpConfigResolvers(moduleDir: string, provider: "claude" | "opencode") {
  function renderLocal(command: RudderMcpCliCommand, env: Record<string, string>): Record<string, unknown> {
    if (provider === "claude") {
      return { type: "stdio", command: command.command, args: command.args, ...(Object.keys(env).length > 0 ? { env } : {}) };
    }
    return { type: "local", command: [command.command, ...command.args], enabled: true, ...(Object.keys(env).length > 0 ? { environment: env } : {}) };
  }

  async function resolveCore(
    managedEnv: RudderMcpManagedEnv = {},
    verifiedCommand?: RudderMcpCliCommand,
  ): Promise<Record<string, unknown>> {
    const command = verifiedCommand ?? await resolveRudderMcpCliCommand(moduleDir);
    const env = { ...(command.env ?? {}), ...managedEnv };
    delete env.RUDDER_BROWSER_ENABLED;
    return renderLocal(command, env);
  }

  async function resolveExternal(
    runtimeConfig: unknown,
    env: NodeJS.ProcessEnv | Record<string, string | undefined>,
    onFailure?: OnFailure,
  ): Promise<McpConfigs> {
    return Object.fromEntries(
      (await preflightManagedExternalMcpBindings(runtimeConfig, env, { onFailure })).map((binding) => [
        binding.serverName,
        provider === "claude" ? {
          type: "http",
          url: binding.proxyUrl,
          headers: { Authorization: `Bearer \${${binding.bearerTokenEnvVar}}` },
          timeout: binding.toolTimeoutMs,
        } : {
          type: "remote",
          url: binding.proxyUrl,
          enabled: true,
          oauth: false,
          headers: { Authorization: `Bearer {env:${binding.bearerTokenEnvVar}}` },
          timeout: binding.toolTimeoutMs,
        },
      ]),
    );
  }

  async function resolveConfigs(
    managedEnv: RudderMcpManagedEnv = {},
    verifiedCommand?: RudderMcpCliCommand,
    verifiedBrowserCommand?: RudderMcpCliCommand,
    runtimeConfig: unknown = {},
    options: { includeCore?: boolean; onFailure?: OnFailure } = {},
  ): Promise<McpConfigs> {
    const configs: McpConfigs = {};
    if (options.includeCore !== false) {
      configs[RUDDER_MCP_SERVER_NAME] = await resolveCore(managedEnv, verifiedCommand);
    }
    if (managedEnv.RUDDER_BROWSER_ENABLED === "true") {
      const browser = verifiedBrowserCommand ?? await resolveRudderBrowserMcpCliCommand(moduleDir);
      configs[RUDDER_BROWSER_MCP_SERVER_NAME] = renderLocal(browser, { ...(browser.env ?? {}), ...managedEnv });
    }
    Object.assign(configs, await resolveExternal(runtimeConfig, managedEnv, options.onFailure));
    return configs;
  }

  return { resolveCore, resolveExternal, resolveConfigs };
}
