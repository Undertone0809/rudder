import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOrganizationStorageKey } from "./organization-storage.js";
import {
  buildPersistentSkillSnapshot,
  cleanupRetiredRudderManagedEntries,
  ensureRudderSkillSymlink,
  formatRetiredRudderManagedEntryCleanupWarnings,
  readInstalledSkillTargets,
  readRudderRuntimeSkillEntries,
  removeUnselectedRudderSkillSymlinks,
  resolveRudderDesiredSkillNames,
} from "./server-utils.cli.js";
import { fileExists } from "./server-utils.instructions.js";
import type { PersistentSkillSnapshotOptions, RudderSkillEntry } from "./server-utils.process.js";
import { parseObject } from "./server-utils.process.js";
import { RUDDER_PROMPT_SECTION_TAGS, wrapPromptSection } from "./server-utils.prompts.js";
import type { AgentRuntimeExecutionContext, AgentRuntimeSkillContext, AgentRuntimeSkillSnapshot } from "./types.js";

export type RenderRudderSkillPromptSectionOptions = {
  selectedEntries: RudderSkillEntry[];
  maxSkillChars?: number;
  maxTotalChars?: number;
};

function compactSkillMarkdown(markdown: string, maxChars: number): string {
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars)).trimEnd()}\n\n[truncated by Rudder]`;
}

export async function renderRudderSkillPromptSection(
  options: RenderRudderSkillPromptSectionOptions,
): Promise<string> {
  const maxSkillChars = Math.max(500, options.maxSkillChars ?? 12_000);
  const maxTotalChars = Math.max(maxSkillChars, options.maxTotalChars ?? 60_000);
  const sections: string[] = [];
  let usedChars = 0;

  for (const entry of options.selectedEntries) {
    const skillPath = path.join(entry.source, "SKILL.md");
    const markdown = await fs.readFile(skillPath, "utf8").catch(() => null);
    if (!markdown) continue;

    const body = [
      `## ${entry.runtimeName}`,
      "",
      `Source: ${skillPath}`,
      "",
      compactSkillMarkdown(markdown, maxSkillChars),
    ].join("\n");
    const projected = usedChars + body.length;
    if (projected > maxTotalChars) {
      sections.push("[Additional Rudder enabled skills were omitted because the skill prompt payload reached the configured size limit.]");
      break;
    }
    sections.push(body);
    usedChars = projected;
  }

  if (sections.length === 0) return "";

  return [
    "Rudder enabled skills:",
    "Only the skills listed in this section are enabled by Rudder for this run. Treat any adapter-native skills discovered from the operator home as outside Rudder's enabled skill set.",
    "",
    ...sections,
  ].join("\n");
}

type SkillLink = Pick<RudderSkillEntry, "key" | "runtimeName" | "source">;

export function loadedSkillMetadata(entry: RudderSkillEntry) {
  return {
    key: entry.key,
    runtimeName: entry.runtimeName,
    name: entry.name ?? null,
    description: entry.description ?? null,
  };
}

type SkillLabels = Omit<PersistentSkillSnapshotOptions,
  "availableEntries" | "desiredSkills" | "installed" | "skillsHome" | "warnings"
>;

export function createManagedSkillSync(
  moduleDir: string,
  resolveSkillsHome: (config: Record<string, unknown>, orgId: string) => string,
  labels: SkillLabels,
) {
  async function snapshot(
    { config, orgId }: AgentRuntimeSkillContext,
    warnings: string[] = [],
  ): Promise<AgentRuntimeSkillSnapshot> {
    const availableEntries = await readRudderRuntimeSkillEntries(config, moduleDir);
    const desiredSkills = resolveRudderDesiredSkillNames(config, availableEntries);
    const skillsHome = resolveSkillsHome(config, orgId);
    const installed = await readInstalledSkillTargets(skillsHome);
    return buildPersistentSkillSnapshot({
      ...labels,
      availableEntries,
      desiredSkills,
      installed,
      skillsHome,
      warnings,
    });
  }

  async function sync(ctx: AgentRuntimeSkillContext, desiredSkills: string[]): Promise<AgentRuntimeSkillSnapshot> {
    const availableEntries = await readRudderRuntimeSkillEntries(ctx.config, moduleDir);
    const desiredSet = new Set(desiredSkills);
    const skillsHome = resolveSkillsHome(ctx.config, ctx.orgId);
    await fs.mkdir(skillsHome, { recursive: true });
    const installed = await readInstalledSkillTargets(skillsHome);
    const availableByRuntimeName = new Map(availableEntries.map((entry) => [entry.runtimeName, entry]));
    const selectedEntries = availableEntries.filter((entry) => desiredSet.has(entry.key));
    const cleanupResults = await cleanupRetiredRudderManagedEntries(skillsHome, selectedEntries);
    const warnings = formatRetiredRudderManagedEntryCleanupWarnings(cleanupResults, skillsHome);

    for (const available of selectedEntries) {
      const target = path.join(skillsHome, available.runtimeName);
      await ensureRudderSkillSymlink(available.source, target);
    }

    for (const [name, installedEntry] of installed.entries()) {
      const available = availableByRuntimeName.get(name);
      if (!available) continue;
      if (desiredSet.has(available.key)) continue;
      if (installedEntry.targetPath !== available.source) continue;
      await fs.unlink(path.join(skillsHome, name)).catch(() => {});
    }

    return snapshot(ctx, warnings);
  }

  return { list: (ctx: AgentRuntimeSkillContext) => snapshot(ctx), sync };
}

// Leave real files and directories untouched, including empty directories.
export async function ensureRuntimeHomeSymlink(target: string, source: string) {
  const existing = await fs.lstat(target).catch(() => null);
  if (!existing) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.symlink(source, target);
    return;
  }
  if (!existing.isSymbolicLink()) return;

  const linkedPath = await fs.readlink(target).catch(() => null);
  const resolvedLinkedPath = linkedPath ? path.resolve(path.dirname(target), linkedPath) : null;
  if (resolvedLinkedPath === source) return;
  await fs.unlink(target);
  await fs.symlink(source, target);
}

export async function linkRuntimeHomeEntries(sourceHome: string, targetHome: string, entries: readonly string[]) {
  for (const relativeEntry of entries) {
    const source = path.join(sourceHome, relativeEntry);
    if (!(await fileExists(source))) continue;
    await ensureRuntimeHomeSymlink(path.join(targetHome, relativeEntry), source);
  }
}

export async function injectLocalSkills(
  provider: "Cursor" | "OpenCode" | "Pi",
  onLog: AgentRuntimeExecutionContext["onLog"],
  skillsHome: string,
  skillsEntries: SkillLink[],
  selectedEntries: SkillLink[],
  linkSkill?: (source: string, target: string) => Promise<void>,
) {
  const cleanupResults = await cleanupRetiredRudderManagedEntries(skillsHome, selectedEntries);
  for (const warning of formatRetiredRudderManagedEntryCleanupWarnings(cleanupResults, skillsHome)) {
    await onLog("stderr", `[rudder] ${warning}\n`);
  }
  const allowedSkillNames = selectedEntries.map((entry) => entry.runtimeName);
  for (const cleanupResult of cleanupResults) {
    if (cleanupResult.state === "collision" || cleanupResult.state === "failed") {
      allowedSkillNames.push(cleanupResult.runtimeName);
    }
  }
  const removedSkills = await removeUnselectedRudderSkillSymlinks(
    skillsHome,
    allowedSkillNames,
    skillsEntries.map((entry) => entry.source),
  );
  for (const skillName of removedSkills) {
    await onLog(
      "stderr",
      `[rudder] Removed maintainer-only ${provider} skill "${skillName}" from ${skillsHome}\n`,
    );
  }
  for (const entry of selectedEntries) {
    const target = path.join(skillsHome, entry.runtimeName);
    const name = provider === "Pi" ? entry.runtimeName : entry.key;

    try {
      const result = await ensureRudderSkillSymlink(entry.source, target, linkSkill);
      if (result === "skipped") continue;
      await onLog(
        "stderr",
        `[rudder] ${result === "repaired" ? "Repaired" : "Injected"} ${provider} skill "${name}" into ${skillsHome}\n`,
      );
    } catch (err) {
      await onLog(
        "stderr",
        `[rudder] Failed to inject ${provider} skill "${name}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

const nativeSkills = {
  Claude: {
    context: "Claude Code built-in/provider-native skills or slash commands may appear in Claude's own runtime metadata",
    excluded: "Claude Code skills or slash commands",
  },
  Codex: {
    context: "Codex built-in/provider-native skills, repo instructions, host-global skills, and the current Codex client session may expose other capabilities",
    excluded: "Codex skills, repo instructions, host-global skills, or current-session capabilities",
  },
  Pi: {
    context: "Pi built-in/provider-native skills, operator-home skills, project skills, host-global skills, bundled skills, vendor-default skills, and the current Pi client session may expose other capabilities",
    excluded: "Pi skills, operator-home skills, project skills, host-global skills, bundled skills, vendor-default skills, or current-session capabilities",
  },
  OpenCode: {
    context: "OpenCode built-in/provider-native skills, Claude-compatible operator-home skills, project skills, host-global skills, bundled skills, vendor-default skills, and the current OpenCode client session may expose other capabilities",
    excluded: "OpenCode skills, operator-home skills, project skills, host-global skills, bundled skills, vendor-default skills, or current-session capabilities",
  },
};

function skillBoundary(provider: keyof typeof nativeSkills) {
  const { context, excluded } = nativeSkills[provider];
  return [
    "Rudder is the source of truth for runtime skill enablement.",
    `Only skills listed in this section are enabled by Rudder for this run. ${context}, but they are not Rudder-enabled skills and must not be described as this agent's Rudder skills unless listed here.`,
    `When the user asks what skills are enabled, loaded, available, or what skills you have in Rudder, answer with only the runtime skill names listed in this section. Use a plain newline-separated list. Do not use prose, bullets, Markdown, code spans, explanations, prefixes, or suffixes. If exactly one skill is listed, answer exactly that runtime skill name and nothing else. Do not list, summarize, or explain provider-native ${excluded} in that answer.`,
  ];
}

export function renderRuntimeSkillBoundary(
  provider: "Claude" | "Codex" | "Pi",
  loadedSkills: Array<{ key: string; runtimeName?: string | null }>,
): string {
  const skillLines = loadedSkills.length > 0
    ? loadedSkills.map((entry) => `- ${entry.runtimeName ?? entry.key}`)
    : ["- None. No optional Rudder skills are enabled for this run."];
  return wrapPromptSection(RUDDER_PROMPT_SECTION_TAGS.enabledSkills, [
    ...skillBoundary(provider),
    "",
    ...skillLines,
  ].join("\n"));
}

export async function renderLocalSkillInstructions(
  provider: "Cursor" | "OpenCode",
  onLog: AgentRuntimeExecutionContext["onLog"],
  skillsHome: string,
  skillsEntries: Array<{ key: string; runtimeName: string }>,
): Promise<string> {
  const sections: string[] = [];
  for (const entry of skillsEntries) {
    const skillPath = path.join(skillsHome, entry.runtimeName, "SKILL.md");
    const content = await fs.readFile(skillPath, "utf8").catch(async (err) => {
      await onLog(
        "stderr",
        `[rudder] Failed to load ${provider} skill "${entry.key}" from ${skillPath}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return "";
    });
    if (!content.trim()) continue;
    sections.push(`## Skill: ${entry.key}\n\n${content.trim()}`);
  }
  if (sections.length === 0) return "";
  const instructions = provider === "OpenCode"
    ? skillBoundary(provider)
    : [
        "These skill instructions come only from this agent's Rudder Skills enabled selections.",
        "Do not load Cursor, operator-home, project, bundled, or vendor-default skills unless Rudder enabled them for this agent.",
      ];
  return wrapPromptSection(RUDDER_PROMPT_SECTION_TAGS.enabledSkills, [
    ...instructions,
    "",
    sections.join("\n\n"),
  ].join("\n"));
}


export function resolveManagedLocalRuntimeHomeDir(
  config: Record<string, unknown>,
  orgId: string,
  homeName: "cursor-home" | "opencode-home" | "pi-home",
): string {
  const env = parseObject(config.env);
  const nonEmpty = (value: unknown): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  const rudderHome = nonEmpty(env.RUDDER_HOME) ?? process.env.RUDDER_HOME ?? path.join(os.homedir(), ".rudder");
  const instanceId = nonEmpty(env.RUDDER_INSTANCE_ID) ?? process.env.RUDDER_INSTANCE_ID ?? "default";
  return path.resolve(rudderHome, "instances", instanceId, "organizations", resolveOrganizationStorageKey(orgId), homeName);
}
