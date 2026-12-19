import { resolveOrganizationStorageKey } from "@rudderhq/agent-runtime-utils";
import {
  createManagedSkillSync,
  parseObject,
  resolveRudderDesiredSkillNames,
} from "@rudderhq/agent-runtime-utils/server-utils";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUDDER_INSTANCE_ID = "default";

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function resolveManagedCursorHomeDir(config: Record<string, unknown>, orgId: string) {
  const env = parseObject(config.env);
  const rudderHome = asString(env.RUDDER_HOME) ?? process.env.RUDDER_HOME ?? path.join(os.homedir(), ".rudder");
  const instanceId = asString(env.RUDDER_INSTANCE_ID) ?? process.env.RUDDER_INSTANCE_ID ?? DEFAULT_RUDDER_INSTANCE_ID;
  return path.resolve(rudderHome, "instances", instanceId, "organizations", resolveOrganizationStorageKey(orgId), "cursor-home");
}

export function resolveCursorSkillsHome(config: Record<string, unknown>, orgId: string) {
  return path.join(resolveManagedCursorHomeDir(config, orgId), ".cursor", "skills");
}

export const { list: listCursorSkills, sync: syncCursorSkills } = createManagedSkillSync(
  __moduleDir,
  resolveCursorSkillsHome,
  {
    agentRuntimeType: "cursor",
    locationLabel: "Rudder-managed Cursor home/.cursor/skills",
    missingDetail: "Configured but not currently linked into the Cursor skills home.",
    externalConflictDetail: "Skill name is occupied by an external installation.",
    externalDetail: "Installed outside Rudder management.",
  },
);

export { resolveRudderDesiredSkillNames as resolveCursorDesiredSkillNames };
