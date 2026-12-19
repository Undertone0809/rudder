import {
  applyRudderBrowserCapabilityEnv,
  classifyAgentRuntimeNetworkFailure,
  inferOpenAiCompatibleBiller,
  RUDDER_BROWSER_MCP_SERVER_NAME,
  RUDDER_BROWSER_MCP_TOOL_NAMES,
  RUDDER_CORE_MCP_TOOL_NAMES,
  RUDDER_MCP_LEGACY_SERVER_NAMES,
  RUDDER_MCP_MANAGED_ENV_KEYS,
  RUDDER_MCP_SERVER_NAME,
  rudderBrowserMcpRuntimeMetadata,
  rudderMcpRuntimeMetadata,
  type AgentRuntimeExecutionContext,
  type AgentRuntimeExecutionResult
} from "@rudderhq/agent-runtime-utils";
import { applyGitCredentialHelperPolicyEnv, applyGitIdentityPreparationEnv, ensureGitIdentityFileConfig } from "@rudderhq/agent-runtime-utils/git-identity";
import {
  preflightRudderBrowserMcpServer,
  preflightRudderMcpServer,
} from "@rudderhq/agent-runtime-utils/rudder-mcp-preflight";
import {
  resolveRudderBrowserMcpCliCommand,
  resolveRudderMcpCliCommand,
} from "@rudderhq/agent-runtime-utils/rudder-mcp-server";
import {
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
  joinPromptSections,
  loadedSkillMetadata,
  loadRuntimeInstructions,
  parseJson,
  parseObject,
  prepareLocalRuntimeWorkspace,
  readLocalSession,
  readRudderRuntimeSkillEntries,
  redactEnvForLogs,
  renderLocalPrompt,
  renderRuntimeSkillBoundary,
  resolveLocalOperatorHome,
  resolveRudderDesiredSkillNames,
  runChildProcess,
  runtimeTimeout,
  selectPromptTemplate,
  shouldIncludeRuntimeHeartbeatInstructions,
} from "@rudderhq/agent-runtime-utils/server-utils";
import { RUDDER_AGENT_V1_MCP_TOOL_NAMES } from "@rudderhq/shared";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PI_PROTECTED_ENV_KEYS } from "./config.js";
import {
  discoverPiManagedExternalMcpBindings,
  renderPiManagedExternalMcpExtension,
} from "./managed-external-mcp.js";
import { readPiLoadedMcpServers } from "./mcp-evidence.js";
import { ensurePiModelConfiguredAndAvailable } from "./models.js";
import {
  ensurePiOpenCodeAnonymousModelsConfig,
  parsePiModelId,
  parsePiModelProvider,
} from "./opencode-anonymous-config.js";
import { isPiUnknownSessionError, parsePiJsonl, parsePiJsonlLine } from "./parse.js";
import { prepareManagedPiHome } from "./skills.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const MAX_PI_LOG_TEXT_CHARS = 4_000;
const MAX_PI_RESULT_STDOUT_BYTES = 64 * 1024;
const PI_MANAGED_EXTERNAL_MCP_EXTENSION_NAME = "rudder-managed-external-mcp";
const PI_AUTH_REQUIRED_RE =
  /(?:auth(?:entication)?\s+required|api[-_\s]*key|invalid\s*api[-_\s]*key|x[-_\s]*api[-_\s]*key|not\s+logged\s+in|free\s+usage\s+exceeded|membership\s+benefits|membership\s+is\s+active|\b401\b.*status\s+code|\b401\b.*unauthorized)/i;

function isPiAuthRequiredEvidence(...parts: Array<string | null | undefined>): boolean {
  return PI_AUTH_REQUIRED_RE.test(parts.filter(Boolean).join("\n"));
}

function truncateText(value: string, maxChars = MAX_PI_LOG_TEXT_CHARS): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}... [truncated ${value.length - maxChars} chars]`;
}

function extractPiTextContentForLog(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type: string; text?: string } =>
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string")
    .map((item) => item.text ?? "")
    .join("");
}

function redactNoisyPiValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated-depth]";
  if (typeof value === "string") return truncateText(value);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactNoisyPiValue(item, depth + 1));

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/signature|thinking|reasoning/i.test(key)) {
      output[key] = "[redacted]";
      continue;
    }
    output[key] = redactNoisyPiValue(child, depth + 1);
  }
  return output;
}

function previewJsonValue(value: unknown, maxChars = MAX_PI_LOG_TEXT_CHARS): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return truncateText(value, maxChars);
  try {
    return truncateText(JSON.stringify(redactNoisyPiValue(value)), maxChars);
  } catch {
    return truncateText(String(value), maxChars);
  }
}

function sanitizePiStdoutLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  const event = parseJson(trimmed);
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return JSON.stringify({ type: "malformed_event", redacted: true });
  }

  const record = event as Record<string, unknown>;
  const type = asString(record.type, "");
  const output: Record<string, unknown> = type ? { type } : { type: "event" };

  if (type === "session") {
    for (const key of ["version", "id", "timestamp", "cwd"]) {
      if (record[key] !== undefined) output[key] = record[key];
    }
    return JSON.stringify(output);
  }

  if (type === "agent_end") {
    const messages = Array.isArray(record.messages) ? record.messages : [];
    const lastAssistant = [...messages].reverse().find((message) =>
      typeof message === "object" &&
      message !== null &&
      !Array.isArray(message) &&
      (message as { role?: unknown }).role === "assistant") as Record<string, unknown> | undefined;
    const finalText = lastAssistant ? extractPiTextContentForLog(lastAssistant.content) : "";
    output.messageCount = messages.length;
    if (finalText) output.finalText = truncateText(finalText);
    return JSON.stringify(output);
  }

  if (type === "turn_end") {
    const message = record.message && typeof record.message === "object" && !Array.isArray(record.message)
      ? record.message as Record<string, unknown>
      : null;
    if (message) {
      output.message = {
        role: message.role,
        stopReason: message.stopReason,
        errorMessage: message.errorMessage,
        text: truncateText(extractPiTextContentForLog(message.content)),
        usage: message.usage,
      };
    }
    const toolResults = Array.isArray(record.toolResults) ? record.toolResults : [];
    if (toolResults.length > 0) {
      output.toolResults = toolResults.map((toolResult) => {
        if (typeof toolResult !== "object" || toolResult === null || Array.isArray(toolResult)) {
          return { content: previewJsonValue(toolResult) };
        }
        const toolRecord = toolResult as Record<string, unknown>;
        return {
          toolCallId: toolRecord.toolCallId,
          isError: toolRecord.isError === true,
          content: previewJsonValue(toolRecord.content),
        };
      });
    }
    return JSON.stringify(output);
  }

  if (type === "message_update") {
    const assistantEvent = record.assistantMessageEvent &&
      typeof record.assistantMessageEvent === "object" &&
      !Array.isArray(record.assistantMessageEvent)
      ? record.assistantMessageEvent as Record<string, unknown>
      : null;
    const messageType = assistantEvent ? asString(assistantEvent.type, "") : "";
    output.assistantMessageEvent = {
      type: messageType || "unknown",
      ...(messageType === "text_delta" ? { delta: truncateText(asString(assistantEvent?.delta, "")) } : {}),
    };
    return JSON.stringify(output);
  }

  if (type === "tool_execution_start" || type === "tool_execution_end") {
    output.toolCallId = record.toolCallId;
    output.toolName = record.toolName;
    if (record.args !== undefined) output.args = previewJsonValue(record.args);
    if (record.result !== undefined) output.result = previewJsonValue(record.result);
    if (record.isError !== undefined) output.isError = record.isError === true;
    return JSON.stringify(output);
  }

  if (type === "usage" || record.usage !== undefined) {
    output.usage = record.usage;
    return JSON.stringify(output);
  }

  return JSON.stringify(output);
}

function sanitizePiStdout(stdout: string): string {
  const sanitized = stdout
    .split(/\r?\n/)
    .map(sanitizePiStdoutLine)
    .filter(Boolean)
    .join("\n");
  if (Buffer.byteLength(sanitized, "utf8") <= MAX_PI_RESULT_STDOUT_BYTES) return sanitized;
  return `${sanitized.slice(0, MAX_PI_RESULT_STDOUT_BYTES)}\n[rudder] Pi stdout sanitized and truncated for persistence.`;
}

function resolvePiRoot(homeDir: string): string {
  return path.join(homeDir, ".pi");
}

function resolvePiSessionsDir(homeDir: string): string {
  return path.join(resolvePiRoot(homeDir), "paperclips");
}

function resolvePiSkillsDir(homeDir: string): string {
  return path.join(resolvePiRoot(homeDir), "agent", "skills");
}

function resolvePiExtensionsDir(homeDir: string): string {
  return path.join(resolvePiRoot(homeDir), "agent", "extensions");
}

function renderJsonForTs(value: unknown): string {
  return JSON.stringify(value, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export type RudderMcpToolManifestEntry = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export function resolvePiRudderMcpToolEntries(
  manifestTools: RudderMcpToolManifestEntry[],
  surface: "core" | "browser",
): RudderMcpToolManifestEntry[] {
  const tools = manifestTools.length > 0
    ? manifestTools
    : RUDDER_AGENT_V1_MCP_TOOL_NAMES.map((name) => ({
        name,
        description: `Rudder Agent V1 Rudder tool ${name}. Runtime identity and authorization are injected by Rudder; do not pass orgId, agentId, runId, apiBase, or apiKey.`,
        inputSchema: {
          type: "object",
          additionalProperties: true,
          properties: {},
        },
      }));
  const allowedNames = new Set<string>(
    surface === "browser" ? RUDDER_BROWSER_MCP_TOOL_NAMES : RUDDER_CORE_MCP_TOOL_NAMES,
  );
  return tools.filter((tool) => allowedNames.has(tool.name));
}

async function ensurePiRudderToolsExtension(input: {
  surface: "core" | "browser";
  browserEnabled: boolean;
  homeDir: string;
  moduleDir: string;
  runtimeEnv: Record<string, string>;
  onLog: AgentRuntimeExecutionContext["onLog"];
}): Promise<{
  active: boolean;
  path: string;
  configuredToolCount: number;
  toolNames: string[];
  schemaFallbackReason: string | null;
  browserEnabled: boolean;
  rudderMcpPreflight: Awaited<ReturnType<typeof preflightRudderMcpServer>>;
}> {
  const serverName = input.surface === "browser" ? RUDDER_BROWSER_MCP_SERVER_NAME : RUDDER_MCP_SERVER_NAME;
  const rudderMcp = input.surface === "browser"
    ? await resolveRudderBrowserMcpCliCommand(input.moduleDir)
    : await resolveRudderMcpCliCommand(input.moduleDir);
  const extensionsDir = resolvePiExtensionsDir(input.homeDir);
  if (input.surface === "core") {
    for (const legacyServerName of RUDDER_MCP_LEGACY_SERVER_NAMES) {
      await fs.rm(path.join(extensionsDir, legacyServerName), { recursive: true, force: true });
    }
  }
  const extensionDir = path.join(extensionsDir, serverName);
  const extensionPath = path.join(extensionDir, "index.ts");
  const command = rudderMcp.command;
  const commandArgs = rudderMcp.args;
  const commandEnv = rudderMcp.env ?? {};
  const rudderMcpPreflight = input.surface === "browser"
    ? await preflightRudderBrowserMcpServer({ command: rudderMcp, runtimeEnv: input.runtimeEnv })
    : await preflightRudderMcpServer({
        command: rudderMcp,
        runtimeEnv: input.runtimeEnv,
        browserEnabled: false,
      });
  if (input.surface === "core" && !rudderMcpPreflight.available) {
    await input.onLog(
      "stderr",
      `[rudder] Rudder MCP is unavailable; continuing without verified Rudder MCP tools: ${rudderMcpPreflight.diagnostic}\n`,
    );
    await fs.rm(extensionDir, { recursive: true, force: true });
    return {
      active: false,
      path: extensionPath,
      configuredToolCount: 0,
      toolNames: [],
      schemaFallbackReason: rudderMcpPreflight.diagnostic
        ?? "Rudder MCP capability preparation failed.",
      browserEnabled: input.browserEnabled,
      rudderMcpPreflight,
    };
  }
  const browserEnabled = input.surface === "browser"
    ? input.browserEnabled && rudderMcpPreflight.browserAvailable === true
    : input.browserEnabled;
  if (input.surface === "browser" && input.browserEnabled && !browserEnabled) {
    await input.onLog("stderr", `[rudder] ${rudderMcpPreflight.diagnostic}\n`);
  }
  const toolEntries = resolvePiRudderMcpToolEntries(rudderMcpPreflight.tools, input.surface);
  const toolNames = toolEntries.map((entry) => entry.name);
  const source = `import { spawn } from "node:child_process";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const RUDDER_MCP_COMMAND = ${renderJsonForTs(command)};
const RUDDER_MCP_ARGS = ${renderJsonForTs(commandArgs)} as string[];
const RUDDER_MCP_ENV = ${renderJsonForTs(commandEnv)} as Record<string, string>;
const RUDDER_MCP_MANAGED_ENV_KEYS = ${renderJsonForTs([...RUDDER_MCP_MANAGED_ENV_KEYS])} as string[];
const RUDDER_MCP_TOOLS = ${renderJsonForTs(toolEntries)} as Array<{
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}>;

function pickManagedRuntimeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of RUDDER_MCP_MANAGED_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.trim().length > 0) env[key] = value;
  }
  return env;
}

function invokeRudderMcpTool(toolName: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Rudder MCP tool call aborted"));
      return;
    }
    const child = spawn(RUDDER_MCP_COMMAND, RUDDER_MCP_ARGS, {
      env: { ...process.env, ...RUDDER_MCP_ENV, ...pickManagedRuntimeEnv() },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const abort = () => {
      child.kill("SIGTERM");
      reject(new Error("Rudder MCP tool call aborted"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => {
      signal?.removeEventListener("abort", abort);
      reject(err);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || \`Rudder MCP server exited with code \${code ?? -1}\`));
        return;
      }
      const line = stdout.split(/\\r?\\n/).map((entry) => entry.trim()).find(Boolean);
      if (!line) {
        reject(new Error("Rudder MCP server returned an empty response"));
        return;
      }
      try {
        const response = JSON.parse(line) as Record<string, unknown>;
        if (response.error && typeof response.error === "object") {
          const error = response.error as { message?: unknown };
          reject(new Error(typeof error.message === "string" ? error.message : JSON.stringify(response.error)));
          return;
        }
        const result = (response.result && typeof response.result === "object" ? response.result : response) as Record<string, unknown>;
        if (result.isError === true) {
          const content = Array.isArray(result.content) ? result.content : [];
          const textContent = content
            .map((item) => {
              if (!item || typeof item !== "object" || Array.isArray(item)) return "";
              const record = item as Record<string, unknown>;
              return record.type === "text" && typeof record.text === "string" ? record.text : "";
            })
            .filter(Boolean)
            .join("\\n");
          reject(new Error(textContent || JSON.stringify(result.structuredContent ?? result)));
          return;
        }
        resolve(result);
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(JSON.stringify({
      jsonrpc: "2.0",
      id: "pi-rudder-tool",
      method: "tools/call",
      params: { name: toolName, arguments: params ?? {} },
    }) + "\\n");
  });
}

export default function rudderAgentTools(pi: ExtensionAPI) {
  for (const tool of RUDDER_MCP_TOOLS) {
    const toolName = tool.name;
    pi.registerTool({
      name: toolName,
      label: toolName,
      description: tool.description || \`Rudder Agent V1 Rudder tool \${toolName}. Runtime identity and authorization are injected by Rudder; do not pass orgId, agentId, runId, apiBase, or apiKey.\`,
      promptSnippet: \`Call Rudder tool \${toolName} with runtime-managed authentication.\`,
      promptGuidelines: ["Prefer Rudder tools for Rudder work. Do not call the rudder CLI from bash for Rudder operations."],
      parameters: tool.inputSchema ?? Type.Object({}, { additionalProperties: true }),
      async execute(_toolCallId, params, signal) {
        const result = await invokeRudderMcpTool(toolName, params as Record<string, unknown>, signal);
        const content = Array.isArray(result.content) ? result.content : [{ type: "text", text: JSON.stringify(result.structuredContent ?? result) }];
        return {
          content,
          details: result,
        };
      },
    });
  }
}
`;

  await fs.mkdir(extensionDir, { recursive: true });
  await fs.writeFile(extensionPath, source, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(extensionPath, 0o600);
  await input.onLog(
    "stdout",
    `[rudder] Wrote managed Pi ${serverName} tool extension into ${extensionPath}.\n`,
  );
  if (!rudderMcpPreflight.available) {
    await input.onLog("stderr", `[rudder] Pi Rudder tool extension fell back to permissive schemas: ${rudderMcpPreflight.diagnostic}\n`);
  }
  return {
    active: true,
    path: extensionPath,
    configuredToolCount: toolEntries.length,
    toolNames,
    schemaFallbackReason: rudderMcpPreflight.available ? null : rudderMcpPreflight.diagnostic,
    browserEnabled,
    rudderMcpPreflight,
  };
}

function resolvePiBiller(env: Record<string, string>, provider: string | null): string {
  return inferOpenAiCompatibleBiller(env, null) ?? provider ?? "unknown";
}

async function ensureSessionsDir(sessionsDir: string): Promise<string> {
  await fs.mkdir(sessionsDir, { recursive: true });
  return sessionsDir;
}

function buildSessionPath(sessionsDir: string, agentId: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  return path.join(sessionsDir, `${safeTimestamp}-${agentId}.jsonl`);
}

export async function execute(ctx: AgentRuntimeExecutionContext): Promise<AgentRuntimeExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;

  const configuredPromptTemplate = asString(config.promptTemplate, "");
  const hasConfiguredPromptTemplate = configuredPromptTemplate.trim().length > 0;
  const promptTemplate = selectPromptTemplate(
    configuredPromptTemplate,
    context,
  );
  const command = asString(config.command, "pi");
  const model = asString(config.model, "").trim();
  const thinking = asString(config.thinking, "").trim();

  // Parse model into provider and model id
  const provider = parsePiModelProvider(model);
  const modelId = parsePiModelId(model);

  const { cwd, applyContextEnv } =
    prepareLocalRuntimeWorkspace(context, config, "pi");
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  const envConfig = parseObject(config.env);
  const envConfigStrings = Object.fromEntries(
    Object.entries(envConfig).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !PI_PROTECTED_ENV_KEYS.has(entry[0]),
    ),
  );
  const sourceEnv = {
    ...process.env,
  };
  const operatorHome = resolveLocalOperatorHome(sourceEnv);
  const managedHome = await prepareManagedPiHome({ ...sourceEnv, ...envConfigStrings }, operatorHome, onLog, agent.orgId);
  const preparedGitIdentity = await ensureGitIdentityFileConfig({
    cwd,
    home: managedHome,
    sourceEnv,
    onLog,
  });
  const sessionsDir = resolvePiSessionsDir(managedHome);
  const skillsDir = resolvePiSkillsDir(managedHome);
  
  // Ensure sessions directory exists
  await ensureSessionsDir(sessionsDir);
  
  // Inject skills
  const piSkillEntries = await readRudderRuntimeSkillEntries(config, __moduleDir);
  const desiredPiSkillNames = resolveRudderDesiredSkillNames(config, piSkillEntries);

  // Build environment
  const env: Record<string, string> = { ...buildRudderEnv(agent) };
  env.HOME = operatorHome;
  env.USERPROFILE = operatorHome;
  env.PI_CODING_AGENT_DIR = path.join(managedHome, ".pi", "agent");
  env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;
  env.RUDDER_RUN_ID = runId;
  
  applyContextEnv(env);
  for (const [key, value] of Object.entries(envConfig)) {
    if (PI_PROTECTED_ENV_KEYS.has(key)) continue;
    if (typeof value === "string") env[key] = value;
  }
  let browserEnabled = applyRudderBrowserCapabilityEnv(env, config);
  env.HOME = operatorHome;
  env.USERPROFILE = operatorHome;
  env.PI_CODING_AGENT_DIR = path.join(managedHome, ".pi", "agent");
  env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;
  env.RUDDER_OPERATOR_HOME = operatorHome;
  if (authToken) env.RUDDER_API_KEY = authToken;
  applyGitIdentityPreparationEnv(env, preparedGitIdentity);
  applyGitCredentialHelperPolicyEnv(env);
  const piModelConfigNotes = await ensurePiOpenCodeAnonymousModelsConfig({
    modelProvider: provider,
    modelId,
    piAgentDir: env.PI_CODING_AGENT_DIR,
    sourceEnv,
    runtimeEnv: env,
    onLog,
  });
  
  const runtimeEnv = Object.fromEntries(
    Object.entries(ensurePathInEnv(await ensureRudderCliInPath(__moduleDir, { ...process.env, ...env })))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const rudderPiExtensionPath = await ensurePiRudderToolsExtension({
    surface: "core",
    browserEnabled,
    homeDir: managedHome,
    moduleDir: __moduleDir,
    runtimeEnv,
    onLog,
  }).catch(async () => {
    await fs.rm(
      path.join(resolvePiExtensionsDir(managedHome), RUDDER_MCP_SERVER_NAME),
      { recursive: true, force: true },
    );
    await onLog(
      "stderr",
      "[rudder] Rudder MCP capability preparation failed; continuing without Rudder MCP tools.\n",
    );
    return {
      active: false,
      path: path.join(resolvePiExtensionsDir(managedHome), RUDDER_MCP_SERVER_NAME, "index.ts"),
      configuredToolCount: 0,
      toolNames: [],
      schemaFallbackReason: "Rudder MCP capability preparation failed.",
      browserEnabled,
      rudderMcpPreflight: {
        available: false,
        provenance: "repo" as const,
        version: null,
        contractVersion: null,
        coreContractHash: null,
        diagnosticCode: "core_bundle_handshake_failed" as const,
        diagnostic: "Rudder MCP capability preparation failed.",
        tools: [],
      },
    };
  });
  const managedExternalMcpBindings = await discoverPiManagedExternalMcpBindings(
    config,
    runtimeEnv,
    {
      signal: ctx.abortSignal,
      onFailure: async (serverName) => {
        await onLog(
          "stderr",
          `[rudder] Managed MCP ${serverName ? `server "${serverName}"` : "configuration"} was unavailable during Pi tool discovery and was omitted.\n`,
        );
      },
    },
  );
  const managedExternalMcpExtensionDir = path.join(
    resolvePiExtensionsDir(managedHome),
    PI_MANAGED_EXTERNAL_MCP_EXTENSION_NAME,
  );
  const managedExternalMcpExtensionPath = managedExternalMcpBindings.length > 0
    ? path.join(managedExternalMcpExtensionDir, "index.ts")
    : null;
  if (managedExternalMcpExtensionPath) {
    await fs.mkdir(managedExternalMcpExtensionDir, { recursive: true });
    const tempPath = `${managedExternalMcpExtensionPath}.${runId}.tmp`;
    try {
      await fs.writeFile(
        tempPath,
        renderPiManagedExternalMcpExtension(managedExternalMcpBindings),
        { encoding: "utf8", mode: 0o600 },
      );
      await fs.rename(tempPath, managedExternalMcpExtensionPath);
      await fs.chmod(managedExternalMcpExtensionPath, 0o600);
    } finally {
      await fs.rm(tempPath, { force: true });
    }
    await onLog(
      "stdout",
      `[rudder] Wrote managed Pi external MCP bridge with ${managedExternalMcpBindings.length} independent server${managedExternalMcpBindings.length === 1 ? "" : "s"}.\n`,
    );
  } else {
    await fs.rm(managedExternalMcpExtensionDir, { recursive: true, force: true });
  }
  const browserExtensionDir = path.join(resolvePiExtensionsDir(managedHome), RUDDER_BROWSER_MCP_SERVER_NAME);
  const attemptedBrowserPiExtension = browserEnabled
    ? await ensurePiRudderToolsExtension({
        surface: "browser",
        browserEnabled,
        homeDir: managedHome,
        moduleDir: __moduleDir,
        runtimeEnv,
        onLog,
      }).catch(async () => {
        await onLog(
          "stderr",
          "[rudder] Browser MCP capability preparation failed; continuing without browser tools.\n",
        );
        return null;
      })
    : null;
  const rudderBrowserPiExtensionPath = attemptedBrowserPiExtension?.browserEnabled
    ? attemptedBrowserPiExtension
    : null;
  browserEnabled = rudderBrowserPiExtensionPath !== null;
  if (!browserEnabled) {
    await fs.rm(browserExtensionDir, { recursive: true, force: true });
  }
  delete runtimeEnv.RUDDER_DESKTOP_CLI_ENTRY;
  delete runtimeEnv.RUDDER_MCP_RUDDER_BIN;
  env.RUDDER_BROWSER_ENABLED = browserEnabled ? "true" : "false";
  runtimeEnv.RUDDER_BROWSER_ENABLED = browserEnabled ? "true" : "false";
  const effectiveDesiredPiSkillNames = filterRudderDesiredSkillsForBrowserCapability(
    piSkillEntries,
    desiredPiSkillNames,
    browserEnabled,
  );
  const selectedPiSkillEntries = piSkillEntries
    .filter((entry) => effectiveDesiredPiSkillNames.includes(entry.key));
  const loadedSkills = selectedPiSkillEntries.map(loadedSkillMetadata);
  const skillBoundaryPrompt = renderRuntimeSkillBoundary("Pi", loadedSkills);
  await fs.mkdir(skillsDir, { recursive: true });
  await injectLocalSkills("Pi", onLog, skillsDir, piSkillEntries, selectedPiSkillEntries);
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  // Validate model is available before execution
  await ensurePiModelConfiguredAndAvailable({
    model,
    command,
    cwd,
    env: runtimeEnv,
  });

  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const extraArgs = configuredRuntimeArgs(config);

  // Handle session
  const { runtimeSessionId, sessionId, warning } = readLocalSession("Pi", runtime, cwd);
  const canResumeSession = Boolean(sessionId);
  const sessionPath = sessionId ?? buildSessionPath(sessionsDir, agent.id, new Date().toISOString());
  if (warning) await onLog("stdout", warning);

  // Ensure session file exists (Pi requires this on first run)
  if (!canResumeSession) {
    try {
      await fs.writeFile(sessionPath, "", { flag: "wx" });
    } catch (err) {
      // File may already exist, that's ok
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
  }

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const resolvedInstructionsFilePath = instructionsFilePath
    ? path.resolve(cwd, instructionsFilePath)
    : "";
  const loadedInstructions = await loadRuntimeInstructions(ctx, resolvedInstructionsFilePath, {
    includeHeartbeatInstructions: !hasConfiguredPromptTemplate && shouldIncludeRuntimeHeartbeatInstructions(context),
  });
  const systemPromptExtension = loadedInstructions.prefix
    ? joinPromptSections([
      loadedInstructions.prefix,
      "You are agent {{agent.id}} ({{agent.name}}). Continue your Rudder work.",
    ])
    : promptTemplate;
  const instructionsFileDir = loadedInstructions.instructionsDir;

  const { prompt: userPrompt, promptMetrics, systemPrompt: renderedSystemPromptExtension } = renderLocalPrompt(ctx, loadedInstructions, {
    sessionId,
    promptTemplate,
    skillBoundaryPrompt,
    systemPromptTemplate: systemPromptExtension,
  });
  const agentInstructionStack = joinPromptSections([renderedSystemPromptExtension, userPrompt]);

  const commandNotes = [...loadedInstructions.commandNotes, ...piModelConfigNotes];
  if (!resolvedInstructionsFilePath) {
    commandNotes.push("Appended Rudder operating contract to system prompt.");
  } else if (!loadedInstructions.readFailed) {
    commandNotes.push(
      `Appended instructions + path directive to system prompt (relative references from ${instructionsFileDir}).`,
    );
  }

  const buildArgs = (sessionFile: string): string[] => {
    const args: string[] = [];

    // Use headless JSON mode so the process exits only after the model turn finishes.
    args.push("--print", "--mode", "json");
    
    // Use --append-system-prompt to extend Pi's default system prompt
    args.push("--append-system-prompt", renderedSystemPromptExtension);
    
    if (provider) args.push("--provider", provider);
    if (modelId) args.push("--model", modelId);
    if (thinking) args.push("--thinking", thinking);

    args.push("--tools", [
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      ...rudderPiExtensionPath.toolNames,
      ...(rudderBrowserPiExtensionPath?.toolNames ?? []),
      ...managedExternalMcpBindings.flatMap((binding) =>
        binding.tools.map((tool) => tool.name)),
    ].join(","));
    args.push("--session", sessionFile);
    if (rudderPiExtensionPath.active) {
      args.push("--extension", rudderPiExtensionPath.path);
    }
    if (rudderBrowserPiExtensionPath) args.push("--extension", rudderBrowserPiExtensionPath.path);
    if (managedExternalMcpExtensionPath) {
      args.push("--extension", managedExternalMcpExtensionPath);
    }

    // Disable Pi's default user/project skill discovery, then add only Rudder's
    // selected managed skill directory for this run.
    args.push("--no-skills", "--skill", skillsDir);

    if (extraArgs.length > 0) args.push(...extraArgs);

    return args;
  };

  const runAttempt = async (sessionFile: string) => {
    const args = buildArgs(sessionFile);
    const processArgs = [...args, userPrompt];
    if (onMeta) {
      await onMeta({
        agentRuntimeType: "pi_local",
        command,
        cwd,
        commandNotes,
        commandArgs: [...args, `<prompt ${userPrompt.length} chars>`],
        env: redactEnvForLogs(env),
        prompt: userPrompt,
        agentInstructionStack,
        promptMetrics,
        loadedMcpServers: readPiLoadedMcpServers(),
        loadedSkills,
        realizedSkills: loadedSkills,
        rudderMcp: rudderMcpRuntimeMetadata({
          available: false,
          browserEnabled,
          preflight: rudderPiExtensionPath.rudderMcpPreflight,
          fallbackReason: "Pi CLI does not expose a supported MCP server configuration surface; Rudder tools are injected through a managed Pi extension.",
        }),
        browserMcp: rudderBrowserMcpRuntimeMetadata({
          available: false,
          preflight: attemptedBrowserPiExtension?.rudderMcpPreflight,
          fallbackReason: attemptedBrowserPiExtension?.rudderMcpPreflight.diagnostic ?? (
            browserEnabled
              ? "Pi CLI does not expose a supported MCP server configuration surface; Rudder Browser tools are injected through a separate managed Pi extension."
              : "Rudder Browser is disabled for this run."
          ),
        }),
        rudderNativeTools: {
          available: rudderPiExtensionPath.schemaFallbackReason === null,
          transport: "pi_extension",
          serverName: RUDDER_MCP_SERVER_NAME,
          toolCount: rudderPiExtensionPath.configuredToolCount,
          toolNames: rudderPiExtensionPath.toolNames,
          authMode: "runtime_managed",
          modelVisibleCliFallback: false,
          fallbackReason: rudderPiExtensionPath.schemaFallbackReason,
        },
        browserNativeTools: rudderBrowserPiExtensionPath
          ? {
              available: rudderBrowserPiExtensionPath.schemaFallbackReason === null,
              transport: "pi_extension",
              serverName: RUDDER_BROWSER_MCP_SERVER_NAME,
              toolCount: rudderBrowserPiExtensionPath.configuredToolCount,
              toolNames: rudderBrowserPiExtensionPath.toolNames,
              provenance: rudderBrowserPiExtensionPath.rudderMcpPreflight.provenance,
              version: rudderBrowserPiExtensionPath.rudderMcpPreflight.version,
              diagnosticCode: rudderBrowserPiExtensionPath.rudderMcpPreflight.diagnosticCode,
              authMode: "runtime_managed",
              modelVisibleCliFallback: false,
              fallbackReason: rudderBrowserPiExtensionPath.schemaFallbackReason,
            }
          : {
              available: false,
              transport: "pi_extension",
              serverName: RUDDER_BROWSER_MCP_SERVER_NAME,
              toolCount: 0,
              toolNames: [],
              provenance: attemptedBrowserPiExtension?.rudderMcpPreflight.provenance ?? null,
              version: attemptedBrowserPiExtension?.rudderMcpPreflight.version ?? null,
              diagnosticCode: attemptedBrowserPiExtension?.rudderMcpPreflight.diagnosticCode ?? null,
              authMode: "runtime_managed",
              modelVisibleCliFallback: false,
              fallbackReason: attemptedBrowserPiExtension?.rudderMcpPreflight.diagnostic
                ?? "Rudder Browser is disabled for this run.",
            },
        context,
      });
    }

    let sawAssistantText = false;
    let stoppedAfterTerminalText = false;
    const terminalStopController = new AbortController();
    const abortSignals: AbortSignal[] = [
      ctx.abortSignal,
      terminalStopController.signal,
    ].filter((signal): signal is AbortSignal => Boolean(signal));
    const combinedAbortSignal = abortSignals.length > 0
      ? AbortSignal.any(abortSignals)
      : undefined;

    // Buffer stdout by lines to handle partial JSON chunks
    let stdoutBuffer = "";
    const bufferedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
      if (stream === "stderr") {
        // Pass stderr through immediately (not JSONL)
        await onLog(stream, chunk);
        return;
      }
      
      // Buffer stdout and emit only complete lines
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split("\n");
      // Keep the last (potentially incomplete) line in the buffer
      stdoutBuffer = lines.pop() || "";
      
      // Emit complete lines
      for (const line of lines) {
        if (line) {
          const sanitizedLine = sanitizePiStdoutLine(line);
          const parsedLine = sanitizedLine ? parsePiJsonlLine(sanitizedLine) : null;
          if (parsedLine?.type === "assistantText" && parsedLine.text.trim().length > 0) {
            sawAssistantText = true;
          }
          if (
            parsedLine?.type === "turnEnd" &&
            sawAssistantText &&
            parsedLine.stopReason !== "toolUse" &&
            !terminalStopController.signal.aborted
          ) {
            stoppedAfterTerminalText = true;
            terminalStopController.abort();
          }
          if (sanitizedLine) await onLog(stream, `${sanitizedLine}\n`);
        }
      }
    };

    const proc = await runChildProcess(runId, command, processArgs, {
      cwd,
      env: runtimeEnv,
      timeoutSec,
      graceSec,
      onSpawn,
      abortSignal: combinedAbortSignal,
      onLog: bufferedOnLog,
    });
    
    // Flush any remaining buffer content
    if (stdoutBuffer) {
      const sanitizedLine = sanitizePiStdoutLine(stdoutBuffer);
      if (sanitizedLine) await onLog("stdout", sanitizedLine);
    }
    
    return {
      proc: stoppedAfterTerminalText && !proc.timedOut && proc.signal === "SIGTERM"
        ? { ...proc, exitCode: 0, signal: null }
        : proc,
      rawStderr: proc.stderr,
      parsed: parsePiJsonl(proc.stdout),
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

    const resolvedSessionId = clearSessionOnMissingSession ? null : sessionPath;
    const resolvedSessionParams = resolvedSessionId
      ? { sessionId: resolvedSessionId, cwd }
      : null;

    const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
    const rawExitCode = attempt.proc.exitCode;
    const parsedError = attempt.parsed.errors.find((message) => message.trim().length > 0)?.trim() ?? "";
    const fallbackErrorMessage = parsedError || stderrLine || `Pi exited with code ${rawExitCode ?? -1}`;
    const hasSemanticError = parsedError.length > 0;
    const failed = (rawExitCode ?? 0) !== 0 || hasSemanticError;
    const authRequired = failed && isPiAuthRequiredEvidence(parsedError, attempt.proc.stderr);
    const networkSuspension = classifyAgentRuntimeNetworkFailure({
      errorCode: authRequired ? "pi_auth_required" : null,
      message: fallbackErrorMessage,
      stdout: attempt.proc.stdout,
      stderr: attempt.rawStderr,
      provider,
      model,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      modelOutputObserved: attempt.parsed.modelOutputObserved,
      toolActivityObserved: attempt.parsed.toolActivityObserved,
      terminalEventObserved: attempt.parsed.errors.length > 0,
    });

    return {
      exitCode: rawExitCode,
      signal: attempt.proc.signal,
      timedOut: false,
      errorMessage: (rawExitCode ?? 0) === 0 && !hasSemanticError ? null : fallbackErrorMessage,
      errorCode: authRequired ? "pi_auth_required" : null,
      usage: {
        inputTokens: attempt.parsed.usage.inputTokens,
        outputTokens: attempt.parsed.usage.outputTokens,
        cachedInputTokens: attempt.parsed.usage.cachedInputTokens,
      },
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      sessionDisplayId: resolvedSessionId,
      provider: provider,
      biller: resolvePiBiller(runtimeEnv, provider),
      model: model,
      billingType: "unknown",
      costUsd: attempt.parsed.usage.costUsd,
      resultJson: {
        stdout: sanitizePiStdout(attempt.proc.stdout),
        stderr: attempt.proc.stderr,
        rawStdoutBytes: Buffer.byteLength(attempt.proc.stdout, "utf8"),
        stdoutSanitized: true,
      },
      summary: attempt.parsed.finalMessage ?? attempt.parsed.messages.join("\n\n").trim(),
      clearSession: Boolean(clearSessionOnMissingSession),
      ...(networkSuspension ? { networkSuspension } : {}),
    };
  };

  const initial = await runAttempt(sessionPath);
  const initialFailed =
    !initial.proc.timedOut && ((initial.proc.exitCode ?? 0) !== 0 || initial.parsed.errors.length > 0);
  
  if (
    canResumeSession &&
    initialFailed &&
    isPiUnknownSessionError(initial.proc.stdout, initial.rawStderr)
  ) {
    await onLog(
      "stdout",
      `[rudder] Pi session "${runtimeSessionId}" is unavailable; retrying with a fresh session.\n`,
    );
    const newSessionPath = buildSessionPath(sessionsDir, agent.id, new Date().toISOString());
    try {
      await fs.writeFile(newSessionPath, "", { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
    const retry = await runAttempt(newSessionPath);
    return toResult(retry, true);
  }

  return toResult(initial);
}
