import type {
  AgentRuntimeExecutionContext,
  AgentRuntimeSkillContext,
  AgentRuntimeSkillEntry,
  AgentRuntimeSkillSnapshot,
} from "@rudderhq/agent-runtime-utils";
import { resolveOrganizationStorageKey } from "@rudderhq/agent-runtime-utils";
import {
  linkRuntimeHomeEntries,
  parseObject,
  pruneLegacyLocalCliCredentialHomeEntries,
  readRudderRuntimeSkillEntries,
  resolveRudderDesiredSkillNames,
} from "@rudderhq/agent-runtime-utils/server-utils";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

async function buildClaudeSkillSnapshot(config: Record<string, unknown>): Promise<AgentRuntimeSkillSnapshot> {
  const availableEntries = await readRudderRuntimeSkillEntries(config, __moduleDir);
  const availableByKey = new Map(availableEntries.map((entry) => [entry.key, entry]));
  const desiredSkills = resolveRudderDesiredSkillNames(config, availableEntries);
  const desiredSet = new Set(desiredSkills);
  const entries: AgentRuntimeSkillEntry[] = availableEntries.map((entry) => ({
    key: entry.key,
    runtimeName: entry.runtimeName,
    description: entry.description ?? null,
    desired: desiredSet.has(entry.key),
    managed: true,
    state: desiredSet.has(entry.key) ? "configured" : "available",
    origin: "organization_managed",
    readOnly: false,
    sourcePath: entry.source,
    targetPath: null,
    detail: desiredSet.has(entry.key)
      ? "Will be mounted into the ephemeral Claude skill directory on the next run."
      : null,
  }));
  const warnings: string[] = [];

  for (const desiredSkill of desiredSkills) {
    if (availableByKey.has(desiredSkill)) continue;
    warnings.push(`Desired skill "${desiredSkill}" is not available from the Rudder skills directory.`);
    entries.push({
      key: desiredSkill,
      runtimeName: null,
      desired: true,
      managed: true,
      state: "missing",
      origin: "external_unknown",
      originLabel: "External or unavailable",
      readOnly: false,
      sourcePath: undefined,
      targetPath: undefined,
      detail: "Rudder cannot find this skill in the local runtime skills directory.",
    });
  }

  entries.sort((left, right) => left.key.localeCompare(right.key));

  return {
    agentRuntimeType: "claude_local",
    supported: true,
    mode: "ephemeral",
    desiredSkills,
    entries,
    warnings,
  };
}

export async function listClaudeSkills(ctx: AgentRuntimeSkillContext): Promise<AgentRuntimeSkillSnapshot> {
  return buildClaudeSkillSnapshot(ctx.config);
}

export async function syncClaudeSkills(
  ctx: AgentRuntimeSkillContext,
  _desiredSkills: string[],
): Promise<AgentRuntimeSkillSnapshot> {
  return buildClaudeSkillSnapshot(ctx.config);
}

export function resolveClaudeDesiredSkillNames(
  config: Record<string, unknown>,
  availableEntries: Array<{ key: string }>,
) {
  return resolveRudderDesiredSkillNames(config, availableEntries);
}

const CLAUDE_SETTINGS_AUTH_ENV_PREFIXES = ["ANTHROPIC_", "DEEPSEEK_"] as const;
const SHARED_CLAUDE_HOME_ENTRIES = [".config/claude", ".config/anthropic", ".anthropic"] as const;

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function resolveManagedClaudeHomeDir(env: NodeJS.ProcessEnv, orgId: string, fallbackHome: () => string): string {
  const rudderHome = nonEmpty(env.RUDDER_HOME) ?? path.resolve(fallbackHome(), ".rudder");
  const instanceId = nonEmpty(env.RUDDER_INSTANCE_ID) ?? "default";
  return path.resolve(rudderHome, "instances", instanceId, "organizations", resolveOrganizationStorageKey(orgId), "claude-home");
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

export async function readClaudeAuthSettings(sourceHome: string): Promise<{ env?: Record<string, string> }> {
  const sourceSettings = await readJsonObject(path.join(sourceHome, ".claude", "settings.json"));
  const sourceEnv = parseObject(sourceSettings?.env);
  const authEnv: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (!CLAUDE_SETTINGS_AUTH_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    if (typeof value === "string" && value.trim().length > 0) authEnv[key] = value;
  }
  return Object.keys(authEnv).length > 0 ? { env: authEnv } : {};
}

export async function prepareClaudeHomeFiles(
  sourceHome: string,
  targetHome: string,
  writeSettings: (sourceHome: string, targetHome: string) => Promise<string>,
  writeMcpConfig: (targetHome: string) => Promise<string>,
  onLog?: AgentRuntimeExecutionContext["onLog"],
) {
  const configDir = path.join(targetHome, ".claude");
  await fs.mkdir(targetHome, { recursive: true });
  await pruneLegacyLocalCliCredentialHomeEntries({ targetHome, ...(onLog ? { onLog } : {}) });
  await fs.rm(path.join(configDir, "skills"), { recursive: true, force: true });
  await fs.rm(path.join(configDir, "plugins"), { recursive: true, force: true });
  await fs.rm(path.join(targetHome, ".claude.json"), { force: true });
  await fs.mkdir(path.join(configDir, "skills"), { recursive: true });
  const settingsPath = await writeSettings(sourceHome, targetHome);
  const mcpConfigPath = await writeMcpConfig(targetHome);
  await linkRuntimeHomeEntries(sourceHome, targetHome, SHARED_CLAUDE_HOME_ENTRIES);
  return { home: targetHome, configDir, settingsPath, mcpConfigPath };
}
