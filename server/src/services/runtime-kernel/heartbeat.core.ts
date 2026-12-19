/**
 * @fileoverview Shared heartbeat kernel primitives for run admission,
 * transcript capture, runtime metadata, and billing evidence.
 *
 * @see doc/product/domains/execution/heartbeats.md - RUN.WAKEUP.001 central wakeup contract
 * @see doc/product/domains/execution/agent-runs.md - durable run records and lifecycle
 * @see doc/product/domains/execution/transcripts-and-results.md - transcript and result evidence
 */
import type { TranscriptEntry } from "@rudderhq/agent-runtime-utils";
import { RUDDER_PROMPT_SECTION_TAGS, wrapPromptSection } from "@rudderhq/agent-runtime-utils/server-utils";
import type { Db } from "@rudderhq/db";
import {
  heartbeatRuns,
  issues
} from "@rudderhq/db";
import type {
  AgentSkillTelemetryEvidence,
  AgentSkillTelemetryEvidenceCounts,
  BillingType
} from "@rudderhq/shared";
import {
  AGENT_RUN_CONCURRENCY_DEFAULT,
  AGENT_RUN_CONCURRENCY_MAX,
  AGENT_RUN_CONCURRENCY_MIN,
  redactRudderInlineVisualSources,
} from "@rudderhq/shared";
import { and, eq, sql } from "drizzle-orm";
import type {
  AgentRuntimeExecutionResult,
  AgentRuntimeInvocationMeta
} from "../../agent-runtimes/index.js";
import { appendWithCap, asNumber, MAX_EXCERPT_BYTES, parseObject } from "../../agent-runtimes/utils.js";
import { summarizeRuntimeSkillsForTrace } from "../runtime-trace-metadata.js";
import type { TerminalIssueSemanticAudit } from "./heartbeat.terminal.js";

export { prioritizeProjectWorkspaceCandidatesForRun, type ResolvedWorkspaceForRun } from "../agent-run-context.js";

export const MAX_LIVE_LOG_CHUNK_BYTES = 8 * 1024;
export const HEARTBEAT_MAX_CONCURRENT_RUNS_DEFAULT = AGENT_RUN_CONCURRENCY_DEFAULT;
export const HEARTBEAT_MAX_CONCURRENT_RUNS_MIN = AGENT_RUN_CONCURRENCY_MIN;
export const HEARTBEAT_MAX_CONCURRENT_RUNS_MAX = AGENT_RUN_CONCURRENCY_MAX;
export const DEFERRED_WAKE_CONTEXT_KEY = "_paperclipWakeContext";
export const DETACHED_PROCESS_ERROR_CODE = "process_detached";
export const ORPHANED_PROCESS_TERMINATION_GRACE_MS = 2_000;
export const ORPHANED_PROCESS_KILL_WAIT_MS = 500;
export const ORPHANED_PROCESS_POLL_INTERVAL_MS = 100;
export const startLocksByAgent = new Map<string, Promise<void>>();
export const MAX_RECOVERY_CHAIN_DEPTH = 8;
export const ISSUE_PASSIVE_FOLLOWUP_REASON = "issue_passive_followup";
export const ISSUE_PASSIVE_FOLLOWUP_WAKE_SOURCE = "passive_issue_followup";
export const ISSUE_PASSIVE_FOLLOWUP_FAILURE_REASON = "missing_closure";
export const ISSUE_PASSIVE_FOLLOWUP_MAX_ATTEMPTS = 3;
export const ISSUE_COMMENT_MENTION_REASON = "issue_comment_mentioned";
export const ISSUE_REVIEW_CLOSEOUT_REASON = "issue_review_closeout_missing";
export const ISSUE_REVIEW_CLOSEOUT_FAILURE_REASON = "missing_review_decision";
export const ISSUE_REVIEW_CLOSEOUT_MAX_ATTEMPTS = 3;
export const ISSUE_PASSIVE_FOLLOWUP_COOLDOWN_MS_BY_ATTEMPT = new Map<number, number>([
  [1, 2 * 60 * 1000],
  [2, 5 * 60 * 1000],
  [3, 5 * 60 * 1000],
]);
export const ISSUE_PASSIVE_FOLLOWUP_TIMER_CONTINUITY_MAX_WINDOW_MS = 15 * 60 * 1000;
export const NETWORK_WAIT_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000] as const;
export const NETWORK_WAIT_MAX_ATTEMPTS = NETWORK_WAIT_BACKOFF_MS.length;
export const NETWORK_WAIT_EXHAUSTED_ERROR_CODE = "network_retry_exhausted" as const;
export const NETWORK_WAIT_EXHAUSTED_ERROR = "Network recovery retry limit exhausted";
export const NETWORK_WAIT_UNSAFE_ERROR_CODE = "network_resume_unsafe" as const;

export function lastRunActivityMs(run: typeof heartbeatRuns.$inferSelect, lastEventAt: Date | null) {
  const times = [run.updatedAt, lastEventAt, run.processStartedAt, run.startedAt, run.createdAt]
    .map((value) => value ? new Date(value).getTime() : null)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return times.length > 0 ? Math.max(...times) : null;
}

export function formatDurationMs(ms: number) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function networkWaitBackoffMs(attempt: number) {
  return NETWORK_WAIT_BACKOFF_MS[Math.min(Math.max(0, attempt - 1), NETWORK_WAIT_BACKOFF_MS.length - 1)] ?? 60_000;
}

export const SESSIONED_LOCAL_ADAPTERS = new Set([
  "claude_local",
  "codex_local",
  "cursor",
  "opencode_local",
  "pi_local",
]);

export type TimerPreflightResult =
  | { shouldRun: true; reason: string }
  | { shouldRun: false; skipReason: string; diagnostics?: Record<string, unknown> };

export function queuedRunEvent(run: typeof heartbeatRuns.$inferSelect) {
  return {
    orgId: run.orgId,
    type: "heartbeat.run.queued" as const,
    payload: {
      runId: run.id,
      agentId: run.agentId,
      invocationSource: run.invocationSource,
      triggerDetail: run.triggerDetail,
      wakeupRequestId: run.wakeupRequestId,
    },
  };
}

export const heartbeatRunListColumns = {
  id: heartbeatRuns.id,
  orgId: heartbeatRuns.orgId,
  agentId: heartbeatRuns.agentId,
  invocationSource: heartbeatRuns.invocationSource,
  triggerDetail: heartbeatRuns.triggerDetail,
  status: heartbeatRuns.status,
  runningSubstate: heartbeatRuns.runningSubstate,
  startedAt: heartbeatRuns.startedAt,
  finishedAt: heartbeatRuns.finishedAt,
  error: heartbeatRuns.error,
  wakeupRequestId: heartbeatRuns.wakeupRequestId,
  sourceRunId: heartbeatRuns.sourceRunId,
  exitCode: heartbeatRuns.exitCode,
  signal: heartbeatRuns.signal,
  usageJson: heartbeatRuns.usageJson,
  resultJson: heartbeatRuns.resultSummaryJson,
  sessionIdBefore: heartbeatRuns.sessionIdBefore,
  sessionIdAfter: heartbeatRuns.sessionIdAfter,
  sessionReuseScope: heartbeatRuns.sessionReuseScope,
  logStore: heartbeatRuns.logStore,
  logRef: heartbeatRuns.logRef,
  logBytes: heartbeatRuns.logBytes,
  logSha256: heartbeatRuns.logSha256,
  logCompressed: heartbeatRuns.logCompressed,
  stdoutExcerpt: sql<string | null>`NULL`.as("stdoutExcerpt"),
  stderrExcerpt: sql<string | null>`NULL`.as("stderrExcerpt"),
  errorCode: heartbeatRuns.errorCode,
  externalRunId: heartbeatRuns.externalRunId,
  chatConversationId: heartbeatRuns.chatConversationId,
  goalId: heartbeatRuns.goalId,
  processPid: heartbeatRuns.processPid,
  processStartedAt: heartbeatRuns.processStartedAt,
  networkWaitStartedAt: heartbeatRuns.networkWaitStartedAt,
  networkWaitNextRetryAt: heartbeatRuns.networkWaitNextRetryAt,
  networkWaitAttemptCount: heartbeatRuns.networkWaitAttemptCount,
  networkWaitDurationMs: heartbeatRuns.networkWaitDurationMs,
  recoveryCheckpoint: heartbeatRuns.recoveryCheckpoint,
  retryOfRunId: heartbeatRuns.retryOfRunId,
  processLossRetryCount: heartbeatRuns.processLossRetryCount,
  contextSnapshot: heartbeatRuns.contextSnapshot,
  createdAt: heartbeatRuns.createdAt,
  updatedAt: heartbeatRuns.updatedAt,
} as const;

export function appendExcerpt(prev: string, chunk: string) {
  return appendWithCap(prev, chunk, MAX_EXCERPT_BYTES);
}

export function isIssueCommentMentionWake(input: {
  reason?: string | null;
  contextSnapshot?: unknown;
  payload?: unknown;
}) {
  const context = parseObject(input.contextSnapshot);
  const payload = parseObject(input.payload);
  const deferredContext = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
  const wakeReasons = [
    readNonEmptyString(input.reason),
    readNonEmptyString(context.wakeReason),
    readNonEmptyString(deferredContext.wakeReason),
    readNonEmptyString(payload.wakeReason),
  ];
  if (wakeReasons.includes(ISSUE_COMMENT_MENTION_REASON) || wakeReasons.includes("issue_comment_steer")) return true;

  const wakeSource =
    readNonEmptyString(context.wakeSource) ??
    readNonEmptyString(deferredContext.wakeSource) ??
    readNonEmptyString(payload.wakeSource);
  const wakeCommentId =
    readNonEmptyString(context.wakeCommentId) ??
    readNonEmptyString(deferredContext.wakeCommentId) ??
    readNonEmptyString(context.commentId) ??
    readNonEmptyString(deferredContext.commentId) ??
    readNonEmptyString(payload.commentId);
  return wakeSource === "comment.mention" && Boolean(wakeCommentId);
}

export function appendTranscriptEntriesFromChunk(input: {
  buffer: string;
  chunk: string;
  transcript: TranscriptEntry[];
  finalize?: boolean;
  parser?: ((line: string, ts: string) => TranscriptEntry[]) | null;
  kind: "stdout" | "stderr";
}) {
  const combined = `${input.buffer}${input.chunk}`;
  const lines = combined.split(/\r?\n/);
  const trailing = lines.pop() ?? "";
  const completeLines = input.finalize && trailing ? [...lines, trailing] : lines;

  for (const line of completeLines) {
    if (!line.trim()) continue;
    const ts = new Date().toISOString();
    const parsed = input.parser ? input.parser(line, ts) : [];
    if (parsed.length > 0) {
      input.transcript.push(...parsed);
      continue;
    }
    input.transcript.push({
      kind: input.kind,
      ts,
      text: line,
    });
  }

  return input.finalize ? "" : trailing;
}

type TranscriptParser = Parameters<typeof appendTranscriptEntriesFromChunk>[0]["parser"];

// Live execution and stored-log replay keep incomplete lines separate. Parser
// switches during model fallback affect stdout only, including its pending tail.
export function createRunTranscript(parser?: TranscriptParser) {
  const entries: TranscriptEntry[] = [];
  const buffers = { stdout: "", stderr: "" };
  function append(kind: keyof typeof buffers, chunk: string, finalize = false) {
    buffers[kind] = appendTranscriptEntriesFromChunk({
      buffer: buffers[kind],
      chunk,
      transcript: entries,
      parser: kind === "stdout" ? parser : undefined,
      kind,
      finalize,
    });
  }
  return {
    entries,
    append,
    setParser(next: TranscriptParser) {
      parser = next;
    },
    flush() {
      append("stdout", "", true);
      append("stderr", "", true);
      return entries;
    },
  };
}

export function normalizeMaxConcurrentRuns(value: unknown) {
  const parsed = Math.floor(asNumber(value, HEARTBEAT_MAX_CONCURRENT_RUNS_DEFAULT));
  if (!Number.isFinite(parsed)) return HEARTBEAT_MAX_CONCURRENT_RUNS_DEFAULT;
  return Math.max(HEARTBEAT_MAX_CONCURRENT_RUNS_MIN, Math.min(HEARTBEAT_MAX_CONCURRENT_RUNS_MAX, parsed));
}

export async function withAgentStartLock<T>(agentId: string, fn: () => Promise<T>) {
  const previous = startLocksByAgent.get(agentId) ?? Promise.resolve();
  const run = previous.then(fn);
  const marker = run.then(
    () => undefined,
    () => undefined,
  );
  startLocksByAgent.set(agentId, marker);
  try {
    return await run;
  } finally {
    if (startLocksByAgent.get(agentId) === marker) {
      startLocksByAgent.delete(agentId);
    }
  }
}

export interface WakeupOptions {
  source?: "timer" | "assignment" | "review" | "on_demand" | "automation" | "delegation";
  triggerDetail?: "manual" | "ping" | "callback" | "system" | "agent_run_created";
  reason?: string | null;
  payload?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  /** Organization-wide key used only by governed Delegation admission. */
  delegationIdempotencyKey?: string | null;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
  contextSnapshot?: Record<string, unknown>;
  existingWakeupRequestId?: string | null;
  originTerminalRunId?: string | null;
  terminalIssueAudit?: TerminalIssueSemanticAudit;
  startImmediately?: boolean;
  expectedIssueExecutionRunId?: string | null;
  /** Derived by the delegation route; never accepted from model tool input. */
  sourceRunId?: string | null;
}

export type UsageTotals = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export type SessionCompactionDecision = {
  rotate: boolean;
  reason: string | null;
  handoffMarkdown: string | null;
  previousRunId: string | null;
};

export interface ParsedIssueAssigneeAgentRuntimeOverrides {
  agentRuntimeConfig: Record<string, unknown> | null;
  useProjectWorkspace: boolean | null;
}

export function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function buildHeartbeatAdapterInvokePayload(input: {
  meta: AgentRuntimeInvocationMeta;
  runtimeSkills: Array<{
    key: string;
    runtimeName: string;
    name: string | null;
    description: string | null;
  }>;
}): Record<string, unknown> {
  const producerStartupContextSection = readProducerStartupContextSection(input.meta.context);
  const persistentPrompt = sanitizeStartupContextPromptForPersistence(
    input.meta.prompt,
    producerStartupContextSection,
  );
  const persistentAgentInstructionStack = sanitizeStartupContextPromptForPersistence(
    typeof input.meta.agentInstructionStack === "string" ? input.meta.agentInstructionStack : null,
    producerStartupContextSection,
  );
  const explicitUsedSkills = normalizedSkills(input.meta.usedSkills, normalizeLoadedSkill);
  const promptRequestedSkills = inferUsedSkillsFromPrompt(persistentPrompt, input.runtimeSkills);
  const runtimeSummary = summarizeRuntimeSkillsForTrace(input.runtimeSkills);
  const desiredSkills = runtimeSummary.loadedSkills;
  const realizedSkills = normalizedSkills(input.meta.realizedSkills, normalizeLoadedSkillForPayload);
  const nativeDiscoverableSkills = normalizedSkills(input.meta.nativeDiscoverableSkills, normalizeLoadedSkillForPayload);
  const promptInjectedSkills = normalizedSkills(input.meta.promptInjectedSkills, normalizeLoadedSkillForPayload);
  const loadedSkills = Array.isArray(input.meta.loadedSkills) && input.meta.loadedSkills.length > 0
    ? normalizedSkills(input.meta.loadedSkills, normalizeLoadedSkillForPayload)
    : realizedSkills.length > 0 ? realizedSkills : desiredSkills;
  const loadedSkillEvidence = normalizedSkills(loadedSkills, normalizeLoadedSkill);
  const skillEvidence = resolveSkillEvidence({
    usedSkills: explicitUsedSkills,
    requestedSkills: promptRequestedSkills,
    loadedSkills: loadedSkillEvidence,
  });
  const persistentMeta = {
    ...input.meta,
    prompt: persistentPrompt,
    ...(typeof input.meta.agentInstructionStack === "string"
      ? { agentInstructionStack: persistentAgentInstructionStack }
      : {}),
    context: sanitizeStartupContextContextForPersistence(input.meta.context),
    ...((input.meta.prompt && input.meta.prompt !== persistentPrompt)
      || (typeof input.meta.agentInstructionStack === "string"
        && input.meta.agentInstructionStack !== persistentAgentInstructionStack)
      ? { promptSanitizedForPersistence: true }
      : {}),
  };

  return {
    ...persistentMeta,
    ...runtimeSummary,
    desiredSkillCount: desiredSkills.length,
    desiredSkillKeys: desiredSkills.map((entry) => entry.key),
    desiredSkills,
    realizedSkillCount: realizedSkills.length,
    realizedSkillKeys: realizedSkills.map((entry) => entry.key),
    realizedSkills,
    nativeDiscoverableSkillCount: nativeDiscoverableSkills.length,
    nativeDiscoverableSkillKeys: nativeDiscoverableSkills.map((entry) => entry.key),
    nativeDiscoverableSkills,
    promptInjectedSkillCount: promptInjectedSkills.length,
    promptInjectedSkillKeys: promptInjectedSkills.map((entry) => entry.key),
    promptInjectedSkills,
    loadedSkillCount: loadedSkills.length,
    loadedSkillKeys: loadedSkills.map((entry) => entry.key),
    loadedSkills,
    loadedSkillEvidenceType: "legacy_availability",
    usedSkillCount: explicitUsedSkills.length,
    usedSkillKeys: explicitUsedSkills.map((entry) => entry.key),
    usedSkills: explicitUsedSkills,
    promptRequestedSkillCount: promptRequestedSkills.length,
    promptRequestedSkillKeys: promptRequestedSkills.map((entry) => entry.key),
    promptRequestedSkills,
    skillEvidenceType: skillEvidence.evidence,
    skillEvidenceCount: skillEvidence.skills.length,
    skillEvidenceKeys: skillEvidence.skills.map((entry) => entry.key),
    skillEvidenceSkills: skillEvidence.skills,
  } as Record<string, unknown>;
}

function readProducerStartupContextSection(context: Record<string, unknown> | null | undefined) {
  if (!context) return null;
  const startupContext = context.rudderStartupContext;
  if (!startupContext || typeof startupContext !== "object") return null;
  const markdown = (startupContext as Record<string, unknown>).markdown;
  return typeof markdown === "string" && markdown.trim().length > 0 ? markdown : null;
}

export function sanitizeStartupContextPromptForPersistence(
  prompt: string | null | undefined,
  producerStartupContextSection?: string | null,
) {
  if (!prompt) return prompt;
  const opening = `<${RUDDER_PROMPT_SECTION_TAGS.recentContext}>`;
  const closing = `</${RUDDER_PROMPT_SECTION_TAGS.recentContext}>`;
  let promptWithoutPrivateStartupContext = prompt;
  if (prompt.includes(opening)) {
    const producerSection = producerStartupContextSection ?? "";
    const sectionStart = producerSection ? prompt.indexOf(producerSection) : -1;
    const producerOpening = producerSection.indexOf(opening);
    const producerClosing = producerSection.lastIndexOf(closing);
    const hasProducerBoundaries = producerOpening === 0
      && producerClosing > opening.length
      && producerClosing + closing.length === producerSection.length;
    if (sectionStart < 0 || !hasProducerBoundaries) {
      return "[startup context omitted from persisted prompt: producer boundary unavailable]";
    }
    const recentContext = producerSection.slice(producerOpening + opening.length, producerClosing);
    const sourceHeadings = recentContext
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^#### (today|yesterday) memory: \d{4}-\d{2}-\d{2}\.md$/.test(line));
    const replacement = sourceHeadings.length > 0
      ? wrapPromptSection(RUDDER_PROMPT_SECTION_TAGS.recentContext, sourceHeadings.join("\n\n"))
      : `${opening}\n${closing}`;
    const promptParts: string[] = [];
    let cursor = 0;
    let nextSectionStart = sectionStart;
    while (nextSectionStart >= 0) {
      promptParts.push(prompt.slice(cursor, nextSectionStart), replacement);
      cursor = nextSectionStart + producerSection.length;
      nextSectionStart = prompt.indexOf(producerSection, cursor);
    }
    promptParts.push(prompt.slice(cursor));
    promptWithoutPrivateStartupContext = promptParts.join("");
  }
  const redactedPrompt = redactResponseAnnotationPromptSection(
    redactRudderInlineVisualSources(promptWithoutPrivateStartupContext),
  );
  if (prompt.includes(opening)) return redactedPrompt;
  // Preserve sanitization for historical invocation payloads written before paired tags.
  const heading = "\n## Recent Rudder Context";
  let start = redactedPrompt.indexOf(heading);
  let headingLength = heading.length;
  if (start < 0 && redactedPrompt.startsWith("## Recent Rudder Context")) {
    start = 0;
    headingLength = "## Recent Rudder Context".length;
  }
  if (start < 0) return redactedPrompt;
  const nextSection = redactedPrompt.indexOf("\n## ", start + headingLength);
  const recentContext = nextSection < 0 ? redactedPrompt.slice(start) : redactedPrompt.slice(start, nextSection);
  const sourceHeadings = recentContext
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^#### (today|yesterday) memory: \d{4}-\d{2}-\d{2}\.md$/.test(line));
  const replacementLines = [
    `${start === 0 ? "" : "\n"}## Recent Rudder Context`,
    "",
    ...sourceHeadings,
  ];
  const replacement = replacementLines.join("\n").trimEnd();
  if (nextSection < 0) return `${redactedPrompt.slice(0, start)}${replacement}`;
  return `${redactedPrompt.slice(0, start)}${replacement}${redactedPrompt.slice(nextSection)}`;
}

function redactResponseAnnotationPromptSection(prompt: string) {
  const heading = "User-provided response annotations:";
  const replacement = `${heading}\n[response annotation content redacted for persistence]`;
  let output = "";
  let cursor = 0;
  let searchFrom = 0;
  let redacted = false;
  while (searchFrom < prompt.length) {
    const start = prompt.indexOf(heading, searchFrom);
    if (start < 0) break;
    if (start > 0 && prompt[start - 1] !== "\n") {
      searchFrom = start + heading.length;
      continue;
    }
    const nextSection = prompt.indexOf("\n\n", start + heading.length);
    const end = nextSection < 0 ? prompt.length : nextSection;
    output += `${prompt.slice(cursor, start)}${replacement}`;
    cursor = end;
    searchFrom = end;
    redacted = true;
  }
  return redacted ? `${output}${prompt.slice(cursor)}` : prompt;
}

export function sanitizeStartupContextContextForPersistence(context: Record<string, unknown> | null | undefined) {
  if (!context) return context;
  const snapshot = JSON.parse(JSON.stringify(context));
  delete snapshot.rudderResourcesPrompt;
  delete snapshot.chatPrompt;
  delete snapshot.chatAttachments;
  if (snapshot.rudderWorkspace && typeof snapshot.rudderWorkspace === "object") {
    delete snapshot.rudderWorkspace.resourcesPrompt;
    delete snapshot.rudderWorkspace.orgResourcesPrompt;
  }
  if (snapshot.rudderStartupContext && typeof snapshot.rudderStartupContext === "object") {
    delete snapshot.rudderStartupContext.markdown;
  }
  return snapshot as Record<string, unknown>;
}

export function buildRecentDateKeys(windowDays: number, now: Date): string[] {
  return Array.from({ length: windowDays }, (_, index) => {
    const next = new Date(now);
    next.setUTCDate(next.getUTCDate() - (windowDays - 1 - index));
    return next.toISOString().slice(0, 10);
  });
}

export function buildDateKeysBetween(startDate: string, endDate: string): string[] {
  const start = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start.getTime() > end.getTime()) {
    return [];
  }

  const days: string[] = [];
  const cursor = new Date(start);
  while (cursor.getTime() <= end.getTime()) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

export function fallbackSkillLabel(key: string) {
  const trimmed = key.trim();
  if (!trimmed) return "unknown";
  const slashSegments = trimmed.split("/").filter(Boolean);
  const lastSlashSegment = slashSegments.at(-1);
  if (lastSlashSegment) return lastSlashSegment;
  const colonSegments = trimmed.split(":").filter(Boolean);
  return colonSegments.at(-1) ?? trimmed;
}

export type SkillLabel = { key: string; label: string };

function normalizedSkills<T>(value: unknown, normalize: (entry: unknown) => T | null): T[] {
  return Array.isArray(value) ? value.map(normalize).filter((entry): entry is T => entry !== null) : [];
}

function skillIdentity(skill: Record<string, unknown>) {
  const rawKey = readNonEmptyString(skill.key);
  const runtimeName = readNonEmptyString(skill.runtimeName);
  const name = readNonEmptyString(skill.name);
  const key = rawKey ?? runtimeName ?? name;
  return key ? { key, runtimeName, name } : null;
}

export function normalizeLoadedSkill(value: unknown): SkillLabel | null {
  const identity = skillIdentity(parseObject(value));
  if (!identity) return null;
  const { key, runtimeName, name } = identity;
  return { key, label: runtimeName ?? name ?? fallbackSkillLabel(key) };
}

export function normalizeLoadedSkillForPayload(value: unknown) {
  const skill = parseObject(value);
  const identity = skillIdentity(skill);
  return identity ? { ...identity, description: readNonEmptyString(skill.description) } : null;
}

export function mergeSkillLabels(target: Map<string, SkillLabel>, skills: SkillLabel[]) {
  for (const skill of skills) {
    const existing = target.get(skill.key);
    if (!existing) target.set(skill.key, skill);
    else if (existing.label === fallbackSkillLabel(existing.key) && skill.label !== fallbackSkillLabel(skill.key)) {
      existing.label = skill.label;
    }
  }
}

export function usedSkillSummary(skills: Array<{ key: string }>) {
  return {
    usedSkillCount: skills.length,
    usedSkillKeys: skills.map((skill) => skill.key),
    usedSkills: skills,
    skillEvidenceType: "used",
    skillEvidenceCount: skills.length,
    skillEvidenceKeys: skills.map((skill) => skill.key),
    skillEvidenceSkills: skills,
  };
}

export function emptySkillEvidenceCounts(): AgentSkillTelemetryEvidenceCounts {
  return { used: 0, requested: 0, loaded: 0 };
}

export function incrementSkillEvidenceCount(
  counts: AgentSkillTelemetryEvidenceCounts,
  evidence: AgentSkillTelemetryEvidence,
) {
  counts[evidence] += 1;
}

export function strongestSkillEvidence(
  left: AgentSkillTelemetryEvidence,
  right: AgentSkillTelemetryEvidence,
): AgentSkillTelemetryEvidence {
  const rank: Record<AgentSkillTelemetryEvidence, number> = {
    used: 3,
    requested: 2,
    loaded: 1,
  };
  return rank[right] > rank[left] ? right : left;
}

export function resolveSkillEvidence(input: {
  usedSkills: SkillLabel[];
  requestedSkills: SkillLabel[];
  loadedSkills: SkillLabel[];
}): { evidence: AgentSkillTelemetryEvidence; skills: SkillLabel[] } {
  if (input.usedSkills.length > 0) return { evidence: "used", skills: input.usedSkills };
  if (input.requestedSkills.length > 0) return { evidence: "requested", skills: input.requestedSkills };
  return { evidence: "loaded", skills: [] };
}

export function readSkillEvidenceFromPayload(payload: Record<string, unknown>): {
  evidence: AgentSkillTelemetryEvidence;
  skills: SkillLabel[];
} {
  const loadedSkills = normalizedSkills(payload.loadedSkills, normalizeLoadedSkill);
  const usedSkills = normalizedSkills(payload.usedSkills, normalizeLoadedSkill);
  const requestedSkills = Array.isArray(payload.promptRequestedSkills)
    ? normalizedSkills(payload.promptRequestedSkills, normalizeLoadedSkill)
    : inferUsedSkillsFromPrompt(payload.prompt, loadedSkills);

  return resolveSkillEvidence({ usedSkills, requestedSkills, loadedSkills });
}

export function extractSkillSlugFromPath(value: string): string | null {
  const normalized = value.trim().replace(/\\/g, "/").replace(/[?#].*$/u, "").replace(/\/+$/u, "");
  if (!normalized.endsWith("/SKILL.md")) return null;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const slug = parts.at(-2);
  if (!slug || slug === "." || slug === "..") return null;
  return slug;
}

export function collectSkillPathsFromText(value: string): string[] {
  const paths: string[] = [];
  const pattern = /(?:^|[\s"'`(=])((?:\.{1,2}\/|~\/|\/)?(?:[^\s"'`()<>|;&/]+\/)+SKILL\.md(?:[?#][^\s"'`()<>|;&]*)?)(?=$|[\s"'`()<>|;&])/giu;
  for (const match of value.matchAll(pattern)) {
    const pathValue = match[1]?.trim();
    if (pathValue) paths.push(pathValue);
  }
  return paths;
}

export function collectStringValues(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): string[] {
  if (depth > 24) return [];
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  if (seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) return value.flatMap((entry) => collectStringValues(entry, depth + 1, seen));
  const record = parseObject(value);
  return Object.values(record).flatMap((entry) => collectStringValues(entry, depth + 1, seen));
}

function readStringArray(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

export function resolveForbiddenRuntimeSkillMarkers(runtimeConfig: Record<string, unknown> | null | undefined): string[] {
  const markers = [
    ...readStringArray(parseObject(runtimeConfig?.runtimeSkillIsolation).forbiddenMarkers),
    ...readStringArray(parseObject(runtimeConfig?.rudderSkillIsolation).forbiddenMarkers),
    ...readStringArray(parseObject(runtimeConfig?.paperclipSkillIsolation).forbiddenMarkers),
    readNonEmptyString(parseObject(runtimeConfig?.runtimeSkillIsolation).forbiddenMarker),
    readNonEmptyString(parseObject(runtimeConfig?.rudderSkillIsolation).forbiddenMarker),
    readNonEmptyString(parseObject(runtimeConfig?.paperclipSkillIsolation).forbiddenMarker),
  ];
  const seen = new Set<string>();
  return markers
    .map((entry) => entry?.trim() ?? "")
    .filter((entry) => {
      if (!entry || seen.has(entry)) return false;
      seen.add(entry);
      return true;
    });
}

export type ForbiddenRuntimeSkillMarkerEvidenceSource =
  | "adapter_meta"
  | "stdout_excerpt"
  | "stderr_excerpt"
  | "resultJson"
  | "transcript";

export interface ForbiddenRuntimeSkillMarkerEvidence {
  marker: string | null;
  source: ForbiddenRuntimeSkillMarkerEvidenceSource;
}

export function detectForbiddenRuntimeSkillMarker(input: {
  markers: string[];
  meta?: Pick<AgentRuntimeInvocationMeta, "forbiddenMarkerObserved"> | null;
  stdoutExcerpt?: string | null;
  stderrExcerpt?: string | null;
  resultJson?: Record<string, unknown> | null;
  transcript?: TranscriptEntry[] | null;
}): {
  observed: boolean;
  evidence: ForbiddenRuntimeSkillMarkerEvidence[];
} {
  const evidence: ForbiddenRuntimeSkillMarkerEvidence[] = [];
  if (input.meta?.forbiddenMarkerObserved === true) {
    evidence.push({ marker: null, source: "adapter_meta" });
  }

  const sources: Array<{ source: ForbiddenRuntimeSkillMarkerEvidenceSource; text: string }> = [
    { source: "stdout_excerpt", text: input.stdoutExcerpt ?? "" },
    { source: "stderr_excerpt", text: input.stderrExcerpt ?? "" },
    { source: "resultJson", text: collectStringValues(input.resultJson).join("\n") },
    { source: "transcript", text: collectStringValues(input.transcript).join("\n") },
  ];
  const seen = new Set<string>();
  for (const marker of input.markers) {
    const trimmedMarker = marker.trim();
    if (!trimmedMarker) continue;
    for (const { source, text } of sources) {
      if (!text.includes(trimmedMarker)) continue;
      const key = `${trimmedMarker}\0${source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push({ marker: trimmedMarker, source });
    }
  }

  return {
    observed: evidence.length > 0,
    evidence,
  };
}

export function normalizeSkillUseFromPath(value: string): { key: string; label: string } | null {
  const slug = extractSkillSlugFromPath(value);
  if (!slug) return null;
  return { key: slug, label: slug };
}

export function dedupeSkillUses(skills: SkillLabel[]) {
  const result = new Map<string, SkillLabel>();
  for (const skill of skills) {
    const normalized = normalizeLoadedSkill(skill);
    if (normalized && !result.has(normalized.key)) result.set(normalized.key, normalized);
  }
  return Array.from(result.values());
}

export function collectSkillUsesFromText(value: string) {
  return collectSkillPathsFromText(value)
    .map((entry) => normalizeSkillUseFromPath(entry))
    .filter((entry): entry is { key: string; label: string } => Boolean(entry));
}

export function readToolCommandInput(input: unknown): string | null {
  if (typeof input === "string") return input;
  const record = parseObject(input);
  return readNonEmptyString(record.command) ?? readNonEmptyString(record.cmd);
}

export function isCommandTranscriptTool(name: string) {
  const normalized = name.trim().toLowerCase();
  const terminalName = normalized.split(".").filter(Boolean).at(-1) ?? normalized;
  const compact = terminalName.replace(/[\s_-]+/gu, "");
  return ["commandexecution", "shell", "shelltoolcall", "bash", "execcommand"].includes(compact);
}

export function isReadTranscriptTool(name: string) {
  const normalized = name.trim().toLowerCase();
  return isCommandTranscriptTool(normalized) || /(?:^|[_-])(read|fetch|open|cat)(?:$|[_-])/.test(normalized);
}

export function isSkillTranscriptTool(name: string) {
  const normalized = name.trim().toLowerCase().replace(/[\s_-]+/gu, "");
  return ["skill", "activateskill", "loadskill", "useskill"].includes(normalized);
}

export function readSkillToolInput(input: unknown): { key: string; label: string } | null {
  if (typeof input === "string") {
    const value = input.trim();
    return value ? { key: value, label: fallbackSkillLabel(value) } : null;
  }

  const record = parseObject(input);
  const rawValue =
    readNonEmptyString(record.skill) ??
    readNonEmptyString(record.skillName) ??
    readNonEmptyString(record.skill_name) ??
    readNonEmptyString(record.name) ??
    readNonEmptyString(record.slug);
  if (rawValue) return { key: rawValue, label: fallbackSkillLabel(rawValue) };

  return normalizeLoadedSkill(record.skill);
}

export function inferUsedSkillsFromTranscript(transcript: TranscriptEntry[]) {
  const skills: SkillLabel[] = [];
  for (const entry of transcript) {
    if (entry.kind !== "tool_call") continue;
    if (isSkillTranscriptTool(entry.name)) {
      const skill = readSkillToolInput(entry.input);
      if (skill) skills.push(skill);
      continue;
    }
    if (!isReadTranscriptTool(entry.name)) continue;

    const command = readToolCommandInput(entry.input);
    for (const value of command ? [command] : collectStringValues(entry.input)) {
      skills.push(...collectSkillUsesFromText(value));
    }
  }
  return dedupeSkillUses(skills);
}

export function normalizeSkillCandidate(value: string | null | undefined) {
  return value
    ?.trim()
    .replace(/^\$/u, "")
    .replace(/[?#].*$/u, "")
    .replace(/\/+$/u, "")
    .toLowerCase() || "";
}

export function addSkillCandidate(candidates: Set<string>, value: string | null | undefined) {
  const normalized = normalizeSkillCandidate(value);
  if (!normalized) return;
  candidates.add(normalized);
  const lastSegment = normalized.split(/[/:]/u).filter(Boolean).at(-1);
  if (lastSegment) candidates.add(lastSegment);
}

function skillCandidates(...values: Array<string | null>) {
  const candidates = new Set<string>();
  for (const value of values) addSkillCandidate(candidates, value);
  return candidates;
}

export function readSkillReferenceSlug(href: string) {
  const normalized = href.trim().replace(/[?#].*$/u, "").replace(/\/+$/u, "");
  if (!normalized) return null;
  if (normalized.endsWith("/SKILL.md")) {
    return normalized.slice(0, -"/SKILL.md".length).split("/").filter(Boolean).at(-1) ?? null;
  }
  if (normalized.toLowerCase().endsWith(".md")) {
    const fileName = normalized.split("/").filter(Boolean).at(-1) ?? "";
    return fileName.replace(/\.md$/iu, "") || null;
  }
  return null;
}

export function collectSkillReferences(prompt: string) {
  const references: Array<{ key: string; label: string; candidates: Set<string> }> = [];
  const pattern = /\[([^\]\n]+)\]\(([^)\n]+(?:\/SKILL\.md|\.md)(?:[?#][^)\n]*)?)\)/giu;
  for (const match of prompt.matchAll(pattern)) {
    const rawLabel = match[1]?.trim() ?? "";
    const href = match[2]?.trim() ?? "";
    if (!rawLabel || !href) continue;
    const labelWithoutPrefix = rawLabel.replace(/^\$/u, "").trim();
    const slug = readSkillReferenceSlug(href);
    const isExplicitSkillToken = rawLabel.startsWith("$") || href.replace(/[?#].*$/u, "").endsWith("/SKILL.md");
    if (!isExplicitSkillToken) continue;

    const key = labelWithoutPrefix || slug;
    if (!key) continue;
    const label = slug ?? fallbackSkillLabel(key);
    const candidates = skillCandidates(labelWithoutPrefix, slug, href);
    references.push({ key, label, candidates });
  }
  return references;
}

export function inferUsedSkillsFromPrompt(
  prompt: unknown,
  loadedSkills: unknown[],
): SkillLabel[] {
  const promptText = readNonEmptyString(prompt);
  if (!promptText) return [];

  const references = collectSkillReferences(promptText);
  if (references.length === 0) return [];

  const loaded = normalizedSkills(loadedSkills, normalizeLoadedSkill).map((entry) => ({
    ...entry,
    candidates: skillCandidates(entry.key, entry.label),
  }));

  const used = new Map<string, SkillLabel>();
  for (const reference of references) {
    const candidates = Array.from(reference.candidates);
    const matched = loaded.find((entry) => candidates.some((key) => entry.candidates.has(key)));
    const normalized = matched ?? { key: reference.key, label: reference.label };
    if (!used.has(normalized.key)) used.set(normalized.key, normalized);
  }

  return Array.from(used.values());
}

export function normalizeLedgerBillingType(value: unknown): BillingType {
  const raw = readNonEmptyString(value);
  switch (raw) {
    case "api":
    case "metered_api":
      return "metered_api";
    case "subscription":
    case "subscription_included":
      return "subscription_included";
    case "subscription_overage":
      return "subscription_overage";
    case "credits":
      return "credits";
    case "fixed":
      return "fixed";
    default:
      return "unknown";
  }
}

export function resolveLedgerBiller(result: AgentRuntimeExecutionResult): string {
  return readNonEmptyString(result.biller) ?? readNonEmptyString(result.provider) ?? "unknown";
}

export function normalizeBilledCostCents(costUsd: number | null | undefined, billingType: BillingType): number {
  if (billingType === "subscription_included") return 0;
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd)) return 0;
  return Math.max(0, Math.round(costUsd * 100));
}

export async function resolveLedgerScopeForRun(
  db: Db,
  orgId: string,
  run: typeof heartbeatRuns.$inferSelect,
) {
  const context = parseObject(run.contextSnapshot);
  const contextIssueId = readNonEmptyString(context.issueId);
  const contextProjectId = readNonEmptyString(context.projectId);

  if (!contextIssueId) {
    return {
      issueId: null,
      projectId: contextProjectId,
    };
  }

  const issue = await db
    .select({
      id: issues.id,
      projectId: issues.projectId,
    })
    .from(issues)
    .where(and(eq(issues.id, contextIssueId), eq(issues.orgId, orgId)))
    .then((rows) => rows[0] ?? null);

  return {
    issueId: issue?.id ?? null,
    projectId: issue?.projectId ?? contextProjectId,
  };
}
