import {
  RUDDER_BROWSER_MCP_SERVER_NAME,
  RUDDER_MCP_CLIENT_CAPABILITIES_META_KEY,
  RUDDER_MCP_CONTRACT_VERSION,
  RUDDER_MCP_MODERN_PROTOCOL_VERSION,
  RUDDER_MCP_PROTOCOL_VERSION_META_KEY,
  RUDDER_MCP_SERVER_INFO_META_KEY,
  RUDDER_MCP_SERVER_NAME,
  RUDDER_MCP_SUPPORTED_PROTOCOL_VERSIONS,
  hasConflictingMcpProtocolVersions,
  hasModernMcpRequestEnvelope,
  isRudderMcpModernProtocolVersion,
  modernMcpResult,
  negotiateRudderMcpProtocolVersion,
  protocolVersionFromMcpParams,
  rudderMcpSemanticToolContract,
} from "@rudderhq/agent-runtime-utils";
import { fingerprintRudderMcpToolManifest } from "@rudderhq/agent-runtime-utils/rudder-mcp-fingerprint";
import {
  COMPUTER_USE_MCP_SERVER_NAME,
  COMPUTER_USE_MCP_TOOLS,
  addIssueCommentSchema,
  checkoutIssueSchema,
  computerUseActionForToolName,
  computerUseActionSchemas,
  createGoalActivitySchema,
  createGoalChangeProposalSchema,
  createGoalCheckpointSchema,
  createGoalResultProposalSchema,
  createIssueSchema,
} from "@rudderhq/shared";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as d1Capabilities from "./agent-v1-mcp-d1-capabilities.js";
import {
  throwInvalidMcpArgument,
  validateMcpToolArguments,
} from "./agent-v1-mcp-validation.js";
import {
  buildAgentV1McpToolsManifest,
  getAgentCliCapabilityById,
  type AgentV1McpToolManifestEntry
} from "./agent-v1-registry.js";
import { ApiRequestError, RudderApiClient } from "./client/http.js";
import { toCliShortIdOutput } from "./commands/client/common.js";
import { resolveCliVersion } from "./version.js";

export { RUDDER_BROWSER_MCP_SERVER_NAME, RUDDER_MCP_SERVER_NAME };
const RUDDER_MCP_MAX_TOOL_RESULT_BYTES = 1_000_000;
const RUDDER_BROWSER_MCP_MAX_TOOL_RESULT_BYTES = 16_000_000;
const RUDDER_MCP_MAX_INLINE_TEXT_BYTES = 32_000;
const RUDDER_BROWSER_LIVENESS_INTERVAL_MS = 5_000;
const RUDDER_MCP_TOOL_PAGE_SIZE = 50;

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpServerEnv {
  RUDDER_API_URL?: string;
  RUDDER_API_KEY?: string;
  RUDDER_ORG_ID?: string;
  RUDDER_AGENT_ID?: string;
  RUDDER_RUN_ID?: string;
  RUDDER_BROWSER_ENABLED?: string;
  RUDDER_COMPUTER_ENABLED?: string;
  RUDDER_PROJECT_LIBRARY_PATH?: string;
  RUDDER_MCP_RUDDER_BIN?: string;
  RUDDER_TOOL_TRANSPORT_SURFACE?: string;
  [key: string]: string | undefined;
}

type McpStdioMode = "framed" | "newline";
export type RudderMcpServerSurface = "core" | "browser" | "computer";
type McpStdioInput = NodeJS.ReadableStream
  & AsyncIterable<string | Buffer>
  & { destroy(error?: Error): void };
type McpStdioOutput = { write(chunk: string): unknown };
type McpStdioServerOptions = {
  input?: McpStdioInput;
  output?: McpStdioOutput;
  startLivenessMonitor?: typeof startBrowserMcpLivenessMonitor;
};

const RESERVED_MODEL_ARGUMENTS = new Set([
  "orgId",
  "org_id",
  "companyId",
  "company_id",
  "agentId",
  "agent_id",
  "runId",
  "run_id",
  "apiBase",
  "api_base",
  "apiKey",
  "api_key",
  "authorization",
]);
const NORMALIZED_RESERVED_MODEL_ARGUMENTS = new Set([
  "orgid",
  "companyid",
  "agentid",
  "runid",
  "apibase",
  "apikey",
  "authorization",
]);

const LEGACY_ARGUMENT_ALIASES: Record<string, Record<string, string>> = {
  "agent.skills.enable": {
    selections: "selectionRefs",
    skills: "selectionRefs",
  },
  "goal.context": { goalId: "goal" },
  "goal.progress": { goalId: "goal" },
  "goal.checkpoint": { goalId: "goal" },
  "goal.change.propose": { goalId: "goal" },
  "goal.result.propose": { goalId: "goal" },
  "issue.get": { issueId: "issue" },
  "issue.context": { issueId: "issue" },
  "issue.checkout": { issueId: "issue" },
  "issue.comment": { issueId: "issue" },
  "issue.comments.list": { issueId: "issue" },
  "issue.comments.get": { issueId: "issue", commentId: "comment" },
  "issue.update": { issueId: "issue" },
  "issue.review": { issueId: "issue" },
  "issue.commit": { issueId: "issue" },
  "issue.done": { issueId: "issue" },
  "issue.block": { issueId: "issue" },
  "project.get": { projectId: "project" },
  "project.update": { projectId: "project" },
  "approval.get": { approvalId: "approval" },
  "approval.issues": { approvalId: "approval" },
  "approval.comment": { approvalId: "approval" },
  "skill.get": { skillId: "skill" },
  "skill.file": { skillId: "skill" },
  "automation.get": { automationId: "automation" },
  "automation.runs": { automationId: "automation" },
  "automation.triggers.list": { automationId: "automation" },
  "automation.triggers.create": { automationId: "automation" },
  "automation.triggers.update": { triggerId: "trigger" },
  "automation.triggers.delete": { triggerId: "trigger" },
  "automation.triggers.rotate-secret": { triggerId: "trigger" },
  "automation.update": { automationId: "automation" },
  "automation.enable": { automationId: "automation" },
  "automation.disable": { automationId: "automation" },
  "automation.run": { automationId: "automation" },
  "runs.transcript": { maxOutputChars: "maxChars" },
  "chat.get": { chatId: "chat" },
  "chat.messages": { chatId: "chat" },
  "chat.transcript": { chatId: "chat" },
  "chat.read": { chatId: "chat" },
  "chat.send": { chatId: "chat" },
  "chat.archive": { chatId: "chat" },
};

export interface TempFilePlan {
  flag: string;
  contents: string;
}

export interface AgentV1ToolCallPlan {
  args: string[];
  env: McpServerEnv;
  tempFiles: TempFilePlan[];
}

export function buildMcpServerEnv(env: NodeJS.ProcessEnv = process.env): McpServerEnv {
  return {
    ...process.env,
    ...env,
    RUDDER_API_URL: env.RUDDER_API_URL,
    RUDDER_API_KEY: env.RUDDER_API_KEY,
    RUDDER_ORG_ID: env.RUDDER_ORG_ID,
    RUDDER_AGENT_ID: env.RUDDER_AGENT_ID,
    RUDDER_RUN_ID: env.RUDDER_RUN_ID,
    RUDDER_BROWSER_ENABLED: env.RUDDER_BROWSER_ENABLED,
    RUDDER_COMPUTER_ENABLED: env.RUDDER_COMPUTER_ENABLED,
    RUDDER_PROJECT_LIBRARY_PATH: env.RUDDER_PROJECT_LIBRARY_PATH,
    RUDDER_MCP_RUDDER_BIN: env.RUDDER_MCP_RUDDER_BIN,
    RUDDER_TOOL_TRANSPORT_SURFACE: env.RUDDER_TOOL_TRANSPORT_SURFACE,
  };
}

export function buildAgentV1ToolCallPlan(
  toolName: string,
  rawArgs: unknown,
  env: McpServerEnv = buildMcpServerEnv(),
): AgentV1ToolCallPlan {
  const capabilityId = toolNameToCapabilityId(toolName);
  if (!capabilityId) {
    throw new Error(`Unknown Rudder MCP tool: ${toolName}`);
  }
  if (rawArgs !== undefined && rawArgs !== null && !isRecord(rawArgs)) {
    throwInvalidMcpArgument(toolName, "arguments", "must be object");
  }
  const input = normalizeLegacyToolArguments(capabilityId, isRecord(rawArgs) ? rawArgs : {});
  const capability = getAgentCliCapabilityById(capabilityId);
  rejectModelProvidedRuntimeIdentity(input);
  rejectUnsupportedToolArguments(toolName, input);
  validateMcpToolArguments(toolName, input);
  rejectUnsupportedBrowserLocatorAction(toolName, input);
  assertBrowserCapabilityEnabled(capabilityId, env);
  assertRuntimeMcpContext(capability, env);

  const tempFiles: TempFilePlan[] = [];
  const args = cliArgsForCapability(capabilityId, input, tempFiles, env);
  args.push("--json");

  return {
    args,
    env: {
      ...process.env,
      ...env,
      RUDDER_API_URL: env.RUDDER_API_URL,
      RUDDER_API_KEY: env.RUDDER_API_KEY,
      RUDDER_ORG_ID: env.RUDDER_ORG_ID,
      RUDDER_AGENT_ID: env.RUDDER_AGENT_ID,
      RUDDER_RUN_ID: env.RUDDER_RUN_ID,
      RUDDER_BROWSER_ENABLED: env.RUDDER_BROWSER_ENABLED,
      RUDDER_COMPUTER_ENABLED: env.RUDDER_COMPUTER_ENABLED,
      RUDDER_PROJECT_LIBRARY_PATH: env.RUDDER_PROJECT_LIBRARY_PATH,
      RUDDER_TOOL_TRANSPORT_SURFACE: "mcp",
    },
    tempFiles,
  };
}

export async function runAgentV1McpJsonRpcMessage(
  message: JsonRpcRequest,
  env: McpServerEnv = buildMcpServerEnv(),
  surface: RudderMcpServerSurface = "core",
  options: { signal?: AbortSignal } = {},

): Promise<Record<string, unknown> | null> {
  const isNotification = message.id === undefined;
  const id = message.id ?? null;
  try {
    if (hasConflictingMcpProtocolVersions(message.params)) {
      return rpcError(id, -32602, "Conflicting MCP protocol versions");
    }
    const requestProtocolVersion = protocolVersionFromMcpParams(message.params);
    if (
      isRudderMcpModernProtocolVersion(requestProtocolVersion)
      && message.method !== "server/discover"
      && !hasModernMcpRequestEnvelope(message.params)
    ) {
      return rpcError(id, -32602, `Invalid _meta envelope for protocol revision ${RUDDER_MCP_MODERN_PROTOCOL_VERSION}`, {
        required: [RUDDER_MCP_PROTOCOL_VERSION_META_KEY, RUDDER_MCP_CLIENT_CAPABILITIES_META_KEY],
      });
    }
    switch (message.method) {
      case "notifications/initialized":
        return isNotification ? null : rpcResult(id, {});
      case "initialize": {
        const coreContractManifest = buildAgentV1McpToolsManifest("agent-v1").tools
          .map(rudderMcpSemanticToolContract);
        const browserContractManifest = buildAgentV1McpToolsManifest("agent-v1", { surface: "browser" }).tools
          .map(rudderMcpSemanticToolContract);
        const coreContractHash = fingerprintRudderMcpToolManifest(coreContractManifest);
        const browserContractHash = fingerprintRudderMcpToolManifest(browserContractManifest);
        const requestedLegacyVersion = requestedProtocolVersion(message.params) ?? "2025-11-25";
        const negotiatedLegacyVersion = negotiateRudderMcpProtocolVersion(requestedLegacyVersion);
        if (!negotiatedLegacyVersion || isRudderMcpModernProtocolVersion(negotiatedLegacyVersion)) {
          return rpcError(id, -32022, `Unsupported protocol version: ${requestedLegacyVersion}`, {
            supported: RUDDER_MCP_SUPPORTED_PROTOCOL_VERSIONS.filter((version) => version !== RUDDER_MCP_MODERN_PROTOCOL_VERSION),
            requested: requestedLegacyVersion,
          });
        }
        return rpcResult(id, {
          protocolVersion: negotiatedLegacyVersion,
          capabilities: {
            tools: {},
            experimental: {
              rudder: {
                contractVersion: RUDDER_MCP_CONTRACT_VERSION,
                coreContractHash,
                browserContractHash,
              },
            },
          },
          serverInfo: {
            name: surface === "browser"
              ? RUDDER_BROWSER_MCP_SERVER_NAME
              : surface === "computer" ? COMPUTER_USE_MCP_SERVER_NAME : RUDDER_MCP_SERVER_NAME,
            version: resolveCliVersion(),
          },
        });
      }
      case "server/discover": {
        const requestedVersion = protocolVersionFromMcpParams(message.params);
        if (requestedVersion && !isRudderMcpModernProtocolVersion(requestedVersion)) {
          return rpcError(id, -32022, `Unsupported protocol version: ${requestedVersion}`, {
            supported: [RUDDER_MCP_MODERN_PROTOCOL_VERSION],
            requested: requestedVersion,
          });
        }
        if (!hasModernMcpRequestEnvelope(message.params)) {
          return rpcError(id, -32602, `Invalid _meta envelope for protocol revision ${RUDDER_MCP_MODERN_PROTOCOL_VERSION}`, {
            required: [RUDDER_MCP_PROTOCOL_VERSION_META_KEY, RUDDER_MCP_CLIENT_CAPABILITIES_META_KEY],
          });
        }
        const coreContractManifest = buildAgentV1McpToolsManifest("agent-v1").tools
          .map(rudderMcpSemanticToolContract);
        const browserContractManifest = buildAgentV1McpToolsManifest("agent-v1", { surface: "browser" }).tools
          .map(rudderMcpSemanticToolContract);
        const serverInfo = mcpServerInfo(surface);
        return rpcResult(id, modernMcpResult({
          supportedVersions: [RUDDER_MCP_MODERN_PROTOCOL_VERSION],
          capabilities: {
            tools: { listChanged: false },
            experimental: {
              rudder: {
                contractVersion: RUDDER_MCP_CONTRACT_VERSION,
                coreContractHash: fingerprintRudderMcpToolManifest(coreContractManifest),
                browserContractHash: fingerprintRudderMcpToolManifest(browserContractManifest),
              },
            },
          },
          _meta: { [RUDDER_MCP_SERVER_INFO_META_KEY]: serverInfo },
        }, { cacheable: true }));
      }
      case "tools/list": {
        const tools = surface === "computer"
            ? computerCapabilityEnabled(env) ? COMPUTER_USE_MCP_TOOLS : []
            : surface === "browser" && !browserCapabilityEnabled(env)
              ? []
              : buildAgentV1McpToolsManifest("agent-v1", { surface }).tools.map(toMcpToolListEntry);
        if (isModernMcpRequest(message.params)) {
          const cursor = isRecord(message.params) ? message.params.cursor : undefined;
          if (typeof cursor === "string" && parseMcpToolCursor(cursor) === null) {
            return rpcError(id, -32602, "Invalid tools/list cursor");
          }
        }
        return rpcResult(id, modernOrLegacyResult(message.params, paginateMcpTools(tools, message.params), {
          cacheable: true,
          serverInfo: mcpServerInfo(surface),
        }));
      }
      case "ping":
        return rpcResult(id, isModernMcpRequest(message.params)
          ? modernMcpResult({}, { serverInfo: mcpServerInfo(surface) })
          : {});
      case "tools/call":
        return boundedToolCallRpcResponse(
          id,
          await callToolSafely(message.params, env, surface, options.signal),
          surface,
          isModernMcpRequest(message.params),
        );

      default:
        if (isNotification) return null;
        return rpcError(id, -32601, `Unsupported JSON-RPC method: ${String(message.method ?? "")}`);
    }
  } catch (err) {
    if (isNotification) return null;
    return rpcError(id, -32000, errorMessage(err), errorDetails(err));
  }
}

export async function runMcpStdioServer(
  env: McpServerEnv = buildMcpServerEnv(),
  surface: RudderMcpServerSurface = "core",
  options: McpStdioServerOptions = {},
): Promise<void> {
  const stdin = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let revoked = false;
  let activeRequest: AbortController | null = null;
  const revoke = () => {
    revoked = true;
    activeRequest?.abort();
    stdin.destroy();
  };
  const stopLivenessMonitor = surface === "browser"
    ? (options.startLivenessMonitor ?? startBrowserMcpLivenessMonitor)(env, revoke)
    : () => undefined;
  let buffer = "";
  let mode: McpStdioMode | null = null;
  stdin.setEncoding("utf8");
  try {
    for await (const chunk of stdin) {
      if (revoked) break;
      buffer += chunk;
      const parsed = parseMcpStdioMessages(buffer, mode);
      mode = parsed.mode ?? mode;
      buffer = parsed.remainder;
      for (const message of parsed.messages) {
        if (revoked) break;
        activeRequest = new AbortController();
        const response = await runAgentV1McpJsonRpcMessage(
          message,
          env,
          surface,
          { signal: activeRequest.signal },
        );
        activeRequest = null;
        if (revoked) break;
        if (!response) continue;
        const payload = JSON.stringify(response);
        output.write(parsed.mode === "framed"
          ? `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`
          : `${payload}\n`);
      }

    }
  } catch (error) {
    if (!revoked) throw error;
  } finally {
    activeRequest?.abort();
    stopLivenessMonitor();
  }
}

export function startBrowserMcpLivenessMonitor(
  env: McpServerEnv,
  onRevoked: (code: string) => void,
  options: { intervalMs?: number; probe?: () => Promise<void> } = {},
): () => void {
  const intervalMs = Math.max(100, options.intervalMs ?? RUDDER_BROWSER_LIVENESS_INTERVAL_MS);
  const probe = options.probe ?? (async () => {
    await mcpApiClient(env).post("/api/browser/liveness", {});
  });
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), intervalMs);
    timer.unref?.();
  };
  const tick = async () => {
    try {
      await probe();
    } catch (error) {
      if (error instanceof ApiRequestError
        && ["browser_disabled", "browser_runtime_unsupported", "browser_run_inactive", "browser_run_forbidden"].includes(error.code ?? "")) {
        stopped = true;
        onRevoked(error.code ?? "browser_disabled");
        return;
      }
    }
    schedule();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

export function parseMcpStdioMessages(buffer: string, mode: McpStdioMode | null = null): {
  messages: JsonRpcRequest[];
  remainder: string;
  mode: McpStdioMode | null;
} {
  const messages: JsonRpcRequest[] = [];
  const detectedMode = mode ?? detectMcpStdioMode(buffer);
  if (!detectedMode) {
    return { messages, remainder: buffer, mode: null };
  }
  if (detectedMode === "framed") {
    let restBuffer = Buffer.from(buffer, "utf8");
    while (true) {
      const restText = restBuffer.toString("utf8");
      const headerEnd = restText.indexOf("\r\n\r\n");
      if (headerEnd < 0) break;
      const header = restText.slice(0, headerEnd);
      const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
      if (!match) break;
      const length = Number(match[1]);
      const bodyStart = Buffer.byteLength(restText.slice(0, headerEnd + 4), "utf8");
      const bodyEnd = bodyStart + length;
      if (restBuffer.byteLength < bodyEnd) break;
      const body = restBuffer.subarray(bodyStart, bodyEnd).toString("utf8");
      messages.push(JSON.parse(body) as JsonRpcRequest);
      restBuffer = restBuffer.subarray(bodyEnd);
    }
    return { messages, remainder: restBuffer.toString("utf8"), mode: "framed" };
  }

  const lines = buffer.split(/\r?\n/);
  const remainder = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    messages.push(JSON.parse(line) as JsonRpcRequest);
  }
  return { messages, remainder, mode: "newline" };
}

function detectMcpStdioMode(buffer: string): McpStdioMode | null {
  const trimmed = buffer.trimStart();
  if (!trimmed) return null;
  const contentLength = "Content-Length:";
  if (contentLength.toLowerCase().startsWith(trimmed.toLowerCase())) return null;
  if (/^Content-Length:/iu.test(trimmed)) return "framed";
  return "newline";
}

async function callToolSafely(
  params: unknown,
  env: McpServerEnv,
  surface: RudderMcpServerSurface,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  try {
    return await callTool(params, env, surface, signal);

  } catch (err) {
    const details = errorDetails(err);
    const payload = {
      status: "error",
      code: isRecord(details) && typeof details.code === "string" ? details.code : "rudder_mcp_tool_error",
      message: errorMessage(err),
      details: details ?? null,
    };
    return {
      content: [{
        type: "text",
        text: JSON.stringify(payload),
      }],
      structuredContent: payload,
      isError: true,
    };
  }
}

async function callTool(
  params: unknown,
  env: McpServerEnv,
  surface: RudderMcpServerSurface,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {

  const record = isRecord(params) ? params : {};
  const toolName = typeof record.name === "string" ? record.name : "";
  if (surface === "computer") {
    if (!computerCapabilityEnabled(env)) {
      const error = new Error("Rudder Computer Use is not enabled for this Run.");
      (error as Error & { code?: string }).code = "computer_disabled";
      throw error;
    }
    const action = computerUseActionForToolName(toolName);
    const exposed = action !== null && COMPUTER_USE_MCP_TOOLS.some((entry) => entry.name === toolName);
    if (!exposed) {
      const error = new Error(`Rudder Computer MCP tool is not available: ${toolName || "(missing)"}`);
      (error as Error & { code?: string }).code = "rudder_mcp_tool_not_available";
      throw error;
    }
    const rawArgs = isRecord(record.arguments) ? record.arguments : {};
    rejectModelProvidedRuntimeIdentity(rawArgs);
    const parsed = computerUseActionSchemas[action].safeParse(rawArgs);
    if (!parsed.success) {
      const error = new Error(`Invalid arguments for ${toolName}.`);
      (error as Error & { code?: string; details?: unknown }).code = "computer_invalid_argument";
      (error as Error & { details?: unknown }).details = parsed.error.flatten();
      throw error;
    }
    const result = await mcpApiClient(env, signal).post(`/api/computer/${action}`, parsed.data);
    return mcpSuccessWithImages(result, RUDDER_BROWSER_MCP_MAX_TOOL_RESULT_BYTES);
  }
  const exposed = buildAgentV1McpToolsManifest("agent-v1", { surface }).tools
    .some((tool) => tool.name === toolName);
  if (!exposed) {
    const err = new Error(`Rudder MCP tool is not exposed by the ${surface} server: ${toolName || "(missing)"}`);
    (err as Error & { code?: string }).code = "rudder_mcp_tool_not_available";
    throw err;
  }
  const rawArgs = record.arguments;
  const args = isRecord(rawArgs)
    ? normalizeLegacyToolArguments(toolNameToCapabilityId(toolName) ?? "", rawArgs)
    : rawArgs;
  const plan = buildAgentV1ToolCallPlan(toolName, args, env);
  const directResult = await callToolDirectlyIfSupported(toolName, args, env, signal);
  if (directResult) return directResult;
  const tempDir = plan.tempFiles.length > 0 ? await fs.mkdtemp(path.join(os.tmpdir(), "rudder-mcp-")) : null;
  const materializedArgs = [...plan.args];
  try {
    if (tempDir) {
      for (const tempFile of plan.tempFiles) {
        const tempPath = path.join(tempDir, `${tempFile.flag.replace(/^-+/, "")}.md`);
        await fs.writeFile(tempPath, tempFile.contents, "utf8");
        const index = materializedArgs.indexOf(tempFile.flag);
        if (index >= 0) materializedArgs[index + 1] = tempPath;
      }
    }

    const result = await runRudderCli(materializedArgs, plan.env);
    if (result.exitCode === 0) {
      const text = result.stdout.trim() || "{}";
      return mcpSuccessFromJsonText(
        text,
        surface === "browser" ? RUDDER_BROWSER_MCP_MAX_TOOL_RESULT_BYTES : RUDDER_MCP_MAX_TOOL_RESULT_BYTES,
      );
    }
    const payload = {
      status: "error",
      code: "rudder_cli_command_failed",
      message: result.stderr.trim() || result.stdout.trim() || "Rudder CLI command failed",
      details: { exitCode: result.exitCode },
    };
    return {
      content: [{
        type: "text",
        text: JSON.stringify(payload),
      }],
      structuredContent: payload,
      isError: true,
    };
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  }
}

const ISSUE_FIELDS = [
  "description", "status", "priority", "assigneeAgentId", "projectId",
  "goalId", "parentId", "requestDepth", "billingCode",
];

// These browser commands accept the same ordered strings as CLI positionals
// and as named fields on the direct API. Never forward additional input here.
const BROWSER_POSITIONAL_FIELDS = new Map<string, string[]>([
  ["browser.tabs", []],
  ["browser.user-tabs", []],
  ["browser.open", ["url"]],
  ["browser.navigate", ["tabId", "url"]],
  ["browser.back", ["tabId"]],
  ["browser.forward", ["tabId"]],
  ["browser.reload", ["tabId"]],
  ["browser.read", ["tabId"]],
  ["browser.click", ["tabId", "ref"]],
  ["browser.close", ["tabId"]],
]);

// Direct requests keep the complete payload. The CLI takes tabId separately.
const BROWSER_TAB_INPUT_COMMANDS = new Set([
  "browser.snapshot", "browser.locator", "browser.cua", "browser.dom-cua",
  "browser.dialog", "browser.logs", "browser.download", "browser.assets",
  "browser.content", "browser.wait", "browser.screenshot",
]);

async function callToolDirectlyIfSupported(
  toolName: string,
  rawArgs: unknown,
  env: McpServerEnv,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const capabilityId = toolNameToCapabilityId(toolName);
  if (!capabilityId) return null;
  const input = isRecord(rawArgs) ? rawArgs : {};
  if (hasLocalImageInputs(input.images)) return null;
  const api = mcpApiClient(env, signal);
  const success = (data: unknown) => mcpSuccess(
    capabilityId.startsWith("browser.") ? data : toCliShortIdOutput(data),
    capabilityId.startsWith("browser.")
      ? RUDDER_BROWSER_MCP_MAX_TOOL_RESULT_BYTES
      : RUDDER_MCP_MAX_TOOL_RESULT_BYTES,
  );
  const d1Result = await d1Capabilities.dispatchD1CapabilityDirectly(
    capabilityId, input, env, api, { requiredRuntimeString, requiredString, optionalString },
  );
  if (d1Result) return success(d1Result.data);
  const fields = BROWSER_POSITIONAL_FIELDS.get(capabilityId);
  if (fields || BROWSER_TAB_INPUT_COMMANDS.has(capabilityId) || capabilityId === "browser.clipboard") {
    const action = capabilityId.slice("browser.".length).replaceAll("-", "_");
    const payload = fields
      ? Object.fromEntries(fields.map((key) => [key, requiredString(input, key)]))
      : input;
    return success(await api.post(`/api/browser/${action}`, payload));
  }
  const goalPath = () => `/api/goals/${encodeURIComponent(requiredAnyString(input, ["goal", "goalId"]))}`;
  const issuePath = () => `/api/issues/${encodeURIComponent(requiredAnyString(input, ["issue", "issueId"]))}`;
  const runPath = () => `/api/run-intelligence/runs/${encodeURIComponent(requiredString(input, "run"))}`;
  switch (capabilityId) {
    case "agent.me":
      return success(await api.get("/api/agents/me"));
    case "agent.inbox":
      return success(await api.get("/api/agents/me/inbox-lite"));
    case "organization.members.list": {
      const orgId = requiredRuntimeString(env, "RUDDER_ORG_ID");
      const params = new URLSearchParams();
      appendOptionalQuery(params, "query", input.query);
      appendOptionalQuery(params, "type", input.type ?? "all");
      params.set("limit", String(parsePositiveInteger(input.limit, 50)));
      appendOptionalQuery(params, "cursor", input.cursor);
      return success(await api.get(`/api/orgs/${encodeURIComponent(orgId)}/members/directory?${params}`));
    }
    case "goal.list": {
      const orgId = requiredRuntimeString(env, "RUDDER_ORG_ID");
      requiredRuntimeString(env, "RUDDER_AGENT_ID");
      const params = new URLSearchParams({
        lifecycle: optionalString(input.lifecycle) ?? "active",
        limit: String(parsePositiveInteger(input.limit, 20)),
      });
      if (typeof input.focus === "boolean") params.set("focus", String(input.focus));
      appendOptionalQuery(params, "facet", input.facet);
      return success(await api.get(`/api/orgs/${encodeURIComponent(orgId)}/goals/assigned?${params}`));
    }
    case "goal.context":
      requiredRuntimeString(env, "RUDDER_AGENT_ID");
      return success(await api.get(
        `${goalPath()}/agent-context`,
      ));
    case "goal.progress": {
      const payload = createGoalActivitySchema.parse({
        summary: requiredString(input, "summary"),
        activityKind: optionalString(input.activityKind) ?? "progress",
        evidenceRefs: input.evidenceRefs,
        idempotencyKey: requiredString(input, "idempotencyKey"),
      });
      return success(await api.post(
        `${goalPath()}/activities`,
        payload,
      ));
    }
    case "goal.checkpoint": {
      const goalId = requiredAnyString(input, ["goal", "goalId"]);
      const payload = createGoalCheckpointSchema.parse({
        summary: requiredString(input, "summary"),
        evidenceRefs: input.evidenceRefs,
        expectedPlanRevision: input.expectedPlanRevision,
        plan: input.plan,
        continuation: input.continuation,
        idempotencyKey: requiredString(input, "idempotencyKey"),
      });
      return success(await api.post(
        `/api/goals/${encodeURIComponent(goalId)}/checkpoint`,
        payload,
      ));
    }
    case "goal.change.propose": {
      const payload = createGoalChangeProposalSchema.parse({
        expectedContractRevision: input.contractRevision,
        afterContract: input.afterContract,
        rationale: requiredString(input, "rationale"),
        evidenceRefs: input.evidenceRefs,
        idempotencyKey: requiredString(input, "idempotencyKey"),
      });
      return success(await api.post(
        `${goalPath()}/change-proposals`,
        payload,
      ));
    }
    case "goal.result.propose": {
      const decision = optionalString(input.decision);
      const payload = createGoalResultProposalSchema.parse({
        contractRevision: input.contractRevision,
        criteria: input.criteria,
        evidenceRefs: input.evidenceRefs,
        resultValue: input.resultValue,
        ...(decision ? { decision } : {}),
        resultPayload: input.resultPayload,
        riskSummary: requiredString(input, "riskSummary"),
        idempotencyKey: requiredString(input, "idempotencyKey"),
      });
      return success(await api.post(
        `${goalPath()}/result-proposals`,
        payload,
      ));
    }
    case "issue.create": {
      const orgId = requiredRuntimeString(env, "RUDDER_ORG_ID");
      const payload = createIssueSchema.parse({
        title: requiredString(input, "title"),
        ...Object.fromEntries(ISSUE_FIELDS.map((key) => [key, input[key]])),
        labelIds: input.labelIds,
      });
      return success(await api.post(
        `/api/orgs/${encodeURIComponent(orgId)}/issues`,
        payload,
      ));
    }
    case "issue.get":
      return success(await api.get(issuePath()));
    case "issue.context": {
      const params = new URLSearchParams();
      const wakeCommentId = optionalString(input.wakeCommentId);
      if (wakeCommentId) params.set("wakeCommentId", wakeCommentId);
      const query = params.toString();
      return success(await api.get(
        `${issuePath()}/heartbeat-context${query ? `?${query}` : ""}`,
      ));
    }
    case "issue.comments.list": {
      const params = new URLSearchParams();
      appendOptionalQuery(params, "after", input.after);
      appendOptionalQuery(params, "order", input.order ?? "desc");
      return success(await api.get(
        `${issuePath()}/comments?${params}`,
      ));
    }
    case "issue.comments.get":
      return success(await api.get(
        `${issuePath()}/comments/${encodeURIComponent(requiredAnyString(input, ["comment", "commentId"]))}`,
      ));
    case "issue.checkout": {
      const expectedStatuses = parseCsvInput(input.expectedStatuses, "todo,backlog,blocked");
      const payload = checkoutIssueSchema.parse({
        agentId: optionalString(env.RUDDER_AGENT_ID),
        expectedStatuses,
      });
      return success(await api.post(
        `${issuePath()}/checkout`,
        payload,
      ));
    }
    case "issue.comment": {
      const payload = addIssueCommentSchema.parse({
        body: requiredAnyString(input, ["body", "comment"]),
        reopen: input.reopen === true ? true : undefined,
      });
      return success(await api.post(
        `${issuePath()}/comments`,
        payload,
      ));
    }
    case "issue.done": {
      const comment = requiredAnyString(input, ["comment", "body"]);
      return success(await api.patch(
        issuePath(),
        { status: "done", comment },
      ));
    }
    case "runs.create":
      return success(await api.post("/api/agent-runs/delegation", {
        task: requiredString(input, "task"),
        ...(optionalString(input.targetAgentId) ? { targetAgentId: optionalString(input.targetAgentId) } : {}),
        idempotencyKey: requiredString(input, "idempotencyKey"),
      }));
    case "runs.list":
      return success(await api.get(
        `/api/run-intelligence/orgs/${encodeURIComponent(requiredRuntimeString(env, "RUDDER_ORG_ID"))}/runs?${buildDirectRunsListQuery(input)}`,
      ));
    case "runs.get":
      return success(await api.get(
        `${runPath()}?projection=summary`,
      ));
    case "runs.events":
      return success(await api.get(
        `${runPath()}/events?${buildDirectRunEventsQuery(input)}`,
      ));
    case "runs.log":
      return success(await api.get(
        `${runPath()}/log?${buildDirectRunLogQuery(input)}`,
      ));
    case "runs.transcript":
      return success(await api.get(
        `${runPath()}/transcript?${buildDirectRunTranscriptQuery(input)}`,
      ));
    case "runs.errors":
      return success(await api.get(
        `${runPath()}/errors?${buildDirectRunErrorsQuery(input)}`,
      ));
    case "browser.viewport":
      return success(await api.post("/api/browser/viewport", {
        action: requiredString(input, "action"),
        ...(input.width !== undefined ? { width: input.width } : {}),
        ...(input.height !== undefined ? { height: input.height } : {}),
      }));
    case "browser.visibility":
      return success(await api.post("/api/browser/visibility", {
        ...(typeof input.visible === "boolean" ? { visible: input.visible } : {}),
      }));
    case "browser.type":
      return success(await api.post("/api/browser/type", {
        tabId: requiredString(input, "tabId"),
        ref: requiredString(input, "ref"),
        text: requiredString(input, "text"),
        ...(input.submit === true ? { submit: true } : {}),
      }));
    default:
      return null;
  }
}

function buildDirectRunsListQuery(input: Record<string, unknown>): string {
  const params = new URLSearchParams({ projection: "summary" });
  appendOptionalQuery(params, "updatedAfter", input.updatedAfter);
  appendOptionalQuery(params, "runIdPrefix", input.runIdPrefix);
  appendOptionalQuery(params, "agentId", input.relatedAgentId);
  for (const key of ["status", "runtime", "issueId", "usedSkill", "loadedSkill", "createdBefore", "cursor"]) {
    appendOptionalQuery(params, key, input[key]);
  }
  params.set("limit", String(parsePositiveInteger(input.limit, 50)));
  return params.toString();
}

function buildDirectRunEventsQuery(input: Record<string, unknown>): string {
  const params = new URLSearchParams({
    afterSeq: String(parseNonNegativeInteger(input.afterSeq, 0)),
    limit: String(parsePositiveInteger(input.limit, 200)),
    maxChars: String(parsePositiveInteger(input.maxChars, 1200)),
    projection: "compact",
  });
  appendOptionalQuery(params, "cursor", input.cursor);
  return params.toString();
}

function buildDirectRunLogQuery(input: Record<string, unknown>): string {
  return new URLSearchParams({
    offset: String(parseNonNegativeInteger(input.offset, 0)),
    limitBytes: String(parsePositiveInteger(input.limitBytes, 256_000)),
  }).toString();
}

function buildDirectRunTranscriptQuery(input: Record<string, unknown>): string {
  const params = new URLSearchParams({
    contextTurns: String(parsePositiveInteger(input.contextTurns, 1)),
    order: input.chronological === true || input.narrative === true ? "oldest" : "newest",
    output: "compact",
    includeOutputs: input.includeOutput === true || input.narrative === true ? "true" : "false",
    maxChars: String(parsePositiveInteger(input.maxChars ?? input.maxOutputChars, 1200)),
  });
  if (input.errorsOnly === true) params.set("errorsOnly", "true");
  appendOptionalQuery(params, "aroundError", input.aroundError);
  appendOptionalQuery(params, "cursor", input.cursor);
  if (input.turnLimit !== undefined) {
    params.set("turnLimit", String(parsePositiveInteger(input.turnLimit, 20)));
  }
  return params.toString();
}

function buildDirectRunErrorsQuery(input: Record<string, unknown>): string {
  const params = new URLSearchParams({
    maxChars: String(parsePositiveInteger(input.maxChars, 1200)),
  });
  appendOptionalQuery(params, "cursor", input.cursor);
  return params.toString();
}

function appendOptionalQuery(params: URLSearchParams, key: string, value: unknown): void {
  const rendered = optionalString(value);
  if (rendered) params.set(key, rendered);
}

function parsePositiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function parseNonNegativeInteger(value: unknown, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

function requiredRuntimeString(env: McpServerEnv, key: keyof McpServerEnv): string {
  const value = optionalString(env[key]);
  if (value) return value;
  const err = new Error(`Rudder MCP runtime context is incomplete. Missing ${String(key)}.`);
  (err as Error & { code?: string }).code = "rudder_mcp_missing_runtime_context";
  throw err;
}

function hasLocalImageInputs(value: unknown): boolean {
  return Array.isArray(value)
    && value.some((entry) => typeof entry === "string" && entry.trim().length > 0);
}

function mcpApiClient(env: McpServerEnv, signal?: AbortSignal): RudderApiClient {
  return new RudderApiClient({
    apiBase: requiredRuntimeString(env, "RUDDER_API_URL"),
    apiKey: optionalString(env.RUDDER_API_KEY) ?? undefined,
    agentId: optionalString(env.RUDDER_AGENT_ID) ?? undefined,
    runId: optionalString(env.RUDDER_RUN_ID) ?? undefined,
    transportSurface: "mcp",
    signal,
  });
}

function mcpSuccess(
  data: unknown,
  maxResultBytes = RUDDER_MCP_MAX_TOOL_RESULT_BYTES,
): Record<string, unknown> {
  if (isRecord(data)
    && (data.mimeType === "image/png" || data.mimeType === "image/jpeg")
    && typeof data.base64 === "string"
    && data.base64.length > 0) {
    const { base64, ...metadata } = data;
    return {
      content: [{ type: "image", data: base64, mimeType: data.mimeType }],
      structuredContent: metadata,
      isError: false,
    };
  }
  return mcpSuccessFromJsonText(JSON.stringify(data ?? {}), maxResultBytes);
}

function mcpSuccessWithImages(
  data: unknown,
  maxResultBytes: number,
): Record<string, unknown> {
  if (!isRecord(data) || !Array.isArray(data.images)) return mcpSuccess(data, maxResultBytes);
  const images = data.images.filter((entry): entry is { mimeType: "image/png" | "image/jpeg"; base64: string } =>
    isRecord(entry)
    && (entry.mimeType === "image/png" || entry.mimeType === "image/jpeg")
    && typeof entry.base64 === "string"
    && entry.base64.length > 0
  );
  if (images.length === 0) return mcpSuccess(data, maxResultBytes);

  const metadata = { ...data };
  delete metadata.images;
  const result = mcpSuccessFromJsonText(JSON.stringify(metadata), maxResultBytes);
  if (result.isError === true || !Array.isArray(result.content)) return result;
  const withImages = {
    ...result,
    content: [
      ...result.content,
      ...images.map((image) => ({ type: "image", data: image.base64, mimeType: image.mimeType })),
    ],
  };
  const resultBytes = Buffer.byteLength(JSON.stringify(withImages), "utf8");
  return resultBytes <= maxResultBytes
    ? withImages
    : mcpResponseTooLarge(resultBytes, maxResultBytes);
}

function mcpSuccessFromJsonText(
  text: string,
  maxResultBytes = RUDDER_MCP_MAX_TOOL_RESULT_BYTES,
): Record<string, unknown> {
  const structured = structuredContentFromJsonText(text);
  const textBytes = Buffer.byteLength(text, "utf8");
  const inlineText = textBytes <= RUDDER_MCP_MAX_INLINE_TEXT_BYTES
    ? text
    : JSON.stringify({
      status: "ok",
      output: "structuredContent",
      originalLength: text.length,
      originalBytes: textBytes,
    });
  const result = {
    content: [{ type: "text", text: inlineText }],
    ...structured,
    isError: false,
  };
  const resultBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  if (resultBytes <= maxResultBytes) return result;
  return mcpResponseTooLarge(resultBytes, maxResultBytes);
}

function boundedToolCallRpcResponse(
  id: JsonRpcId,
  result: Record<string, unknown>,
  surface: RudderMcpServerSurface,
  modern = false,
): Record<string, unknown> {
  const responseResult = modern
    ? modernMcpResult(result, { serverInfo: mcpServerInfo(surface) })
    : result;
  const response = rpcResult(id, responseResult);
  const responseBytes = Buffer.byteLength(JSON.stringify(response), "utf8");
  const maxBytes = surface === "browser"
    ? RUDDER_BROWSER_MCP_MAX_TOOL_RESULT_BYTES
    : RUDDER_MCP_MAX_TOOL_RESULT_BYTES;
  if (responseBytes <= maxBytes) return response;
  const boundedError = mcpResponseTooLarge(responseBytes, maxBytes);
  return rpcResult(id, modern
    ? modernMcpResult(boundedError, { serverInfo: mcpServerInfo(surface) })
    : boundedError);
}

function mcpResponseTooLarge(responseBytes: number, maxBytes = RUDDER_MCP_MAX_TOOL_RESULT_BYTES): Record<string, unknown> {
  const payload = {
    status: "error",
    code: "rudder_mcp_response_too_large",
    message: "Rudder MCP response exceeded the bounded tool-result budget. Use pagination or a ranged log read.",
    details: {
      maxBytes,
      responseBytes,
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

function parseCsvInput(value: unknown, fallback: string): string[] {
  const source = Array.isArray(value)
    ? value.map((entry) => optionalString(entry)).filter(Boolean).join(",")
    : optionalString(value) || fallback;
  return source
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Only these commands use a fixed sequence of positional arguments followed by
// ordinary value options. Keep the order explicit, independent of input key order.
const SIMPLE_CLI_COMMANDS: Record<string, {
  positional?: string[];
  options?: string[];
}> = {
  "agent.me": {},
  "agent.inbox": {},
  "agent.capabilities": {},
  "goal.context": { positional: ["goal"] },
  "issue.get": { positional: ["issue"] },
  "issue.list": { options: ["status", "assigneeAgentId", "projectId"] },
  "issue.search": { positional: ["query"], options: ["status", "assigneeAgentId", "projectId"] },
  "issue.context": { positional: ["issue"], options: ["wakeCommentId"] },
  "issue.checkout": { positional: ["issue"], options: ["expectedStatuses"] },
  "issue.comments.list": { positional: ["issue"], options: ["after", "order"] },
  "issue.comments.get": { positional: ["issue", "comment"] },
  "project.list": {},
  "project.get": { positional: ["project"] },
  "library.file.get": { positional: ["path"] },
  "library.file.ref": { positional: ["path"] },
  "library.file.link": { positional: ["path"] },
  "approval.get": { positional: ["approval"] },
  "approval.issues": { positional: ["approval"] },
  "skill.list": {},
  "skill.search": { positional: ["query"] },
  "skill.get": { positional: ["skill"] },
  "skill.file": { positional: ["skill"], options: ["path"] },
  "skill.scan-local": { options: ["roots"] },
  "skill.scan-projects": { options: ["projectIds", "workspaceIds"] },
  "plugin.search": { positional: ["query"] },
  "automation.list": { options: ["status", "assigneeAgentId", "projectId", "outputMode"] },
  "automation.get": { positional: ["automation"] },
  "automation.runs": { positional: ["automation"], options: ["limit"] },
  "automation.triggers.list": { positional: ["automation"] },
  "automation.triggers.delete": { positional: ["trigger"] },
  "automation.triggers.rotate-secret": { positional: ["trigger"] },
  "automation.enable": { positional: ["automation"] },
  "automation.disable": { positional: ["automation"] },
  "chat.list": { options: ["status", "query", "limit"] },
  "chat.search": { positional: ["query"], options: ["status", "scope", "limit", "snippetChars"] },
  "chat.get": { positional: ["chat"] },
  "chat.archive": { positional: ["chat"] },
  "runs.get": { positional: ["run"] },
  "runs.events": { positional: ["run"], options: ["cursor", "afterSeq", "limit", "maxChars"] },
  "runs.log": { positional: ["run"], options: ["maxChars", "offset", "limitBytes"] },
  "runs.errors": { positional: ["run"], options: ["maxChars", "cursor"] },
  "runs.cancel": { positional: ["run"] },
  "runs.retry": { positional: ["run"] },
};

function cliArgsForCapability(
  capabilityId: string,
  input: Record<string, unknown>,
  tempFiles: TempFilePlan[],
  env: McpServerEnv,
): string[] {
  // Legacy aliases are canonicalized by buildAgentV1ToolCallPlan before validation.
  const args = capabilityId === "organization.members.list" ? ["org", "members"] : capabilityId.split(".");
  const required = (key: string) => requiredString(input, key);
  const options = (...keys: string[]) => {
    for (const key of keys) {
      const flag = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      pushOptional(args, `--${flag}`, input[key]);
    }
    return args;
  };
  const fields = BROWSER_POSITIONAL_FIELDS.get(capabilityId);
  if (fields) return [...args, ...fields.map(required)];
  if (BROWSER_TAB_INPUT_COMMANDS.has(capabilityId)) {
    args.push(required("tabId"));
    const payload = { ...input };
    delete payload.tabId;
    if (capabilityId !== "browser.screenshot" || Object.keys(payload).length > 0) {
      args.push("--input", JSON.stringify(payload));
    }
    return args;
  }

  if (Object.hasOwn(SIMPLE_CLI_COMMANDS, capabilityId)) {
    const simple = SIMPLE_CLI_COMMANDS[capabilityId];
    for (const key of simple.positional ?? []) args.push(required(key));
    return options(...(simple.options ?? []));
  }

  switch (capabilityId) {
    case "organization.members.list":
      pushOptional(args, "--org-id", env.RUDDER_ORG_ID);
      options("query");
      pushOptional(args, "--type", input.type ?? "all");
      return options("limit", "cursor");
    case "organization.brand_color.update":
      return d1Capabilities.organizationBrandColorCliArgs(input, env, requiredString, pushOptional);
    case "agent.update":
      pushRuntimeAgentArg(args, env, false);
      options("name", "role", "title");
      pushOptional(args, "--capabilities", input.capabilities ?? input.description);
      pushBoolean(args, "--clear-title", input.clearTitle);
      pushBoolean(args, "--clear-capabilities", input.clearCapabilities ?? input.clearDescription);
      return args;
    case "agent.skills.create":
      pushRuntimeAgentArg(args, env, false);
      options("name", "slug", "description");
      pushOptional(args, "--markdown", input.markdown ?? input.body);
      pushBoolean(args, "--enable", input.enable);
      return args;
    case "agent.skills.enable":
      pushRuntimeAgentArg(args, env, true);
      pushStringListArgs(args, input.selectionRefs ?? input.selections ?? input.skills, "selectionRefs");
      return args;
    case "agent.skills.sync":
      pushRuntimeAgentArg(args, env, true);
      return options("desiredSkills");
    case "goal.list":
      pushOptional(args, "--lifecycle", input.lifecycle ?? "active");
      if (typeof input.focus === "boolean") args.push("--focus", String(input.focus));
      options("facet");
      if (input.limit !== undefined) args.push("--limit", String(input.limit));
      return args;
    case "goal.progress":
    case "goal.checkpoint":
      args.push(required("goal"), "--summary", required("summary"), "--evidence-refs", JSON.stringify(input.evidenceRefs));
      if (capabilityId === "goal.checkpoint") {
        args.push("--expected-plan-revision", String(input.expectedPlanRevision));
        args.push("--continuation", JSON.stringify(input.continuation));
      }
      args.push("--idempotency-key", required("idempotencyKey"));
      if (capabilityId === "goal.progress") return options("activityKind");
      if (input.plan !== undefined) args.push("--plan", JSON.stringify(input.plan));
      return args;
    case "goal.change.propose":
    case "goal.result.propose":
      args.push(required("goal"), "--contract-revision", String(input.contractRevision));
      if (capabilityId === "goal.change.propose") {
        args.push("--after-contract", JSON.stringify(input.afterContract), "--rationale", required("rationale"));
        args.push("--idempotency-key", required("idempotencyKey"));
        if (input.evidenceRefs !== undefined) args.push("--evidence-refs", JSON.stringify(input.evidenceRefs));
        return args;
      }
      args.push("--criteria", JSON.stringify(input.criteria), "--evidence-refs", JSON.stringify(input.evidenceRefs));
      args.push("--risk-summary", required("riskSummary"), "--idempotency-key", required("idempotencyKey"));
      if (input.resultValue !== undefined) args.push("--result-value", JSON.stringify(input.resultValue));
      options("decision");
      if (input.resultPayload !== undefined) args.push("--result-payload", JSON.stringify(input.resultPayload));
      return args;
    case "issue.create":
      args.push("--title", required("title"));
      options(...ISSUE_FIELDS);
      if (Array.isArray(input.labelIds)) {
        for (const labelId of input.labelIds) args.push("--label-id", String(labelId));
      }
      return args;
    case "issue.comment":
    case "approval.comment":
      args.push(required(args[0]));
      pushBodyFile(args, "--body-file", firstNonBlankString(input, ["body", "comment"]), tempFiles);
      if (capabilityId === "issue.comment") {
        pushImages(args, input.images);
        pushBoolean(args, "--reopen", input.reopen);
      }
      return args;
    case "issue.update":
    case "issue.review":
    case "issue.done":
    case "issue.block": {
      args.push(required("issue"));
      if (capabilityId === "issue.update") options("title", ...ISSUE_FIELDS, "hiddenAt");
      if (capabilityId === "issue.review") args.push("--decision", required("decision"));
      const comment = firstNonBlankString(input, ["comment", "body"]);
      if (comment || capabilityId !== "issue.update") pushBodyFile(args, "--comment-file", comment, tempFiles);
      if (capabilityId !== "issue.review") pushImages(args, input.images);
      return args;
    }
    case "issue.commit":
      args.push(required("issue"), "--sha", required("sha"), "--message", required("message"));
      return options("branch", "repoPath", "workspacePath", "count");
    case "project.create":
      args.push("--name", required("name"));
      return options("description", "status", "goalId", "goalIds", "leadAgentId", "targetDate", "color");
    case "project.update":
      return d1Capabilities.projectUpdateCliArgs(input, {
        requiredAnyString,
        requiredString,
        optionalString,
        pushOptional,
      });
    case "user.activity":
      options("user", "since", "until", "include");
      pushOptional(args, "--agent-id", input.relatedAgentId);
      return options("projectId", "issueId", "limit", "cursor");
    case "library.file.list":
      args.push(optionalString(input.directory ?? input.path) ?? optionalString(env.RUDDER_PROJECT_LIBRARY_PATH) ?? "projects");
      return args;
    case "library.file.put":
      args.push(required("path"));
      pushBodyFile(args, "--body-file", input.body ?? input.content, tempFiles);
      return args;
    case "skill.import":
      return [...args, "--source", required("source")];
    case "plugin.get":
      return [...args, requiredAnyString(input, ["plugin", "pluginId"])];
    case "browser.viewport":
      args.push("--action", required("action"));
      return options("width", "height");
    case "browser.visibility":
      if (typeof input.visible === "boolean") args.push("--visible", String(input.visible));
      return args;
    case "browser.clipboard":
      return [...args, "--input", JSON.stringify(input)];
    case "browser.type":
      args.push(required("tabId"), required("ref"), "--text", required("text"));
      pushBoolean(args, "--submit", input.submit);
      return args;
    case "automation.triggers.create":
    case "automation.triggers.update": {
      const create = capabilityId === "automation.triggers.create";
      args.push(required(create ? "automation" : "trigger"));
      pushJson(args, "--payload", input.payload);
      if (create) options("kind");
      options("label");
      pushBoolean(args, "--enabled", input.enabled);
      pushBoolean(args, "--disabled", input.disabled);
      return options("cronExpression", "timezone", "signingMode", "replayWindowSec");
    }
    case "automation.create":
    case "automation.update":
      if (capabilityId === "automation.update") args.push(required("automation"));
      pushJson(args, "--payload", input.payload);
      options("title");
      pushOptional(args, "--instructions", input.instructions ?? input.description);
      options(
        "assigneeAgentId", "projectId", "goalId", "parentIssueId", "priority", "status",
        "outputMode", "concurrencyPolicy", "catchUpPolicy",
      );
      pushBoolean(args, "--notify-on-issue-created", input.notifyOnIssueCreated);
      return args;
    case "automation.run":
      args.push(required("automation"));
      options("triggerId");
      pushJson(args, "--payload", input.payload);
      return options("idempotencyKey", "source");
    case "chat.messages":
    case "chat.transcript":
    case "chat.read":
      args.push(required("chat"));
      options("limit");
      if (capabilityId === "chat.read") options("turnLimit");
      options("cursor", "maxOutputChars");
      if (capabilityId !== "chat.transcript") {
        pushBoolean(args, "--include-transcript", input.includeTranscript ?? input.includeOutput);
      }
      return args;
    case "chat.create":
      args.push("--body", required("body"));
      pushJson(args, "--payload", input.payload);
      options("title", "summary", "preferredAgentId", "issueCreationMode");
      pushBoolean(args, "--plan-mode", input.planMode);
      return args;
    case "chat.send":
      args.push(required("chat"), "--body", required("body"));
      return options("editUserMessageId");
    case "runs.create":
      args.push("--task", required("task"), "--idempotency-key", required("idempotencyKey"));
      return options("targetAgentId");
    case "runs.list":
    case "runs.by-skill":
      if (capabilityId === "runs.list") {
        options("updatedAfter", "runIdPrefix");
      } else {
        args.push(required("skill"));
        options("evidence");
      }
      pushOptional(args, "--agent-id", input.relatedAgentId);
      options("status", "runtime", "issueId");
      if (capabilityId === "runs.list") options("usedSkill", "loadedSkill");
      return options("createdBefore", "cursor", "limit");
    case "runs.transcript":
      args.push(required("run"));
      pushBoolean(args, "--errors-only", input.errorsOnly);
      options("aroundError", "contextTurns", "cursor", "turnLimit");
      pushBoolean(args, "--chronological", input.chronological);
      pushBoolean(args, "--narrative", input.narrative);
      pushOptional(args, "--max-chars", input.maxChars ?? input.maxOutputChars);
      pushBoolean(args, "--include-output", input.includeOutput);
      return args;
    default:
      throw new Error(`Rudder MCP tool is not implemented: ${capabilityId}`);
  }
}

function toMcpToolListEntry(
  tool: AgentV1McpToolManifestEntry,
): ReturnType<typeof rudderMcpSemanticToolContract> {
  return rudderMcpSemanticToolContract(tool);
}

function mcpServerInfo(surface: RudderMcpServerSurface): Record<string, unknown> {
  return {
    name: surface === "browser"
      ? RUDDER_BROWSER_MCP_SERVER_NAME
      : surface === "computer" ? COMPUTER_USE_MCP_SERVER_NAME : RUDDER_MCP_SERVER_NAME,
    version: resolveCliVersion(),
  };
}

function isModernMcpRequest(params: unknown): boolean {
  return isRudderMcpModernProtocolVersion(protocolVersionFromMcpParams(params))
    && hasModernMcpRequestEnvelope(params);
}

function modernOrLegacyResult(
  params: unknown,
  result: Record<string, unknown>,
  options: { cacheable?: boolean; serverInfo: Record<string, unknown> },
): Record<string, unknown> {
  if (!isModernMcpRequest(params)) return result;
  return modernMcpResult(result, options);
}

function paginateMcpTools(
  tools: ReadonlyArray<Record<string, unknown>>,
  params: unknown,
): Record<string, unknown> {
  if (!isModernMcpRequest(params)) return { tools };
  const record = isRecord(params) ? params : {};
  const cursor = typeof record.cursor === "string" ? record.cursor : null;
  const offset = cursor === null ? 0 : parseMcpToolCursor(cursor) ?? 0;
  const page = tools.slice(offset, offset + RUDDER_MCP_TOOL_PAGE_SIZE);
  const nextOffset = offset + page.length;
  return {
    tools: page,
    ...(nextOffset < tools.length ? { nextCursor: encodeMcpToolCursor(nextOffset) } : {}),
  };
}

function encodeMcpToolCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function parseMcpToolCursor(cursor: string): number | null {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { offset?: unknown };
    if (typeof decoded.offset === "number" && Number.isInteger(decoded.offset) && decoded.offset >= 0) return decoded.offset;
  } catch {
    return null;
  }
  return null;
}

function requestedProtocolVersion(params: unknown): string | null {
  if (!isRecord(params)) return null;
  return typeof params.protocolVersion === "string" && params.protocolVersion.trim().length > 0
    ? params.protocolVersion.trim()
    : null;
}

function toolNameToCapabilityId(toolName: string): string | null {
  const manifest = buildAgentV1McpToolsManifest("agent-v1", { surface: "all" });
  return manifest.tools.find((tool) => tool.name === toolName)?.id ?? null;
}

function requiredString(input: Record<string, unknown>, key: string): string {
  const value = optionalString(input[key]);
  if (value !== null) return value;
  throw new Error(`Missing required argument: ${key}`);
}

function requiredAnyString(input: Record<string, unknown>, keys: string[]): string {
  const value = firstNonBlankString(input, keys);
  if (value) return value;
  throw new Error(`Missing required argument: ${keys[0]}`);
}

function firstNonBlankString(input: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = optionalString(input[key]);
    if (value) return value;
  }
  return null;
}

function optionalString(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function pushOptional(args: string[], flag: string, value: unknown): void {
  const rendered = optionalString(renderCsv(value));
  if (rendered) args.push(flag, rendered);
}

function pushBoolean(args: string[], flag: string, value: unknown): void {
  if (value === true) args.push(flag);
}

function pushBodyFile(args: string[], flag: string, value: unknown, tempFiles: TempFilePlan[]): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required body for ${flag}`);
  }
  args.push(flag, `<${flag}:temp>`);
  tempFiles.push({ flag, contents: value });
}

function pushJson(args: string[], flag: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value === "string" && value.trim().length > 0) {
    args.push(flag, value.trim());
    return;
  }
  if (isRecord(value) || Array.isArray(value)) {
    args.push(flag, JSON.stringify(value));
  }
}

function pushImages(args: string[], value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const image of value) {
    if (typeof image === "string" && image.trim().length > 0) args.push("--image", image.trim());
  }
}

function normalizeLegacyToolArguments(
  capabilityId: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const aliases = LEGACY_ARGUMENT_ALIASES[capabilityId];
  if (!aliases) return input;

  const normalized = { ...input };
  for (const [alias, canonical] of Object.entries(aliases)) {
    if (!(alias in normalized)) continue;
    if (!(canonical in normalized)) normalized[canonical] = normalized[alias];
    delete normalized[alias];
  }
  return normalized;
}

function pushStringListArgs(args: string[], value: unknown, key: string): void {
  const values = Array.isArray(value)
    ? value.map((entry) => optionalString(entry)).filter((entry): entry is string => Boolean(entry))
    : optionalString(value)?.split(",").map((entry) => entry.trim()).filter(Boolean) ?? [];
  if (values.length === 0) {
    throw new Error(`Missing required argument: ${key}`);
  }
  args.push(...values);
}

function pushRuntimeAgentArg(
  args: string[],
  env: McpServerEnv,
  required: boolean,
): void {
  const agent = optionalString(env.RUDDER_AGENT_ID);
  if (agent) {
    args.push(agent);
    return;
  }
  if (required) {
    throw new Error("Runtime agent ID is required. Set RUDDER_AGENT_ID.");
  }
}

function rejectModelProvidedRuntimeIdentity(input: Record<string, unknown>): void {
  const reserved = Object.keys(input).filter((key) =>
    RESERVED_MODEL_ARGUMENTS.has(key) ||
    RESERVED_MODEL_ARGUMENTS.has(key.toLowerCase()) ||
    NORMALIZED_RESERVED_MODEL_ARGUMENTS.has(normalizeRuntimeIdentityKey(key)) ||
    key.toUpperCase().startsWith("RUDDER_")
  );
  if (reserved.length === 0) return;
  const err = new Error(`Rudder MCP runtime identity is managed by the server; do not pass these arguments: ${reserved.sort().join(", ")}`);
  (err as Error & { code?: string }).code = "rudder_mcp_reserved_identity_argument";
  throw err;
}

function rejectUnsupportedToolArguments(toolName: string, input: Record<string, unknown>): void {
  const tool = buildAgentV1McpToolsManifest("agent-v1", { surface: "all" }).tools
    .find((entry) => entry.name === toolName);

  if (!tool) return;
  const supported = new Set(Object.keys(tool.inputSchema.properties));
  const unsupported = Object.keys(input).filter((key) => !supported.has(key)).sort();
  if (unsupported.length === 0) return;
  const err = new Error(`Unsupported argument${unsupported.length === 1 ? "" : "s"} for ${toolName}: ${unsupported.join(", ")}`);
  (err as Error & { code?: string }).code = "rudder_mcp_invalid_arguments";
  throw err;
}

const READ_ONLY_BROWSER_LOCATOR_ACTIONS = new Set([
  "count", "allTextContents", "textContent", "innerText", "attribute",
  "visible", "enabled", "checked", "selected", "wait",
]);

function rejectUnsupportedBrowserLocatorAction(toolName: string, input: Record<string, unknown>): void {
  const locatorActionUnsupported = toolName === "rudder_browser_locator"
    && !READ_ONLY_BROWSER_LOCATOR_ACTIONS.has(String(input.action));
  const downloadModeUnsupported = toolName === "rudder_browser_download" && input.mode !== "media";
  if (!locatorActionUnsupported && !downloadModeUnsupported) return;
  const err = new Error(locatorActionUnsupported
    ? "rudder_browser_locator is read-only; use rudder_browser_click, rudder_browser_type, or rudder_browser_cua to interact."
    : "rudder_browser_download supports read-only media downloads only; use an explicit interaction tool before reading download evidence.");
  (err as Error & { code?: string }).code = "rudder_mcp_invalid_arguments";
  throw err;
}

function normalizeRuntimeIdentityKey(key: string): string {
  return key.replace(/[^a-z0-9]/giu, "").toLowerCase();
}

function assertRuntimeMcpContext(
  capability: { requiresOrgId: boolean; requiresAgentId: boolean; requiresRunId: boolean },
  env: McpServerEnv,
): void {
  const missing: string[] = [];
  if (!optionalString(env.RUDDER_API_URL)) missing.push("RUDDER_API_URL");
  if (!optionalString(env.RUDDER_API_KEY)) missing.push("RUDDER_API_KEY");
  if (capability.requiresOrgId && !optionalString(env.RUDDER_ORG_ID)) missing.push("RUDDER_ORG_ID");
  if (capability.requiresAgentId && !optionalString(env.RUDDER_AGENT_ID)) missing.push("RUDDER_AGENT_ID");
  if (capability.requiresRunId && !optionalString(env.RUDDER_RUN_ID)) missing.push("RUDDER_RUN_ID");
  if (missing.length === 0) return;
  const err = new Error(`Rudder MCP runtime context is incomplete. Missing ${missing.join(", ")}.`);
  (err as Error & { code?: string }).code = "rudder_mcp_missing_runtime_context";
  throw err;
}

function browserCapabilityEnabled(env: McpServerEnv): boolean {
  return optionalString(env.RUDDER_BROWSER_ENABLED)?.toLowerCase() === "true";
}

function computerCapabilityEnabled(env: McpServerEnv): boolean {
  return env.RUDDER_COMPUTER_ENABLED === "true";
}

function assertBrowserCapabilityEnabled(capabilityId: string, env: McpServerEnv): void {
  if (!capabilityId.startsWith("browser.") || browserCapabilityEnabled(env)) return;
  const error = new Error("Rudder Browser is disabled or unavailable for this run.");
  (error as Error & { code?: string }).code = "browser_disabled";
  throw error;
}

function structuredContentFromJsonText(text: string): { structuredContent?: Record<string, unknown> } {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) return { structuredContent: parsed };
    return { structuredContent: { result: parsed } };
  } catch {
    return {};
  }
}

function renderCsv(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => optionalString(entry)).filter(Boolean).join(",");
}

function runRudderCli(args: string[], env: McpServerEnv): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const invocation = resolveRudderCliInvocation(args, env);
  const cwd = resolveRudderMcpCliCwd(env);
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
    child.on("error", (err) => resolve({ exitCode: 1, stdout, stderr: err.message }));
  });
}

export function resolveRudderMcpCliCwd(env: McpServerEnv): string {
  const candidates = [
    env.RUDDER_PROJECT_LIBRARY_ROOT,
    env.AGENT_HOME,
    env.RUDDER_ORG_WORKSPACE_ROOT,
    env.RUDDER_RUNTIME_TMPDIR,
    os.tmpdir(),
    os.homedir(),
    path.parse(process.execPath).root,
  ];
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    try {
      if (statSync(candidate).isDirectory()) return path.resolve(candidate);
    } catch {
      // Continue to the next stable runtime-owned directory.
    }
  }
  throw Object.assign(new Error("Rudder MCP could not find a stable working directory for the CLI process."), {
    code: "rudder_mcp_stable_cwd_unavailable",
  });
}

export function resolveRudderCliInvocation(
  args: string[],
  env: McpServerEnv,
): { command: string; args: string[] } {
  if (env.RUDDER_MCP_RUDDER_BIN) {
    return { command: env.RUDDER_MCP_RUDDER_BIN, args };
  }

  const modulePath = fileURLToPath(new URL("./index.js", import.meta.url));
  if (existsSync(modulePath)) {
    return { command: process.execPath, args: [modulePath, ...args] };
  }

  if (hasRunnableRudderOnPath(env)) {
    return { command: "rudder", args };
  }

  return {
    command: process.execPath,
    args: [modulePath, ...args],
  };
}

function hasRunnableRudderOnPath(env: McpServerEnv): boolean {
  const probe = spawnSync("rudder", ["--version"], {
    cwd: resolveRudderMcpCliCwd(env),
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return !probe.error;
}

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorDetails(err: unknown): unknown {
  if (!(err instanceof Error)) return undefined;
  if (err instanceof ApiRequestError) {
    const details = isRecord(err.details)
      ? err.details
      : err.details === undefined
        ? {}
        : { upstreamDetails: err.details };
    return {
      code: err.code ?? "api_request_error",
      status: err.status,
      ...details,
    };
  }
  const code = (err as Error & { code?: unknown }).code;
  return code ? { code } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
