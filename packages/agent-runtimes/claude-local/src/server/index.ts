import { createLocalSessionCodec } from "@rudderhq/agent-runtime-utils/server-utils";

export { execute, runClaudeLogin } from "./execute.js";
export {
  describeClaudeFailure,
  isClaudeMaxTurnsResult,
  isClaudeUnknownSessionError, parseClaudeStreamJson
} from "./parse.js";
export {
  captureClaudeCliUsageText, claudeConfigDir, fetchClaudeCliQuota, fetchClaudeQuota, fetchWithTimeout, getQuotaWindows, parseClaudeCliUsageText, readClaudeAuthStatus,
  readClaudeToken, toPercent
} from "./quota.js";
export { listClaudeSkills, syncClaudeSkills } from "./skills.js";
export { testEnvironment } from "./test.js";

export const sessionCodec = createLocalSessionCodec("Claude");
