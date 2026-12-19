import type { AgentRuntimeModel } from "@rudderhq/agent-runtime-utils";
import {
  asString,
  createModelDiscoveryCache,
  ensurePathInEnv,
  firstNonEmptyLine,
  normalizeRuntimeModels,
  runChildProcess,
  runtimeEnvStrings,
} from "@rudderhq/agent-runtime-utils/server-utils";
import os from "node:os";

const MODELS_DISCOVERY_TIMEOUT_MS = 20_000;

function resolveOpenCodeCommand(input: unknown): string {
  const envOverride =
    typeof process.env.RUDDER_OPENCODE_COMMAND === "string" &&
    process.env.RUDDER_OPENCODE_COMMAND.trim().length > 0
      ? process.env.RUDDER_OPENCODE_COMMAND.trim()
      : "opencode";
  return asString(input, envOverride);
}

function parseJsonObjectAfterModelLine(lines: string[], modelLineIndex: number): Record<string, unknown> | null {
  let started = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  const jsonLines: string[] = [];

  for (let index = modelLineIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const start = !started ? line.indexOf("{") : 0;
    if (!started && start < 0) continue;
    started = true;
    const chunk = !jsonLines.length && start > 0 ? line.slice(start) : line;
    jsonLines.push(chunk);

    for (const character of chunk) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (character === "\\" && inString) {
        escaped = true;
        continue;
      }
      if (character === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (character === "{") depth += 1;
      if (character === "}") depth -= 1;
    }

    if (depth !== 0) continue;
    try {
      const parsed = JSON.parse(jsonLines.join("\n")) as unknown;
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseModelsOutput(stdout: string): AgentRuntimeModel[] {
  const parsed: AgentRuntimeModel[] = [];
  const lines = stdout.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const raw = lines[lineIndex] ?? "";
    const line = raw.trim();
    if (!line) continue;
    const firstToken = line.split(/\s+/)[0]?.trim() ?? "";
    if (!firstToken.includes("/")) continue;
    const provider = firstToken.slice(0, firstToken.indexOf("/")).trim();
    const model = firstToken.slice(firstToken.indexOf("/") + 1).trim();
    if (!provider || !model) continue;
    const id = `${provider}/${model}`;
    const metadata = parseJsonObjectAfterModelLine(lines, lineIndex);
    const variantsValue = metadata?.variants;
    const variants = typeof variantsValue === "object"
      && variantsValue !== null
      && !Array.isArray(variantsValue)
      ? Object.keys(variantsValue)
      : undefined;
    const capabilitiesValue = metadata?.capabilities;
    const reasoning = typeof capabilitiesValue === "object"
      && capabilitiesValue !== null
      && !Array.isArray(capabilitiesValue)
      && typeof (capabilitiesValue as Record<string, unknown>).reasoning === "boolean"
      ? (capabilitiesValue as Record<string, unknown>).reasoning as boolean
      : undefined;
    const label = typeof metadata?.name === "string" && metadata.name.trim()
      ? metadata.name.trim()
      : id;
    parsed.push({
      id,
      label,
      ...(variants ? { variants } : {}),
      ...(typeof reasoning === "boolean" ? { capabilities: { reasoning } } : {}),
    });
  }
  return parsed;
}

export async function discoverOpenCodeModels(input: {
  command?: unknown;
  cwd?: unknown;
  env?: unknown;
} = {}): Promise<AgentRuntimeModel[]> {
  const command = resolveOpenCodeCommand(input.command);
  const cwd = asString(input.cwd, process.cwd());
  const env = runtimeEnvStrings(input.env);
  // Ensure HOME points to the actual running user's home directory.
  // When the server is started via `runuser -u <user>`, HOME may still
  // reflect the parent process (e.g. /root), causing OpenCode to miss
  // provider auth credentials stored under the target user's home.
  let resolvedHome: string | undefined;
  try {
    resolvedHome = os.userInfo().homedir || undefined;
  } catch {
    // os.userInfo() throws a SystemError when the current UID has no
    // /etc/passwd entry (e.g. `docker run --user 1234` with a minimal
    // image). Fall back to process.env.HOME.
  }
  const runtimeEnv = runtimeEnvStrings(ensurePathInEnv({ ...process.env, ...env, ...(resolvedHome ? { HOME: resolvedHome } : {}) }));

  const result = await runChildProcess(
    `opencode-models-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    command,
    ["models", "--verbose"],
    {
      cwd,
      env: runtimeEnv,
      timeoutSec: MODELS_DISCOVERY_TIMEOUT_MS / 1000,
      graceSec: 3,
      onLog: async () => {},
    },
  );

  if (result.timedOut) {
    throw new Error(`\`opencode models\` timed out after ${MODELS_DISCOVERY_TIMEOUT_MS / 1000}s.`);
  }
  if ((result.exitCode ?? 1) !== 0) {
    const detail = firstNonEmptyLine(result.stderr) || firstNonEmptyLine(result.stdout);
    throw new Error(detail ? `\`opencode models\` failed: ${detail}` : "`opencode models` failed.");
  }

  return normalizeRuntimeModels(parseModelsOutput(result.stdout));
}

export const {
  discoverCached: discoverOpenCodeModelsCached,
  available: ensureOpenCodeModelConfiguredAndAvailable,
  validate: validateOpenCodeModelConfig,
  list: listOpenCodeModels,
  reset: resetOpenCodeModelsCacheForTests,
} = createModelDiscoveryCache("OpenCode", resolveOpenCodeCommand, discoverOpenCodeModels);
