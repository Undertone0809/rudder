import { redactTranscriptEntryPaths } from "@rudderhq/agent-runtime-utils";
import {
  decodeRunTranscriptEntry,
  isInternalChatTranscriptLifecycleEntry,
  type ChatStreamTranscriptEntry,
  type HeartbeatRun,
  type HeartbeatRunEvent,
} from "@rudderhq/shared";
import type { TranscriptEntry } from "../agent-runtimes";

interface RunDetailEventOptions {
  redactText?: (value: string) => string;
  redactValue?: <T>(value: T) => T;
}

export interface RunChatTranscriptTarget {
  conversationId: string;
  messageId: string;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function resolveRunChatTranscriptTarget(
  run: HeartbeatRun,
  events: readonly HeartbeatRunEvent[] = [],
): RunChatTranscriptTarget | null {
  const context = run.contextSnapshot;
  const conversationId = nonEmptyString(run.chatConversationId) ?? nonEmptyString(context?.conversationId);
  // Only an assistant message owns the persisted runtime transcript. The
  // initial messageId/userMessageId values identify the prompt, and querying
  // either one would silently return an empty transcript.
  const result = objectValue(run.resultJson);
  const finalization = objectValue(result?.nativeChatFinalization);
  const nativeResult = objectValue(finalization?.result);
  // Native runs publish their assistant projection after admission. Its run
  // identity is essential: a shared provider session can contain other turns.
  if (result && Object.prototype.hasOwnProperty.call(result, "nativeChatFinalization")) {
    if (nativeResult?.runId !== run.id) return null;
    const messageId = nonEmptyString(nativeResult.assistantMessageId);
    // An explicit null means this turn produced no assistant projection. Do
    // not replace that terminal fact with a stale context or event reference.
    return conversationId && messageId ? { conversationId, messageId } : null;
  }
  const terminalEvent = events.reduce<HeartbeatRunEvent | null>((latest, event) => {
    const payload = objectValue(event.payload);
    if (event.runId !== run.id || event.eventType !== "status" || payload?.runId !== run.id
      || !nonEmptyString(payload.assistantMessageId)) return latest;
    return !latest || event.seq > latest.seq ? event : latest;
  }, null);
  const messageId = nonEmptyString(context?.assistantMessageId)
    ?? nonEmptyString(objectValue(terminalEvent?.payload)?.assistantMessageId);
  if (!conversationId || !messageId) return null;
  return { conversationId, messageId };
}

export function chatTranscriptEntriesToRunTranscriptEntries(
  entries: ChatStreamTranscriptEntry[],
  censorUsernameInLogs: boolean,
): TranscriptEntry[] {
  return entries.map((entry) => redactTranscriptEntryPaths(
    entry as TranscriptEntry,
    { enabled: censorUsernameInLogs },
  ));
}

const OPERATOR_HIDDEN_RUN_EVENT_TYPES = new Set([
  "issue.execution_released",
]);

const INVOCATION_HIDDEN_RUN_EVENT_TYPES = new Set([
  ...OPERATOR_HIDDEN_RUN_EVENT_TYPES,
  "transcript.entry",
]);

function operatorHiddenRunEvent(event: HeartbeatRunEvent) {
  if (OPERATOR_HIDDEN_RUN_EVENT_TYPES.has(event.eventType)) return true;
  if (/(?:invocation|diagnostic|session)/iu.test(event.eventType)) return true;
  const payload = objectValue(event.payload);
  if (!payload) return false;
  if (payload.internal === true || payload.hidden === true || payload.private === true) return true;
  if (payload.visibility === "internal" || payload.visibility === "hidden") return true;
  const nestedEntry = objectValue(payload.entry);
  const candidate = payload.kind === "system" && typeof payload.text === "string"
    ? { kind: payload.kind, text: payload.text }
    : nestedEntry?.kind === "system" && typeof nestedEntry.text === "string"
      ? { kind: nestedEntry.kind, text: nestedEntry.text }
      : null;
  return candidate ? isInternalChatTranscriptLifecycleEntry(candidate) : false;
}

export function operatorVisibleInvocationRunEvents(
  events: HeartbeatRunEvent[],
): HeartbeatRunEvent[] {
  return events.filter((event) => !INVOCATION_HIDDEN_RUN_EVENT_TYPES.has(event.eventType));
}

function humanizeEventType(eventType: string): string {
  return eventType
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function eventTimestamp(event: HeartbeatRunEvent): string {
  if (event.createdAt instanceof Date) return event.createdAt.toISOString();
  const parsed = new Date(event.createdAt);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function objectValue(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function heartbeatRunEventTranscriptEntry(
  event: HeartbeatRunEvent,
  options: RunDetailEventOptions = {},
): TranscriptEntry | null {
  if (event.eventType !== "transcript.entry") return null;
  const redactValue = options.redactValue ?? (<T,>(value: T) => value);
  const payload = redactValue(event.payload);
  const fallbackTimestamp = eventTimestamp(event);
  const entry = decodeRunTranscriptEntry(payload, () => fallbackTimestamp);
  return entry ? { ...(entry as TranscriptEntry), sourceEntryId: String(event.id) } : null;
}

export function heartbeatRunEventText(
  event: HeartbeatRunEvent,
  options: RunDetailEventOptions = {},
): string {
  const redactText = options.redactText ?? ((value: string) => value);
  const redactValue = options.redactValue ?? (<T,>(value: T) => value);
  const message = typeof event.message === "string" && event.message.trim().length > 0
    ? redactText(event.message)
    : null;

  if (message) return message;

  if (event.payload) {
    const payload = redactValue(event.payload);
    try {
      return `${humanizeEventType(event.eventType)}: ${JSON.stringify(payload)}`;
    } catch {
      return humanizeEventType(event.eventType);
    }
  }

  return humanizeEventType(event.eventType);
}

export function heartbeatRunEventToTranscriptEntry(
  event: HeartbeatRunEvent,
  options: RunDetailEventOptions = {},
): TranscriptEntry {
  const embeddedTranscriptEntry = heartbeatRunEventTranscriptEntry(event, options);
  if (embeddedTranscriptEntry) return embeddedTranscriptEntry;

  const ts = eventTimestamp(event);
  const text = heartbeatRunEventText(event, options);

  if (event.stream === "stdout") {
    return { kind: "stdout", ts, text, sourceEntryId: String(event.id) };
  }

  if (event.stream === "stderr" || event.level === "error" || event.eventType === "error") {
    return { kind: "stderr", ts, text, sourceEntryId: String(event.id) };
  }

  return { kind: "system", ts, text, sourceEntryId: String(event.id) };
}

export function heartbeatRunEventsToTranscriptEntries(
  events: HeartbeatRunEvent[],
  options: RunDetailEventOptions = {},
): TranscriptEntry[] {
  const visibleEvents = events.filter((event) => !operatorHiddenRunEvent(event));
  const embeddedTranscriptEntries = visibleEvents.flatMap((event) => {
    const entry = heartbeatRunEventTranscriptEntry(event, options);
    return entry ? [entry] : [];
  });
  if (embeddedTranscriptEntries.length > 0) return embeddedTranscriptEntries;
  return visibleEvents.map((event) => heartbeatRunEventToTranscriptEntry(event, options));
}

export function mergeTranscriptEntries(
  transcriptEntries: TranscriptEntry[],
  eventEntries: TranscriptEntry[],
): TranscriptEntry[] {
  return [...transcriptEntries, ...eventEntries]
    .map((entry, index) => ({
      entry,
      index,
      time: Number.isFinite(Date.parse(entry.ts)) ? Date.parse(entry.ts) : Number.MAX_SAFE_INTEGER,
    }))
    .sort((left, right) => {
      if (left.time !== right.time) return left.time - right.time;
      return left.index - right.index;
    })
    .map(({ entry }) => entry);
}
