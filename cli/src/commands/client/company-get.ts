import type { Organization } from "@rudderhq/shared";
import type { Command } from "commander";
import {
  addClientAction,
  printOutput,
} from "./common.js";

export function registerOrganizationGetCommand(company: Command): void {
  addClientAction(
    company
      .command("get")
      .description("Get one organization")
      .argument("<orgId>", "Organization ID"),
    async (ctx, orgId: string) => {
      const row = await ctx.api.get<Organization>(`/api/orgs/${orgId}`);
      printOutput(row, { json: ctx.json });
    },
  );
}
