import { agents, type Db } from "@rudderhq/db";
import type {
  AgentRole,
  OrganizationLegacyHeartbeatInstructionDeleteResult,
  OrganizationWorkspaceEntryMutationResult,
  OrganizationWorkspaceFileDetail,
  OrganizationWorkspaceFileEntry,
  OrganizationWorkspaceFileList,
  OrganizationWorkspaceRootSource,
} from "@rudderhq/shared";
import {
  buildLibraryEntryMentionHref,
  buildLibraryEntryMentionMarkdown,
  resolveRudderNativeCapability,
} from "@rudderhq/shared";
import { eq } from "drizzle-orm";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStoredOrDerivedAgentWorkspaceKey } from "../agent-workspace-key.js";
import { conflict, notFound, unprocessable } from "../errors.js";
import { ensureOrganizationWorkspaceLayout, resolveOrganizationWorkspaceRoot } from "../home-paths.js";
import { libraryEntryService } from "./library-entries.js";
import { organizationService } from "./orgs.js";
import {
  listWorkspaceDirectoryNative,
  WORKSPACE_LIST_MAX_ENTRIES,
  WORKSPACE_LIST_MAX_PATH_BYTES,
  WorkspaceFilesNativeError,
} from "./workspace-files-native.js";
import { readNativeWorkspaceManifest } from "./workspace-manifest-native.js";

const HIDDEN_WORKSPACE_ENTRY_NAMES = new Set([".DS_Store", ".cache", ".npm", ".nvm"]);
const PROTECTED_LIBRARY_SYSTEM_ROOTS = new Set(["agents", "skills"]);
const PROTECTED_AGENT_INSTRUCTIONS_FILE_NAMES = new Set(["HEARTBEAT.MD", "MEMORY.MD", "SOUL.MD", "TOOLS.MD"]);
const PROTECTED_AGENT_MANAGED_DIRECTORY_NAMES = new Set(["memory", "skills"]);
const WORKSPACE_CONTENT_TYPES = new Map([
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".txt", "text/plain"],
  [".json", "application/json"],
  [".csv", "text/csv"],
  [".html", "text/html"],
  [".htm", "text/html"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
  [".mp4", "video/mp4"],
  [".m4v", "video/x-m4v"],
  [".mov", "video/quicktime"],
  [".webm", "video/webm"],
  [".ogv", "video/ogg"],
  [".avi", "video/x-msvideo"],
  [".mkv", "video/x-matroska"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".oga", "audio/ogg"],
  [".opus", "audio/ogg"],
  [".flac", "audio/flac"],
]);
const DEFAULT_MENTIONABLE_WORKSPACE_FILES_LIMIT = 200;
const MAX_MENTIONABLE_WORKSPACE_FILES_LIMIT = 500;
const LIBRARY_ENTRY_DECORATION_CONCURRENCY = 8;

type WorkspaceRootResolution = {
  source: OrganizationWorkspaceRootSource;
  rootPath: string;
  repoUrl: null;
};

export type OrganizationWorkspaceBrowserHooks = {
  onLibraryEntryDecorationStart?: (entryPath: string) => void | Promise<void>;
};

function toPortableRelativePath(relativePath: string) {
  return relativePath.split(path.sep).join("/");
}

function assertWorkspaceDirectoryPathBounds(directoryPath: string) {
  if (Buffer.byteLength(directoryPath, "utf8") > WORKSPACE_LIST_MAX_PATH_BYTES) {
    throw unprocessable("Requested path exceeds the organization Library path limit");
  }
}

function decodeWorkspaceEntryName(value: string | Buffer) {
  if (typeof value === "string") return value;
  const decoded = value.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(value)) {
    throw unprocessable("Workspace entry names must be valid UTF-8");
  }
  return decoded;
}

function validateWorkspaceDirectoryEntries(
  directoryPath: string,
  entries: OrganizationWorkspaceFileEntry[],
) {
  assertWorkspaceDirectoryPathBounds(directoryPath);
  if (entries.length > WORKSPACE_LIST_MAX_ENTRIES) {
    throw unprocessable("The organization Library directory contains too many entries");
  }

  let pathBytes = Buffer.byteLength(directoryPath, "utf8");
  return entries.filter((entry) => {
    const expectedPath = directoryPath ? `${directoryPath}/${entry.name}` : entry.name;
    if (!entry.name || entry.name === "." || entry.name === ".."
      || entry.name.includes("/") || entry.name.includes("\\") || entry.name.includes("\0")
      || entry.path !== expectedPath || entry.path.includes("\\") || entry.path.includes("\0")
      || entry.path.startsWith("/")
      || entry.path.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
      throw unprocessable("Native workspace directory response contains an invalid entry");
    }
    pathBytes += Buffer.byteLength(entry.path, "utf8");
    if (pathBytes > WORKSPACE_LIST_MAX_PATH_BYTES) {
      throw unprocessable("The organization Library directory paths exceed the path limit");
    }
    return !shouldHideWorkspaceEntry(entry.name);
  });
}

async function listWorkspaceDirectoryNode(
  canonicalTarget: string,
  directoryPath: string,
  signal?: AbortSignal,
): Promise<OrganizationWorkspaceFileEntry[]> {
  signal?.throwIfAborted();
  const rawEntries = await fs.readdir(canonicalTarget, {
    withFileTypes: true,
    encoding: "buffer",
  });
  signal?.throwIfAborted();
  if (rawEntries.length > WORKSPACE_LIST_MAX_ENTRIES) {
    throw unprocessable("The organization Library directory contains too many entries");
  }

  const entries = rawEntries.map((entry) => {
    const name = decodeWorkspaceEntryName(entry.name);
    const entryPath = directoryPath ? `${directoryPath}/${name}` : name;
    return {
      name,
      path: entryPath,
      isDirectory: entry.isDirectory(),
    };
  });
  signal?.throwIfAborted();
  return validateWorkspaceDirectoryEntries(directoryPath, entries);
}

function normalizeRequestedPath(value: string | null | undefined) {
  return typeof value === "string" ? value.trim() : "";
}

function assertPortableWorkspacePath(requestedPath: string) {
  if (requestedPath.includes("\\")
    || requestedPath.startsWith("/")
    || requestedPath.split("/").some((segment) => segment === "." || segment === "..")) {
    throw unprocessable("Requested path must stay inside the organization Library root");
  }
}

function workspaceFileLabel(filePath: string) {
  return filePath.split("/").filter(Boolean).at(-1) ?? filePath;
}

function workspaceFileReferenceFields(filePath: string, libraryEntryId: string | null) {
  if (!libraryEntryId) {
    return {
      mentionHref: null,
      markdownLink: null,
    };
  }
  const label = workspaceFileLabel(filePath);
  return {
    mentionHref: buildLibraryEntryMentionHref(libraryEntryId, label, filePath),
    markdownLink: buildLibraryEntryMentionMarkdown(libraryEntryId, label, filePath),
  };
}

function resolveWithinRoot(rootPath: string, requestedPath: string) {
  const normalizedPath = normalizeRequestedPath(requestedPath);
  assertPortableWorkspacePath(normalizedPath);
  const resolvedRoot = path.resolve(rootPath);
  const resolvedTarget = normalizedPath ? path.resolve(resolvedRoot, normalizedPath) : resolvedRoot;
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw unprocessable("Requested path must stay inside the organization Library root");
  }
  return {
    resolvedRoot,
    resolvedTarget,
    normalizedPath: toPortableRelativePath(relative === "" ? "" : relative),
  };
}

async function resolveCanonicalPathWithinRoot(
  resolvedRoot: string,
  resolvedTarget: string,
  missingMessage: string,
) {
  const rootStat = await fs.lstat(resolvedRoot);
  if (rootStat.isSymbolicLink()) {
    throw unprocessable("The organization Library root cannot be a symbolic link");
  }
  const canonicalRoot = await fs.realpath(resolvedRoot);
  let canonicalTarget: string;
  try {
    canonicalTarget = await fs.realpath(resolvedTarget);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw notFound(missingMessage);
    }
    throw error;
  }
  const canonicalRelative = path.relative(canonicalRoot, canonicalTarget);
  if (canonicalRelative.startsWith("..") || path.isAbsolute(canonicalRelative)) {
    throw unprocessable("Requested path must stay inside the organization Library root");
  }
  return { canonicalRoot, canonicalTarget };
}

type DirectoryIdentity = {
  dev: number | bigint;
  ino: number | bigint;
};

function directoryIdentity(stat: Awaited<ReturnType<typeof fs.stat>>): DirectoryIdentity {
  return { dev: stat.dev, ino: stat.ino };
}

function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity) {
  return left.dev === right.dev && left.ino === right.ino;
}

function assertNoProtectedPathAlias(
  requestedPath: string,
  canonicalRoot: string,
  canonicalTarget: string,
) {
  const canonicalPath = toPortableRelativePath(path.relative(canonicalRoot, canonicalTarget));
  if (isProtectedLibraryResourcePath(canonicalPath) && !isProtectedLibraryResourcePath(requestedPath)) {
    throw unprocessable("Requested path cannot alias a protected organization Library root");
  }
}

function isProtectedAgentWorkspaceContainerPath(normalizedPath: string) {
  if (normalizedPath === "agents") return true;
  const segments = normalizedPath.split("/").filter(Boolean);
  return segments.length === 2 && segments[0] === "agents";
}

function isProtectedAgentInstructionsEntryPath(normalizedPath: string) {
  const segments = normalizedPath.split("/").filter(Boolean);
  if (segments.length === 3) {
    return segments[0] === "agents" && segments[2] === "instructions";
  }
  if (segments.length === 4 && segments[0] === "agents" && segments[2] === "instructions") {
    return PROTECTED_AGENT_INSTRUCTIONS_FILE_NAMES.has(segments[3]?.toUpperCase() ?? "");
  }
  return false;
}

function isLegacyAgentHeartbeatInstructionPath(normalizedPath: string) {
  const segments = normalizedPath.split("/").filter(Boolean);
  return segments.length === 4
    && segments[0] === "agents"
    && segments[2] === "instructions"
    && segments[3] === "HEARTBEAT.md";
}

function isProtectedAgentManagedEntryPath(normalizedPath: string) {
  const segments = normalizedPath.split("/").filter(Boolean);
  return segments.length >= 3
    && segments[0] === "agents"
    && PROTECTED_AGENT_MANAGED_DIRECTORY_NAMES.has(segments[2]?.toLowerCase() ?? "");
}

function isProtectedOrganizationSkillsEntryPath(normalizedPath: string) {
  return normalizedPath.split("/").filter(Boolean)[0]?.toLowerCase() === "skills";
}

function isProtectedLibraryResourcePath(normalizedPath: string) {
  const root = normalizedPath.split("/").filter(Boolean)[0] ?? "";
  return PROTECTED_LIBRARY_SYSTEM_ROOTS.has(root);
}

function assertEntryAction(normalizedPath: string, action: "change" | "copy") {
  const copy = action === "copy";
  if (!normalizedPath) {
    throw unprocessable(copy
      ? "The organization Library root cannot be copied"
      : "The organization Library root cannot be renamed or deleted");
  }
  if (isProtectedAgentWorkspaceContainerPath(normalizedPath)) {
    throw unprocessable(copy
      ? "Agent directory entries cannot be copied from the Library browser"
      : "Agent directory entries can only be copied by path");
  }
  const restriction = copy ? "cannot be copied from the Library browser" : "can only be copied or edited";
  if (isProtectedAgentInstructionsEntryPath(normalizedPath)) {
    throw unprocessable(`Protected agent instruction entries ${restriction}`);
  }
  if (isProtectedAgentManagedEntryPath(normalizedPath)) {
    throw unprocessable(`Protected agent managed directory entries ${restriction}`);
  }
  if (isProtectedOrganizationSkillsEntryPath(normalizedPath)) {
    throw unprocessable(`Organization skill entries ${restriction}`);
  }
}

function assertCanCreateWorkspaceEntry(normalizedPath: string) {
  const parentPath = toPortableRelativePath(path.dirname(normalizedPath));
  if (isProtectedAgentWorkspaceContainerPath(parentPath === "." ? "" : parentPath)) {
    throw unprocessable("Agent workspace root folders can only be copied by path");
  }
}

function normalizeEntryName(name: string) {
  const nextName = name.trim();
  if (!nextName) throw unprocessable("Entry name is required");
  if (nextName === "." || nextName === "..") {
    throw unprocessable("Entry name cannot be a relative path segment");
  }
  if (nextName.includes("/") || nextName.includes("\\") || path.basename(nextName) !== nextName) {
    throw unprocessable("Entry name must not include path separators");
  }
  return nextName;
}

function copyNameForAttempt(baseName: string, attempt: number) {
  const extension = path.extname(baseName);
  const stem = extension ? baseName.slice(0, -extension.length) : baseName;
  const suffix = attempt === 1 ? " copy" : ` copy ${attempt}`;
  return `${stem}${suffix}${extension}`;
}

async function resolveAvailableCopyTarget(
  destinationDirectory: string,
  originalName: string,
): Promise<{ targetPath: string; name: string }> {
  for (let attempt = 1; attempt <= 999; attempt += 1) {
    const name = copyNameForAttempt(originalName, attempt);
    const targetPath = path.resolve(destinationDirectory, name);
    if (!(await statWorkspaceEntry(targetPath))) {
      return { targetPath, name };
    }
  }
  throw conflict("No available copy name was found for this entry");
}

async function statWorkspaceEntry(targetPath: string) {
  return await fs.stat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function pathExistsAsDirectory(targetPath: string) {
  return await fs.stat(targetPath).then((entry) => entry.isDirectory()).catch(() => false);
}

async function pathExistsAsFile(targetPath: string) {
  return await fs.stat(targetPath).then((entry) => entry.isFile()).catch(() => false);
}

function hasBinaryBytes(buffer: Buffer) {
  for (const byte of buffer) {
    if (byte === 0) return true;
  }
  return false;
}

function shouldHideWorkspaceEntry(entryName: string) {
  return HIDDEN_WORKSPACE_ENTRY_NAMES.has(entryName);
}

function getWorkspaceFileContentType(filePath: string, buffer?: Buffer) {
  const mapped = WORKSPACE_CONTENT_TYPES.get(path.extname(filePath).toLowerCase());
  if (mapped || !buffer) return mapped ?? null;
  return hasBinaryBytes(buffer) ? "application/octet-stream" : "text/plain";
}

// Only MIME types from the extension allowlist above may stream inline.
function inlinePreview(contentType: string | null) {
  if (contentType === "application/pdf") return "pdf";
  if (contentType?.startsWith("image/")) return "image";
  if (contentType?.startsWith("video/")) return "video";
  if (contentType?.startsWith("audio/")) return "audio";
  return null;
}

function getWorkspaceFileContentPath(orgId: string, normalizedPath: string) {
  const search = new URLSearchParams({ path: normalizedPath });
  return `/api/orgs/${orgId}/workspace/file/content?${search.toString()}`;
}

type WorkspaceTarget = ReturnType<typeof resolveWithinRoot> & { root: WorkspaceRootResolution };
type EntryTransfer =
  | { kind: "rename"; name: string }
  | { kind: "move"; destination: string }
  | { kind: "copy"; destination?: string | null };

const ROOT_UNAVAILABLE = "The shared Library root is not available on this machine yet.";
const FILE_NOT_FOUND = "File not found inside the organization Library";

async function requireWorkspaceRoot(rootPath: string) {
  if (!(await pathExistsAsDirectory(rootPath))) throw notFound(ROOT_UNAVAILABLE);
}

async function requireFile(target: string) {
  if (!(await pathExistsAsFile(target))) throw notFound(FILE_NOT_FOUND);
}

async function canonicalFile({ resolvedRoot, resolvedTarget, normalizedPath }: WorkspaceTarget) {
  const { canonicalRoot, canonicalTarget } = await resolveCanonicalPathWithinRoot(
    resolvedRoot,
    resolvedTarget,
    FILE_NOT_FOUND,
  );
  assertNoProtectedPathAlias(normalizedPath, canonicalRoot, canonicalTarget);
  return canonicalTarget;
}

function fileIdentity({ root, resolvedRoot, normalizedPath }: WorkspaceTarget, libraryEntryId: string | null) {
  return {
    source: root.source,
    rootPath: resolvedRoot,
    repoUrl: root.repoUrl,
    filePath: normalizedPath,
    libraryEntryId,
    ...workspaceFileReferenceFields(normalizedPath, libraryEntryId),
  };
}

export function organizationWorkspaceBrowserService(
  db: Db,
  hooks: OrganizationWorkspaceBrowserHooks = {},
) {
  const orgs = organizationService(db);
  const libraryEntries = libraryEntryService(db);
  const workspaceFileWriteTails = new Map<string, Promise<void>>();

  async function serializeWorkspaceFileWrite<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
    const previous = workspaceFileWriteTails.get(filePath) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    workspaceFileWriteTails.set(filePath, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (workspaceFileWriteTails.get(filePath) === tail) {
        workspaceFileWriteTails.delete(filePath);
      }
    }
  }

  async function listAgentWorkspaceDirectoryMap(orgId: string) {
    const rows = await db
      .select({
        id: agents.id,
        name: agents.name,
        role: agents.role,
        icon: agents.icon,
        workspaceKey: agents.workspaceKey,
      })
      .from(agents)
      .where(eq(agents.orgId, orgId));

    return new Map(
      rows.map((row) => {
        const workspaceKey = resolveStoredOrDerivedAgentWorkspaceKey(row);
        return [
          workspaceKey,
          {
            id: row.id,
            name: row.name,
            role: row.role as AgentRole,
            icon: row.icon ?? null,
            workspaceKey,
          },
        ];
      }),
    );
  }

  async function isOrphanedAgentWorkspaceDirectory(orgId: string, normalizedPath: string) {
    const segments = normalizedPath.split("/").filter(Boolean);
    if (segments.length !== 2 || segments[0] !== "agents") return false;
    const agentDirectoriesByWorkspaceKey = await listAgentWorkspaceDirectoryMap(orgId);
    return !agentDirectoriesByWorkspaceKey.has(segments[1] ?? "");
  }

  /**
   * Keep immutable workspace directory handles while showing the current Agent
   * identity in `/workspaces`.
   *
   * Reasoning:
   * - Renaming an Agent must not rename its canonical workspace directory.
   * - The browser should still present the latest Agent name instead of the
   *   old `workspaceKey` slug as the primary UI label.
   *
   * Traceability:
   * - doc/plans/2026-04-21-agent-workspace-browser-identity-labels.md
   */
  async function decorateWorkspaceEntries(
    orgId: string,
    directoryPath: string,
    entries: OrganizationWorkspaceFileEntry[],
    signal?: AbortSignal,
  ): Promise<OrganizationWorkspaceFileEntry[]> {
    if (directoryPath !== "agents") return entries;

    signal?.throwIfAborted();
    const agentDirectoriesByWorkspaceKey = await listAgentWorkspaceDirectoryMap(orgId);
    signal?.throwIfAborted();
    return entries.map((entry) => {
      if (!entry.isDirectory) return entry;
      const agentDirectory = agentDirectoriesByWorkspaceKey.get(entry.name);
      if (!agentDirectory) {
        return {
          ...entry,
          entityType: "orphaned_agent_workspace",
          workspaceKey: entry.name,
        };
      }
      return {
        ...entry,
        displayLabel: agentDirectory.name,
        entityType: "agent_workspace",
        agentId: agentDirectory.id,
        agentIcon: agentDirectory.icon,
        agentRole: agentDirectory.role,
        workspaceKey: agentDirectory.workspaceKey,
      };
    });
  }

  async function attachLibraryEntryIds(
    orgId: string,
    entries: OrganizationWorkspaceFileEntry[],
    signal?: AbortSignal,
  ): Promise<OrganizationWorkspaceFileEntry[]> {
    const decoratedEntries = new Array<OrganizationWorkspaceFileEntry>(entries.length);
    let nextIndex = 0;
    const decorateNext = async () => {
      while (true) {
        signal?.throwIfAborted();
        const index = nextIndex++;
        if (index >= entries.length) return;
        const entry = entries[index]!;
        if (entry.isDirectory) {
          decoratedEntries[index] = entry;
          continue;
        }
        await hooks.onLibraryEntryDecorationStart?.(entry.path);
        signal?.throwIfAborted();
        const libraryEntry = await libraryEntries.getOrCreateWorkspaceFileEntry(orgId, entry.path);
        signal?.throwIfAborted();
        decoratedEntries[index] = {
          ...entry,
          libraryEntryId: libraryEntry.id,
        };
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(LIBRARY_ENTRY_DECORATION_CONCURRENCY, entries.length) },
        () => decorateNext(),
      ),
    );
    return decoratedEntries;
  }

  async function resolveWorkspaceRoot(orgId: string): Promise<WorkspaceRootResolution> {
    const organization = await orgs.getById(orgId);
    if (!organization) throw notFound("Organization not found");

    await ensureOrganizationWorkspaceLayout(orgId);

    return {
      source: "org_root",
      rootPath: resolveOrganizationWorkspaceRoot(orgId),
      repoUrl: null,
    };
  }

  async function workspaceTarget(orgId: string, requestedPath: string): Promise<WorkspaceTarget> {
    const root = await resolveWorkspaceRoot(orgId);
    return { root, ...resolveWithinRoot(root.rootPath, requestedPath) };
  }

  async function availableTarget(orgId: string, requestedPath: string) {
    const target = await workspaceTarget(orgId, requestedPath);
    await requireWorkspaceRoot(target.resolvedRoot);
    return target;
  }

  async function newTarget(orgId: string, requestedPath: string, kind: "File" | "Directory") {
    const target = await availableTarget(orgId, requestedPath);
    if (!target.normalizedPath) throw unprocessable(`${kind} path is required`);
    assertCanCreateWorkspaceEntry(target.normalizedPath);
    if (await statWorkspaceEntry(target.resolvedTarget)) {
      throw conflict("A file or folder already exists at that path");
    }
    return target;
  }

  async function writtenFile(orgId: string, target: WorkspaceTarget, content: string): Promise<OrganizationWorkspaceFileDetail> {
    const { normalizedPath, resolvedTarget } = target;
    const libraryEntry = await libraryEntries.getOrCreateWorkspaceFileEntry(orgId, normalizedPath);
    return {
      ...fileIdentity(target, libraryEntry.id),
      rootExists: true,
      content,
      contentType: getWorkspaceFileContentType(normalizedPath || resolvedTarget) ?? "text/plain",
      previewKind: "text",
      contentPath: null,
      message: null,
      truncated: false,
    };
  }

  async function transferEntry(
    orgId: string,
    entryPath: string,
    transfer: EntryTransfer,
  ): Promise<OrganizationWorkspaceEntryMutationResult> {
    const { root, resolvedRoot, resolvedTarget, normalizedPath } = await workspaceTarget(orgId, entryPath);
    const copying = transfer.kind === "copy";
    // Resolve both inputs before testing existence. Copy alone defaults to the current directory.
    let destination;
    if (transfer.kind === "copy") {
      const directory = transfer.destination ?? path.dirname(normalizedPath);
      destination = resolveWithinRoot(root.rootPath, directory === "." ? "" : directory);
    } else if (transfer.kind === "move") {
      destination = resolveWithinRoot(root.rootPath, transfer.destination);
    }
    await requireWorkspaceRoot(resolvedRoot);
    assertEntryAction(normalizedPath, copying ? "copy" : "change");
    const verb = copying ? "copied" : "moved";
    if (destination && isProtectedAgentWorkspaceContainerPath(destination.normalizedPath)) {
      throw unprocessable(`Entries cannot be ${verb} into the protected agent area`);
    }

    const stat = await statWorkspaceEntry(resolvedTarget);
    if (!stat) throw notFound("Entry not found inside the organization Library");
    let nextTarget: string;
    if (transfer.kind === "rename") {
      nextTarget = path.resolve(path.dirname(resolvedTarget), normalizeEntryName(transfer.name));
    } else {
      const directory = destination!.resolvedTarget;
      if (!(await pathExistsAsDirectory(directory))) {
        throw notFound("Destination directory not found inside the organization Library");
      }
      const relative = path.relative(resolvedTarget, directory);
      if (stat.isDirectory() && (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)))) {
        throw unprocessable(`A folder cannot be ${verb} into itself or one of its children`);
      }
      const name = path.basename(resolvedTarget);
      nextTarget = copying
        ? (await resolveAvailableCopyTarget(directory, name)).targetPath
        : path.resolve(directory, name);
    }

    const relative = path.relative(resolvedRoot, nextTarget);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw unprocessable("Entry path must stay inside the organization Library root");
    }
    const nextPath = toPortableRelativePath(relative);
    if (transfer.kind !== "rename") {
      assertCanCreateWorkspaceEntry(nextPath);
    } else if (isProtectedAgentWorkspaceContainerPath(nextPath)) {
      throw unprocessable("Entries cannot be moved into the protected agent area");
    }

    const change = { previousPath: normalizedPath, path: nextPath, isDirectory: stat.isDirectory() };
    if (copying) {
      await fs.cp(resolvedTarget, nextTarget, {
        recursive: change.isDirectory,
        errorOnExist: true,
        force: false,
      });
      const entry = change.isDirectory ? null : await libraryEntries.getOrCreateWorkspaceFileEntry(orgId, nextPath);
      return { ...change, libraryEntryId: entry?.id ?? null };
    }
    if (normalizedPath === nextPath) return change;
    if (await statWorkspaceEntry(nextTarget)) {
      throw conflict(transfer.kind === "rename"
        ? "An entry with that name already exists"
        : "An entry with that name already exists in the destination directory");
    }
    await fs.rename(resolvedTarget, nextTarget);
    const entry = change.isDirectory
      ? (await libraryEntries.moveWorkspaceDirectoryEntries(orgId, normalizedPath, nextPath), null)
      : await libraryEntries.moveWorkspaceFileEntry(orgId, normalizedPath, nextPath);
    return { ...change, libraryEntryId: entry?.id ?? null };
  }

  return {
    async listFiles(
      orgId: string,
      directoryPath = "",
      signal?: AbortSignal,
    ): Promise<OrganizationWorkspaceFileList> {
      signal?.throwIfAborted();
      const root = await resolveWorkspaceRoot(orgId);
      const { resolvedRoot, resolvedTarget, normalizedPath } = resolveWithinRoot(root.rootPath, directoryPath);
      assertWorkspaceDirectoryPathBounds(normalizedPath);
      const rootExists = await pathExistsAsDirectory(resolvedRoot);
      if (!rootExists) {
        return {
          source: root.source,
          rootPath: resolvedRoot,
          repoUrl: root.repoUrl,
          directoryPath: "",
          rootExists: false,
          entries: [],
          message: ROOT_UNAVAILABLE,
        };
      }

      if (!(await pathExistsAsDirectory(resolvedTarget))) {
        throw notFound("Directory not found inside the organization Library");
      }
      const { canonicalRoot, canonicalTarget } = await resolveCanonicalPathWithinRoot(
        resolvedRoot,
        resolvedTarget,
        "Directory not found inside the organization Library",
      );
      assertNoProtectedPathAlias(normalizedPath, canonicalRoot, canonicalTarget);
      signal?.throwIfAborted();
      const canonicalDirectoryPath = toPortableRelativePath(path.relative(canonicalRoot, canonicalTarget));
      const targetIsAlias = path.resolve(canonicalRoot) !== path.resolve(resolvedRoot)
        || canonicalDirectoryPath !== normalizedPath;
      const [initialRootIdentity, initialTargetIdentity] = await Promise.all([
        fs.stat(canonicalRoot).then(directoryIdentity),
        fs.stat(canonicalTarget).then(directoryIdentity),
      ]);

      const policy = resolveRudderNativeCapability({
        capability: "workspace-files",
        env: process.env,
        legacyToggleEnvs: ["RUDDER_NATIVE_WORKSPACE_FILES"],
      });
      if (policy.required && targetIsAlias) {
        throw unprocessable("Requested path cannot alias a directory in required native mode");
      }
      let unsortedEntries: OrganizationWorkspaceFileEntry[] | null = null;
      if (policy.enabled && !targetIsAlias) {
        try {
          unsortedEntries = await listWorkspaceDirectoryNative(canonicalRoot, canonicalDirectoryPath, signal);
        } catch (error) {
          if (error instanceof WorkspaceFilesNativeError && error.pathRejected) {
            if (error.code === "workspace_directory_not_found") {
              throw notFound("Directory not found inside the organization Library");
            }
            throw unprocessable("Requested path must stay inside the organization Library root");
          }
          if (!policy.fallbackAllowed || signal?.aborted) throw error;
        }
      }
      signal?.throwIfAborted();
      if (!unsortedEntries) {
        const nativeManifest = targetIsAlias
          ? null
          : await readNativeWorkspaceManifest(canonicalRoot, signal);
        signal?.throwIfAborted();
        unsortedEntries = nativeManifest
          ? nativeManifest
            .filter((entry) => {
              const entryName = workspaceFileLabel(entry.path);
              const parentPath = entry.path.slice(0, Math.max(0, entry.path.length - entryName.length)).replace(/\/$/, "");
              return parentPath === normalizedPath;
            })
            .map((entry) => ({
              name: workspaceFileLabel(entry.path),
              path: entry.path,
              isDirectory: entry.kind === "directory",
            }))
          : await listWorkspaceDirectoryNode(canonicalTarget, normalizedPath, signal);
      }
      const stableTarget = await resolveCanonicalPathWithinRoot(
        resolvedRoot,
        resolvedTarget,
        "Directory not found inside the organization Library",
      );
      const [stableRootStat, stableTargetStat] = await Promise.all([
        fs.stat(stableTarget.canonicalRoot).catch(() => null),
        fs.stat(stableTarget.canonicalTarget).catch(() => null),
      ]);
      if (!stableRootStat?.isDirectory()
        || !stableTargetStat?.isDirectory()
        || path.resolve(stableTarget.canonicalRoot) !== path.resolve(canonicalRoot)
        || path.resolve(stableTarget.canonicalTarget) !== path.resolve(canonicalTarget)
        || !sameDirectoryIdentity(initialRootIdentity, directoryIdentity(stableRootStat))
        || !sameDirectoryIdentity(initialTargetIdentity, directoryIdentity(stableTargetStat))) {
        throw unprocessable("Requested path changed while reading the organization Library");
      }
      unsortedEntries = validateWorkspaceDirectoryEntries(normalizedPath, unsortedEntries);
      signal?.throwIfAborted();
      const decoratedEntries = await attachLibraryEntryIds(
        orgId,
        await decorateWorkspaceEntries(orgId, normalizedPath, unsortedEntries, signal),
        signal,
      );
      signal?.throwIfAborted();
      const entries: OrganizationWorkspaceFileEntry[] = decoratedEntries.sort((left, right) => {
        if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
        return (left.displayLabel ?? left.name).localeCompare(right.displayLabel ?? right.name);
      });

      return {
        source: root.source,
        rootPath: resolvedRoot,
        repoUrl: root.repoUrl,
        directoryPath: normalizedPath,
        rootExists: true,
        entries,
        message: entries.length === 0 ? "This folder is empty." : null,
      };
    },

    async listMentionableFiles(orgId: string, options?: {
      query?: string | null;
      limit?: number | null;
      signal?: AbortSignal;
    }): Promise<OrganizationWorkspaceFileEntry[]> {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const root = await resolveWorkspaceRoot(orgId);
      signal?.throwIfAborted();
      const { resolvedRoot } = resolveWithinRoot(root.rootPath, "");
      const rootExists = await pathExistsAsDirectory(resolvedRoot);
      if (!rootExists) return [];

      const entries: OrganizationWorkspaceFileEntry[] = [];
      const normalizedQuery = options?.query?.trim().toLowerCase() ?? "";
      const requestedLimit = options?.limit ?? DEFAULT_MENTIONABLE_WORKSPACE_FILES_LIMIT;
      const limit = Math.max(1, Math.min(MAX_MENTIONABLE_WORKSPACE_FILES_LIMIT, requestedLimit));

      const nativeManifest = await readNativeWorkspaceManifest(resolvedRoot, signal);
      if (nativeManifest) {
        for (const entry of nativeManifest.sort((left, right) => left.path.localeCompare(right.path))) {
          signal?.throwIfAborted();
          if (entries.length >= limit) break;
          if (entry.kind === "symlink") continue;
          const segments = entry.path.split("/");
          if (segments.some((segment) => shouldHideWorkspaceEntry(segment))) continue;
          if (isProtectedLibraryResourcePath(entry.path)) continue;
          const name = workspaceFileLabel(entry.path);
          if (normalizedQuery && !`${name} ${entry.path}`.toLowerCase().includes(normalizedQuery)) continue;
          entries.push({ name, path: entry.path, isDirectory: entry.kind === "directory" });
        }
        const decoratedEntries = await attachLibraryEntryIds(orgId, entries, signal);
        return decoratedEntries.sort((left, right) => left.path.localeCompare(right.path));
      }

      async function visit(directoryPath: string) {
        signal?.throwIfAborted();
        if (entries.length >= limit) return;
        if (isProtectedLibraryResourcePath(directoryPath)) return;

        const directoryAbsolutePath = directoryPath
          ? path.join(resolvedRoot, ...directoryPath.split("/"))
          : resolvedRoot;
        const rawEntries = (await fs.readdir(directoryAbsolutePath, { withFileTypes: true }).catch(() => []))
          .sort((left, right) => left.name.localeCompare(right.name));

        for (const entry of rawEntries) {
          signal?.throwIfAborted();
          if (entries.length >= limit) break;
          if (shouldHideWorkspaceEntry(entry.name)) continue;
          if (entry.isSymbolicLink()) continue;
          const entryPath = directoryPath ? `${directoryPath}/${entry.name}` : entry.name;
          if (isProtectedLibraryResourcePath(entryPath)) continue;
          if (entry.isDirectory()) {
            if (!normalizedQuery || `${entry.name} ${entryPath}`.toLowerCase().includes(normalizedQuery)) {
              entries.push({
                name: entry.name,
                path: entryPath,
                isDirectory: true,
              });
              if (entries.length >= limit) break;
            }
            await visit(entryPath);
            continue;
          }
          if (!entry.isFile()) continue;
          if (normalizedQuery) {
            const searchable = `${entry.name} ${entryPath}`.toLowerCase();
            if (!searchable.includes(normalizedQuery)) continue;
          }
          entries.push({
            name: entry.name,
            path: entryPath,
            isDirectory: false,
          });
        }
      }

      await visit("");
      signal?.throwIfAborted();
      const decoratedEntries = await attachLibraryEntryIds(orgId, entries, signal);
      return decoratedEntries.sort((left, right) => left.path.localeCompare(right.path));
    },

    async readFile(orgId: string, filePath: string): Promise<OrganizationWorkspaceFileDetail> {
      const target = await workspaceTarget(orgId, filePath);
      const { resolvedRoot, resolvedTarget, normalizedPath } = target;
      if (!(await pathExistsAsDirectory(resolvedRoot))) {
        return {
          ...fileIdentity(target, null),
          rootExists: false,
          content: null,
          contentType: null,
          previewKind: "binary",
          contentPath: null,
          message: ROOT_UNAVAILABLE,
          truncated: false,
        };
      }

      await requireFile(resolvedTarget);
      const canonicalTarget = await canonicalFile(target);
      const mappedType = getWorkspaceFileContentType(normalizedPath || resolvedTarget);
      const inline = inlinePreview(mappedType);
      const buffer = inline ? null : await fs.readFile(canonicalTarget);
      // Explicit text extensions take precedence over binary-looking bytes.
      const binary = !mappedType && buffer !== null && hasBinaryBytes(buffer);
      const libraryEntry = await libraryEntries.getOrCreateWorkspaceFileEntry(orgId, normalizedPath);
      return {
        ...fileIdentity(target, libraryEntry.id),
        rootExists: true,
        content: inline || binary ? null : buffer?.toString("utf8") ?? "",
        contentType: mappedType ?? (binary ? "application/octet-stream" : "text/plain"),
        previewKind: inline ?? (binary ? "binary" : "text"),
        contentPath: inline ? getWorkspaceFileContentPath(orgId, normalizedPath) : null,
        message: binary ? "Binary files cannot be rendered in Docs." : null,
        truncated: false,
      };
    },

    async readAttachmentFile(orgId: string, filePath: string): Promise<{
      normalizedPath: string;
      originalFilename: string;
      contentType: string;
      buffer: Buffer;
    }> {
      const target = await availableTarget(orgId, filePath);
      const { resolvedTarget, normalizedPath } = target;
      await requireFile(resolvedTarget);
      const canonicalTarget = await canonicalFile(target);
      const buffer = await fs.readFile(canonicalTarget);
      return {
        normalizedPath,
        originalFilename: path.basename(resolvedTarget),
        contentType: getWorkspaceFileContentType(normalizedPath || resolvedTarget, buffer) ?? "application/octet-stream",
        buffer,
      };
    },

    async resolveContentFile(orgId: string, filePath: string): Promise<{
      normalizedPath: string;
      originalFilename: string;
      contentType: string;
      resolvedPath: string;
      byteSize: number;
    }> {
      const target = await availableTarget(orgId, filePath);
      const { resolvedTarget, normalizedPath } = target;
      const canonicalTarget = await canonicalFile(target);
      const entry = await statWorkspaceEntry(canonicalTarget);
      if (!entry?.isFile()) {
        throw notFound(FILE_NOT_FOUND);
      }
      return {
        normalizedPath,
        originalFilename: path.basename(resolvedTarget),
        contentType: getWorkspaceFileContentType(normalizedPath || resolvedTarget) ?? "application/octet-stream",
        resolvedPath: canonicalTarget,
        byteSize: entry.size,
      };
    },

    async writeFile(
      orgId: string,
      filePath: string,
      content: string,
      expectedContent?: string,
    ): Promise<OrganizationWorkspaceFileDetail> {
      const target = await availableTarget(orgId, filePath);
      const { resolvedTarget } = target;
      await requireFile(resolvedTarget);

      await serializeWorkspaceFileWrite(resolvedTarget, async () => {
        if (expectedContent !== undefined) {
          const currentContent = await fs.readFile(resolvedTarget, "utf8");
          if (currentContent !== expectedContent) {
            throw conflict("This file changed since it was opened. Reload it before saving again.");
          }
        }

        await fs.writeFile(resolvedTarget, content, "utf8");
      });
      return writtenFile(orgId, target, content);
    },

    async createFile(
      orgId: string,
      filePath: string,
      content: string,
    ): Promise<OrganizationWorkspaceFileDetail> {
      const target = await newTarget(orgId, filePath, "File");
      const { resolvedTarget } = target;
      await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });
      await fs.writeFile(resolvedTarget, content, { encoding: "utf8", flag: "wx" });
      return writtenFile(orgId, target, content);
    },

    async createDirectory(
      orgId: string,
      directoryPath: string,
    ): Promise<OrganizationWorkspaceEntryMutationResult> {
      const { resolvedTarget, normalizedPath } = await newTarget(orgId, directoryPath, "Directory");
      await fs.mkdir(resolvedTarget, { recursive: false });
      return {
        path: normalizedPath,
        isDirectory: true,
      };
    },

    async renameEntry(
      orgId: string,
      entryPath: string,
      name: string,
    ): Promise<OrganizationWorkspaceEntryMutationResult> {
      return transferEntry(orgId, entryPath, { kind: "rename", name });
    },

    async moveEntry(
      orgId: string,
      entryPath: string,
      destinationDirectoryPath: string,
    ): Promise<OrganizationWorkspaceEntryMutationResult> {
      return transferEntry(orgId, entryPath, { kind: "move", destination: destinationDirectoryPath });
    },

    async copyEntry(
      orgId: string,
      entryPath: string,
      destinationDirectoryPath?: string | null,
    ): Promise<OrganizationWorkspaceEntryMutationResult> {
      return transferEntry(orgId, entryPath, { kind: "copy", destination: destinationDirectoryPath });
    },

    async deleteEntry(orgId: string, entryPath: string): Promise<OrganizationWorkspaceEntryMutationResult> {
      const { resolvedTarget, normalizedPath } = await availableTarget(orgId, entryPath);
      const stat = await statWorkspaceEntry(resolvedTarget);
      if (!stat) {
        throw notFound("Entry not found inside the organization Library");
      }
      const canDeleteOrphanedAgentWorkspace = stat.isDirectory()
        && await isOrphanedAgentWorkspaceDirectory(orgId, normalizedPath);
      if (!canDeleteOrphanedAgentWorkspace) {
        assertEntryAction(normalizedPath, "change");
      }

      await fs.rm(resolvedTarget, { recursive: true, force: false });
      const libraryEntry = stat.isDirectory()
        ? (await libraryEntries.markWorkspaceDirectoryEntriesDeleted(orgId, normalizedPath), null)
        : await libraryEntries.markWorkspaceFileEntryDeleted(orgId, normalizedPath);
      return {
        path: normalizedPath,
        isDirectory: stat.isDirectory(),
        libraryEntryId: libraryEntry?.id ?? null,
      };
    },

    async deleteLegacyHeartbeatInstructions(orgId: string): Promise<OrganizationLegacyHeartbeatInstructionDeleteResult> {
      const root = await resolveWorkspaceRoot(orgId);
      await requireWorkspaceRoot(root.rootPath);

      const agentRows = await db
        .select({
          id: agents.id,
          name: agents.name,
          workspaceKey: agents.workspaceKey,
        })
        .from(agents)
        .where(eq(agents.orgId, orgId));
      const deleted: OrganizationLegacyHeartbeatInstructionDeleteResult["deleted"] = [];

      for (const agent of agentRows) {
        const workspaceKey = resolveStoredOrDerivedAgentWorkspaceKey({
          id: agent.id,
          name: agent.name,
          workspaceKey: agent.workspaceKey,
        });
        const normalizedPath = toPortableRelativePath(path.join("agents", workspaceKey, "instructions", "HEARTBEAT.md"));
        if (!isLegacyAgentHeartbeatInstructionPath(normalizedPath)) continue;
        const heartbeatPath = path.join(root.rootPath, normalizedPath);
        if (!(await pathExistsAsFile(heartbeatPath))) continue;

        await fs.rm(heartbeatPath, { force: false });
        const libraryEntry = await libraryEntries.markWorkspaceFileEntryDeleted(orgId, normalizedPath);
        deleted.push({
          path: normalizedPath,
          libraryEntryId: libraryEntry?.id ?? null,
        });
      }

      return { deleted };
    },
  };
}
