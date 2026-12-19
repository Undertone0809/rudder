import type { MessengerSystemThreadKind, MessengerThreadSummary } from "@rudderhq/shared";

const FAILED_RUN_USER_SUMMARY =
  "The run hit a system-level execution problem. Rudder saved the technical details for diagnostics.";

export function failedRunUserSummary(run: { resultJson?: Record<string, unknown> | null }): string {
  const value = run.resultJson?.userMessage;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : FAILED_RUN_USER_SUMMARY;
}

export function normalizeDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function systemUnreadCountSince<T extends { updatedAt: Date | null; createdAt?: Date | null }>(
  rows: T[],
  lastReadAt: Date | null,
): number {
  if (!lastReadAt) return rows.length;
  return rows.filter((row) => {
    const activityAt = normalizeDate(row.updatedAt ?? row.createdAt ?? null);
    return Boolean(activityAt && activityAt.getTime() > lastReadAt.getTime());
  }).length;
}

export function failedRunSummary(
  run: { agentIssueCreationRequestId: string | null; resultJson?: Record<string, unknown> | null },
) {
  const summary = failedRunUserSummary(run);
  return run.agentIssueCreationRequestId
    ? `Agent Issue creation failed. ${summary}`
    : summary;
}

export function failedAgentIssueRequestSummary(request: { error: string | null }) {
  return `Agent Issue creation failed. ${request.error ?? "Agent run completed without creating an Issue"}`;
}

const systemThreads = {
  "failed-runs": { title: "Failed runs", empty: "No failed runs yet" },
  "budget-alerts": { title: "Budget alerts", empty: "No budget alerts yet" },
  "join-requests": { title: "Join requests", empty: "No pending join requests" },
};

export function systemSummary<K extends MessengerSystemThreadKind>(
  kind: K,
  itemCount: number,
  latestActivityAt: Date | null,
  unreadCount: number,
  lastReadAt: Date | null,
  preview: string | null,
) {
  const { title, empty } = systemThreads[kind];
  return {
    threadKey: kind,
    kind,
    title,
    subtitle: itemCount > 0 ? `${itemCount} item${itemCount === 1 ? "" : "s"}` : empty,
    preview: itemCount > 0 ? preview ?? "Aggregate operational updates" : empty,
    latestActivityAt,
    lastReadAt,
    unreadCount,
    needsAttention: unreadCount > 0,
    isPinned: false,
    href: `/messenger/system/${kind}`,
  } satisfies MessengerThreadSummary;
}
