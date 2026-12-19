import { promises as fs, constants as fsConstants } from "node:fs";
import path from "node:path";
import { asString, parseObject, renderTemplate, SENSITIVE_ENV_KEY, SpawnTarget } from "./server-utils.process.js";
import { isCommentTriggeredIssueWakeReason, joinPromptSections, RUDDER_AGENT_HEARTBEAT_INSTRUCTION, RUDDER_AGENT_OPERATING_CONTRACT, RUDDER_PROMPT_SECTION_TAGS, wrapPromptSection } from "./server-utils.prompts.js";
import type { AgentRuntimeExecutionContext } from "./types.js";

export interface LoadedAgentInstructionsPrefix {
  prefix: string;
  commandNotes: string[];
  instructionsFilePath: string;
  instructionsDir: string;
  soulFilePath: string | null;
  toolsFilePath: string | null;
  memoryFilePath: string | null;
  heartbeatFilePath: string | null;
  readFailed: boolean;
  metrics: {
    instructionsChars: number;
    operatingContractChars: number;
    runtimeHeartbeatChars: number;
    instructionEntryChars: number;
    soulChars: number;
    toolsChars: number;
    memoryChars: number;
    heartbeatFileChars: number;
    heartbeatChars: number;
  };
}

export interface AgentInstructionRuntimeContext {
  instructionContextSections: string[];
  promptContext: Record<string, unknown>;
}

export function shouldIncludeRuntimeHeartbeatInstructions(context: Record<string, unknown>): boolean {
  if (context.rudderScene !== "heartbeat") return false;

  return !isCommentTriggeredIssueWakeReason(context.wakeReason);
}

type RuntimeInstructions = LoadedAgentInstructionsPrefix & Pick<AgentInstructionRuntimeContext, "promptContext">;

export async function loadRuntimeInstructions(
  { context, onLog }: AgentRuntimeExecutionContext,
  instructionsFilePath: string,
  options: { warningStream?: "stdout" | "stderr"; includeHeartbeatInstructions?: boolean } = {},
): Promise<RuntimeInstructions> {
  const { promptContext, instructionContextSections } = prepareAgentInstructionRuntimeContext(context);
  const instructions = await loadAgentInstructionsPrefix({
    instructionsFilePath,
    includeHeartbeatInstructions: options.includeHeartbeatInstructions ?? shouldIncludeRuntimeHeartbeatInstructions(context),
    instructionContextSections,
    onLog,
    warningStream: options.warningStream,
  });
  return { ...instructions, promptContext };
}

export function promptInstructionNotes(
  instructions: LoadedAgentInstructionsPrefix,
  destination: "stdin prompt" | "prompt",
) {
  if (!instructions.instructionsFilePath) return [`Prepended Rudder operating contract to ${destination}.`];
  if (!instructions.prefix) return [];
  return [`Prepended instructions + path directive to ${destination} (relative references from ${instructions.instructionsDir}).`];
}

export function agentInstructionFrame(...parts: string[]) {
  return wrapPromptSection(RUDDER_PROMPT_SECTION_TAGS.agentInstruction, joinPromptSections(parts));
}

/**
 * Keep the wake-triggered task last. Assignment and mention templates carry
 * issue and comment context so the first turn can act without a discovery call.
 * Claude and Pi send the instruction frame through a separate system channel.
 */
export function renderLocalPrompt(
  { config, agent, context, runId }: AgentRuntimeExecutionContext,
  instructions: RuntimeInstructions,
  input: {
    sessionId: string | null;
    promptTemplate: string;
    inlineInstructions?: string;
    skillBoundaryPrompt?: string;
    systemPromptTemplate?: string;
    runtimeNote?: string;
  },
) {
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const templateData = {
    agentId: agent.id,
    orgId: agent.orgId,
    runId,
    organization: { id: agent.orgId },
    agent,
    run: {
      id: runId,
      source: context.wakeSource ?? "on_demand",
      wakeReason: context.wakeReason ?? null,
    },
    context: instructions.promptContext,
    // Issue and comment context for enriched prompts
    issue: context.issue ?? null,
    comment: context.comment ?? null,
    wakeReason: context.wakeReason ?? null,
    wakeSource: context.wakeSource ?? null,
  };
  const { sessionId, promptTemplate, inlineInstructions, skillBoundaryPrompt, systemPromptTemplate, runtimeNote } = input;
  const systemPrompt = systemPromptTemplate === undefined
    ? ""
    : agentInstructionFrame(renderTemplate(systemPromptTemplate, templateData), skillBoundaryPrompt ?? "");
  const renderedPrompt = renderTemplate(promptTemplate, templateData);
  const renderedBootstrapPrompt =
    !sessionId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const sessionHandoffNote = asString(context.rudderSessionHandoffMarkdown, "").trim();
  const prompt = joinPromptSections([
    inlineInstructions,
    renderedBootstrapPrompt,
    sessionHandoffNote,
    runtimeNote,
    renderedPrompt,
  ]);
  const promptMetrics = {
    ...(systemPromptTemplate === undefined ? {} : { systemPromptChars: systemPrompt.length }),
    promptChars: prompt.length,
    ...instructions.metrics,
    ...(skillBoundaryPrompt === undefined ? {} : { skillBoundaryPromptChars: skillBoundaryPrompt.length }),
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    sessionHandoffChars: sessionHandoffNote.length,
    ...(runtimeNote === undefined ? {} : { runtimeNoteChars: runtimeNote.length }),
    heartbeatPromptChars: renderedPrompt.length,
  };
  return { prompt, promptMetrics, systemPrompt };
}

export function toPromptPath(pathValue: string): string {
  return pathValue.split(path.sep).join("/");
}

export function isInsidePath(parentPath: string, childPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

export function displayInstructionPath(filePath: string, instructionsFilePath: string): string {
  const resolvedFilePath = path.resolve(filePath);
  const resolvedInstructionsPath = path.resolve(instructionsFilePath);
  const instructionsDir = path.dirname(resolvedInstructionsPath);
  if (path.basename(instructionsDir) === "instructions") {
    const agentHome = path.dirname(instructionsDir);
    if (isInsidePath(agentHome, resolvedFilePath)) {
      const relativePath = path.relative(agentHome, resolvedFilePath);
      return relativePath ? `$AGENT_HOME/${toPromptPath(relativePath)}` : "$AGENT_HOME";
    }
  }
  return filePath;
}

export function displayInstructionDir(filePath: string, instructionsFilePath: string): string {
  const displayPath = displayInstructionPath(filePath, instructionsFilePath);
  const lastSlash = displayPath.lastIndexOf("/");
  return lastSlash >= 0 ? `${displayPath.slice(0, lastSlash)}/` : "";
}

export function prepareAgentInstructionRuntimeContext(context: Record<string, unknown>): AgentInstructionRuntimeContext {
  const workspace = typeof context.rudderWorkspace === "object" && context.rudderWorkspace !== null && !Array.isArray(context.rudderWorkspace)
    ? context.rudderWorkspace as Record<string, unknown>
    : null;
  const workspaceResourcesPrompt =
    typeof workspace?.resourcesPrompt === "string" ? workspace.resourcesPrompt.trim() : "";
  const workspaceOrgResourcesPrompt =
    typeof workspace?.orgResourcesPrompt === "string" ? workspace.orgResourcesPrompt.trim() : "";
  const topLevelResourcesPrompt =
    typeof context.rudderResourcesPrompt === "string" ? context.rudderResourcesPrompt.trim() : "";
  const resourcesPrompt = workspaceResourcesPrompt || workspaceOrgResourcesPrompt || topLevelResourcesPrompt;

  if (!resourcesPrompt) {
    return {
      instructionContextSections: [],
      promptContext: context,
    };
  }

  const promptWorkspace = workspace
    ? {
      ...workspace,
      orgResourcesPrompt: workspaceOrgResourcesPrompt === resourcesPrompt ? "" : workspace.orgResourcesPrompt,
      resourcesPrompt: workspaceResourcesPrompt === resourcesPrompt ? "" : workspace.resourcesPrompt,
    }
    : workspace;
  return {
    instructionContextSections: [resourcesPrompt],
    promptContext: {
      ...context,
      ...(promptWorkspace ? { rudderWorkspace: promptWorkspace } : {}),
      rudderResourcesPrompt: topLevelResourcesPrompt === resourcesPrompt ? "" : context.rudderResourcesPrompt,
    },
  };
}

function instructionFileSection(input: {
  contents: string;
  filePath: string;
  instructionsFilePath: string;
}) {
  const contents = input.contents.trimEnd();
  if (!contents) return "";
  const fileName = path.basename(input.filePath);
  if (["AGENTS.md", "SOUL.md", "TOOLS.md", "MEMORY.md"].includes(fileName)) {
    return wrapPromptSection(fileName, contents);
  }
  const displayPath = displayInstructionPath(input.filePath, input.instructionsFilePath)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<agent_instruction_file path="${displayPath}">\n${contents}\n</agent_instruction_file>`;
}

function formatInstructionFileNames(displayFilePaths: string[]): string {
  return displayFilePaths.map((filePath) => {
    const lastSlash = filePath.lastIndexOf("/");
    return lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  }).join(", ");
}

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function instructionFilesFooter(input: {
  displayFilePaths: string[];
  displayFileDir: string;
}) {
  if (input.displayFilePaths.length === 0) return "";

  const fileLabel = input.displayFilePaths.length === 1 ? "file was" : "files were";
  return [
    `The above ${formatInstructionFileNames(input.displayFilePaths)} instruction ${fileLabel} loaded from ${trimTrailingSlash(input.displayFileDir)}.`,
    `Resolve any relative file references from ${input.displayFileDir}.`,
  ].join("\n");
}

export async function loadAgentInstructionsPrefix(input: {
  instructionsFilePath: string;
  includeHeartbeatInstructions?: boolean;
  instructionContextSections?: Array<string | null | undefined>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  warningStream?: "stdout" | "stderr";
}): Promise<LoadedAgentInstructionsPrefix> {
  const instructionsFilePath = input.instructionsFilePath.trim();
  const includeHeartbeatInstructions = input.includeHeartbeatInstructions === true;
  const entryIsHeartbeatInstructions = path.basename(instructionsFilePath).toLowerCase() === "heartbeat.md";
  const instructionsDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  const displayInstructionsFilePath = instructionsFilePath
    ? displayInstructionPath(instructionsFilePath, instructionsFilePath)
    : "";
  const displayInstructionsDir = instructionsFilePath
    ? displayInstructionDir(instructionsFilePath, instructionsFilePath)
    : "";
  const warningStream = input.warningStream ?? "stdout";
  const operatingContractSection = wrapPromptSection(
    RUDDER_PROMPT_SECTION_TAGS.agentOperatingContract,
    joinPromptSections([
      RUDDER_AGENT_OPERATING_CONTRACT,
      "The above Rudder agent operating contract was injected by Rudder at runtime.",
    ]),
  );
  const runtimeHeartbeatSection = includeHeartbeatInstructions
    ? wrapPromptSection(
      RUDDER_PROMPT_SECTION_TAGS.heartbeatInstruction,
      joinPromptSections([
        RUDDER_AGENT_HEARTBEAT_INSTRUCTION,
        "The above Rudder heartbeat instruction was injected by Rudder at runtime.",
      ]),
    )
    : "";
  const instructionContextSections = input.instructionContextSections ?? [];
  const baseCommandNotes = ["Loaded Rudder agent operating contract from runtime code"];
  const empty = {
    prefix: joinPromptSections([
      operatingContractSection,
      ...instructionContextSections,
      runtimeHeartbeatSection,
    ]),
    commandNotes: [
      ...baseCommandNotes,
      ...(runtimeHeartbeatSection ? ["Loaded Rudder heartbeat instructions from runtime code"] : []),
    ],
    instructionsFilePath,
    instructionsDir,
    soulFilePath: null,
    toolsFilePath: null,
    memoryFilePath: null,
    heartbeatFilePath: null,
    readFailed: false,
    metrics: {
      instructionsChars: joinPromptSections([
        operatingContractSection,
        ...instructionContextSections,
        runtimeHeartbeatSection,
      ]).length,
      operatingContractChars: operatingContractSection.length,
      runtimeHeartbeatChars: runtimeHeartbeatSection.length,
      instructionEntryChars: 0,
      soulChars: 0,
      toolsChars: 0,
      memoryChars: 0,
      heartbeatFileChars: 0,
      heartbeatChars: runtimeHeartbeatSection.length,
    },
  } satisfies LoadedAgentInstructionsPrefix;

  if (!instructionsFilePath) return empty;

  const loadedPaths = new Set<string>();
  const commandNotes = [...baseCommandNotes];
  let entrySection = "";
  let entryReadFailed = false;
  if (entryIsHeartbeatInstructions) {
    await input.onLog(
      "stdout",
      `[rudder] Ignored legacy agent heartbeat instructions file: ${displayInstructionsFilePath}\n`,
    );
    commandNotes.push(`Ignored legacy HEARTBEAT.md instructions file: ${displayInstructionsFilePath}`);
  } else {
    try {
      const instructionsContents = await fs.readFile(instructionsFilePath, "utf8");
      loadedPaths.add(path.resolve(instructionsFilePath));
      entrySection = instructionFileSection({
        contents: instructionsContents,
        filePath: instructionsFilePath,
        instructionsFilePath,
      });
      await input.onLog(
        "stdout",
        `[rudder] Loaded agent instructions file: ${displayInstructionsFilePath}\n`,
      );
    } catch (err) {
      entryReadFailed = true;
      const reason = err instanceof Error ? err.message : String(err);
      await input.onLog(
        warningStream,
        `[rudder] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
      commandNotes.push(
        `Configured instructionsFilePath ${displayInstructionsFilePath}, but file could not be read; continuing without injected instructions.`,
      );
    }
  }
  if (entrySection) {
    commandNotes.splice(1, 0, `Loaded agent instructions from ${displayInstructionsFilePath}`);
  }

  async function loadSiblingInstructionFile(siblingInput: {
    fileName: string;
    label: string;
    logLabel: string;
  }): Promise<{ path: string | null; section: string }> {
    const filePath = path.join(path.dirname(instructionsFilePath), siblingInput.fileName);
    const resolvedPath = path.resolve(filePath);
    const displayFilePath = displayInstructionPath(filePath, instructionsFilePath);
    if (loadedPaths.has(resolvedPath)) return { path: filePath, section: "" };
    try {
      const contents = await fs.readFile(filePath, "utf8");
      loadedPaths.add(resolvedPath);
      await input.onLog(
        "stdout",
        `[rudder] Loaded ${siblingInput.logLabel}: ${displayFilePath}\n`,
      );
      return {
        path: filePath,
        section: instructionFileSection({
          contents,
          filePath,
          instructionsFilePath,
        }),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        const reason = err instanceof Error ? err.message : String(err);
        await input.onLog(
          warningStream,
          `[rudder] Warning: could not read ${siblingInput.logLabel} "${filePath}": ${reason}\n`,
        );
      }
      return { path: null, section: "" };
    }
  }

  const soul = await loadSiblingInstructionFile({
    fileName: "SOUL.md",
    label: "agent role and persona instructions",
    logLabel: "agent soul instructions file",
  });
  if (soul.section && soul.path) {
    commandNotes.push(`Loaded agent soul instructions from ${displayInstructionPath(soul.path, instructionsFilePath)}`);
  }

  const tools = await loadSiblingInstructionFile({
    fileName: "TOOLS.md",
    label: "agent tool notes",
    logLabel: "agent tool notes file",
  });
  if (tools.section && tools.path) {
    commandNotes.push(`Loaded agent tool notes from ${displayInstructionPath(tools.path, instructionsFilePath)}`);
  }

  const memory = await loadSiblingInstructionFile({
    fileName: "MEMORY.md",
    label: "agent memory instructions",
    logLabel: "agent memory instructions file",
  });
  if (memory.section && memory.path) {
    commandNotes.push(`Loaded agent memory instructions from ${displayInstructionPath(memory.path, instructionsFilePath)}`);
  }
  if (runtimeHeartbeatSection) {
    commandNotes.push("Loaded Rudder heartbeat instructions from runtime code");
  }

  const memoryFilePath = memory.section ? memory.path : null;
  const memorySection = memory.section;
  const heartbeatFilePath = null;
  const heartbeatFileChars = 0;
  const heartbeatChars = runtimeHeartbeatSection.length + heartbeatFileChars;
  const loadedInstructionFilePaths = [
    ...(entrySection ? [displayInstructionsFilePath] : []),
    ...(soul.section && soul.path ? [displayInstructionPath(soul.path, instructionsFilePath)] : []),
    ...(tools.section && tools.path ? [displayInstructionPath(tools.path, instructionsFilePath)] : []),
    ...(memorySection && memory.path ? [displayInstructionPath(memory.path, instructionsFilePath)] : []),
  ];
  const instructionFooterSection = instructionFilesFooter({
    displayFilePaths: loadedInstructionFilePaths,
    displayFileDir: displayInstructionsDir,
  });

  const prefix = joinPromptSections([
    operatingContractSection,
    entrySection,
    soul.section,
    tools.section,
    memorySection,
    instructionFooterSection,
    ...instructionContextSections,
    runtimeHeartbeatSection,
  ]);
  return {
    prefix,
    commandNotes,
    instructionsFilePath,
    instructionsDir,
    soulFilePath: soul.section ? soul.path : null,
    toolsFilePath: tools.section ? tools.path : null,
    memoryFilePath,
    heartbeatFilePath,
    readFailed: entryReadFailed,
    metrics: {
      instructionsChars: prefix.length,
      operatingContractChars: operatingContractSection.length,
      runtimeHeartbeatChars: runtimeHeartbeatSection.length,
      instructionEntryChars: entrySection.length,
      soulChars: soul.section.length,
      toolsChars: tools.section.length,
      memoryChars: memorySection.length,
      heartbeatFileChars,
      heartbeatChars,
    },
  };
}

export function redactEnvForLogs(env: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    redacted[key] = SENSITIVE_ENV_KEY.test(key) ? "***REDACTED***" : value;
  }
  return redacted;
}

export function buildRudderEnv(agent: { id: string; orgId: string }): Record<string, string> {
  const resolveHostForUrl = (rawHost: string): string => {
    const host = rawHost.trim();
    if (!host || host === "0.0.0.0" || host === "::") return "localhost";
    if (host.includes(":") && !host.startsWith("[") && !host.endsWith("]")) return `[${host}]`;
    return host;
  };
  const vars: Record<string, string> = {
    RUDDER_AGENT_ID: agent.id,
    RUDDER_ORG_ID: agent.orgId,
  };
  const runtimeHost = resolveHostForUrl(
    process.env.RUDDER_LISTEN_HOST ?? process.env.HOST ?? "localhost",
  );
  const runtimePort = process.env.RUDDER_LISTEN_PORT ?? process.env.PORT ?? "3100";
  const apiUrl = process.env.RUDDER_API_URL ?? `http://${runtimeHost}:${runtimePort}`;
  vars.RUDDER_API_URL = apiUrl;
  return vars;
}

function contextObjects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    : [];
}

function applyRudderWakeEnv(env: Record<string, string>, context: Record<string, unknown>) {
  const taskId = asString(context.taskId, "").trim() || asString(context.issueId, "").trim();
  const reason = asString(context.wakeReason, "").trim();
  const commentId = asString(context.wakeCommentId, "").trim() || asString(context.commentId, "").trim();
  const approvalId = asString(context.approvalId, "").trim();
  const approvalStatus = asString(context.approvalStatus, "").trim();
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];

  if (taskId) env.RUDDER_TASK_ID = taskId;
  if (reason) env.RUDDER_WAKE_REASON = reason;
  if (commentId) env.RUDDER_WAKE_COMMENT_ID = commentId;
  if (approvalId) env.RUDDER_APPROVAL_ID = approvalId;
  if (approvalStatus) env.RUDDER_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.RUDDER_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
}

export function prepareLocalRuntimeWorkspace(
  context: Record<string, unknown>,
  config: Record<string, unknown>,
  runtime: "claude" | "codex" | "cursor" | "opencode" | "pi",
) {
  const workspace = parseObject(context.rudderWorkspace);
  const extended = runtime === "claude" || runtime === "codex";
  const workspaceCwd = asString(workspace.cwd, "");
  const source = asString(workspace.source, "");
  const strategy = extended ? asString(workspace.strategy, "") : "";
  const workspaceId = asString(workspace.workspaceId, "");
  const workspaceRepoUrl = asString(workspace.repoUrl, "");
  const workspaceRepoRef = asString(workspace.repoRef, "");
  const branch = extended ? asString(workspace.branchName, "") : "";
  const worktreePath = extended ? asString(workspace.worktreePath, "") : "";
  const agentHome = asString(workspace.agentHome, "");
  const instructionsDir = asString(workspace.instructionsDir, "");
  const memoryDir = asString(workspace.memoryDir, "");
  const skillsDir = asString(workspace.agentSkillsDir, "");
  const orgRoot = asString(workspace.orgWorkspaceRoot, "");
  const orgSkillsDir = asString(workspace.orgSkillsDir, "");
  const libraryRoot = asString(workspace.projectLibraryRoot, "");
  const libraryPath = asString(workspace.projectLibraryRelativePath, "");
  const hints = contextObjects(context.rudderWorkspaces);
  const intents = extended ? contextObjects(context.rudderRuntimeServiceIntents) : [];
  const services = extended ? contextObjects(context.rudderRuntimeServices) : [];
  const primaryUrl = extended ? asString(context.rudderRuntimePrimaryUrl, "") : "";
  const configuredCwd = asString(config.cwd, "");
  const effectiveCwd = source === "agent_home" && configuredCwd ? "" : workspaceCwd;
  const cwd = effectiveCwd || configuredCwd || process.cwd();

  function applyContextEnv(env: Record<string, string>, home = agentHome) {
    applyRudderWakeEnv(env, context);
    // Pi advertises the original workspace even when the command runs in the configured directory.
    const advertisedCwd = runtime === "pi" ? workspaceCwd : effectiveCwd;
    if (advertisedCwd) env.RUDDER_WORKSPACE_CWD = advertisedCwd;
    if (source) env.RUDDER_WORKSPACE_SOURCE = source;
    if (strategy) env.RUDDER_WORKSPACE_STRATEGY = strategy;
    if (workspaceId) env.RUDDER_WORKSPACE_ID = workspaceId;
    if (workspaceRepoUrl) env.RUDDER_WORKSPACE_REPO_URL = workspaceRepoUrl;
    if (workspaceRepoRef) env.RUDDER_WORKSPACE_REPO_REF = workspaceRepoRef;
    if (branch) env.RUDDER_WORKSPACE_BRANCH = branch;
    if (worktreePath) env.RUDDER_WORKSPACE_WORKTREE_PATH = worktreePath;
    if (home) {
      env.AGENT_HOME = home;
      env.RUDDER_AGENT_ROOT = home;
    }
    if (instructionsDir) env.RUDDER_AGENT_INSTRUCTIONS_DIR = instructionsDir;
    if (memoryDir) env.RUDDER_AGENT_MEMORY_DIR = memoryDir;
    if (skillsDir) env.RUDDER_AGENT_SKILLS_DIR = skillsDir;
    if (orgRoot) env.RUDDER_ORG_WORKSPACE_ROOT = orgRoot;
    if (orgSkillsDir) env.RUDDER_ORG_SKILLS_DIR = orgSkillsDir;
    if (libraryRoot) env.RUDDER_PROJECT_LIBRARY_ROOT = libraryRoot;
    if (libraryPath) env.RUDDER_PROJECT_LIBRARY_PATH = libraryPath;
    if (hints.length > 0) env.RUDDER_WORKSPACES_JSON = JSON.stringify(hints);
    if (intents.length > 0) env.RUDDER_RUNTIME_SERVICE_INTENTS_JSON = JSON.stringify(intents);
    if (services.length > 0) env.RUDDER_RUNTIME_SERVICES_JSON = JSON.stringify(services);
    if (primaryUrl) env.RUDDER_RUNTIME_PRIMARY_URL = primaryUrl;
  }

  return { cwd, workspaceId, workspaceRepoUrl, workspaceRepoRef, agentHome, applyContextEnv };
}

export function defaultPathForPlatform() {
  if (process.platform === "win32") {
    return "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem";
  }
  return "/usr/local/bin:/opt/homebrew/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin";
}

export function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  return (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
}

export async function pathExists(candidate: string) {
  try {
    await fs.access(candidate, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function fileExists(candidate: string) {
  try {
    await fs.access(candidate, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCommandPath(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const hasPathSeparator = command.includes("/") || command.includes("\\");
  if (hasPathSeparator) {
    const absolute = path.isAbsolute(command) ? command : path.resolve(cwd, command);
    return (await pathExists(absolute)) ? absolute : null;
  }

  const pathValue = env.PATH ?? env.Path ?? "";
  const delimiter = process.platform === "win32" ? ";" : ":";
  const dirs = pathValue.split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? windowsPathExts(env) : [""];
  const hasExtension = process.platform === "win32" && path.extname(command).length > 0;

  for (const dir of dirs) {
    const candidates =
      process.platform === "win32"
        ? hasExtension
          ? [path.join(dir, command)]
          : exts.map((ext) => path.join(dir, `${command}${ext}`))
        : [path.join(dir, command)];
    for (const candidate of candidates) {
      if (await pathExists(candidate)) return candidate;
    }
  }

  return null;
}

export function quoteForCmd(arg: string) {
  if (!arg.length) return '""';
  const escaped = arg.replace(/"/g, '""');
  return /[\s"&<>|^()]/.test(escaped) ? `"${escaped}"` : escaped;
}

export async function resolveSpawnTarget(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<SpawnTarget> {
  const resolved = await resolveCommandPath(command, cwd, env);
  const executable = resolved ?? command;

  if (process.platform !== "win32") {
    return { command: executable, args };
  }

  if (/\.(cmd|bat)$/i.test(executable)) {
    const shell = env.ComSpec || process.env.ComSpec || "cmd.exe";
    const commandLine = [quoteForCmd(executable), ...args.map(quoteForCmd)].join(" ");
    return {
      command: shell,
      args: ["/d", "/s", "/c", commandLine],
    };
  }

  return { command: executable, args };
}
