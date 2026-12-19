import type { Db } from "@rudderhq/db";
import {
  agentIssueCreationRequests,
  heartbeatRuns,
  messengerThreadUserStates,
} from "@rudderhq/db";
import type { MessengerThreadSummary } from "@rudderhq/shared";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  failedAgentIssueRequestSummary,
  failedRunSummary,
  normalizeDate,
  systemSummary,
  systemUnreadCountSince,
} from "./messenger-run-summary.js";

type ThreadStateSource = Map<string, { lastReadAt: Date }> | Promise<Map<string, { lastReadAt: Date }>>;

type FailedRunSummaryData = {
  summary: MessengerThreadSummary;
  itemCount: number;
};

async function loadThreadStates(db: Db, orgId: string, userId: string) {
  const rows = await db
    .select()
    .from(messengerThreadUserStates)
    .where(and(
      eq(messengerThreadUserStates.orgId, orgId),
      eq(messengerThreadUserStates.userId, userId),
      eq(messengerThreadUserStates.threadKey, "failed-runs"),
    ));
  return new Map(rows.map((row) => [row.threadKey, { lastReadAt: row.lastReadAt }]));
}

async function lastReadAtForThread(
  db: Db,
  orgId: string,
  userId: string,
  threadStates?: ThreadStateSource,
) {
  const states = threadStates ?? loadThreadStates(db, orgId, userId);
  return (await states).get("failed-runs")?.lastReadAt ?? null;
}

export function failedIssueRequests(db: Db, orgId: string, userId: string) {
  return db
    .select({
      id: agentIssueCreationRequests.id,
      orgId: agentIssueCreationRequests.orgId,
      agentId: agentIssueCreationRequests.agentId,
      runId: agentIssueCreationRequests.runId,
      status: agentIssueCreationRequests.status,
      error: agentIssueCreationRequests.error,
      createdAt: agentIssueCreationRequests.createdAt,
      updatedAt: agentIssueCreationRequests.updatedAt,
    })
    .from(agentIssueCreationRequests)
    .where(and(
      eq(agentIssueCreationRequests.orgId, orgId),
      eq(agentIssueCreationRequests.requestedByUserId, userId),
      inArray(agentIssueCreationRequests.status, ["failed", "cancelled"]),
      isNull(agentIssueCreationRequests.createdIssueId),
    ))
    .orderBy(desc(agentIssueCreationRequests.updatedAt), desc(agentIssueCreationRequests.createdAt));
}

export type FailedAgentIssueRequestRow = Awaited<ReturnType<typeof failedIssueRequests>>[number];

export function unlinkedRequests(
  runRows: { agentIssueCreationRequestId: string | null }[],
  requestRows: FailedAgentIssueRequestRow[],
) {
  const linkedRequestIds = new Set(runRows.map((run) => run.agentIssueCreationRequestId).filter(Boolean));
  return requestRows.filter((request) => !linkedRequestIds.has(request.id));
}

async function loadFailedRunSummaryRows(db: Db, orgId: string, userId: string) {
  const [runRows, requestRows] = await Promise.all([
    db
      .select({
        id: heartbeatRuns.id,
        agentIssueCreationRequestId: agentIssueCreationRequests.id,
        userMessage: sql<string | null>`case
          when jsonb_typeof(${heartbeatRuns.resultJson}->'userMessage') = 'string'
          then ${heartbeatRuns.resultJson}->>'userMessage'
          else null
        end`,
        createdAt: heartbeatRuns.createdAt,
        updatedAt: heartbeatRuns.updatedAt,
      })
      .from(heartbeatRuns)
      .leftJoin(agentIssueCreationRequests, and(
        eq(agentIssueCreationRequests.orgId, heartbeatRuns.orgId),
        eq(agentIssueCreationRequests.runId, heartbeatRuns.id),
      ))
      .where(and(eq(heartbeatRuns.orgId, orgId), eq(heartbeatRuns.status, "failed")))
      .orderBy(desc(heartbeatRuns.updatedAt), desc(heartbeatRuns.createdAt)),
    failedIssueRequests(db, orgId, userId),
  ]);
  return { runRows, requestRows: unlinkedRequests(runRows, requestRows) };
}

export async function loadFailedRunSummaryData(
  db: Db,
  orgId: string,
  userId: string,
  threadStates?: ThreadStateSource,
): Promise<FailedRunSummaryData> {
  const lastReadAt = await lastReadAtForThread(db, orgId, userId, threadStates);
  const { runRows, requestRows } = await loadFailedRunSummaryRows(db, orgId, userId);
  const failureRows = [...runRows, ...requestRows];
  const itemCount = failureRows.length;
  const latestRow = [...failureRows].sort((a, b) => {
    const aTime = normalizeDate(a.updatedAt ?? a.createdAt)?.getTime() ?? Number.NEGATIVE_INFINITY;
    const bTime = normalizeDate(b.updatedAt ?? b.createdAt)?.getTime() ?? Number.NEGATIVE_INFINITY;
    return bTime - aTime;
  })[0] ?? null;
  const unreadCount = systemUnreadCountSince(failureRows, lastReadAt);
  const latestPreview = latestRow
    ? "agentIssueCreationRequestId" in latestRow
      ? failedRunSummary({
        agentIssueCreationRequestId: latestRow.agentIssueCreationRequestId,
        resultJson: latestRow.userMessage ? { userMessage: latestRow.userMessage } : null,
      })
      : failedAgentIssueRequestSummary(latestRow)
    : null;
  return {
    itemCount,
    summary: systemSummary(
      "failed-runs",
      itemCount,
      normalizeDate(latestRow?.updatedAt ?? latestRow?.createdAt ?? null),
      unreadCount,
      lastReadAt,
      latestPreview,
    ),
  };
}
