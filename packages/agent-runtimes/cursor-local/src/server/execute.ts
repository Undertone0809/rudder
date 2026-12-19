import {
  classifyAgentRuntimeNetworkFailure,
  inferOpenAiCompatibleBiller,
  type AgentRuntimeExecutionContext,
  type AgentRuntimeExecutionResult,
} from "@rudderhq/agent-runtime-utils";
import { applyGitCredentialHelperPolicyEnv, applyGitIdentityPreparationEnv, ensureGitIdentityFileConfig } from "@rudderhq/agent-runtime-utils/git-identity";
import {
  agentInstructionFrame,
  asNumber,
  asString,
  buildRudderEnv,
  configuredRuntimeArgs,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  ensurePathInEnv,
  ensureRudderCliInPath,
  firstNonEmptyLine,
  hasNonEmptyEnvValue,
  injectLocalSkills,
  loadedSkillMetadata,
  loadRuntimeInstructions,
  localSessionParams,
  parseObject,
  prepareLocalRuntimeWorkspace,
  promptInstructionNotes,
  pruneLegacyLocalCliCredentialHomeEntries,
  readLocalSession,
  readRudderRuntimeSkillEntries,
  redactEnvForLogs,
  renderLocalPrompt,
  renderLocalSkillInstructions,
  resolveLocalOperatorHome,
  resolveRudderDesiredSkillNames,
  runChildProcess,
  runtimeTimeout,
  selectPromptTemplate,
} from "@rudderhq/agent-runtime-utils/server-utils";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyCursorModelEffort, DEFAULT_CURSOR_LOCAL_MODEL } from "../index.js";
import { normalizeCursorStreamLine } from "../shared/stream.js";
import { hasCursorTrustBypassArg } from "../shared/trust.js";
import { isCursorUnknownSessionError, parseCursorJsonl } from "./parse.js";
import { resolveManagedCursorHomeDir } from "./skills.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const CURSOR_PROTECTED_ENV_KEYS = new Set([
  "AGENT_HOME",
  "HOME",
  "RUDDER_AGENT_ROOT",
  "RUDDER_OPERATOR_HOME",
  "USERPROFILE",
]);

const CURSOR_QUOTA_EXHAUSTED_RE =
  /(?:usage\s+limit|get\s+cursor\s+pro|quota|rate[-\s]?limit|too many requests|\b429\b|billing)/i;

function resolveCursorBillingType(env: Record<string, string>): "api" | "subscription" {
  return hasNonEmptyEnvValue(env, "CURSOR_API_KEY") || hasNonEmptyEnvValue(env, "OPENAI_API_KEY")
    ? "api"
    : "subscription";
}

function resolveCursorBiller(
  env: Record<string, string>,
  billingType: "api" | "subscription",
  provider: string | null,
): string {
  const openAiCompatibleBiller = inferOpenAiCompatibleBiller(env, null);
  if (openAiCompatibleBiller === "openrouter") return "openrouter";
  if (billingType === "subscription") return "cursor";
  return provider ?? "cursor";
}

function resolveProviderFromModel(model: string): string | null {
  const trimmed = model.trim().toLowerCase();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash > 0) return trimmed.slice(0, slash);
  if (trimmed.includes("sonnet") || trimmed.includes("claude")) return "anthropic";
  if (trimmed.startsWith("gpt") || trimmed.startsWith("o")) return "openai";
  return null;
}

function normalizeMode(rawMode: string): "plan" | "ask" | null {
  const mode = rawMode.trim().toLowerCase();
  if (mode === "plan" || mode === "ask") return mode;
  return null;
}

function renderRudderEnvNote(env: Record<string, string>): string {
  const rudderKeys = Object.keys(env)
    .filter((key) => key.startsWith("RUDDER_"))
    .sort();
  if (rudderKeys.length === 0) return "";
  return [
    "Rudder runtime note:",
    `The following RUDDER_* environment variables are available in this run: ${rudderKeys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
    "",
    "",
  ].join("\n");
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function resolveManagedCursorSkillsDir(homeDir: string): string {
  return path.join(homeDir, ".cursor", "skills");
}

async function prepareManagedCursorHome(
  env: NodeJS.ProcessEnv,
  onLog: AgentRuntimeExecutionContext["onLog"],
  orgId: string,
): Promise<string> {
  const sourceHome = path.resolve(nonEmpty(env.RUDDER_OPERATOR_HOME) ?? nonEmpty(env.HOME) ?? os.homedir());
  const targetHome = resolveManagedCursorHomeDir({ env }, orgId);
  if (targetHome === sourceHome) return targetHome;

  await fs.mkdir(resolveManagedCursorSkillsDir(targetHome), { recursive: true });
  await pruneLegacyLocalCliCredentialHomeEntries({ targetHome, onLog });

  await onLog(
    "stdout",
    `[rudder] Using adapter-managed Cursor runtime state "${targetHome}" with operator HOME "${sourceHome}".\n`,
  );
  return targetHome;
}

function cursorSkillsHome(): string {
  return path.join(os.homedir(), ".cursor", "skills");
}

type EnsureCursorSkillsInjectedOptions = {
  skillsDir?: string | null;
  skillsEntries?: Array<{ key: string; runtimeName: string; source: string }>;
  skillsHome?: string;
  desiredSkillNames?: string[];
  linkSkill?: (source: string, target: string) => Promise<void>;
};

export async function ensureCursorSkillsInjected(
  onLog: AgentRuntimeExecutionContext["onLog"],
  options: EnsureCursorSkillsInjectedOptions = {},
) {
  const skillsEntries = options.skillsEntries
    ?? (options.skillsDir
      ? (await fs.readdir(options.skillsDir, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({
            key: entry.name,
            runtimeName: entry.name,
            source: path.join(options.skillsDir!, entry.name),
          }))
      : await readRudderRuntimeSkillEntries({}, __moduleDir));
  const skillsHome = options.skillsHome ?? cursorSkillsHome();
  try {
    await fs.mkdir(skillsHome, { recursive: true });
  } catch (err) {
    await onLog(
      "stderr",
      `[rudder] Failed to prepare Cursor skills directory ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return;
  }
  const desiredSet = new Set(options.desiredSkillNames ?? skillsEntries.map((entry) => entry.key));
  const selectedEntries = skillsEntries.filter((entry) => desiredSet.has(entry.key));
  await injectLocalSkills("Cursor", onLog, skillsHome, skillsEntries, selectedEntries, options.linkSkill);
}

export async function execute(ctx: AgentRuntimeExecutionContext): Promise<AgentRuntimeExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;

  const promptTemplate = selectPromptTemplate(
    asString(config.promptTemplate, ""),
    context,
  );
  const command = asString(config.command, "cursor-agent");
  const model = applyCursorModelEffort(
    asString(config.model, DEFAULT_CURSOR_LOCAL_MODEL),
    asString(config.effort, ""),
  );
  const mode = normalizeMode(asString(config.mode, ""));

  const workspace = prepareLocalRuntimeWorkspace(context, config, "cursor");
  const { cwd, applyContextEnv } = workspace;
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  const envConfig = parseObject(config.env);
  const envConfigStrings = Object.fromEntries(
    Object.entries(envConfig).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !CURSOR_PROTECTED_ENV_KEYS.has(entry[0]),
    ),
  );
  const sourceEnv = {
    ...process.env,
  };
  const operatorHome = resolveLocalOperatorHome(sourceEnv);
  const managedHome = await prepareManagedCursorHome({ ...sourceEnv, ...envConfigStrings }, onLog, agent.orgId);
  const preparedGitIdentity = await ensureGitIdentityFileConfig({
    cwd,
    home: managedHome,
    sourceEnv,
    onLog,
  });
  const cursorSkillEntries = await readRudderRuntimeSkillEntries(config, __moduleDir);
  const desiredCursorSkillNames = resolveRudderDesiredSkillNames(config, cursorSkillEntries);
  const selectedCursorSkillEntries = cursorSkillEntries.filter((entry) => desiredCursorSkillNames.includes(entry.key));
  const loadedSkills = selectedCursorSkillEntries.map(loadedSkillMetadata);
  const managedCursorSkillsDir = resolveManagedCursorSkillsDir(managedHome);
  await ensureCursorSkillsInjected(onLog, {
    skillsEntries: cursorSkillEntries,
    skillsHome: managedCursorSkillsDir,
    desiredSkillNames: desiredCursorSkillNames,
  });
  const selectedSkillPrompt = await renderLocalSkillInstructions(
    "Cursor", onLog, managedCursorSkillsDir, selectedCursorSkillEntries,
  );
  const hasExplicitApiKey =
    typeof envConfig.RUDDER_API_KEY === "string" && envConfig.RUDDER_API_KEY.trim().length > 0;
  const env: Record<string, string> = { ...buildRudderEnv(agent) };
  env.HOME = operatorHome;
  env.USERPROFILE = operatorHome;
  env.RUDDER_RUN_ID = runId;
  applyContextEnv(env);
  for (const [k, v] of Object.entries(envConfig)) {
    if (CURSOR_PROTECTED_ENV_KEYS.has(k)) continue;
    if (typeof v === "string") env[k] = v;
  }
  env.HOME = operatorHome;
  env.USERPROFILE = operatorHome;
  env.RUDDER_OPERATOR_HOME = operatorHome;
  if (!hasExplicitApiKey && authToken) {
    env.RUDDER_API_KEY = authToken;
  }
  applyGitIdentityPreparationEnv(env, preparedGitIdentity);
  applyGitCredentialHelperPolicyEnv(env);
  const effectiveEnv = Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const runtimeEnv = Object.fromEntries(
    Object.entries(ensurePathInEnv(await ensureRudderCliInPath(__moduleDir, effectiveEnv)))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const billingType = resolveCursorBillingType(runtimeEnv);
  if (typeof runtimeEnv.PATH === "string") env.PATH = runtimeEnv.PATH;
  if (typeof runtimeEnv.Path === "string") env.Path = runtimeEnv.Path;
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const extraArgs = configuredRuntimeArgs(config);
  const autoTrustEnabled = !hasCursorTrustBypassArg(extraArgs);

  const { runtimeSessionId, sessionId, warning } = readLocalSession("Cursor", runtime, cwd);
  if (warning) await onLog("stdout", warning);

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const loadedInstructions = await loadRuntimeInstructions(ctx, instructionsFilePath);
  const commandNotes = [
    ...(autoTrustEnabled ? ["Auto-added --yolo to bypass interactive prompts."] : []),
    "Prompt is piped to Cursor via stdin.",
    ...loadedInstructions.commandNotes,
    ...promptInstructionNotes(loadedInstructions, "prompt"),
  ];

  const { prompt, promptMetrics } = renderLocalPrompt(ctx, loadedInstructions, {
    sessionId,
    promptTemplate,
    inlineInstructions: agentInstructionFrame(loadedInstructions.prefix, selectedSkillPrompt),
    runtimeNote: renderRudderEnvNote(env),
  });

  const buildArgs = (resumeSessionId: string | null) => {
    const args = ["-p", "--output-format", "stream-json", "--workspace", cwd];
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    if (model) args.push("--model", model);
    if (mode) args.push("--mode", mode);
    if (autoTrustEnabled) args.push("--yolo");
    if (extraArgs.length > 0) args.push(...extraArgs);
    return args;
  };

  const runAttempt = async (resumeSessionId: string | null) => {
    const args = buildArgs(resumeSessionId);
    if (onMeta) {
      await onMeta({
        agentRuntimeType: "cursor",
        command,
        cwd,
        commandNotes,
        commandArgs: args,
        env: redactEnvForLogs(env),
        prompt,
        agentInstructionStack: prompt,
        promptMetrics,
        loadedSkills,
        realizedSkills: loadedSkills,
        promptInjectedSkills: loadedSkills,
        context,
      });
    }

    let stdoutLineBuffer = "";
    const emitNormalizedStdoutLine = async (rawLine: string) => {
      const normalized = normalizeCursorStreamLine(rawLine);
      if (!normalized.line) return;
      await onLog(normalized.stream ?? "stdout", `${normalized.line}\n`);
    };
    const flushStdoutChunk = async (chunk: string, finalize = false) => {
      const combined = `${stdoutLineBuffer}${chunk}`;
      const lines = combined.split(/\r?\n/);
      stdoutLineBuffer = lines.pop() ?? "";

      for (const line of lines) {
        await emitNormalizedStdoutLine(line);
      }

      if (finalize) {
        const trailing = stdoutLineBuffer.trim();
        stdoutLineBuffer = "";
        if (trailing) {
          await emitNormalizedStdoutLine(trailing);
        }
      }
    };

    const proc = await runChildProcess(runId, command, args, {
      cwd,
      env: runtimeEnv,
      timeoutSec,
      graceSec,
      stdin: prompt,
      onSpawn,
      abortSignal: ctx.abortSignal,
      onLog: async (stream, chunk) => {
        if (stream !== "stdout") {
          await onLog(stream, chunk);
          return;
        }
        await flushStdoutChunk(chunk);
      },
    });
    await flushStdoutChunk("", true);

    return {
      proc,
      parsed: parseCursorJsonl(proc.stdout),
    };
  };

  const providerFromModel = resolveProviderFromModel(model);

  const toResult = (
    attempt: Awaited<ReturnType<typeof runAttempt>>,
    clearSessionWhenMissing = false,
  ): AgentRuntimeExecutionResult => {
    if (attempt.proc.timedOut) {
      return {
        ...runtimeTimeout(attempt.proc, timeoutSec),
        clearSession: clearSessionWhenMissing,
      };
    }

    const resolvedSessionId = attempt.parsed.sessionId ?? runtimeSessionId;
    const resolvedSessionParams = localSessionParams(resolvedSessionId, workspace);
    const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
    const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
    const fallbackErrorMessage =
      parsedError ||
      stderrLine ||
      `Cursor exited with code ${attempt.proc.exitCode ?? -1}`;
    const failed = (attempt.proc.exitCode ?? 0) !== 0 || parsedError.length > 0;
    const shouldPersistSession = !failed && !(clearSessionWhenMissing && !resolvedSessionId);
    const resultSessionId = shouldPersistSession ? resolvedSessionId : undefined;
    const sessionFields = shouldPersistSession
      ? {
          sessionId: resolvedSessionId,
          sessionParams: resolvedSessionParams,
          sessionDisplayId: resolvedSessionId,
        }
      : {};
    const quotaExhausted = CURSOR_QUOTA_EXHAUSTED_RE.test(
      `${parsedError}\n${attempt.proc.stdout}\n${attempt.proc.stderr}`,
    );
    const shouldClearSession = clearSessionWhenMissing && !resultSessionId;
    const networkSuspension = classifyAgentRuntimeNetworkFailure({
      errorCode: failed && quotaExhausted ? "cursor_quota_exhausted" : null,
      message: fallbackErrorMessage,
      stdout: attempt.proc.stdout,
      stderr: attempt.proc.stderr,
      provider: providerFromModel,
      model,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      modelOutputObserved: attempt.parsed.modelOutputObserved,
      toolActivityObserved: attempt.parsed.toolActivityObserved,
      terminalEventObserved: Boolean(attempt.parsed.errorMessage) || Boolean(attempt.proc.exitCode === 0),
    });

    return {
      exitCode: attempt.proc.exitCode,
      signal: attempt.proc.signal,
      timedOut: false,
      errorMessage:
        !failed
          ? null
          : fallbackErrorMessage,
      errorCode: failed && quotaExhausted ? "cursor_quota_exhausted" : null,
      usage: attempt.parsed.usage,
      ...sessionFields,
      provider: providerFromModel,
      biller: resolveCursorBiller(runtimeEnv, billingType, providerFromModel),
      model,
      billingType,
      costUsd: attempt.parsed.costUsd,
      resultJson: {
        stdout: attempt.proc.stdout,
        stderr: attempt.proc.stderr,
      },
      summary: attempt.parsed.summary,
      clearSession: shouldClearSession,
      ...(networkSuspension ? { networkSuspension } : {}),
    };
  };

  const initial = await runAttempt(sessionId);
  if (
    sessionId &&
    !initial.proc.timedOut &&
    (initial.proc.exitCode ?? 0) !== 0 &&
    isCursorUnknownSessionError(initial.proc.stdout, initial.proc.stderr)
  ) {
    await onLog(
      "stdout",
      `[rudder] Cursor resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
    );
    const retry = await runAttempt(null);
    return toResult(retry, true);
  }

  return toResult(initial);
}
