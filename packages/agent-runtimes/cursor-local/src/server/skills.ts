import {
  createManagedSkillSync,
  resolveManagedLocalRuntimeHomeDir,
  resolveRudderDesiredSkillNames,
} from "@rudderhq/agent-runtime-utils/server-utils";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

export function resolveManagedCursorHomeDir(config: Record<string, unknown>, orgId: string) {
  return resolveManagedLocalRuntimeHomeDir(config, orgId, "cursor-home");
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
