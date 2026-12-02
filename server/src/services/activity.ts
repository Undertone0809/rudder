import type { Db } from "@rudderhq/db";
import {
  activityLog,
  chatContextLinks,
  chatConversations,
  heartbeatRuns,
  issues,
} from "@rudderhq/db";
import {
  isLowSignalIssueContentOnlyUpdate,
  toPublicHeartbeatRunContextSnapshot,
} from "@rudderhq/shared";
import { and, desc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { badRequest } from "../errors.js";
import { issueLowSignalContentOnlyActivitySql } from "./issue-activity-filters.js";
import {
  isOperatorHiddenEventType,
  ISSUE_EXECUTION_RELEASED_EVENT_TYPE,
} from "./operator-event-visibility.js";

export interface ActivityFilters {
  orgId: string;
  agentId?: string;
  userId?: string;
  actorType?: "agent" | "user" | "system";
  actorId?: string;
  entityType?: string;
  entityId?: string;
}

export interface ActivityPageFilters extends ActivityFilters {
  limit?: number;
  cursor?: string | null;
}

type ActivityCursor = {
  createdAt: string;
  id: string;
};

type OrganizationActivityRow = {
  activityLog: typeof activityLog.$inferSelect;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
};

type PaginatedOrganizationActivityRow = OrganizationActivityRow & {
  cursorCreatedAt: string;
};

const DEFAULT_ACTIVITY_PAGE_LIMIT = 30;
const MAX_ACTIVITY_PAGE_LIMIT = 100;
const ACTIVITY_CURSOR_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function normalizeActivityPageLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_ACTIVITY_PAGE_LIMIT;
  if (!Number.isFinite(limit)) throw badRequest("invalid 'limit' value");
  const normalized = Math.floor(limit);
  if (normalized < 1 || normalized > MAX_ACTIVITY_PAGE_LIMIT) {
    throw badRequest(`'limit' must be between 1 and ${MAX_ACTIVITY_PAGE_LIMIT}`);
  }
  return normalized;
}

function encodeActivityCursor(row: PaginatedOrganizationActivityRow): string {
  return Buffer.from(JSON.stringify({
    createdAt: row.cursorCreatedAt,
    id: row.activityLog.id,
  } satisfies ActivityCursor)).toString("base64url");
}

function decodeActivityCursor(cursor: string | null | undefined): ActivityCursor | null {
  if (!cursor) return null;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<ActivityCursor>;
    if (
      typeof decoded.id !== "string"
      || typeof decoded.createdAt !== "string"
      || !UUID_RE.test(decoded.id)
      || !ACTIVITY_CURSOR_TIMESTAMP_RE.test(decoded.createdAt)
      || Number.isNaN(new Date(decoded.createdAt).getTime())
    ) {
      throw new Error("invalid cursor");
    }
    return { id: decoded.id, createdAt: decoded.createdAt };
  } catch {
    throw badRequest("Activity cursor is invalid or expired");
  }
}

function isLowSignalContentOnlyIssueUpdate(event: typeof activityLog.$inferSelect): boolean {
  return isLowSignalIssueContentOnlyUpdate(event.action, event.details);
}

function shouldShowIssueActivity(event: typeof activityLog.$inferSelect): boolean {
  if (isOperatorHiddenEventType(event.action)) return false;
  if (event.action === "issue.document_updated") return false;
  if (isLowSignalContentOnlyIssueUpdate(event)) return false;
  return true;
}

function shouldShowOrganizationActivity(event: typeof activityLog.$inferSelect): boolean {
  if (isOperatorHiddenEventType(event.action)) return false;
  if (isLowSignalContentOnlyIssueUpdate(event)) return false;
  return true;
}

export function activityService(db: Db) {
  const issueIdAsText = sql<string>`${issues.id}::text`;
  const conversationIdAsText = sql<string>`${chatConversations.id}::text`;
  const organizationActivityVisibleCondition = and(
    ne(activityLog.action, "issue.read_marked"),
    ne(activityLog.action, ISSUE_EXECUTION_RELEASED_EVENT_TYPE),
    sql`not (${issueLowSignalContentOnlyActivitySql("activity_log")})`,
  );
  const activityCursorCreatedAt = sql<string>`to_char(${activityLog.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

  function activityRowWithIssueDetails(row: OrganizationActivityRow) {
    if (row.activityLog.entityType !== "issue") return row.activityLog;
    if (!row.issueIdentifier && !row.issueTitle) return row.activityLog;
    const details = row.activityLog.details ?? {};
    return {
      ...row.activityLog,
      details: {
        ...details,
        ...(row.issueIdentifier ? { issueIdentifier: row.issueIdentifier } : {}),
        ...(row.issueTitle ? { issueTitle: row.issueTitle } : {}),
        ...(row.issueIdentifier && typeof details.identifier !== "string" ? { identifier: row.issueIdentifier } : {}),
        ...(row.issueTitle && typeof details.title !== "string" ? { title: row.issueTitle } : {}),
      },
    };
  }

  function organizationActivityConditions(filters: ActivityFilters) {
    const conditions = [eq(activityLog.orgId, filters.orgId)];
    if (organizationActivityVisibleCondition) conditions.push(organizationActivityVisibleCondition);

    if (filters.agentId) {
      const agentCondition = or(
        eq(activityLog.agentId, filters.agentId),
        and(
          eq(activityLog.actorType, "agent"),
          eq(activityLog.actorId, filters.agentId),
        ),
      );
      if (agentCondition) conditions.push(agentCondition);
    }
    if (filters.userId) {
      conditions.push(eq(activityLog.actorType, "user"));
      conditions.push(eq(activityLog.actorId, filters.userId));
    }
    if (filters.actorType) {
      conditions.push(eq(activityLog.actorType, filters.actorType));
    }
    if (filters.actorId) {
      conditions.push(eq(activityLog.actorId, filters.actorId));
    }
    if (filters.entityType) {
      conditions.push(eq(activityLog.entityType, filters.entityType));
    }
    if (filters.entityId) {
      conditions.push(eq(activityLog.entityId, filters.entityId));
    }

    return conditions;
  }

  return {
    list: (filters: ActivityFilters) => {
      const conditions = organizationActivityConditions(filters);

      return db
        .select({
          activityLog,
          issueIdentifier: issues.identifier,
          issueTitle: issues.title,
        })
        .from(activityLog)
        .leftJoin(
          issues,
          and(
            eq(activityLog.entityType, sql`'issue'`),
            eq(issues.orgId, activityLog.orgId),
            eq(activityLog.entityId, issueIdAsText),
          ),
        )
        .where(
          and(
            ...conditions,
            or(
              sql`${activityLog.entityType} != 'issue'`,
              isNull(issues.hiddenAt),
            ),
          ),
        )
        .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
        .then((rows) => rows.map(activityRowWithIssueDetails).filter(shouldShowOrganizationActivity));
    },

    listPage: async (filters: ActivityPageFilters) => {
      const limit = normalizeActivityPageLimit(filters.limit);
      const decodedCursor = decodeActivityCursor(filters.cursor);
      const conditions = organizationActivityConditions(filters);
      if (decodedCursor) {
        conditions.push(
          or(
            sql`${activityLog.createdAt} < ${decodedCursor.createdAt}::timestamptz`,
            and(
              sql`${activityLog.createdAt} = ${decodedCursor.createdAt}::timestamptz`,
              sql`${activityLog.id} < ${decodedCursor.id}::uuid`,
            ),
          )!,
        );
      }

      const rows = await db
        .select({
          activityLog,
          issueIdentifier: issues.identifier,
          issueTitle: issues.title,
          cursorCreatedAt: activityCursorCreatedAt,
        })
        .from(activityLog)
        .leftJoin(
          issues,
          and(
            eq(activityLog.entityType, sql`'issue'`),
            eq(issues.orgId, activityLog.orgId),
            eq(activityLog.entityId, issueIdAsText),
          ),
        )
        .where(
          and(
            ...conditions,
            or(
              sql`${activityLog.entityType} != 'issue'`,
              isNull(issues.hiddenAt),
            ),
          ),
        )
        .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
        .limit(limit + 1);

      const pageRows = rows.slice(0, limit);
      return {
        items: pageRows.map(activityRowWithIssueDetails).filter(shouldShowOrganizationActivity),
        nextCursor: rows.length > limit && pageRows.length > 0
          ? encodeActivityCursor(pageRows[pageRows.length - 1]!)
          : null,
      };
    },

    forIssue: async (issueId: string, authorizedOrgId?: string) => {
      const issue = await db
        .select({ orgId: issues.orgId })
        .from(issues)
        .where(and(eq(issues.id, issueId), authorizedOrgId ? eq(issues.orgId, authorizedOrgId) : undefined))
        .then((rows) => rows[0] ?? null);
      if (!issue) return [];
      // Route authorization is not a data fence: legacy entity references can
      // cross organizations. Each source rechecks the target after async waits,
      // while the link fence stays in LEFT JOIN so conversions need no link.
      const issueScope = and(eq(issues.id, issueId), eq(issues.orgId, issue.orgId));
      const [issueEvents, relatedChatEvents] = await Promise.all([
        db
          .select({ event: activityLog })
          .from(activityLog)
          .innerJoin(issues, issueScope)
          .where(
            and(
              eq(activityLog.orgId, issue.orgId),
              eq(activityLog.entityType, "issue"),
              eq(activityLog.entityId, issueId),
              ne(activityLog.action, "issue.read_marked"),
            ),
          )
          .orderBy(desc(activityLog.createdAt))
          .then((rows) => rows.map(({ event }) => event)),
        db
          .select({
            activityLog,
            conversationTitle: chatConversations.title,
          })
          .from(activityLog)
          .innerJoin(issues, issueScope)
          .innerJoin(
            chatConversations,
            and(
              eq(activityLog.entityType, "chat"),
              eq(activityLog.entityId, conversationIdAsText),
              eq(chatConversations.orgId, issue.orgId),
            ),
          )
          .leftJoin(
            chatContextLinks,
            and(
              eq(chatContextLinks.conversationId, chatConversations.id),
              eq(chatContextLinks.orgId, issue.orgId),
              eq(chatContextLinks.entityType, "issue"),
              eq(chatContextLinks.entityId, issueId),
            ),
          )
          .where(
            and(
              eq(activityLog.orgId, issue.orgId),
              or(
                and(
                  eq(activityLog.action, "chat.issue_converted"),
                  sql`${activityLog.details} ->> 'issueId' = ${issueId}`,
                ),
                and(
                  eq(activityLog.action, "chat.context_linked"),
                  sql`${activityLog.details} ->> 'entityType' = 'issue'`,
                  sql`${activityLog.details} ->> 'entityId' = ${issueId}`,
                ),
                and(
                  eq(activityLog.action, "chat.created"),
                  isNotNull(chatContextLinks.id),
                  sql`coalesce((${activityLog.details} ->> 'contextLinkCount')::int, 0) > 0`,
                ),
              ),
            ),
          )
          .orderBy(desc(activityLog.createdAt)),
      ]);

      const merged = [
        ...issueEvents.filter(shouldShowIssueActivity),
        ...relatedChatEvents.map(({ activityLog: event, conversationTitle }) => ({
          ...event,
          details: {
            ...(event.details ?? {}),
            conversationTitle,
          },
        })),
      ];

      return merged.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
    },

    runsForIssue: async (orgId: string, issueId: string) => {
      const runs = await db
        .select({
          runId: heartbeatRuns.id,
          status: heartbeatRuns.status,
          agentId: heartbeatRuns.agentId,
          startedAt: heartbeatRuns.startedAt,
          finishedAt: heartbeatRuns.finishedAt,
          createdAt: heartbeatRuns.createdAt,
          invocationSource: heartbeatRuns.invocationSource,
          triggerDetail: heartbeatRuns.triggerDetail,
          contextSnapshot: sql<Record<string, unknown> | null>`nullif(jsonb_strip_nulls(jsonb_build_object(
            'issueId', ${heartbeatRuns.contextSnapshot} -> 'issueId',
            'resumeFromRunId', ${heartbeatRuns.contextSnapshot} -> 'resumeFromRunId',
            'passiveFollowup', case
              when jsonb_typeof(${heartbeatRuns.contextSnapshot} -> 'passiveFollowup') = 'object'
                then jsonb_strip_nulls(jsonb_build_object(
                  'attempt', ${heartbeatRuns.contextSnapshot} -> 'passiveFollowup' -> 'attempt',
                  'maxAttempts', ${heartbeatRuns.contextSnapshot} -> 'passiveFollowup' -> 'maxAttempts'
                ))
              else null
            end
          )), '{}'::jsonb)`.as("contextSnapshot"),
          usageJson: heartbeatRuns.usageJson,
          resultJson: heartbeatRuns.resultSummaryJson,
          resultFallbackJson: sql<Record<string, unknown> | null>`case
            when ${heartbeatRuns.resultSummaryJson} is null then jsonb_strip_nulls(jsonb_build_object(
              'summary', left(${heartbeatRuns.resultJson} ->> 'summary', 500),
              'result', left(${heartbeatRuns.resultJson} ->> 'result', 500),
              'message', left(${heartbeatRuns.resultJson} ->> 'message', 500),
              'error', left(${heartbeatRuns.resultJson} ->> 'error', 500),
              'userMessage', left(${heartbeatRuns.resultJson} ->> 'userMessage', 500),
              'body', left(${heartbeatRuns.resultJson} ->> 'body', 500),
              'stdout', left(${heartbeatRuns.resultJson} ->> 'stdout', 32768),
              'provider', left(${heartbeatRuns.resultJson} ->> 'provider', 500),
              'biller', left(${heartbeatRuns.resultJson} ->> 'biller', 500),
              'model', left(${heartbeatRuns.resultJson} ->> 'model', 500),
              'billingType', left(${heartbeatRuns.resultJson} ->> 'billingType', 100),
              'total_cost_usd', ${heartbeatRuns.resultJson} -> 'total_cost_usd',
              'cost_usd', ${heartbeatRuns.resultJson} -> 'cost_usd',
              'costUsd', ${heartbeatRuns.resultJson} -> 'costUsd'
            ))
            else null
          end`.as("resultFallbackJson"),
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.orgId, orgId),
            or(
              sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
              sql`exists (
                select 1
                from ${activityLog}
                where ${activityLog.orgId} = ${orgId}
                  and ${activityLog.entityType} = 'issue'
                  and ${activityLog.entityId} = ${issueId}
                  and ${activityLog.runId} = ${heartbeatRuns.id}
              )`,
            ),
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id));
      return runs.map((run) => {
        const { resultFallbackJson, ...publicRun } = run;
        const usage = run.usageJson && typeof run.usageJson === "object" && !Array.isArray(run.usageJson)
          ? run.usageJson
          : {};
        const usageMetadata = Object.fromEntries(
          (["provider", "biller", "model", "billingType"] as const).flatMap((key) => {
            const value = usage[key];
            if (typeof value !== "string" || value.length === 0) return [];
            const maxLength = key === "billingType" ? 100 : 500;
            return [[key, value.slice(0, maxLength)]];
          }),
        );
        const resultJson = {
          ...(resultFallbackJson ?? {}),
          ...usageMetadata,
          ...(run.resultJson ?? {}),
        };
        return {
          ...publicRun,
          resultJson: Object.keys(resultJson).length > 0 ? resultJson : null,
          contextSnapshot: toPublicHeartbeatRunContextSnapshot(run.contextSnapshot),
        };
      });
    },

    issuesForRun: async (runId: string) => {
      const run = await db
        .select({
          orgId: heartbeatRuns.orgId,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      if (!run) return [];

      const fromActivity = await db
        .selectDistinctOn([issueIdAsText], {
          issueId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
        })
        .from(activityLog)
        .innerJoin(issues, eq(activityLog.entityId, issueIdAsText))
        .where(
          and(
            eq(activityLog.orgId, run.orgId),
            eq(activityLog.runId, runId),
            eq(activityLog.entityType, "issue"),
            eq(issues.orgId, run.orgId),
            isNull(issues.hiddenAt),
          ),
        )
        .orderBy(issueIdAsText);

      const context = run.contextSnapshot;
      const contextIssueId =
        context && typeof context === "object" && typeof (context as Record<string, unknown>).issueId === "string"
          ? ((context as Record<string, unknown>).issueId as string)
          : null;
      if (!contextIssueId) return fromActivity;
      if (fromActivity.some((issue) => issue.issueId === contextIssueId)) return fromActivity;

      const fromContext = await db
        .select({
          issueId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
        })
        .from(issues)
        .where(
          and(
            eq(issues.orgId, run.orgId),
            eq(issues.id, contextIssueId),
            isNull(issues.hiddenAt),
          ),
        )
        .then((rows) => rows[0] ?? null);

      if (!fromContext) return fromActivity;
      return [fromContext, ...fromActivity];
    },

    create: (data: typeof activityLog.$inferInsert) =>
      db
        .insert(activityLog)
        .values(data)
        .returning()
        .then((rows) => rows[0]),
  };
}
