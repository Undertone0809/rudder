import type { Db } from "@rudderhq/db";
import { agents, costEvents, financeEvents, goals, heartbeatRuns, issues, projects } from "@rudderhq/db";
import { eq } from "drizzle-orm";
import { notFound, unprocessable } from "../errors.js";

async function assertBelongsToCompany(
  db: Db,
  table: any,
  id: string,
  orgId: string,
  label: string,
) {
  const row = await db
    .select()
    .from(table)
    .where(eq(table.id, id))
    .then((rows) => rows[0] ?? null);

  if (!row) throw notFound(`${label} not found`);
  if ((row as unknown as { orgId: string }).orgId !== orgId) {
    throw unprocessable(`${label} does not belong to organization`);
  }
}

export function financeService(db: Db) {
  return {
    createEvent: async (orgId: string, data: Omit<typeof financeEvents.$inferInsert, "orgId">) => {
      if (data.agentId) await assertBelongsToCompany(db, agents, data.agentId, orgId, "Agent");
      if (data.issueId) await assertBelongsToCompany(db, issues, data.issueId, orgId, "Issue");
      if (data.projectId) await assertBelongsToCompany(db, projects, data.projectId, orgId, "Project");
      if (data.goalId) await assertBelongsToCompany(db, goals, data.goalId, orgId, "Goal");
      if (data.heartbeatRunId) await assertBelongsToCompany(db, heartbeatRuns, data.heartbeatRunId, orgId, "Agent run");
      if (data.costEventId) await assertBelongsToCompany(db, costEvents, data.costEventId, orgId, "Cost event");

      const event = await db
        .insert(financeEvents)
        .values({
          ...data,
          orgId,
          currency: data.currency ?? "USD",
          direction: data.direction ?? "debit",
          estimated: data.estimated ?? false,
        })
        .returning()
        .then((rows) => rows[0]);

      return event;
    },
  };
}
