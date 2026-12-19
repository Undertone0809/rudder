import type {
  AgentRuntimeEnvironmentTestContext,
  AgentRuntimeEnvironmentTestResult,
} from "@rudderhq/agent-runtime-utils";
import {
  asString,
  commandLooksLike,
  configuredRuntimeArgs,
  ensurePathInEnv,
  isNonEmpty,
  runChildProcess,
  runtimeEnvStrings,
  startRuntimeProbe,
  summarizeProbeDetail,
} from "@rudderhq/agent-runtime-utils/server-utils";
import { applyCursorModelEffort, DEFAULT_CURSOR_LOCAL_MODEL } from "../index.js";
import { hasCursorTrustBypassArg } from "../shared/trust.js";
import { parseCursorJsonl } from "./parse.js";

const CURSOR_AUTH_REQUIRED_RE =
  /(?:authentication\s+required|not\s+authenticated|not\s+logged\s+in|unauthorized|invalid(?:\s+or\s+missing)?\s+api(?:[_\s-]?key)?|cursor[_\s-]?api[_\s-]?key|run\s+'?agent\s+login'?\s+first|api(?:[_\s-]?key)?(?:\s+is)?\s+required)/i;
const CURSOR_QUOTA_EXHAUSTED_RE =
  /(?:usage\s+limit|get\s+cursor\s+pro|quota|rate[-\s]?limit|too many requests|\b429\b|billing)/i;
const DEFAULT_CURSOR_HELLO_PROBE_TIMEOUT_SEC = 90;

export async function testEnvironment(
  ctx: AgentRuntimeEnvironmentTestContext,
): Promise<AgentRuntimeEnvironmentTestResult> {
  const { config, command, cwd, checks, checkCommand, finish } = await startRuntimeProbe(ctx, "cursor");
  const env = runtimeEnvStrings(config.env);
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  const canRunProbe = await checkCommand(runtimeEnv);

  const configCursorApiKey = env.CURSOR_API_KEY;
  const hostCursorApiKey = process.env.CURSOR_API_KEY;
  if (isNonEmpty(configCursorApiKey) || isNonEmpty(hostCursorApiKey)) {
    const source = isNonEmpty(configCursorApiKey) ? "adapter config env" : "server environment";
    checks.push({
      code: "cursor_api_key_present",
      level: "info",
      message: "CURSOR_API_KEY is set for Cursor authentication.",
      detail: `Detected in ${source}.`,
    });
  } else {
    checks.push({
      code: "cursor_api_key_missing",
      level: "warn",
      message: "CURSOR_API_KEY is not set. Cursor runs may fail until authentication is configured.",
      hint: "Set CURSOR_API_KEY in adapter env or run `cursor-agent login`.",
    });
  }

  if (canRunProbe) {
    if (!commandLooksLike(command, "cursor-agent", "agent")) {
      checks.push({
        code: "cursor_hello_probe_skipped_custom_command",
        level: "info",
        message: "Skipped hello probe because command is not `cursor-agent`.",
        detail: command,
        hint: "Use the `cursor-agent` CLI command to run the automatic installation and auth probe.",
      });
    } else {
      const model = applyCursorModelEffort(
        asString(config.model, DEFAULT_CURSOR_LOCAL_MODEL),
        asString(config.effort, ""),
      );
      const helloProbeTimeoutSec = Math.max(1, Number(config.helloProbeTimeoutSec) || DEFAULT_CURSOR_HELLO_PROBE_TIMEOUT_SEC);
      const extraArgs = configuredRuntimeArgs(config);
      const autoTrustEnabled = !hasCursorTrustBypassArg(extraArgs);
      const args = ["-p", "--mode", "ask", "--output-format", "json", "--workspace", cwd];
      if (model) args.push("--model", model);
      if (autoTrustEnabled) args.push("--yolo");
      if (extraArgs.length > 0) args.push(...extraArgs);
      args.push("Respond with hello.");

      const probe = await runChildProcess(
        `cursor-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        command,
        args,
        {
          cwd,
          env,
          timeoutSec: helloProbeTimeoutSec,
          graceSec: 5,
          onLog: async () => {},
        },
      );
      const parsed = parseCursorJsonl(probe.stdout);
      const detail = summarizeProbeDetail(probe.stdout, probe.stderr, parsed.errorMessage);
      const authEvidence = `${parsed.errorMessage ?? ""}\n${probe.stdout}\n${probe.stderr}`.trim();

      if (probe.timedOut) {
        checks.push({
          code: "cursor_hello_probe_timed_out",
          level: "warn",
          message: "Cursor hello probe timed out.",
          hint: "Retry the probe. If this persists, verify `cursor-agent -p --mode ask --output-format json \"Respond with hello.\"` manually.",
        });
      } else if ((probe.exitCode ?? 1) === 0) {
        const summary = parsed.summary.trim();
        const hasHello = /\bhello\b/i.test(summary);
        checks.push({
          code: hasHello ? "cursor_hello_probe_passed" : "cursor_hello_probe_unexpected_output",
          level: hasHello ? "info" : "warn",
          message: hasHello
            ? "Cursor hello probe succeeded."
            : "Cursor probe ran but did not return `hello` as expected.",
          ...(summary ? { detail: summary.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
          ...(hasHello
            ? {}
            : {
                hint: "Try `cursor-agent -p --mode ask --output-format json \"Respond with hello.\"` manually to inspect full output.",
              }),
        });
      } else if (CURSOR_AUTH_REQUIRED_RE.test(authEvidence)) {
        checks.push({
          code: "cursor_hello_probe_auth_required",
          level: "warn",
          message: "Cursor CLI is installed, but authentication is not ready.",
          ...(detail ? { detail } : {}),
          hint: "Run `cursor-agent login` or configure CURSOR_API_KEY in adapter env/shell, then retry the probe.",
        });
      } else if (CURSOR_QUOTA_EXHAUSTED_RE.test(authEvidence)) {
        checks.push({
          code: "cursor_hello_probe_quota_exhausted",
          level: "warn",
          message: "Cursor CLI authentication is configured, but the current account is over quota.",
          ...(detail ? { detail } : {}),
          hint: "Upgrade or wait for Cursor Agent quota to reset, then retry the probe.",
        });
      } else {
        checks.push({
          code: "cursor_hello_probe_failed",
          level: "error",
          message: "Cursor hello probe failed.",
          ...(detail ? { detail } : {}),
          hint: "Run `cursor-agent -p --mode ask --output-format json \"Respond with hello.\"` manually in this working directory to debug.",
        });
      }
    }
  }

  return finish();
}
