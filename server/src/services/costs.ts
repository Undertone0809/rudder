import type { Db } from "@rudderhq/db";
import { agents, costEvents, costMonthlySpendRollups, organizations } from "@rudderhq/db";
import { and, desc, eq, gte, isNull, lt, or, sql, type SQLWrapper } from "drizzle-orm";
import { notFound, unprocessable } from "../errors.js";
import { budgetService, type BudgetServiceHooks } from "./budgets.js";
import { lockNodeMutationAuthority } from "./organization-mutation-fence.js";

function sumNumberSql(value: SQLWrapper) {
  return sql<number>`coalesce(sum(${value}), 0)::double precision`;
}

function currentUtcMonthWindow(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
  };
}

type CostRollupDb = Pick<Db, "insert" | "select" | "update">;
type CostRollupScope = {
  orgId: string;
  scopeType: "organization" | "agent";
  scopeId: string;
  monthStart: Date;
  monthEnd: Date;
};

function isWithinWindow(value: Date, start: Date, end: Date) {
  const time = value.getTime();
  return time >= start.getTime() && time < end.getTime();
}

function costRollupIdentityWhere(input: Omit<CostRollupScope, "monthEnd">) {
  return and(
    eq(costMonthlySpendRollups.orgId, input.orgId),
    eq(costMonthlySpendRollups.scopeType, input.scopeType),
    eq(costMonthlySpendRollups.scopeId, input.scopeId),
    eq(costMonthlySpendRollups.monthStart, input.monthStart),
  );
}

async function calculateMonthlySpendForScope(db: CostRollupDb, input: CostRollupScope) {
  const [row] = await db
    .select({
      spendCents: sumNumberSql(costEvents.costCents),
    })
    .from(costEvents)
    .where(and(
      eq(costEvents.orgId, input.orgId),
      ...(input.scopeType === "agent" ? [eq(costEvents.agentId, input.scopeId)] : []),
      gte(costEvents.occurredAt, input.monthStart),
      lt(costEvents.occurredAt, input.monthEnd),
    ));
  return Number(row?.spendCents ?? 0);
}

async function reconcileInsertedMonthlySpendRollup(db: CostRollupDb, input: CostRollupScope) {
  const spendCents = await calculateMonthlySpendForScope(db, input);
  await db
    .update(costMonthlySpendRollups)
    .set({
      spendCents,
      updatedAt: new Date(),
    })
    .where(costRollupIdentityWhere(input));
  return spendCents;
}

async function insertMissingMonthlySpendRollup(db: CostRollupDb, input: CostRollupScope) {
  const spendCents = await calculateMonthlySpendForScope(db, input);
  const [inserted] = await db
    .insert(costMonthlySpendRollups)
    .values({
      orgId: input.orgId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      monthStart: input.monthStart,
      spendCents,
    })
    .onConflictDoNothing({
      target: [
        costMonthlySpendRollups.orgId,
        costMonthlySpendRollups.scopeType,
        costMonthlySpendRollups.scopeId,
        costMonthlySpendRollups.monthStart,
      ],
    })
    .returning({ spendCents: costMonthlySpendRollups.spendCents });
  if (inserted) return Number(inserted.spendCents);

  const [existing] = await db
    .select({ spendCents: costMonthlySpendRollups.spendCents })
    .from(costMonthlySpendRollups)
    .where(costRollupIdentityWhere(input));
  return Number(existing?.spendCents ?? spendCents);
}

async function incrementMonthlySpendRollup(
  db: CostRollupDb,
  input: CostRollupScope & { costCents: number },
) {
  const [inserted] = await db
    .insert(costMonthlySpendRollups)
    .values({
      orgId: input.orgId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      monthStart: input.monthStart,
      spendCents: input.costCents,
    })
    .onConflictDoNothing({
      target: [
        costMonthlySpendRollups.orgId,
        costMonthlySpendRollups.scopeType,
        costMonthlySpendRollups.scopeId,
        costMonthlySpendRollups.monthStart,
      ],
    })
    .returning({ spendCents: costMonthlySpendRollups.spendCents });
  if (inserted) return reconcileInsertedMonthlySpendRollup(db, input);

  const [updated] = await db
    .update(costMonthlySpendRollups)
    .set({
      spendCents: sql`${costMonthlySpendRollups.spendCents} + ${input.costCents}`,
      updatedAt: new Date(),
    })
    .where(costRollupIdentityWhere(input))
    .returning({ spendCents: costMonthlySpendRollups.spendCents });
  return Number(updated?.spendCents ?? input.costCents);
}

async function getMonthlySpendTotalsFromRollups(
  db: CostRollupDb,
  event: { orgId: string; agentId: string },
) {
  const { start, end } = currentUtcMonthWindow();
  const rows = await db
    .select({
      scopeType: costMonthlySpendRollups.scopeType,
      scopeId: costMonthlySpendRollups.scopeId,
      spendCents: costMonthlySpendRollups.spendCents,
    })
    .from(costMonthlySpendRollups)
    .where(and(
      eq(costMonthlySpendRollups.orgId, event.orgId),
      eq(costMonthlySpendRollups.monthStart, start),
      or(
        and(
          eq(costMonthlySpendRollups.scopeType, "organization"),
          eq(costMonthlySpendRollups.scopeId, event.orgId),
        ),
        and(
          eq(costMonthlySpendRollups.scopeType, "agent"),
          eq(costMonthlySpendRollups.scopeId, event.agentId),
        ),
      ),
    ));
  const agentRow = rows.find((row) => row.scopeType === "agent" && row.scopeId === event.agentId);
  const organizationRow = rows.find((row) => row.scopeType === "organization" && row.scopeId === event.orgId);
  const agentTotal = agentRow?.spendCents ?? await insertMissingMonthlySpendRollup(db, {
    orgId: event.orgId,
    scopeType: "agent",
    scopeId: event.agentId,
    monthStart: start,
    monthEnd: end,
  });
  const organizationTotal = organizationRow?.spendCents ?? await insertMissingMonthlySpendRollup(db, {
    orgId: event.orgId,
    scopeType: "organization",
    scopeId: event.orgId,
    monthStart: start,
    monthEnd: end,
  });
  return {
    agentTotal: Number(agentTotal),
    organizationTotal: Number(organizationTotal),
  };
}

export function costService(db: Db, budgetHooks: BudgetServiceHooks = {}) {
  const budgets = budgetService(db, budgetHooks);
  async function createEventInternal(
    orgId: string,
    data: Omit<typeof costEvents.$inferInsert, "orgId">,
    options?: {
      oncePerHeartbeatRun?: boolean;
      onInsert?: (tx: any, event: typeof costEvents.$inferSelect) => Promise<void>;
    },
  ) {
    if (options?.oncePerHeartbeatRun && !data.heartbeatRunId) {
      throw unprocessable("heartbeatRunId is required for idempotent cost events");
    }

    const agent = await db
      .select()
      .from(agents)
      .where(eq(agents.id, data.agentId))
      .then((rows) => rows[0] ?? null);

    if (!agent) throw notFound("Agent not found");
    if (agent.orgId !== orgId) {
      throw unprocessable("Agent does not belong to organization");
    }

    const idempotencyKey = options?.oncePerHeartbeatRun && data.heartbeatRunId
      ? `heartbeat-run-finalizer:${data.heartbeatRunId}`
      : data.idempotencyKey ?? null;

    const result = await db.transaction(async (tx) => {
      await lockNodeMutationAuthority(tx, orgId);
      if (options?.oncePerHeartbeatRun && data.heartbeatRunId) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`heartbeat-run-cost:${data.heartbeatRunId}`}))`);
        let existing = await tx
          .select()
          .from(costEvents)
          .where(and(
            eq(costEvents.orgId, orgId),
            eq(costEvents.idempotencyKey, idempotencyKey!),
          ))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!existing) {
          const normalizedBiller = data.biller ?? data.provider;
          const normalizedBillingType = data.billingType ?? "unknown";
          const normalizedCachedInputTokens = data.cachedInputTokens ?? 0;
          const legacy = await tx
            .select()
            .from(costEvents)
            .where(and(
              eq(costEvents.orgId, orgId),
              eq(costEvents.heartbeatRunId, data.heartbeatRunId),
              isNull(costEvents.idempotencyKey),
              eq(costEvents.agentId, data.agentId),
              sql`${costEvents.issueId} is not distinct from ${data.issueId ?? null}`,
              sql`${costEvents.projectId} is not distinct from ${data.projectId ?? null}`,
              sql`${costEvents.goalId} is not distinct from ${data.goalId ?? null}`,
              sql`${costEvents.billingCode} is not distinct from ${data.billingCode ?? null}`,
              eq(costEvents.provider, data.provider),
              eq(costEvents.biller, normalizedBiller),
              eq(costEvents.billingType, normalizedBillingType),
              eq(costEvents.model, data.model),
              eq(costEvents.inputTokens, data.inputTokens ?? 0),
              eq(costEvents.cachedInputTokens, normalizedCachedInputTokens),
              eq(costEvents.outputTokens, data.outputTokens ?? 0),
              eq(costEvents.costCents, data.costCents),
            ))
            .orderBy(desc(costEvents.createdAt), desc(costEvents.id))
            .limit(1)
            .then((rows) => rows[0] ?? null);
          if (legacy) {
            existing = await tx
              .update(costEvents)
              .set({ idempotencyKey })
              .where(and(eq(costEvents.id, legacy.id), isNull(costEvents.idempotencyKey)))
              .returning()
              .then((rows) => rows[0] ?? null);
          }
        }
        if (existing) return { event: existing, inserted: false };
      }

      const inserted = await tx
        .insert(costEvents)
        .values({
          ...data,
          orgId,
          idempotencyKey,
          biller: data.biller ?? data.provider,
          billingType: data.billingType ?? "unknown",
          cachedInputTokens: data.cachedInputTokens ?? 0,
        })
        .returning()
        .then((rows) => rows[0]);

      await options?.onInsert?.(tx, inserted);

      const { start, end } = currentUtcMonthWindow();
      const totals = isWithinWindow(inserted.occurredAt, start, end)
        ? {
          agentTotal: await incrementMonthlySpendRollup(tx, {
            orgId,
            scopeType: "agent",
            scopeId: inserted.agentId,
            monthStart: start,
            monthEnd: end,
            costCents: inserted.costCents,
          }),
          organizationTotal: await incrementMonthlySpendRollup(tx, {
            orgId,
            scopeType: "organization",
            scopeId: orgId,
            monthStart: start,
            monthEnd: end,
            costCents: inserted.costCents,
          }),
        }
        : await getMonthlySpendTotalsFromRollups(tx, inserted);

      await tx
        .update(agents)
        .set({
          spentMonthlyCents: totals.agentTotal,
          updatedAt: new Date(),
        })
        .where(eq(agents.id, inserted.agentId));

      await tx
        .update(organizations)
        .set({
          spentMonthlyCents: totals.organizationTotal,
          updatedAt: new Date(),
        })
        .where(eq(organizations.id, orgId));

      return { event: inserted, inserted: true };
    });

    if (options?.oncePerHeartbeatRun) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`heartbeat-run-budget:${result.event.id}`}))`);
        const current = await tx
          .select()
          .from(costEvents)
          .where(eq(costEvents.id, result.event.id))
          .then((rows) => rows[0] ?? null);
        if (!current || current.budgetEvaluatedAt) return;

        // The ledger commit precedes this replayable side effect. Holding the
        // advisory lock serializes concurrent finalizers; a thrown evaluation
        // leaves the marker empty so the next terminal-effects attempt retries.
        await budgets.evaluateCostEvent(current);
        await tx
          .update(costEvents)
          .set({ budgetEvaluatedAt: new Date() })
          .where(and(
            eq(costEvents.id, current.id),
            isNull(costEvents.budgetEvaluatedAt),
          ));
      });
    } else if (result.inserted) {
      await budgets.evaluateCostEvent(result.event);
    }
    return result;
  }

  return {
    createEvent: async (orgId: string, data: Omit<typeof costEvents.$inferInsert, "orgId">) => {
      return (await createEventInternal(orgId, data)).event;
    },

    createHeartbeatRunEventOnce: async (
      orgId: string,
      data: Omit<typeof costEvents.$inferInsert, "orgId">,
      onInsert?: (tx: any, event: typeof costEvents.$inferSelect) => Promise<void>,
    ) => createEventInternal(orgId, data, {
      oncePerHeartbeatRun: true,
      onInsert,
    }),
  };
}
