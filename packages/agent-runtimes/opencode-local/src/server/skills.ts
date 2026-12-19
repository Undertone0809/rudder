import {
  createManagedSkillSync,
  resolveManagedLocalRuntimeHomeDir,
  resolveRudderDesiredSkillNames,
} from "@rudderhq/agent-runtime-utils/server-utils";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

export function resolveManagedOpenCodeHomeDir(config: Record<string, unknown>, orgId: string) {
  return resolveManagedLocalRuntimeHomeDir(config, orgId, "opencode-home");
}

export function resolveOpenCodeSkillsHome(config: Record<string, unknown>, orgId: string) {
  return path.join(resolveManagedOpenCodeHomeDir(config, orgId), ".claude", "skills");
}

export const { list: listOpenCodeSkills, sync: syncOpenCodeSkills } = createManagedSkillSync(
  __moduleDir,
  resolveOpenCodeSkillsHome,
  {
    agentRuntimeType: "opencode_local",
    locationLabel: "managed OpenCode skills sidecar",
    installedDetail: "Enabled for this agent in Rudder and materialized into the managed OpenCode skills sidecar.",
    missingDetail: "Configured but not currently linked into the managed OpenCode skills sidecar.",
    externalConflictDetail: "Skill name is occupied by a non-Rudder entry inside the managed OpenCode skills sidecar.",
    externalDetail: "Installed outside Rudder management in the OpenCode sidecar.",
  },
);

export { resolveRudderDesiredSkillNames as resolveOpenCodeDesiredSkillNames };
