import { decodeRunTranscriptEntry, type HeartbeatRun, type HeartbeatRunEvent, type RunSummary, type RunSummaryPage } from "@rudderhq/shared";
import { diagnoseRun } from "../diagnosis.js";
import { getHistoricalTranscriptParser } from "../parsers.js";
import { buildTranscript, parseNdjsonLog } from "../transcript.js";
import type { ObservedRunDetail, RunDiagnosis, RunDiagnosisMode, RunExportRow } from "../types.js";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`Request failed (${response.status}) for ${url}`);
  }
  return response.json() as Promise<T>;
}

export async function listOrganizations(apiBaseUrl: string): Promise<Array<{ id: string; name: string }>> {
  return fetchJson<Array<{ id: string; name: string }>>(`${apiBaseUrl}/orgs`);
}

export async function listObservedRuns(
  apiBaseUrl: string,
  orgId: string,
  params?: URLSearchParams,
): Promise<RunExportRow[]> {
  const query = new URLSearchParams(params);
  query.set("projection", "full");
  return fetchJson<RunExportRow[]>(
    `${apiBaseUrl}/run-intelligence/orgs/${encodeURIComponent(orgId)}/runs?${query.toString()}`,
  );
}

export async function listObservedRunSummaries(
  apiBaseUrl: string,
  orgId: string,
  params?: URLSearchParams,
): Promise<RunSummaryPage> {
  const query = new URLSearchParams(params);
  query.set("projection", "summary");
  return fetchJson<RunSummaryPage>(
    `${apiBaseUrl}/run-intelligence/orgs/${encodeURIComponent(orgId)}/runs?${query.toString()}`,
  );
}

export async function getObservedRun(apiBaseUrl: string, runId: string): Promise<RunExportRow> {
  return fetchJson<RunExportRow>(
    `${apiBaseUrl}/run-intelligence/runs/${encodeURIComponent(runId)}?projection=full`,
  );
}

interface RunEventsPage {
  items: HeartbeatRunEvent[];
  page: {
    hasMore: boolean;
    nextCursor: string | null;
  };
}

interface RunLogPage {
  content: string;
  page: {
    eof: boolean;
    nextOffset: number | null;
  };
}

export async function getRunEvents(apiBaseUrl: string, runId: string): Promise<HeartbeatRunEvent[]> {
  const events: HeartbeatRunEvent[] = [];
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: "200", projection: "full" });
    if (cursor) query.set("cursor", cursor);
    const page = await fetchJson<RunEventsPage>(
      `${apiBaseUrl}/run-intelligence/runs/${encodeURIComponent(runId)}/events?${query.toString()}`,
    );
    events.push(...page.items);
    if (!page.page.hasMore || page.page.nextCursor === null) return events;
    cursor = page.page.nextCursor;
  } while (true);
}

export async function getRunLog(apiBaseUrl: string, runId: string): Promise<{ content: string }> {
  const chunks: string[] = [];
  let offset = 0;
  do {
    const page = await fetchJson<RunLogPage>(
      `${apiBaseUrl}/run-intelligence/runs/${encodeURIComponent(runId)}/log?offset=${offset}&limitBytes=1000000`,
    );
    chunks.push(page.content);
    if (page.page.eof || page.page.nextOffset === null) return { content: chunks.join("") };
    offset = page.page.nextOffset;
  } while (true);
}

export async function findObservedRunByPrefix(apiBaseUrl: string, runIdPrefix: string): Promise<RunExportRow | null> {
  const match = await findObservedRunSummaryByPrefix(apiBaseUrl, runIdPrefix);
  return match ? getObservedRun(apiBaseUrl, match.id) : null;
}

export async function findObservedRunSummaryByPrefix(apiBaseUrl: string, runIdPrefix: string): Promise<RunSummary | null> {
  const organizations = await listOrganizations(apiBaseUrl);
  for (const organization of organizations) {
    const params = new URLSearchParams({ limit: "100", runIdPrefix });
    const page = await listObservedRunSummaries(apiBaseUrl, organization.id, params);
    const match = page.items.find((row) => row.id.toLowerCase().startsWith(runIdPrefix.toLowerCase()));
    if (match) return match;
  }
  return null;
}

export async function loadObservedRunDetail(apiBaseUrl: string, runId: string): Promise<ObservedRunDetail> {
  const [observedRun, events, log] = await Promise.all([
    getObservedRun(apiBaseUrl, runId),
    getRunEvents(apiBaseUrl, runId),
    getRunLog(apiBaseUrl, runId).catch(() => ({ content: "" })),
  ]);
  const { logChunks, transcript } = buildObservedTranscript({
    logContent: log.content,
    events,
    agentRuntimeType: observedRun.bundle.agentRuntimeType,
  });
  return {
    ...observedRun,
    events,
    logContent: log.content,
    logChunks,
    transcript,
  };
}

export async function diagnoseObservedRun(
  apiBaseUrl: string,
  runId: string,
  mode: RunDiagnosisMode = "auto",
): Promise<{ detail: ObservedRunDetail; diagnosis: RunDiagnosis }> {
  const detail = await loadObservedRunDetail(apiBaseUrl, runId);
  const diagnosis = diagnoseRun(detail, mode);
  return { detail, diagnosis };
}

function eventDateToIso(value: Date | string | null | undefined) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.length > 0) return value;
  return new Date().toISOString();
}

function transcriptEntryFromEvent(event: HeartbeatRunEvent) {
  if (event.eventType !== "transcript.entry") return null;
  return decodeRunTranscriptEntry(event.payload, () => eventDateToIso(event.createdAt));
}

function buildTranscriptFromEvents(events: HeartbeatRunEvent[]) {
  return events.flatMap((event) => {
    const entry = transcriptEntryFromEvent(event);
    return entry ? [entry] : [];
  });
}

function buildObservedTranscript(input: {
  logContent?: string | null;
  events?: HeartbeatRunEvent[];
  agentRuntimeType: string;
}) {
  const logChunks = parseNdjsonLog(input.logContent);
  const transcript = buildTranscript(logChunks, getHistoricalTranscriptParser(input.agentRuntimeType));
  return {
    logChunks,
    transcript: transcript.length > 0 ? transcript : buildTranscriptFromEvents(input.events ?? []),
  };
}

export function observedRunFromFilesystem(input: {
  run: HeartbeatRun;
  agentName: string | null;
  orgName?: string | null;
  issue?: RunExportRow["issue"];
  bundle?: RunExportRow["bundle"];
  events?: HeartbeatRunEvent[];
  logContent?: string | null;
}): ObservedRunDetail {
  const bundle = input.bundle ?? {
    agentRuntimeType: input.run.contextSnapshot?.agentRuntimeType as string ?? "process",
    agentConfigRevisionId: null,
    agentConfigRevisionCreatedAt: null,
    agentConfigFingerprint: null,
    runtimeConfigFingerprint: null,
  };
  const { logChunks, transcript } = buildObservedTranscript({
    logContent: input.logContent,
    events: input.events,
    agentRuntimeType: bundle.agentRuntimeType,
  });

  return {
    run: input.run,
    agentName: input.agentName,
    orgName: input.orgName ?? null,
    issue: input.issue ?? null,
    bundle,
    events: input.events ?? [],
    logContent: input.logContent ?? null,
    logChunks,
    transcript,
  };
}
