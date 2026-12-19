import {
  applyRudderBrowserCapabilityEnv,
  classifyAgentRuntimeNetworkFailure,
  pickRudderMcpManagedEnv,
  preflightManagedExternalMcpBindings,
  resolveOrganizationStorageKey,
  RUDDER_BROWSER_MCP_SERVER_NAME,
  RUDDER_MCP_MANAGED_ENV_KEYS,
  RUDDER_MCP_SERVER_NAME,
  rudderBrowserMcpRuntimeMetadata,
  rudderMcpRuntimeMetadata,
  type AgentRuntimeExecutionContext,
  type AgentRuntimeExecutionResult,
  type RudderMcpCliCommand,
  type RudderMcpManagedEnv,
  type RudderMcpPreflightResult,
} from "@rudderhq/agent-runtime-utils";
import { applyGitCredentialHelperPolicyEnv, applyGitIdentityPreparationEnv, ensureGitIdentityFileConfig } from "@rudderhq/agent-runtime-utils/git-identity";
import {
  resolveRudderBrowserMcpCliCommand,
  resolveRudderMcpCliCommand,
} from "@rudderhq/agent-runtime-utils/rudder-mcp-server";
import type { RunProcessResult } from "@rudderhq/agent-runtime-utils/server-utils";
import {
  agentInstructionFrame,
  asBoolean,
  asNumber,
  asString,
  buildRudderEnv,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  ensurePathInEnv,
  ensureRudderCliInPath,
  filterRudderDesiredSkillsForBrowserCapability,
  hasNonEmptyEnvValue,
  joinPromptSections,
  linkRuntimeHomeEntries,
  loadedSkillMetadata,
  loadRuntimeInstructions,
  localSessionParams,
  parseJson,
  parseObject,
  prepareBrowserMcp,
  prepareCoreMcp,
  prepareLocalRuntimeWorkspace,
  pruneLegacyLocalCliCredentialHomeEntries,
  readLocalSession,
  readRudderRuntimeSkillEntries,
  redactEnvForLogs,
  renderLocalPrompt,
  renderRuntimeSkillBoundary,
  resolveLocalOperatorHome,
  runChildProcess,
  runtimeImagePaths,
  runtimeTimeout,
  selectPromptTemplate,
} from "@rudderhq/agent-runtime-utils/server-utils";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  configuredClaudeExtraArgs,
  resolveClaudePermissionMode,
  sanitizeClaudeExtraArgs,
} from "./cli-args.js";
import { readClaudeLoadedMcpServers } from "./mcp-evidence.js";
import {
  describeClaudeFailure,
  detectClaudeLoginRequired,
  isClaudeMaxTurnsResult,
  isClaudeUnknownSessionError,
  parseClaudeStreamJson,
} from "./parse.js";
import { resolveClaudeDesiredSkillNames } from "./skills.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUDDER_INSTANCE_ID = "default";
const CLAUDE_PROTECTED_ENV_KEYS = new Set([
  "AGENT_HOME",
  "HOME",
  ...RUDDER_MCP_MANAGED_ENV_KEYS,
  "RUDDER_DESKTOP_CLI_ENTRY",
  "RUDDER_AGENT_ROOT",
  "RUDDER_OPERATOR_HOME",
  "USERPROFILE",
]);
const SHARED_CLAUDE_HOME_ENTRIES = [
  ".config/claude",
  ".config/anthropic",
  ".anthropic",
] as const;
const CLAUDE_SETTINGS_AUTH_ENV_PREFIXES = ["ANTHROPIC_", "DEEPSEEK_"] as const;

/**
 * Create a tmpdir with `.claude/skills/` containing symlinks to skills from
 * the repo's `.agents/skills/` directory, so `--add-dir` makes Claude Code discover
 * them as proper registered skills.
 */
async function buildSkillsDir(
  availableEntries: Array<{ key: string; runtimeName: string; source: string }>,
  desiredSkillNames: string[],
): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rudder-skills-"));
  const target = path.join(tmp, ".claude", "skills");
  await fs.mkdir(target, { recursive: true });
  const desiredNames = new Set(desiredSkillNames);
  for (const entry of availableEntries) {
    if (!desiredNames.has(entry.key)) continue;
    await fs.symlink(
      entry.source,
      path.join(target, entry.runtimeName),
    );
  }
  return tmp;
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

async function writePrivateJsonFile(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, filePath);
    await fs.chmod(filePath, 0o600);
  } finally {
    await fs.rm(tempPath, { force: true });
  }
}

export async function resolveRudderMcpServerConfig(
  managedEnv: RudderMcpManagedEnv = {},
  verifiedCommand?: RudderMcpCliCommand,
): Promise<Record<string, unknown>> {
  const rudderMcp = verifiedCommand ?? await resolveRudderMcpCliCommand(__moduleDir);
  const env = {
    ...(rudderMcp.env ?? {}),
    ...managedEnv,
  };
  delete env.RUDDER_BROWSER_ENABLED;
  return {
    type: "stdio",
    command: rudderMcp.command,
    args: rudderMcp.args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

export async function resolveRudderMcpServerConfigs(
  managedEnv: RudderMcpManagedEnv = {},
  verifiedCommand?: RudderMcpCliCommand,
  verifiedBrowserCommand?: RudderMcpCliCommand,
  runtimeConfig: unknown = {},
  options: {
    includeCore?: boolean;
    onFailure?: (serverName: string | null, error: Error) => void | Promise<void>;
  } = {},
): Promise<Record<string, Record<string, unknown>>> {
  const configs: Record<string, Record<string, unknown>> = {};
  if (options.includeCore !== false) {
    configs[RUDDER_MCP_SERVER_NAME] = await resolveRudderMcpServerConfig(
      managedEnv,
      verifiedCommand,
    );
  }
  if (managedEnv.RUDDER_BROWSER_ENABLED === "true") {
    const browserMcp = verifiedBrowserCommand ?? await resolveRudderBrowserMcpCliCommand(__moduleDir);
    const env = { ...(browserMcp.env ?? {}), ...managedEnv };
    configs[RUDDER_BROWSER_MCP_SERVER_NAME] = {
      type: "stdio",
      command: browserMcp.command,
      args: browserMcp.args,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };
  }
  Object.assign(
    configs,
    await resolveManagedExternalClaudeMcpConfigs(runtimeConfig, managedEnv, options.onFailure),
  );
  return configs;
}

export async function resolveManagedExternalClaudeMcpConfigs(
  runtimeConfig: unknown,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  onFailure?: (serverName: string | null, error: Error) => void | Promise<void>,
): Promise<Record<string, Record<string, unknown>>> {
  return Object.fromEntries(
    (await preflightManagedExternalMcpBindings(runtimeConfig, env, { onFailure })).map((binding) => [
      binding.serverName,
      {
        type: "http",
        url: binding.proxyUrl,
        headers: {
          Authorization: `Bearer \${${binding.bearerTokenEnvVar}}`,
        },
        timeout: binding.toolTimeoutMs,
      },
    ]),
  );
}

async function writeSanitizedClaudeSettings(sourceHome: string, targetHome: string): Promise<string> {
  const sourceSettings = await readJsonObject(path.join(sourceHome, ".claude", "settings.json"));
  const targetSettingsPath = path.join(targetHome, ".claude", "settings.json");
  const sourceEnv = parseObject(sourceSettings?.env);
  const authEnv: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (!CLAUDE_SETTINGS_AUTH_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    if (typeof value === "string" && value.trim().length > 0) authEnv[key] = value;
  }

  const sanitized = {
    ...(Object.keys(authEnv).length > 0 ? { env: authEnv } : {}),
    mcpServers: await resolveRudderMcpServerConfigs(),
  };
  await writePrivateJsonFile(targetSettingsPath, sanitized);
  return targetSettingsPath;
}

async function writeManagedClaudeMcpConfig(
  targetHome: string,
  managedEnv: RudderMcpManagedEnv = {},
  verifiedCommand?: RudderMcpCliCommand,
  verifiedBrowserCommand?: RudderMcpCliCommand,
  runtimeConfig: unknown = {},
  includeCore = true,
  onLog: AgentRuntimeExecutionContext["onLog"] = async () => {},
): Promise<string> {
  const configPath = path.join(targetHome, ".claude", "rudder-mcp.json");
  await writePrivateJsonFile(configPath, {
    mcpServers: await resolveRudderMcpServerConfigs(
      managedEnv,
      verifiedCommand,
      verifiedBrowserCommand,
      runtimeConfig,
      {
        includeCore,
        onFailure: async (serverName, error) => {
          await onLog(
            "stderr",
            `[rudder] Managed MCP ${serverName ? `server "${serverName}"` : "configuration"} was omitted: ${error.message}\n`,
          );
        },
      },
    ),
  });
  return configPath;
}

async function resolveClaudeExtraArgs(
  config: Record<string, unknown>,
  onLog: AgentRuntimeExecutionContext["onLog"],
): Promise<string[]> {
  const result = sanitizeClaudeExtraArgs(configuredClaudeExtraArgs(config));
  if (result.removedFlags.length > 0) {
    await onLog?.(
      "stderr",
      `[rudder] Ignored Claude extraArgs that would override Rudder-managed config isolation: ${result.removedFlags.join(", ")}\n`,
    );
  }
  return result.args;
}

function resolveSharedClaudeHomeDir(env: NodeJS.ProcessEnv): string {
  return path.resolve(nonEmpty(env.HOME) ?? os.homedir());
}

function resolveManagedClaudeHomeDir(env: NodeJS.ProcessEnv, orgId: string): string {
  const rudderHome = nonEmpty(env.RUDDER_HOME) ?? path.resolve(os.homedir(), ".rudder");
  const instanceId = nonEmpty(env.RUDDER_INSTANCE_ID) ?? DEFAULT_RUDDER_INSTANCE_ID;
  return path.resolve(rudderHome, "instances", instanceId, "organizations", resolveOrganizationStorageKey(orgId), "claude-home");
}

async function prepareManagedClaudeHome(
  env: NodeJS.ProcessEnv,
  operatorHome: string,
  onLog: AgentRuntimeExecutionContext["onLog"],
  orgId: string,
): Promise<{ home: string; configDir: string; settingsPath: string; mcpConfigPath: string }> {
  const sourceHome = path.resolve(operatorHome);
  const targetHome = resolveManagedClaudeHomeDir(env, orgId);
  const configDir = path.join(targetHome, ".claude");
  if (targetHome === sourceHome) {
    return {
      home: targetHome,
      configDir,
      settingsPath: path.join(configDir, "settings.json"),
      mcpConfigPath: path.join(configDir, "rudder-mcp.json"),
    };
  }

  await fs.mkdir(targetHome, { recursive: true });
  await pruneLegacyLocalCliCredentialHomeEntries({ targetHome, onLog });
  await fs.rm(path.join(configDir, "skills"), { recursive: true, force: true });
  await fs.rm(path.join(configDir, "plugins"), { recursive: true, force: true });
  await fs.rm(path.join(targetHome, ".claude.json"), { force: true });
  await fs.mkdir(path.join(configDir, "skills"), { recursive: true });
  const settingsPath = await writeSanitizedClaudeSettings(sourceHome, targetHome);
  const mcpConfigPath = await writeManagedClaudeMcpConfig(targetHome);

  await linkRuntimeHomeEntries(sourceHome, targetHome, SHARED_CLAUDE_HOME_ENTRIES);

  await onLog(
    "stdout",
    `[rudder] Using adapter-managed Claude runtime state "${targetHome}" with operator HOME "${sourceHome}".\n`,
  );
  return { home: targetHome, configDir, settingsPath, mcpConfigPath };
}

interface ClaudeExecutionInput {
  runId: string;
  agent: AgentRuntimeExecutionContext["agent"];
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  authToken?: string;
  onLog?: AgentRuntimeExecutionContext["onLog"];
}

interface ClaudeRuntimeConfig {
  browserEnabled: boolean;
  command: string;
  cwd: string;
  workspaceId: string | null;
  workspaceRepoUrl: string | null;
  workspaceRepoRef: string | null;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
  extraArgs: string[];
  permissionMode: string;
  settingsPath: string;
  mcpConfigPath: string;
  runtimeTmpDir: string;
  rudderMcpPreflight: RudderMcpPreflightResult | null;
  browserMcpPreflight: RudderMcpPreflightResult | null;
}

function buildLoginResult(input: {
  proc: RunProcessResult;
  loginUrl: string | null;
}) {
  return {
    exitCode: input.proc.exitCode,
    signal: input.proc.signal,
    timedOut: input.proc.timedOut,
    stdout: input.proc.stdout,
    stderr: input.proc.stderr,
    loginUrl: input.loginUrl,
  };
}

function resolveClaudeBillingType(env: Record<string, string>): "api" | "subscription" {
  // Claude uses API-key auth when ANTHROPIC_API_KEY is present; otherwise rely on local login/session auth.
  return hasNonEmptyEnvValue(env, "ANTHROPIC_API_KEY") ? "api" : "subscription";
}

async function buildClaudeRuntimeConfig(input: ClaudeExecutionInput): Promise<ClaudeRuntimeConfig> {
  const { runId, agent, config, context, authToken } = input;

  const command = asString(config.command, "claude");
  const { cwd, applyContextEnv, workspaceId, workspaceRepoUrl, workspaceRepoRef } =
    prepareLocalRuntimeWorkspace(context, config, "claude");
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = { ...buildRudderEnv(agent) };
  env.RUDDER_RUN_ID = runId;

  applyContextEnv(env);
  for (const [key, value] of Object.entries(envConfig)) {
    if (CLAUDE_PROTECTED_ENV_KEYS.has(key)) continue;
    if (typeof value === "string") env[key] = value;
  }
  let browserEnabled = applyRudderBrowserCapabilityEnv(env, config);

  const sourceEnv = { ...process.env };
  const operatorHome = resolveLocalOperatorHome(sourceEnv);
  const managedClaudeHome = await prepareManagedClaudeHome(
    { ...sourceEnv, ...env },
    operatorHome,
    input.onLog ?? (async () => {}),
    agent.orgId,
  );
  const managedHome = managedClaudeHome.home;
  const runtimeTmpDir = path.join(managedHome, "runtime-tmp", runId);
  await fs.rm(runtimeTmpDir, { recursive: true, force: true });
  await fs.mkdir(runtimeTmpDir, { recursive: true });
  try {
  const preparedGitIdentity = await ensureGitIdentityFileConfig({
    cwd,
    home: managedHome,
    sourceEnv,
    onLog: input.onLog,
  });

  if (authToken) {
    env.RUDDER_API_KEY = authToken;
  }
  env.HOME = operatorHome;
  env.USERPROFILE = operatorHome;
  env.CLAUDE_CONFIG_DIR = managedClaudeHome.configDir;
  env.RUDDER_CLAUDE_HOME = managedHome;
  env.RUDDER_OPERATOR_HOME = operatorHome;
  env.RUDDER_RUNTIME_TMPDIR = runtimeTmpDir;
  applyGitIdentityPreparationEnv(env, preparedGitIdentity);
  applyGitCredentialHelperPolicyEnv(env);

  const runtimeEnv = ensurePathInEnv(await ensureRudderCliInPath(__moduleDir, { ...process.env, ...env }));
  const { rudderMcpCommand, rudderMcpPreflight } = await prepareCoreMcp(__moduleDir, env, runtimeEnv);
  if (!rudderMcpPreflight.available) {
    await (input.onLog ?? (async () => {}))(
      "stderr",
      `[rudder] Rudder MCP is unavailable; continuing without Rudder MCP tools: ${rudderMcpPreflight.diagnostic}\n`,
    );
  }
  const { browserMcpCommand, browserMcpPreflight } = await prepareBrowserMcp(
    __moduleDir, env, runtimeEnv, browserEnabled,
  );
  if (browserEnabled && !browserMcpPreflight?.browserAvailable) {
    browserEnabled = false;
    env.RUDDER_BROWSER_ENABLED = "false";
    runtimeEnv.RUDDER_BROWSER_ENABLED = "false";
    await (input.onLog ?? (async () => {}))("stderr", `[rudder] ${browserMcpPreflight?.diagnostic}\n`);
  }
  const mcpConfigPath = await writeManagedClaudeMcpConfig(
    runtimeTmpDir,
    pickRudderMcpManagedEnv(env),
    rudderMcpCommand,
    browserMcpCommand ?? undefined,
    input.config,
    rudderMcpPreflight.available,
    input.onLog,
  );
  if (typeof runtimeEnv.PATH === "string") env.PATH = runtimeEnv.PATH;
  if (typeof runtimeEnv.Path === "string") env.Path = runtimeEnv.Path;
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const extraArgs = await resolveClaudeExtraArgs(config, input.onLog ?? (async () => {}));
  const permissionMode = resolveClaudePermissionMode(config);

  return {
    browserEnabled,
    command,
    cwd,
    workspaceId: workspaceId || null,
    workspaceRepoUrl: workspaceRepoUrl || null,
    workspaceRepoRef: workspaceRepoRef || null,
    env,
    timeoutSec,
    graceSec,
    extraArgs,
    permissionMode,
    settingsPath: managedClaudeHome.settingsPath,
    mcpConfigPath,
    runtimeTmpDir,
    rudderMcpPreflight,
    browserMcpPreflight,
  };
  } catch (error) {
    await fs.rm(runtimeTmpDir, { recursive: true, force: true });
    throw error;
  }
}

export async function runClaudeLogin(input: {
  runId: string;
  agent: AgentRuntimeExecutionContext["agent"];
  config: Record<string, unknown>;
  context?: Record<string, unknown>;
  authToken?: string;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}) {
  const onLog = input.onLog ?? (async () => {});
  const runtime = await buildClaudeRuntimeConfig({
    runId: input.runId,
    agent: input.agent,
    config: input.config,
    context: input.context ?? {},
    authToken: input.authToken,
    onLog,
  });

  try {
    const proc = await runChildProcess(input.runId, runtime.command, ["auth", "login"], {
      cwd: runtime.cwd,
      env: runtime.env,
      timeoutSec: runtime.timeoutSec,
      graceSec: runtime.graceSec,
      onLog,
    });

    const loginMeta = detectClaudeLoginRequired({
      parsed: null,
      stdout: proc.stdout,
      stderr: proc.stderr,
    });

    return buildLoginResult({
      proc,
      loginUrl: loginMeta.loginUrl,
    });
  } finally {
    await fs.rm(runtime.runtimeTmpDir, { recursive: true, force: true });
  }
}

export async function execute(ctx: AgentRuntimeExecutionContext): Promise<AgentRuntimeExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;

  const promptTemplate = selectPromptTemplate(
    asString(config.promptTemplate, ""),
    context,
  );
  const model = asString(config.model, "");
  const effort = asString(config.effort, "");
  const chrome = asBoolean(config.chrome, false);
  const maxTurns = asNumber(config.maxTurnsPerRun, 0);
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, false);
  const runtimeConfig = await buildClaudeRuntimeConfig({
    runId,
    agent,
    config,
    context,
    authToken,
    onLog,
  });
  const {
    browserEnabled,
    command,
    cwd,
    env,
    timeoutSec,
    graceSec,
    extraArgs,
    permissionMode,
    settingsPath,
    mcpConfigPath,
    runtimeTmpDir,
    rudderMcpPreflight,
    browserMcpPreflight,
  } = runtimeConfig;
  try {
  const effectiveEnv = Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const billingType = resolveClaudeBillingType(effectiveEnv);
  const claudeSkillEntries = await readRudderRuntimeSkillEntries(config, __moduleDir);
  const desiredClaudeSkillNames = resolveClaudeDesiredSkillNames(config, claudeSkillEntries);
  const effectiveDesiredClaudeSkillNames = filterRudderDesiredSkillsForBrowserCapability(
    claudeSkillEntries,
    desiredClaudeSkillNames,
    browserEnabled,
  );
  const skillsDir = await buildSkillsDir(claudeSkillEntries, effectiveDesiredClaudeSkillNames);
  const loadedSkills = claudeSkillEntries
    .filter((entry) => effectiveDesiredClaudeSkillNames.includes(entry.key))
    .map(loadedSkillMetadata);
  const loadedMcpServers = await readClaudeLoadedMcpServers(mcpConfigPath);
  const skillBoundaryPrompt = renderRuntimeSkillBoundary("Claude", loadedSkills);
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const loadedInstructions = await loadRuntimeInstructions(ctx, instructionsFilePath, { warningStream: "stderr" });
  const instructionsFileDir = loadedInstructions.instructionsDir;
  const imagePaths = runtimeImagePaths(ctx.media);
  const imageAttachmentNote =
    imagePaths.length > 0
      ? `Provided ${imagePaths.length} local image attachment path${imagePaths.length === 1 ? "" : "s"} in the prompt for Claude Code inspection.`
      : null;

  // When instructionsFilePath is configured, create a combined temp file that
  // includes both the file content and the path directive, so we only need
  // --append-system-prompt-file (Claude CLI forbids using both flags together).
  let effectiveInstructionsFilePath: string | undefined;
  const claudeSystemPrompt = agentInstructionFrame(loadedInstructions.prefix, skillBoundaryPrompt);
  if (claudeSystemPrompt) {
    const combinedPath = path.join(skillsDir, "agent-instructions.md");
    await fs.writeFile(combinedPath, claudeSystemPrompt, "utf-8");
    effectiveInstructionsFilePath = combinedPath;
  }
  const commandNotes = [
    ...loadedInstructions.commandNotes,
    "Configured first-party Rudder MCP tools for Claude Code.",
  ];
  if (!instructionsFilePath || loadedInstructions.prefix) {
    commandNotes.push(
      instructionsFilePath
        ? `Injected agent instructions via --append-system-prompt-file ${instructionsFilePath} (with path directive appended; relative references from ${instructionsFileDir}).`
        : "Injected Rudder operating contract via --append-system-prompt-file.",
      "Injected Rudder enabled-skill boundary via --append-system-prompt-file.",
    );
  }
  if (imageAttachmentNote) commandNotes.push(imageAttachmentNote);

  const { runtimeSessionId, sessionId, warning } = readLocalSession("Claude", runtime, cwd);
  if (warning) await onLog("stdout", warning);
  const { prompt, promptMetrics } = renderLocalPrompt(ctx, loadedInstructions, {
    sessionId,
    promptTemplate,
    skillBoundaryPrompt,
  });
  const agentInstructionStack = joinPromptSections([claudeSystemPrompt, prompt]);

  const buildClaudeArgs = (resumeSessionId: string | null) => {
    const args = ["--print", "-", "--output-format", "stream-json", "--verbose"];
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    if (dangerouslySkipPermissions) args.push("--dangerously-skip-permissions");
    else args.push("--permission-mode", permissionMode);
    if (chrome) args.push("--chrome");
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (maxTurns > 0) args.push("--max-turns", String(maxTurns));
    if (effectiveInstructionsFilePath) {
      args.push("--append-system-prompt-file", effectiveInstructionsFilePath);
    }
    args.push("--settings", settingsPath, "--setting-sources", "user", "--mcp-config", mcpConfigPath, "--strict-mcp-config");
    args.push("--add-dir", skillsDir);
    args.push("--add-dir", runtimeTmpDir);
    if (extraArgs.length > 0) args.push(...extraArgs);
    return args;
  };

  const parseFallbackErrorMessage = (proc: RunProcessResult) => {
    const stderrLine =
      proc.stderr
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ?? "";

    if ((proc.exitCode ?? 0) === 0) {
      return "Failed to parse claude JSON output";
    }

    return stderrLine
      ? `Claude exited with code ${proc.exitCode ?? -1}: ${stderrLine}`
      : `Claude exited with code ${proc.exitCode ?? -1}`;
  };

  const runAttempt = async (resumeSessionId: string | null) => {
    const args = buildClaudeArgs(resumeSessionId);
    if (onMeta) {
      await onMeta({
        agentRuntimeType: "claude_local",
        command,
        cwd,
        commandArgs: args,
        commandNotes,
        env: redactEnvForLogs(env),
        prompt,
        agentInstructionStack,
        promptMetrics,
        ...(loadedMcpServers ? { loadedMcpServers } : {}),
        loadedSkills,
        realizedSkills: loadedSkills,
        rudderMcp: rudderMcpRuntimeMetadata({ browserEnabled, preflight: rudderMcpPreflight }),
        browserMcp: rudderBrowserMcpRuntimeMetadata({
          available: browserEnabled,
          preflight: browserMcpPreflight,
        }),
        context,
      });
    }

    const proc = await runChildProcess(runId, command, args, {
      cwd,
      env,
      stdin: prompt,
      timeoutSec,
      graceSec,
      onSpawn,
      abortSignal: ctx.abortSignal,
      onLog,
    });

    const parsedStream = parseClaudeStreamJson(proc.stdout);
    const parsed = parsedStream.resultJson ?? parseJson(proc.stdout);
    return { proc, parsedStream, parsed };
  };

  const toAdapterResult = (
    attempt: Awaited<ReturnType<typeof runAttempt>>,
    opts: { fallbackSessionId: string | null; clearSessionOnMissingSession?: boolean },
  ): AgentRuntimeExecutionResult => {
    const { proc, parsedStream, parsed } = attempt;
    const loginMeta = detectClaudeLoginRequired({
      parsed,
      stdout: proc.stdout,
      stderr: proc.stderr,
    });
    const errorMeta =
      loginMeta.loginUrl != null
        ? {
            loginUrl: loginMeta.loginUrl,
          }
        : undefined;

    if (proc.timedOut) {
      return {
        ...runtimeTimeout(proc, timeoutSec),
        errorCode: "timeout",
        errorMeta,
        clearSession: Boolean(opts.clearSessionOnMissingSession),
      };
    }

    if (!parsed) {
      const fallbackErrorMessage = parseFallbackErrorMessage(proc);
      const networkSuspension = classifyAgentRuntimeNetworkFailure({
        errorCode: loginMeta.requiresLogin ? "claude_auth_required" : null,
        message: fallbackErrorMessage,
        stdout: proc.stdout,
        stderr: proc.stderr,
        provider: "anthropic",
        model,
        sessionId: opts.fallbackSessionId,
        sessionParams: opts.fallbackSessionId ? { sessionId: opts.fallbackSessionId, cwd } : null,
      });
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: false,
        errorMessage: fallbackErrorMessage,
        errorCode: loginMeta.requiresLogin ? "claude_auth_required" : null,
        errorMeta,
        resultJson: {
          stdout: proc.stdout,
          stderr: proc.stderr,
        },
        ...(networkSuspension ? { networkSuspension } : {}),
        clearSession: Boolean(opts.clearSessionOnMissingSession),
      };
    }

    const usage =
      parsedStream.usage ??
      (() => {
        const usageObj = parseObject(parsed.usage);
        const cacheReadInputTokens = asNumber(usageObj.cache_read_input_tokens, 0);
        const cacheCreationInputTokens = asNumber(usageObj.cache_creation_input_tokens, 0);
        return {
          inputTokens: asNumber(usageObj.input_tokens, 0),
          cachedInputTokens: cacheReadInputTokens + cacheCreationInputTokens,
          outputTokens: asNumber(usageObj.output_tokens, 0),
        };
      })();

    const resolvedSessionId =
      parsedStream.sessionId ??
      (asString(parsed.session_id, opts.fallbackSessionId ?? "") || opts.fallbackSessionId);
    const resolvedSessionParams = localSessionParams(resolvedSessionId, runtimeConfig);
    const clearSessionForMaxTurns = isClaudeMaxTurnsResult(parsed);
    const resolvedModel = parsedStream.model || asString(parsed.model, model);
    const networkSuspension = classifyAgentRuntimeNetworkFailure({
      errorCode: loginMeta.requiresLogin ? "claude_auth_required" : null,
      message: describeClaudeFailure(parsed),
      stdout: proc.stdout,
      stderr: proc.stderr,
      provider: "anthropic",
      model: resolvedModel,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      modelOutputObserved: parsedStream.modelOutputObserved,
      toolActivityObserved: parsedStream.toolActivityObserved,
      terminalEventObserved: Boolean(parsedStream.resultJson),
    });

    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: false,
      errorMessage:
        (proc.exitCode ?? 0) === 0
          ? null
          : describeClaudeFailure(parsed) ?? `Claude exited with code ${proc.exitCode ?? -1}`,
      errorCode: loginMeta.requiresLogin ? "claude_auth_required" : null,
      errorMeta,
      usage,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      sessionDisplayId: resolvedSessionId,
      provider: "anthropic",
      biller: "anthropic",
      model: resolvedModel,
      billingType,
      costUsd: parsedStream.costUsd ?? asNumber(parsed.total_cost_usd, 0),
      resultJson: parsed,
      summary: parsedStream.summary || asString(parsed.result, ""),
      ...(networkSuspension ? { networkSuspension } : {}),
      clearSession: clearSessionForMaxTurns || Boolean(opts.clearSessionOnMissingSession && !resolvedSessionId),
    };
  };

  try {
    const initial = await runAttempt(sessionId ?? null);
    if (
      sessionId &&
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      initial.parsed &&
      isClaudeUnknownSessionError(initial.parsed)
    ) {
      await onLog(
        "stdout",
        `[rudder] Claude resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
      );
      const retry = await runAttempt(null);
      return toAdapterResult(retry, { fallbackSessionId: null, clearSessionOnMissingSession: true });
    }

    return toAdapterResult(initial, { fallbackSessionId: runtimeSessionId || runtime.sessionId });
  } finally {
    await fs.rm(skillsDir, { recursive: true, force: true });
  }
  } finally {
    await fs.rm(runtimeTmpDir, { recursive: true, force: true });
  }
}
