import type { Organization } from "@rudderhq/shared";
import type { Command } from "commander";
import {
  addClientResult,
} from "./common.js";

export function registerOrganizationGetCommand(company: Command): void {
  addClientResult(
    company
      .command("get")
      .description("Get one organization")
      .argument("<orgId>", "Organization ID"),
    (ctx, orgId: string) => ctx.api.get<Organization>(`/api/orgs/${orgId}`),
  );
}
