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

export function resolveManagedOpenCodeHomeDir(config: Record<string, unknown>, orgId: string) {
  const env = parseObject(config.env);
  const rudderHome = asString(env.RUDDER_HOME) ?? process.env.RUDDER_HOME ?? path.join(os.homedir(), ".rudder");
  const instanceId = asString(env.RUDDER_INSTANCE_ID) ?? process.env.RUDDER_INSTANCE_ID ?? DEFAULT_RUDDER_INSTANCE_ID;
  return path.resolve(rudderHome, "instances", instanceId, "organizations", resolveOrganizationStorageKey(orgId), "opencode-home");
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
