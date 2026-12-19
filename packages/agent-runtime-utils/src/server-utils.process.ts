import type { RudderNativeDiagnostic } from "@rudderhq/shared";
import { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import type {
  AgentRuntimeExecutionContext,
  AgentRuntimeModel,
  AgentRuntimeSessionCodec,
  AgentRuntimeSkillEntry,
  AgentRuntimeState,
} from "./types.js";
export { runNativeChildProcessOrFallback } from "./native-process-runner.js";

export interface RunProcessResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  pid: number | null;
  startedAt: string | null;
  diagnostic?: RudderNativeDiagnostic;
}

export interface RunningProcess {
  child: ChildProcess;
  graceSec: number;
}

export interface SpawnTarget {
  command: string;
  args: string[];
}

export type ChildProcessWithEvents = ChildProcess & {
  on(event: "error", listener: (err: Error) => void): ChildProcess;
  on(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): ChildProcess;
};

export const runningProcesses = new Map<string, RunningProcess>();

export function isChildProcessAlive(child: ChildProcessWithEvents): boolean {
  const pid = child.pid;
  if (typeof pid !== "number" || pid <= 0) return false;
  if (child.exitCode !== null || child.signalCode !== null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : null;
    return code === "EPERM";
  }
}
export const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
export const MAX_EXCERPT_BYTES = 32 * 1024;
export const SENSITIVE_ENV_KEY = /(key|token|secret|password|passwd|authorization|cookie)/i;
export const RUDDER_SKILL_ROOT_RELATIVE_CANDIDATES = [
  "../../server/resources/bundled-skills",
  "../../skills",
  "../../../../../server/resources/bundled-skills",
];
export const DEFAULT_LOCAL_CLI_CREDENTIAL_HOME_ENTRIES = [
  ".aws",
  ".azure",
  ".config/gh",
  ".config/gcloud",
  ".config/op",
  ".config/vercel",
  ".config/configstore",
  ".docker",
  ".fly",
  ".git-credentials",
  ".gnupg",
  ".kube",
  ".netrc",
  ".npmrc",
  ".ssh",
  ".vercel",
  "Library/Application Support/gh",
  "Library/Application Support/com.heroku.cli",
] as const;
export type LocalCliCredentialShimCommand = {
  command: string;
  authCheckArgs?: readonly string[];
  credentialEntries?: readonly string[];
};

export const DEFAULT_LOCAL_CLI_OPERATOR_HOME_SHIM_COMMANDS = [
  {
    command: "gh",
    authCheckArgs: ["auth", "status"],
    credentialEntries: [".config/gh", "Library/Application Support/gh"],
  },
  {
    command: "vercel",
    authCheckArgs: ["whoami"],
    credentialEntries: [".config/vercel", ".vercel", ".config/configstore"],
  },
] as const satisfies readonly LocalCliCredentialShimCommand[];

export interface RudderSkillEntry {
  key: string;
  runtimeName: string;
  source: string;
  name: string | null;
  description: string | null;
}

export interface InstalledSkillTarget {
  targetPath: string | null;
  kind: "symlink" | "directory" | "file";
}

export interface PersistentSkillSnapshotOptions {
  agentRuntimeType: string;
  availableEntries: RudderSkillEntry[];
  desiredSkills: string[];
  installed: Map<string, InstalledSkillTarget>;
  skillsHome: string;
  locationLabel?: string | null;
  installedDetail?: string | null;
  missingDetail: string;
  externalConflictDetail: string;
  externalDetail: string;
  warnings?: string[];
}

export function normalizePathSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

export function isMaintainerOnlySkillTarget(candidate: string): boolean {
  const normalized = normalizePathSlashes(candidate);
  return (
    normalized.includes("/server/resources/bundled-skills/")
    || normalized.includes("/.agents/skills/")
  );
}

export function skillLocationLabel(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildManagedSkillOrigin(): Pick<
  AgentRuntimeSkillEntry,
  "origin" | "originLabel" | "readOnly"
> {
  return {
    origin: "organization_managed",
    readOnly: false,
  };
}

export function compactSkillText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const compacted = value
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return compacted.length > 0 ? compacted : null;
}

export function parseSkillFrontmatterMetadata(markdown: string): {
  name: string | null;
  description: string | null;
} {
  const match = markdown.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return { name: null, description: null };
  }

  const yaml = match[1];
  const nameMatch = yaml.match(/^name:\s*["']?(.*?)["']?\s*$/m);
  const descriptionMatch = yaml.match(
    /^description:\s*(?:>\s*\n((?:\s{2,}[^\n]*\n?)+)|[|]\s*\n((?:\s{2,}[^\n]*\n?)+)|["']?(.*?)["']?\s*$)/m,
  );

  return {
    name: compactSkillText(nameMatch?.[1] ?? null),
    description: compactSkillText(descriptionMatch?.[1] ?? descriptionMatch?.[2] ?? descriptionMatch?.[3] ?? null),
  };
}

export async function readSkillMetadataFromDirectory(skillDir: string): Promise<{
  name: string | null;
  description: string | null;
}> {
  const skillFile = path.join(skillDir, "SKILL.md");
  try {
    const markdown = await fs.readFile(skillFile, "utf8");
    return parseSkillFrontmatterMetadata(markdown);
  } catch {
    return { name: null, description: null };
  }
}

export async function readSkillMetadataFromPath(candidatePath: string | null | undefined): Promise<{
  name: string | null;
  description: string | null;
}> {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) {
    return { name: null, description: null };
  }
  const resolvedPath = path.resolve(candidatePath);
  const skillDir = path.basename(resolvedPath).toLowerCase() === "skill.md"
    ? path.dirname(resolvedPath)
    : resolvedPath;
  return readSkillMetadataFromDirectory(skillDir);
}

export function resolveInstalledEntryTarget(
  skillsHome: string,
  entryName: string,
  dirent: Dirent,
  linkedPath: string | null,
): InstalledSkillTarget {
  const fullPath = path.join(skillsHome, entryName);
  if (dirent.isSymbolicLink()) {
    return {
      targetPath: linkedPath ? path.resolve(path.dirname(fullPath), linkedPath) : null,
      kind: "symlink",
    };
  }
  if (dirent.isDirectory()) {
    return { targetPath: fullPath, kind: "directory" };
  }
  return { targetPath: fullPath, kind: "file" };
}

export function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

export function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

export function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const UUID_VALUE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHORT_REFERENCE_PATTERN = /^[a-z]{3}_[0-9a-f]{8,32}$/i;
const SHORT_REFERENCE_PREFIXES = {
  agent: "agt",
  chat: "cht",
  issue_comment: "cmt",
  run: "run",
  message: "msg",
  project: "prj",
  goal: "gol",
  user: "usr",
  issue: "iss",
} as const;
type PromptReferenceKind = keyof typeof SHORT_REFERENCE_PREFIXES;

function promptReferenceKind(dottedPath: string): PromptReferenceKind | null {
  const normalized = dottedPath.toLowerCase();
  const segments = normalized.split(".");
  const leaf = segments.at(-1) ?? "";
  const parent = segments.at(-2) ?? "";
  const base = leaf === "id" ? parent : leaf.endsWith("id") ? leaf.slice(0, -2) : "";

  for (const [suffix, kind] of [
    ["agentid", "agent"],
    ["userid", "user"],
    ["runid", "run"],
    ["messageid", "message"],
    ["projectid", "project"],
    ["goalid", "goal"],
    ["commentid", "issue_comment"],
    ["issueid", "issue"],
    ["chatid", "chat"],
    ["conversationid", "chat"],
    ["parentid", "issue"],
  ] as const) {
    if (leaf.endsWith(suffix)) return kind;
  }

  if (base === "agent") return "agent";
  if (base === "chat" || base === "conversation") return "chat";
  if (base === "comment") return "issue_comment";
  if (base === "run") return "run";
  if (base === "message") return "message";
  if (base === "project") return "project";
  if (base === "goal") return "goal";
  if (base === "user") return "user";
  if (base === "issue" || base === "parent") return "issue";
  return null;
}

function renderPromptReference(value: string, dottedPath: string): string {
  const kind = promptReferenceKind(dottedPath);
  if (!kind || SHORT_REFERENCE_PATTERN.test(value) || !UUID_VALUE_PATTERN.test(value)) return value;
  const compactId = value.replaceAll("-", "").slice(0, 8).toLowerCase();
  return `${SHORT_REFERENCE_PREFIXES[kind]}_${compactId}`;
}

export function parseJson(value: string): Record<string, unknown> | null {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function appendWithCap(prev: string, chunk: string, cap = MAX_CAPTURE_BYTES) {
  const combined = prev + chunk;
  return combined.length > cap ? combined.slice(combined.length - cap) : combined;
}

export function resolvePathValue(obj: Record<string, unknown>, dottedPath: string) {
  const parts = dottedPath.split(".");
  let cursor: unknown = obj;

  for (const part of parts) {
    if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
      return "";
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }

  if (cursor === null || cursor === undefined) {
    if (dottedPath === "issue.assigneeLabel" || dottedPath === "issue.reviewerLabel") return "none";
    if (dottedPath === "issue.createdAt" || dottedPath === "issue.updatedAt") return "unknown";
    return "";
  }
  if (typeof cursor === "string") {
    if (cursor.trim().length === 0) {
      if (dottedPath === "issue.assigneeLabel" || dottedPath === "issue.reviewerLabel") return "none";
      if (dottedPath === "issue.createdAt" || dottedPath === "issue.updatedAt") return "unknown";
    }
    return renderPromptReference(cursor, dottedPath);
  }
  if (typeof cursor === "number" || typeof cursor === "boolean") return String(cursor);

  try {
    return JSON.stringify(cursor);
  } catch {
    return "";
  }
}

export function renderTemplate(template: string, data: Record<string, unknown>) {
  return template.replace(/{{\s*([a-zA-Z0-9_.-]+)\s*}}/g, (_, path) => resolvePathValue(data, path));
}

export function runtimeTimeout(proc: Pick<RunProcessResult, "exitCode" | "signal">, timeoutSec: number) {
  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: true,
    errorMessage: `Timed out after ${timeoutSec}s`,
  };
}

export function configuredRuntimeArgs(config: Record<string, unknown>): string[] {
  const extraArgs = asStringArray(config.extraArgs);
  return extraArgs.length > 0 ? extraArgs : asStringArray(config.args);
}

export function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

export function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function hasNonEmptyEnvValue(env: Record<string, string>, key: string): boolean {
  return isNonEmpty(env[key]);
}

export function runtimeImagePaths(media: AgentRuntimeExecutionContext["media"]): string[] {
  return (media ?? [])
    .filter((item) => item.source === "chat_attachment" && item.contentType.toLowerCase().startsWith("image/"))
    .map((item) => item.localPath)
    .filter((value) => value.trim().length > 0);
}

type LocalSessionProvider = "Claude" | "Codex" | "Cursor" | "OpenCode" | "Pi";

function opaqueSessionId(value: unknown): string | null {
  return isNonEmpty(value) ? value : null;
}

export function createLocalSessionCodec(provider: LocalSessionProvider): AgentRuntimeSessionCodec {
  const trimmed = (value: unknown) => asString(value, "").trim() || null;

  function getDisplayId(params: Record<string, unknown> | null) {
    if (!params) return null;
    if (provider === "Cursor") {
      return opaqueSessionId(params.sessionId) ?? opaqueSessionId(params.session_id) ?? opaqueSessionId(params.sessionID);
    }
    const id = trimmed(params.sessionId) ?? trimmed(params.session_id);
    if (id) return id;
    if (provider === "OpenCode") return trimmed(params.sessionID);
    if (provider === "Pi") return trimmed(params.session);
    return null;
  }

  function serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    const sessionId = getDisplayId(params);
    if (!sessionId) return null;
    const cwd = trimmed(params.cwd) ?? trimmed(params.workdir) ?? trimmed(params.folder);
    const session = { sessionId, ...(cwd ? { cwd } : {}) };
    if (provider === "Pi") return session;
    const workspaceId = trimmed(params.workspaceId) ?? trimmed(params.workspace_id);
    const repoUrl = trimmed(params.repoUrl) ?? trimmed(params.repo_url);
    const repoRef = trimmed(params.repoRef) ?? trimmed(params.repo_ref);
    return {
      ...session,
      ...(workspaceId ? { workspaceId } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      ...(repoRef ? { repoRef } : {}),
    };
  }

  return {
    deserialize(raw) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
      return serialize(parseObject(raw));
    },
    serialize,
    getDisplayId,
  };
}

export function readLocalSession(provider: LocalSessionProvider, runtime: AgentRuntimeState, cwd: string) {
  const params = parseObject(runtime.sessionParams);
  const runtimeSessionId = provider === "Cursor"
    ? opaqueSessionId(params.sessionId) ?? opaqueSessionId(runtime.sessionId)
    : asString(params.sessionId, runtime.sessionId ?? "");
  const savedCwd = asString(params.cwd, "");
  if (runtimeSessionId && savedCwd && path.resolve(savedCwd) !== path.resolve(cwd)) {
    return {
      runtimeSessionId,
      sessionId: null,
      warning: `[rudder] ${provider} session "${runtimeSessionId}" was saved for cwd "${savedCwd}" and will not be resumed in "${cwd}".\n`,
    };
  }
  return { runtimeSessionId, sessionId: runtimeSessionId || null, warning: null };
}

export function localSessionParams(
  sessionId: string | null | undefined,
  workspace: {
    cwd: string;
    workspaceId: string | null;
    workspaceRepoUrl: string | null;
    workspaceRepoRef: string | null;
  },
) {
  if (!sessionId) return null;
  const { cwd, workspaceId, workspaceRepoUrl, workspaceRepoRef } = workspace;
  return {
    sessionId,
    cwd,
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
    ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
  };
}

export function runtimeEnvStrings(input: unknown, protectedKeys?: ReadonlySet<string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parseObject(input))) {
    if (typeof value === "string" && !protectedKeys?.has(key)) env[key] = value;
  }
  return env;
}

export function normalizeRuntimeModels(models: AgentRuntimeModel[]): AgentRuntimeModel[] {
  const seen = new Set<string>();
  const deduped: AgentRuntimeModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const reasoning = model.capabilities?.reasoning;
    const variants = Array.isArray(model.variants)
      ? [...new Set(model.variants.filter(isNonEmpty))]
      : undefined;
    deduped.push({
      id,
      label: model.label.trim() || id,
      ...(variants !== undefined ? { variants } : {}),
      ...(typeof reasoning === "boolean" ? { capabilities: { reasoning } } : {}),
    });
  }
  return deduped.sort((a, b) =>
    a.id.localeCompare(b.id, "en", { numeric: true, sensitivity: "base" }),
  );
}

export type ModelDiscoveryInput = { command?: unknown; cwd?: unknown; env?: unknown };

export function createModelDiscoveryCache(
  provider: "OpenCode" | "Pi",
  resolveCommand: (input: unknown) => string,
  discover: (input: ModelDiscoveryInput) => Promise<AgentRuntimeModel[]>,
) {
  const cache = new Map<string, { expiresAt: number; models: AgentRuntimeModel[] }>();
  const volatileKeys = new Set(["PWD", "OLDPWD", "SHLVL", "_", "TERM_SESSION_ID"]);
  // OpenCode resolves the OS user's home. Pi uses the supplied HOME.
  if (provider === "OpenCode") volatileKeys.add("HOME");
  const volatilePrefixes = ["RUDDER_", "npm_", "NPM_"];

  async function discoverCached(input: ModelDiscoveryInput = {}): Promise<AgentRuntimeModel[]> {
    const command = resolveCommand(input.command);
    const cwd = asString(input.cwd, process.cwd());
    const env = runtimeEnvStrings(input.env);
    const envKey = Object.entries(env)
      .filter(([key]) => !volatileKeys.has(key) && !volatilePrefixes.some((prefix) => key.startsWith(prefix)))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${createHash("sha256").update(value).digest("hex")}`)
      .join("\n");
    const key = `${command}\n${cwd}\n${envKey}`;
    const now = Date.now();
    for (const [entry, value] of cache) {
      if (value.expiresAt <= now) cache.delete(entry);
    }
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now) return cached.models;

    const models = await discover({ command, cwd, env });
    cache.set(key, { expiresAt: now + 60_000, models });
    return models;
  }

  function validate(input: { model?: unknown }): string {
    const model = asString(input.model, "").trim();
    const [name, modelId] = model.split("/", 2).map((part) => part.trim());
    if (!name || !modelId) {
      throw new Error(`${provider} requires \`agentRuntimeConfig.model\` in provider/model format.`);
    }
    return model;
  }

  async function available(input: ModelDiscoveryInput & { model?: unknown }): Promise<AgentRuntimeModel[]> {
    validate(input);
    // Discovery is diagnostic. The CLI decides whether a custom provider works.
    try {
      return await discoverCached({ command: input.command, cwd: input.cwd, env: input.env });
    } catch {
      return [];
    }
  }

  async function list(): Promise<AgentRuntimeModel[]> {
    return discoverCached().catch(() => []);
  }

  return { discoverCached, validate, available, list, reset: () => cache.clear() };
}
