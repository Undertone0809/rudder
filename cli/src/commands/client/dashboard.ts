import type { DashboardSummary } from "@rudderhq/shared";
import { Command } from "commander";
import {
  addClientResult,
} from "./common.js";

export function registerDashboardCommands(program: Command): void {
  const dashboard = program.command("dashboard").description("Dashboard summary operations");

  addClientResult(
    dashboard
      .command("get")
      .description("Get dashboard summary for an organization")
      .option("-O, --org-id <id>", "Organization ID"),
    (ctx) => ctx.api.get<DashboardSummary>(`/api/orgs/${ctx.orgId}/dashboard`),
    { requireCompany: true },
  );
}
