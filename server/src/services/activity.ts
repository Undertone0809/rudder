import type { Db } from "@rudderhq/db";
import {
  activityLog,
  heartbeatRuns,
  issues
} from "@rudderhq/db";
import {
  toPublicHeartbeatRunContextSnapshot
} from "@rudderhq/shared";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";

export interface ActivityFilters {
  orgId: string;
  agentId?: string;
  userId?: string;
  actorType?: "agent" | "user" | "system";
  actorId?: string;
  entityType?: string;
  entityId?: string;
}

export function activityService(db: Db) {
  const issueIdAsText = sql<string>`${issues.id}::text`;

  return {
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
