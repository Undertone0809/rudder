import type {
  AgentRuntimeEnvironmentTestContext,
  AgentRuntimeEnvironmentTestResult,
} from "@rudderhq/agent-runtime-utils";
import {
  asString,
  classifyLocalHelloProbe,
  configuredRuntimeArgs,
  ensurePathInEnv,
  parseObject,
  runChildProcess,
  runtimeEnvStrings,
  startRuntimeProbe,
} from "@rudderhq/agent-runtime-utils/server-utils";
import { discoverOpenCodeModels, validateOpenCodeModelConfig } from "./models.js";
import { parseOpenCodeJsonl } from "./parse.js";

const OPENCODE_AUTH_REQUIRED_RE =
  /(?:auth(?:entication)?\s+required|api\s*key|invalid\s*api\s*key|not\s+logged\s+in|opencode\s+auth\s+login|free\s+usage\s+exceeded)/i;
const OPENCODE_MODEL_UNAVAILABLE_RE =
  /(?:ProviderModelNotFoundError|Model\s+not\s+found:)/i;

export async function testEnvironment(
  ctx: AgentRuntimeEnvironmentTestContext,
): Promise<AgentRuntimeEnvironmentTestResult> {
  const { config, command, cwd, checks, checkCommand, finish } = await startRuntimeProbe(ctx, "opencode");
  const envConfig = parseObject(config.env);
  const env = runtimeEnvStrings(envConfig);

  const openaiKeyOverride = "OPENAI_API_KEY" in envConfig ? asString(envConfig.OPENAI_API_KEY, "") : null;
  if (openaiKeyOverride !== null && openaiKeyOverride.trim() === "") {
    checks.push({
      code: "opencode_openai_api_key_missing",
      level: "warn",
      message: "OPENAI_API_KEY override is empty.",
      hint: "The OPENAI_API_KEY override is empty. Set a valid key or remove the override.",
    });
  }

  const runtimeEnv = runtimeEnvStrings(ensurePathInEnv({ ...process.env, ...env }));

  const canRunProbe = await checkCommand(runtimeEnv);


  let modelValidationPassed = false;
  const configuredModel = asString(config.model, "").trim();
  let discoveredModels: Awaited<ReturnType<typeof discoverOpenCodeModels>> | null = null;

  if (canRunProbe) {
    try {
      const discovered = await discoverOpenCodeModels({ command, cwd, env: runtimeEnv });
      discoveredModels = discovered;
      if (discovered.length > 0) {
        checks.push({
          code: "opencode_models_discovered",
          level: "info",
          message: `Discovered ${discovered.length} model(s) from OpenCode providers.`,
        });
      } else if (configuredModel) {
        checks.push({
          code: "opencode_models_empty",
          level: "warn",
          message: "OpenCode returned no models.",
          hint: "Rudder will still run the configured model probe. Run `opencode models` manually if the probe fails.",
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (OPENCODE_MODEL_UNAVAILABLE_RE.test(errMsg)) {
        checks.push({
          code: "opencode_hello_probe_model_unavailable",
          level: "warn",
          message: "The configured model was not found by the provider.",
          detail: errMsg,
          hint: "Run `opencode models` and choose an available provider/model ID.",
        });
      } else {
        checks.push({
          code: "opencode_models_discovery_failed",
          level: "warn",
          message: errMsg || (configuredModel
            ? "OpenCode model discovery failed."
            : "OpenCode model discovery failed (best-effort, no model configured)."),
          hint: configuredModel
            ? "Rudder will still run the configured model probe. Run `opencode models` manually if the probe fails."
            : "Run `opencode models` manually to verify provider auth and config.",
        });
      }
    }
  }

  const modelUnavailable = checks.some((check) => check.code === "opencode_hello_probe_model_unavailable");
  if (!configuredModel && !modelUnavailable) {
    checks.push({
      code: "opencode_model_required",
      level: "error",
      message: "OpenCode requires a configured model in provider/model format.",
      hint: "Set agentRuntimeConfig.model, for example `opencode/deepseek-v4-flash-free`.",
    });
  } else if (configuredModel && canRunProbe) {
    try {
      validateOpenCodeModelConfig({ model: configuredModel });
      checks.push({
        code: "opencode_model_configured",
        level: "info",
        message: `Configured model: ${configuredModel}`,
      });
      if (discoveredModels && !discoveredModels.some((entry) => entry.id === configuredModel)) {
        checks.push({
          code: "opencode_model_not_listed",
          level: "info",
          message: `Configured model "${configuredModel}" was not listed by \`opencode models\`; using the hello probe as source of truth.`,
          hint: "This is expected for some custom provider/model setups.",
        });
      }
      modelValidationPassed = true;
    } catch (err) {
      checks.push({
        code: "opencode_model_invalid",
        level: "error",
        message: err instanceof Error ? err.message : "Configured model is unavailable.",
        hint: "Run `opencode models` and choose a currently available provider/model ID.",
      });
    }
  }

  if (canRunProbe && modelValidationPassed) {
    const extraArgs = configuredRuntimeArgs(config);
    const variant = asString(config.variant, "").trim();
    const probeModel = configuredModel;

    const args = ["run", "--format", "json"];
    args.push("--model", probeModel);
    if (variant) args.push("--variant", variant);
    if (extraArgs.length > 0) args.push(...extraArgs);

    try {
      const probe = await runChildProcess(
        `opencode-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        command,
        args,
        {
          cwd,
          env: runtimeEnv,
          timeoutSec: 60,
          graceSec: 5,
          stdin: "Respond with hello.",
          onLog: async () => {},
        },
      );

      const parsed = parseOpenCodeJsonl(probe.stdout);
      checks.push(classifyLocalHelloProbe(probe, {
        provider: "opencode",
        displayName: "OpenCode",
        summary: parsed.summary,
        parsedError: parsed.errorMessage,
        validResult: !parsed.errorMessage,
        ellipsis: "...",
        timeoutHint: "Retry the probe. If this persists, run OpenCode manually in this working directory.",
        unexpectedHint: "Run `opencode run --format json` manually and prompt `Respond with hello` to inspect output.",
        failureHint: "Run `opencode run --format json` manually in this working directory to debug.",
        providerErrors: [
          {
            pattern: OPENCODE_MODEL_UNAVAILABLE_RE,
            code: "model_unavailable",
            message: "The configured model was not found by the provider.",
            hint: "Run `opencode models` and choose an available provider/model ID.",
          },
          {
            pattern: OPENCODE_AUTH_REQUIRED_RE,
            code: "auth_required",
            message: "OpenCode is installed, but provider authentication is not ready.",
            hint: "Run `opencode auth login` or set provider credentials, then retry the probe.",
          },
        ],
      }));
    } catch (err) {
      checks.push({
        code: "opencode_hello_probe_failed",
        level: "error",
        message: "OpenCode hello probe failed.",
        detail: err instanceof Error ? err.message : String(err),
        hint: "Run `opencode run --format json` manually in this working directory to debug.",
      });
    }
  }

  return finish();
}
