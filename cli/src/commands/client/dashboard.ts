import type { DashboardSummary } from "@rudderhq/shared";
import { Command } from "commander";
import {
  addClientAction,
  printOutput,
} from "./common.js";

export function registerDashboardCommands(program: Command): void {
  const dashboard = program.command("dashboard").description("Dashboard summary operations");

  addClientAction(
    dashboard
      .command("get")
      .description("Get dashboard summary for an organization")
      .option("-O, --org-id <id>", "Organization ID"),
    async (ctx) => {
      const row = await ctx.api.get<DashboardSummary>(`/api/orgs/${ctx.orgId}/dashboard`);
      printOutput(row, { json: ctx.json });
    },
    { requireCompany: true },
  );
}
