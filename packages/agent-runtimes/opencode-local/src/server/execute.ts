import {
  applyRudderBrowserCapabilityEnv,
  classifyAgentRuntimeNetworkFailure,
  inferOpenAiCompatibleBiller,
  pickRudderMcpManagedEnv,
  preflightManagedExternalMcpBindings,
  RUDDER_BROWSER_MCP_SERVER_NAME,
  RUDDER_MCP_MANAGED_ENV_KEYS,
  RUDDER_MCP_SERVER_NAME,
  rudderBrowserMcpRuntimeMetadata,
  rudderMcpRuntimeMetadata,
  type AgentRuntimeExecutionContext,
  type AgentRuntimeExecutionResult,
  type RudderMcpCliCommand,
  type RudderMcpManagedEnv,
} from "@rudderhq/agent-runtime-utils";
import { applyGitCredentialHelperPolicyEnv, applyGitIdentityPreparationEnv, ensureGitIdentityFileConfig } from "@rudderhq/agent-runtime-utils/git-identity";
import {
  resolveRudderBrowserMcpCliCommand,
  resolveRudderMcpCliCommand,
} from "@rudderhq/agent-runtime-utils/rudder-mcp-server";
import {
  agentInstructionFrame,
  asBoolean,
  asNumber,
  asString,
  buildRudderEnv,
  configuredRuntimeArgs,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  ensurePathInEnv,
  ensureRudderCliInPath,
  filterRudderDesiredSkillsForBrowserCapability,
  firstNonEmptyLine,
  injectLocalSkills,
  linkRuntimeHomeEntries,
  loadedSkillMetadata,
  loadRuntimeInstructions,
  localSessionParams,
  parseObject,
  prepareBrowserMcp,
  prepareCoreMcp,
  prepareLocalRuntimeWorkspace,
  promptInstructionNotes,
  pruneLegacyLocalCliCredentialHomeEntries,
  readLocalSession,
  readRudderRuntimeSkillEntries,
  redactEnvForLogs,
  renderLocalPrompt,
  renderLocalSkillInstructions,
  resolveLocalOperatorHome,
  resolveRudderDesiredSkillNames,
  runChildProcess,
  runtimeTimeout,
  selectPromptTemplate,
} from "@rudderhq/agent-runtime-utils/server-utils";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readOpenCodeLoadedMcpServers } from "./mcp-evidence.js";
import { validateOpenCodeModelConfig } from "./models.js";
import { isOpenCodeUnknownSessionError, parseOpenCodeJsonl, parseOpenCodeJsonlLine } from "./parse.js";
import { resolveManagedOpenCodeHomeDir } from "./skills.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const OPENCODE_PROTECTED_ENV_KEYS = new Set([
  "AGENT_HOME",
  "HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DISABLE_CLAUDE_CODE",
  "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
  "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS",
  ...RUDDER_MCP_MANAGED_ENV_KEYS,
  "RUDDER_DESKTOP_CLI_ENTRY",
  "RUDDER_AGENT_ROOT",
  "RUDDER_OPERATOR_HOME",
  "USERPROFILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
]);
const OPENCODE_INHERITED_ENV_BLOCKLIST = new Set([
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_DIR",
]);
const SHARED_OPENCODE_HOME_ENTRIES = [
  ".local/share/opencode",
  ".cache/opencode",
] as const;
const OPENCODE_CONFIG_FILE_CANDIDATES = ["opencode.json", "opencode.jsonc"] as const;
const MANAGED_OPENCODE_CONFIG_FILE = "opencode.json";
const OPENCODE_PROMPT_FILE_MESSAGE = "Follow the attached Rudder runtime prompt file exactly.";
const CHAT_MODE_DEFAULT_TIMEOUT_SEC = 60;
const DEFAULT_STARTUP_IDLE_TIMEOUT_SEC = 90;
const DEFAULT_TOOL_LOOP_IDLE_TIMEOUT_SEC = 90;
const SAFE_OPENCODE_STRING_CONFIG_KEYS = [
  "$schema",
  "model",
  "small_model",
  "theme",
  "username",
] as const;
const UNSAFE_OPENCODE_CONFIG_ENTRIES = [
  "agent",
  "agents",
  "mode",
  "modes",
  "skill",
  "skills",
  "plugin",
  "plugins",
  "tools",
  "command",
  "commands",
  "hooks",
  "mcp",
] as const;
const UNSAFE_OPENCODE_CONFIG_ENTRY_SET = new Set<string>(UNSAFE_OPENCODE_CONFIG_ENTRIES);

function parseModelProvider(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return null;
  return trimmed.slice(0, trimmed.indexOf("/")).trim() || null;
}

function resolveOpenCodeBiller(env: Record<string, string>, provider: string | null): string {
  return inferOpenAiCompatibleBiller(env, null) ?? provider ?? "unknown";
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

async function removeManagedOpenCodeConfigExtensions(configDir: string) {
  for (const entry of UNSAFE_OPENCODE_CONFIG_ENTRIES) {
    await fs.rm(path.join(configDir, entry), { recursive: true, force: true }).catch(() => {});
  }
  for (const fileName of OPENCODE_CONFIG_FILE_CANDIDATES) {
    if (fileName === MANAGED_OPENCODE_CONFIG_FILE) continue;
    await fs.rm(path.join(configDir, fileName), { force: true }).catch(() => {});
  }
}

function sanitizeOpenCodeConfig(rawConfig: unknown): Record<string, unknown> {
  const source = parseObject(rawConfig);
  const sanitized: Record<string, unknown> = {};
  for (const key of SAFE_OPENCODE_STRING_CONFIG_KEYS) {
    const value = source[key];
    if (typeof value === "string") sanitized[key] = value;
  }
  const provider = sanitizeOpenCodeProviderConfig(source.provider);
  if (provider) sanitized.provider = provider;
  sanitized.autoupdate = false;
  if (typeof sanitized.$schema !== "string") {
    sanitized.$schema = "https://opencode.ai/config.json";
  }
  return sanitized;
}

function sanitizeOpenCodeProviderConfig(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const sanitized = sanitizeOpenCodeProviderValue(value);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) return null;
  return Object.keys(sanitized).length > 0 ? sanitized as Record<string, unknown> : null;
}

function sanitizeOpenCodeProviderValue(value: unknown): unknown {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => sanitizeOpenCodeProviderValue(entry))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value !== "object") return undefined;

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_OPENCODE_CONFIG_ENTRY_SET.has(key)) continue;
    const next = sanitizeOpenCodeProviderValue(entry);
    if (next !== undefined) sanitized[key] = next;
  }
  return sanitized;
}

async function readOpenCodeConfigFile(sourceHome: string): Promise<Record<string, unknown>> {
  for (const fileName of OPENCODE_CONFIG_FILE_CANDIDATES) {
    const configPath = path.join(sourceHome, ".config", "opencode", fileName);
    const content = await fs.readFile(configPath, "utf8").catch(() => "");
    if (!content.trim()) continue;
    try {
      return sanitizeOpenCodeConfig(JSON.parse(content));
    } catch {
      continue;
    }
  }
  return sanitizeOpenCodeConfig({});
}

export async function resolveRudderOpenCodeMcpConfig(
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
    type: "local",
    command: [rudderMcp.command, ...rudderMcp.args],
    enabled: true,
    ...(Object.keys(env).length > 0 ? { environment: env } : {}),
  };
}

export async function resolveRudderOpenCodeMcpConfigs(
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
    configs[RUDDER_MCP_SERVER_NAME] = await resolveRudderOpenCodeMcpConfig(
      managedEnv,
      verifiedCommand,
    );
  }
  if (managedEnv.RUDDER_BROWSER_ENABLED === "true") {
    const browserMcp = verifiedBrowserCommand ?? await resolveRudderBrowserMcpCliCommand(__moduleDir);
    const env = { ...(browserMcp.env ?? {}), ...managedEnv };
    configs[RUDDER_BROWSER_MCP_SERVER_NAME] = {
      type: "local",
      command: [browserMcp.command, ...browserMcp.args],
      enabled: true,
      ...(Object.keys(env).length > 0 ? { environment: env } : {}),
    };
  }
  Object.assign(
    configs,
    await resolveManagedExternalOpenCodeMcpConfigs(runtimeConfig, managedEnv, options.onFailure),
  );
  return configs;
}

export async function resolveManagedExternalOpenCodeMcpConfigs(
  runtimeConfig: unknown,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  onFailure?: (serverName: string | null, error: Error) => void | Promise<void>,
): Promise<Record<string, Record<string, unknown>>> {
  return Object.fromEntries(
    (await preflightManagedExternalMcpBindings(runtimeConfig, env, { onFailure })).map((binding) => [
      binding.serverName,
      {
        type: "remote",
        url: binding.proxyUrl,
        enabled: true,
        oauth: false,
        headers: {
          Authorization: `Bearer {env:${binding.bearerTokenEnvVar}}`,
        },
        timeout: binding.toolTimeoutMs,
      },
    ]),
  );
}

async function ensureManagedOpenCodeConfig(input: {
  sourceHome: string;
  targetHome: string;
  configPath?: string;
  managedEnv?: RudderMcpManagedEnv;
  verifiedCommand?: RudderMcpCliCommand;
  verifiedBrowserCommand?: RudderMcpCliCommand;
  runtimeConfig?: unknown;
  includeCoreMcp?: boolean;
  onLog: AgentRuntimeExecutionContext["onLog"];
}) {
  const configDir = input.configPath
    ? path.dirname(input.configPath)
    : path.join(input.targetHome, ".config", "opencode");
  const existing = await fs.lstat(configDir).catch(() => null);
  if (existing?.isSymbolicLink()) {
    await fs.unlink(configDir);
  }

  await fs.mkdir(configDir, { recursive: true });
  if (!input.configPath) await removeManagedOpenCodeConfigExtensions(configDir);

  const config = await readOpenCodeConfigFile(input.sourceHome);
  config.mcp = await resolveRudderOpenCodeMcpConfigs(
    input.managedEnv ?? {},
    input.verifiedCommand,
    input.verifiedBrowserCommand,
    input.runtimeConfig,
    {
      includeCore: input.includeCoreMcp,
      onFailure: async (serverName, error) => {
        await input.onLog(
          "stderr",
          `[rudder] Managed MCP ${serverName ? `server "${serverName}"` : "configuration"} was omitted: ${error.message}\n`,
        );
      },
    },
  );
  const configPath = input.configPath ?? path.join(configDir, MANAGED_OPENCODE_CONFIG_FILE);
  const tempPath = `${configPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, configPath);
    await fs.chmod(configPath, 0o600);
  } finally {
    await fs.rm(tempPath, { force: true });
  }
  await input.onLog(
    "stdout",
    `[rudder] Wrote sanitized OpenCode config into adapter-managed runtime state ${configDir}.\n`,
  );
}

function resolveSharedOpenCodeHomeDir(env: NodeJS.ProcessEnv): string {
  return path.resolve(nonEmpty(env.HOME) ?? os.homedir());
}

function resolveManagedOpenCodeSkillsDir(homeDir: string): string {
  return path.join(homeDir, ".claude", "skills");
}

async function prepareManagedOpenCodeHome(
  env: NodeJS.ProcessEnv,
  operatorHome: string,
  onLog: AgentRuntimeExecutionContext["onLog"],
  orgId: string,
  managedEnv: RudderMcpManagedEnv = {},
): Promise<string> {
  const sourceHome = path.resolve(operatorHome);
  const targetHome = resolveManagedOpenCodeHomeDir({ env }, orgId);
  if (targetHome === sourceHome) return targetHome;

  await fs.mkdir(targetHome, { recursive: true });
  await pruneLegacyLocalCliCredentialHomeEntries({ targetHome, onLog });
  await fs.mkdir(resolveManagedOpenCodeSkillsDir(targetHome), { recursive: true });

  await linkRuntimeHomeEntries(sourceHome, targetHome, SHARED_OPENCODE_HOME_ENTRIES);
  await ensureManagedOpenCodeConfig({ sourceHome, targetHome, managedEnv, onLog });

  await onLog(
    "stdout",
    `[rudder] Using adapter-managed OpenCode runtime state "${targetHome}" with operator HOME "${sourceHome}".\n`,
  );
  return targetHome;
}

export async function execute(ctx: AgentRuntimeExecutionContext): Promise<AgentRuntimeExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;

  const promptTemplate = selectPromptTemplate(
    asString(config.promptTemplate, ""),
    context,
  );
  const command = asString(config.command, "opencode");
  const model = asString(config.model, "").trim();
  const variant = asString(config.variant, "").trim();
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, false);

  const workspace = prepareLocalRuntimeWorkspace(context, config, "opencode");
  const { cwd, applyContextEnv } = workspace;
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = { ...buildRudderEnv(agent) };
  env.RUDDER_RUN_ID = runId;
  applyContextEnv(env);
  for (const [key, value] of Object.entries(envConfig)) {
    if (OPENCODE_PROTECTED_ENV_KEYS.has(key)) continue;
    if (typeof value === "string") env[key] = value;
  }
  let browserEnabled = applyRudderBrowserCapabilityEnv(env, config);
  const sourceEnv = { ...process.env };
  const operatorHome = resolveLocalOperatorHome(sourceEnv);
  if (authToken) env.RUDDER_API_KEY = authToken;
  const managedHome = await prepareManagedOpenCodeHome(
    { ...sourceEnv, ...env },
    operatorHome,
    onLog,
    agent.orgId,
    {},
  );
  const runtimeTmpDir = path.join(managedHome, "runtime-tmp", runId);
  await fs.mkdir(runtimeTmpDir, { recursive: true });
  try {
  const runConfigPath = path.join(runtimeTmpDir, MANAGED_OPENCODE_CONFIG_FILE);
  const preparedGitIdentity = await ensureGitIdentityFileConfig({
    cwd,
    home: managedHome,
    sourceEnv,
    onLog,
  });
  env.HOME = operatorHome;
  env.USERPROFILE = operatorHome;
  env.OPENCODE_CONFIG = runConfigPath;
  env.OPENCODE_DISABLE_CLAUDE_CODE = "true";
  env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = "true";
  env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = "true";
  env.RUDDER_OPERATOR_HOME = operatorHome;
  env.XDG_CONFIG_HOME = path.join(managedHome, ".config");
  env.XDG_DATA_HOME = path.join(managedHome, ".local", "share");
  env.XDG_CACHE_HOME = path.join(managedHome, ".cache");
  applyGitIdentityPreparationEnv(env, preparedGitIdentity);
  applyGitCredentialHelperPolicyEnv(env);
  const openCodeSkillEntries = await readRudderRuntimeSkillEntries(config, __moduleDir);
  const desiredOpenCodeSkillNames = resolveRudderDesiredSkillNames(config, openCodeSkillEntries);
  const isChatResultRepair = context.rudderChatResultRepair === true;
  const managedOpenCodeSkillsDir = resolveManagedOpenCodeSkillsDir(managedHome);
  const runtimeEnv = Object.fromEntries(
    Object.entries(ensurePathInEnv(await ensureRudderCliInPath(__moduleDir, { ...process.env, ...env })))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  for (const key of OPENCODE_INHERITED_ENV_BLOCKLIST) {
    delete runtimeEnv[key];
  }
  for (const key of RUDDER_MCP_MANAGED_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.trim().length > 0) runtimeEnv[key] = value;
    else delete runtimeEnv[key];
  }
  const { rudderMcpCommand, rudderMcpPreflight } = await prepareCoreMcp(__moduleDir, env, runtimeEnv);
  if (!rudderMcpPreflight.available) {
    await onLog(
      "stderr",
      `[rudder] Rudder MCP is unavailable; continuing without Rudder MCP tools: ${rudderMcpPreflight.diagnostic}\n`,
    );
  }
  delete runtimeEnv.RUDDER_DESKTOP_CLI_ENTRY;
  delete runtimeEnv.RUDDER_MCP_RUDDER_BIN;
  const { browserMcpCommand, browserMcpPreflight } = await prepareBrowserMcp(
    __moduleDir, env, runtimeEnv, browserEnabled,
  );
  if (browserEnabled && !browserMcpPreflight?.browserAvailable) {
    browserEnabled = false;
    env.RUDDER_BROWSER_ENABLED = "false";
    runtimeEnv.RUDDER_BROWSER_ENABLED = "false";
    await onLog("stderr", `[rudder] ${browserMcpPreflight?.diagnostic}\n`);
  }
  const effectiveDesiredOpenCodeSkillNames = filterRudderDesiredSkillsForBrowserCapability(
    openCodeSkillEntries,
    desiredOpenCodeSkillNames,
    browserEnabled,
  );
  const selectedOpenCodeSkillEntries = openCodeSkillEntries
    .filter((entry) => effectiveDesiredOpenCodeSkillNames.includes(entry.key));
  const loadedSkills = selectedOpenCodeSkillEntries.map(loadedSkillMetadata);
  await fs.mkdir(managedOpenCodeSkillsDir, { recursive: true });
  await injectLocalSkills("OpenCode", onLog, managedOpenCodeSkillsDir, openCodeSkillEntries, selectedOpenCodeSkillEntries);
  const selectedSkillPrompt = await renderLocalSkillInstructions(
    "OpenCode",
    onLog,
    managedOpenCodeSkillsDir,
    isChatResultRepair ? [] : selectedOpenCodeSkillEntries,
  );
  await ensureManagedOpenCodeConfig({
    sourceHome: operatorHome,
    targetHome: managedHome,
    configPath: runConfigPath,
    managedEnv: pickRudderMcpManagedEnv(env),
    verifiedCommand: rudderMcpCommand,
    verifiedBrowserCommand: browserMcpCommand ?? undefined,
    runtimeConfig: config,
    includeCoreMcp: rudderMcpPreflight.available,
    onLog,
  });
  const loadedMcpServers = await readOpenCodeLoadedMcpServers(runConfigPath);
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  validateOpenCodeModelConfig({ model });

  const configuredTimeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const extraArgs = configuredRuntimeArgs(config);

  const { runtimeSessionId, sessionId, warning } = readLocalSession("OpenCode", runtime, cwd);
  if (warning) await onLog("stdout", warning);

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const resolvedInstructionsFilePath = instructionsFilePath
    ? path.resolve(cwd, instructionsFilePath)
    : "";
  const loadedInstructions = await loadRuntimeInstructions(ctx, resolvedInstructionsFilePath);

  const commandNotes = [
    ...loadedInstructions.commandNotes,
    "Configured first-party Rudder MCP tools for OpenCode.",
    ...promptInstructionNotes(loadedInstructions, "stdin prompt"),
  ];

  const { prompt, promptMetrics } = renderLocalPrompt(ctx, loadedInstructions, {
    sessionId,
    promptTemplate,
    inlineInstructions: agentInstructionFrame(loadedInstructions.prefix, selectedSkillPrompt),
  });
  const promptFilePath = path.join(runtimeTmpDir, "rudder-prompt.md");
  await fs.writeFile(promptFilePath, prompt, "utf8");
  const useStdinPrompt = context.chatMode === true;
  const hasChatModeTimeoutFallback = useStdinPrompt && configuredTimeoutSec <= 0;
  const timeoutSec = hasChatModeTimeoutFallback
    ? CHAT_MODE_DEFAULT_TIMEOUT_SEC
    : configuredTimeoutSec;
  const toolLoopIdleTimeoutSec = Math.max(
    1,
    asNumber(config.toolLoopIdleTimeoutSec, asNumber(env.RUDDER_OPENCODE_TOOL_LOOP_IDLE_TIMEOUT_SEC, DEFAULT_TOOL_LOOP_IDLE_TIMEOUT_SEC)),
  );
  const startupIdleTimeoutSec = Math.max(
    1,
    asNumber(config.startupIdleTimeoutSec, asNumber(env.RUDDER_OPENCODE_STARTUP_IDLE_TIMEOUT_SEC, DEFAULT_STARTUP_IDLE_TIMEOUT_SEC)),
  );
  const effectiveCommandNotes = hasChatModeTimeoutFallback
    ? [
        ...commandNotes,
        `Applied ${CHAT_MODE_DEFAULT_TIMEOUT_SEC}s default timeout for OpenCode chat mode because timeoutSec was unset.`,
      ]
    : commandNotes;

  const buildArgs = (resumeSessionId: string | null, redactPromptFile: boolean) => {
    const args = ["run", "--pure", "--format", "json", "--dir", cwd];
    if (!useStdinPrompt) args.push(OPENCODE_PROMPT_FILE_MESSAGE);
    if (resumeSessionId) args.push("--session", resumeSessionId);
    if (model) args.push("--model", model);
    if (variant) args.push("--variant", variant);
    if (dangerouslySkipPermissions) args.push("--dangerously-skip-permissions");
    if (extraArgs.length > 0) args.push(...extraArgs);
    if (!useStdinPrompt) {
      args.push("--file", redactPromptFile ? `<rudder prompt file ${prompt.length} chars>` : promptFilePath);
    }
    return args;
  };

  const runAttempt = async (resumeSessionId: string | null) => {
    const args = buildArgs(resumeSessionId, false);
    if (onMeta) {
      await onMeta({
        agentRuntimeType: "opencode_local",
        command,
        cwd,
        commandNotes: effectiveCommandNotes,
        commandArgs: buildArgs(resumeSessionId, true),
        env: redactEnvForLogs(env),
        prompt,
        agentInstructionStack: prompt,
        promptMetrics,
        ...(loadedMcpServers ? { loadedMcpServers } : {}),
        loadedSkills,
        realizedSkills: loadedSkills,
        promptInjectedSkills: loadedSkills,
        rudderMcp: rudderMcpRuntimeMetadata({ browserEnabled, preflight: rudderMcpPreflight }),
        browserMcp: rudderBrowserMcpRuntimeMetadata({
          available: browserEnabled,
          preflight: browserMcpPreflight,
        }),
        context,
      });
    }

    let stdoutBuffer = "";
    let sawTerminalContent = false;
    let sawTerminalCompletionSummary = false;
    let stoppedAfterTerminalText = false;
    let stoppedAfterToolLoopIdle = false;
    let stoppedAfterStartupIdle = false;
    const terminalStopController = new AbortController();
    let startupIdleTimer: ReturnType<typeof setTimeout> | null = null;
    let toolLoopIdleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearStartupIdleTimer = () => {
      if (!startupIdleTimer) return;
      clearTimeout(startupIdleTimer);
      startupIdleTimer = null;
    };
    const clearToolLoopIdleTimer = () => {
      if (!toolLoopIdleTimer) return;
      clearTimeout(toolLoopIdleTimer);
      toolLoopIdleTimer = null;
    };
    const armToolLoopIdleTimer = () => {
      clearToolLoopIdleTimer();
      toolLoopIdleTimer = setTimeout(() => {
        stoppedAfterToolLoopIdle = true;
        if (!terminalStopController.signal.aborted) terminalStopController.abort();
      }, toolLoopIdleTimeoutSec * 1000);
    };
    startupIdleTimer = setTimeout(() => {
      stoppedAfterStartupIdle = true;
      if (!terminalStopController.signal.aborted) terminalStopController.abort();
    }, startupIdleTimeoutSec * 1000);
    const abortSignals: AbortSignal[] = [
      ctx.abortSignal,
      terminalStopController.signal,
    ].filter((signal): signal is AbortSignal => Boolean(signal));
    const combinedAbortSignal = abortSignals.length > 0
      ? AbortSignal.any(abortSignals)
      : undefined;
    const bufferedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
      if (stream !== "stdout") {
        await onLog(stream, chunk);
        return;
      }

      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const parsedLine = parseOpenCodeJsonlLine(line.trim());
        if (parsedLine) clearStartupIdleTimer();
        if (parsedLine?.type === "assistantText" && parsedLine.text.trim().length > 0) {
          sawTerminalContent = true;
        }
        const sawCompletionSummary =
          parsedLine?.type === "syntheticText" &&
          parsedLine.completion &&
          parsedLine.text.trim().length > 0;
        if (parsedLine && parsedLine.type !== "other") clearToolLoopIdleTimer();
        if (sawCompletionSummary) {
          sawTerminalCompletionSummary = true;
        }
        if (parsedLine?.type === "toolCallsStepFinish") {
          armToolLoopIdleTimer();
        }
        if (parsedLine?.type === "terminalStop" && sawTerminalContent && !terminalStopController.signal.aborted) {
          stoppedAfterTerminalText = true;
          terminalStopController.abort();
        }
        if (parsedLine?.type === "terminalStop" && sawTerminalCompletionSummary && !terminalStopController.signal.aborted) {
          stoppedAfterTerminalText = true;
          terminalStopController.abort();
        }
      }
      await onLog(stream, chunk);
    };

    const proc = await runChildProcess(runId, command, args, {
        cwd,
        env: runtimeEnv,
        timeoutSec,
        graceSec,
        stdin: useStdinPrompt ? prompt : undefined,
        onSpawn,
        abortSignal: combinedAbortSignal,
        onLog: bufferedOnLog,
      })
      .finally(() => {
        clearStartupIdleTimer();
        clearToolLoopIdleTimer();
      });
    return {
      proc: stoppedAfterTerminalText && !proc.timedOut && proc.signal === "SIGTERM"
        ? { ...proc, exitCode: 0, signal: null }
        : proc,
      rawStderr: proc.stderr,
      parsed: parseOpenCodeJsonl(proc.stdout),
      stoppedAfterTerminalText,
      stoppedAfterToolLoopIdle,
      stoppedAfterStartupIdle,
    };
  };

  const toResult = (
    attempt: Awaited<ReturnType<typeof runAttempt>>,
    clearSessionOnMissingSession = false,
  ): AgentRuntimeExecutionResult => {
    if (attempt.proc.timedOut) {
      return {
        ...runtimeTimeout(attempt.proc, timeoutSec),
        clearSession: clearSessionOnMissingSession,
      };
    }

    const resolvedSessionId =
      attempt.parsed.sessionId ??
      (clearSessionOnMissingSession ? null : runtimeSessionId ?? runtime.sessionId ?? null);
    const resolvedSessionParams = localSessionParams(resolvedSessionId, workspace);

    const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
    const rawExitCode = attempt.proc.exitCode;
    const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
    const parsedSummary = attempt.parsed.summary.trim() || attempt.parsed.completionSummary?.trim() || "";
    const startupIdle = attempt.stoppedAfterStartupIdle === true;
    const toolLoopIdle = attempt.stoppedAfterToolLoopIdle === true;
    const missingFinalSummary =
      !parsedError &&
      !startupIdle &&
      !toolLoopIdle &&
      (rawExitCode ?? 0) === 0 &&
      parsedSummary.length === 0;
    const synthesizedExitCode =
      (parsedError || missingFinalSummary || startupIdle || toolLoopIdle) && (rawExitCode ?? 0) === 0 ? 1 : rawExitCode;
    const fallbackErrorMessage =
      parsedError ||
      (startupIdle
        ? `OpenCode stopped after ${startupIdleTimeoutSec}s without emitting JSON output.`
        : "") ||
      (toolLoopIdle
        ? `OpenCode stopped after ${toolLoopIdleTimeoutSec}s without continuing after a Rudder tool-call step.`
        : "") ||
      (missingFinalSummary
        ? "OpenCode completed without a final text summary; Rudder requires final text to persist a trustworthy run result."
        : "") ||
      stderrLine ||
      `OpenCode exited with code ${synthesizedExitCode ?? -1}`;
    const modelId = model || null;
    const networkSuspension = classifyAgentRuntimeNetworkFailure({
      errorCode: startupIdle ? "opencode_startup_idle" : toolLoopIdle ? "opencode_tool_loop_idle" : null,
      message: fallbackErrorMessage,
      stdout: attempt.proc.stdout,
      stderr: attempt.rawStderr,
      provider: parseModelProvider(modelId),
      model: modelId,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      modelOutputObserved: attempt.parsed.modelOutputObserved,
      toolActivityObserved: attempt.parsed.toolActivityObserved,
      terminalEventObserved: attempt.parsed.terminalStop,
    });

    return {
      exitCode: synthesizedExitCode,
      signal: attempt.proc.signal,
      timedOut: false,
      errorMessage: (synthesizedExitCode ?? 0) === 0 ? null : fallbackErrorMessage,
      errorCode: startupIdle ? "opencode_startup_idle" : toolLoopIdle ? "opencode_tool_loop_idle" : null,
      usage: {
        inputTokens: attempt.parsed.usage.inputTokens,
        outputTokens: attempt.parsed.usage.outputTokens,
        cachedInputTokens: attempt.parsed.usage.cachedInputTokens,
      },
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      sessionDisplayId: resolvedSessionId,
      provider: parseModelProvider(modelId),
      biller: resolveOpenCodeBiller(runtimeEnv, parseModelProvider(modelId)),
      model: modelId,
      billingType: "unknown",
      costUsd: attempt.parsed.costUsd,
      resultJson: {
        stdout: attempt.proc.stdout,
        stderr: attempt.proc.stderr,
        ...(missingFinalSummary ? { summaryStatus: "missing_final_text" } : {}),
        ...(startupIdle ? { summaryStatus: "startup_idle", stoppedAfterStartupIdle: true } : {}),
        ...(toolLoopIdle ? { summaryStatus: "tool_loop_idle", stoppedAfterToolLoopIdle: true } : {}),
      },
      summary: parsedSummary || ((synthesizedExitCode ?? 0) === 0 ? "" : fallbackErrorMessage),
      clearSession: Boolean(clearSessionOnMissingSession && !attempt.parsed.sessionId),
      ...(networkSuspension ? { networkSuspension } : {}),
    };
  };

  const initial = await runAttempt(sessionId);
  const initialFailed =
    !initial.proc.timedOut && ((initial.proc.exitCode ?? 0) !== 0 || Boolean(initial.parsed.errorMessage));
  if (
    sessionId &&
    initialFailed &&
    isOpenCodeUnknownSessionError(initial.proc.stdout, initial.rawStderr)
  ) {
    await onLog(
      "stdout",
      `[rudder] OpenCode session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
    );
    const retry = await runAttempt(null);
    return toResult(retry, true);
  }

  return toResult(initial);
  } finally {
    await fs.rm(runtimeTmpDir, { recursive: true, force: true });
  }
}
