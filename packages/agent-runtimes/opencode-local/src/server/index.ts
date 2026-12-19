import { createLocalSessionCodec } from "@rudderhq/agent-runtime-utils/server-utils";

export const sessionCodec = createLocalSessionCodec("OpenCode");

export { execute } from "./execute.js";
export {
  discoverOpenCodeModels,
  discoverOpenCodeModelsCached,
  ensureOpenCodeModelConfiguredAndAvailable,
  listOpenCodeModels,
  resetOpenCodeModelsCacheForTests,
  validateOpenCodeModelConfig
} from "./models.js";
export { isOpenCodeUnknownSessionError, parseOpenCodeJsonl } from "./parse.js";
export { listOpenCodeSkills, syncOpenCodeSkills } from "./skills.js";
export { testEnvironment } from "./test.js";
