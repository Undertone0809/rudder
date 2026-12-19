import type { ActivityEvent } from "@rudderhq/shared";
import { Command } from "commander";
import {
  addClientAction,
  printClientRows,
  type BaseClientOptions
} from "./common.js";

interface ActivityListOptions extends BaseClientOptions {
  orgId?: string;
  agentId?: string;
  entityType?: string;
  entityId?: string;
}

export function registerActivityCommands(program: Command): void {
  const activity = program.command("activity").description("Activity log operations");

  addClientAction(
    activity
      .command("list")
      .description("List organization activity log entries")
      .option("-O, --org-id <id>", "Organization ID")
      .option("--agent-id <id>", "Filter by agent ID")
      .option("--entity-type <type>", "Filter by entity type")
      .option("--entity-id <id>", "Filter by entity ID"),
    async (ctx, opts: ActivityListOptions) => {
      const params = new URLSearchParams();
      if (opts.agentId) params.set("agentId", opts.agentId);
      if (opts.entityType) params.set("entityType", opts.entityType);
      if (opts.entityId) params.set("entityId", opts.entityId);

      const query = params.toString();
      const path = `/api/orgs/${ctx.orgId}/activity${query ? `?${query}` : ""}`;
      const rows = (await ctx.api.get<ActivityEvent[]>(path)) ?? [];

      printClientRows(rows, ctx.json, (row) => ({
        id: row.id,
        action: row.action,
        actorType: row.actorType,
        actorId: row.actorId,
        entityType: row.entityType,
        entityId: row.entityId,
        createdAt: String(row.createdAt),
      }));
    },
    { requireCompany: true },
  );
}
