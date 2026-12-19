import {
  organizationSkillImportSchema,
  organizationSkillLocalScanRequestSchema,
  organizationSkillProjectScanRequestSchema,
  type OrganizationSkillDetail,
  type OrganizationSkillFileDetail,
  type OrganizationSkillImportResult,
  type OrganizationSkillListItem,
  type OrganizationSkillLocalScanResult,
  type OrganizationSkillProjectScanResult,
} from "@rudderhq/shared";
import { Command } from "commander";
import {
  addClientAction,
  addClientResult,
  parseOptionalCsv,
  printClientRows,
  printOutput,
  type BaseClientOptions,
} from "./common.js";
import { describeCapability, formatExamplesAndCautions } from "./help.js";

export function searchOrganizationSkills(rows: OrganizationSkillListItem[], query: string): OrganizationSkillListItem[] {
  const normalized = query.trim().toLocaleLowerCase("en-US");
  if (!normalized) return [];
  return rows.filter((row) => [
    row.id,
    row.key,
    row.slug,
    row.name,
    row.description,
    row.sourceType,
    row.sourceLocator,
    row.sourceRef,
    row.sourceLabel,
    row.sourceBadge,
    row.sourcePath,
  ].some((value) => typeof value === "string" && value.toLocaleLowerCase("en-US").includes(normalized)));
}

interface SkillImportOptions extends BaseClientOptions {
  orgId?: string;
  source: string;
}

interface SkillFileOptions extends BaseClientOptions {
  orgId?: string;
  path?: string;
}

interface SkillScanLocalOptions extends BaseClientOptions {
  orgId?: string;
  roots?: string;
}

interface SkillScanProjectsOptions extends BaseClientOptions {
  orgId?: string;
  projectIds?: string;
  workspaceIds?: string;
}

export function registerSkillCommands(program: Command): void {
  const skill = program.command("skill").description("Organization skill library operations");

  addClientAction(
    describeCapability(skill.command("list"))
      .option("-O, --org-id <id>", "Organization ID"),
    async (ctx) => {
      const rows = (await ctx.api.get<OrganizationSkillListItem[]>(`/api/orgs/${ctx.orgId}/skills`)) ?? [];

      printClientRows(rows, ctx.json, (row) => ({
        id: row.id,
        key: row.key,
        slug: row.slug,
        name: row.name,
        sourceBadge: row.sourceBadge,
        compatibility: row.compatibility,
        attachedAgentCount: row.attachedAgentCount,
      }));
    },
    { requireCompany: true },
  );

  addClientAction(
    describeCapability(skill.command("search"))
      .argument("<query>", "Skill name, slug, description, source, or selection key")
      .option("-O, --org-id <id>", "Organization ID"),
    async (ctx, query: string) => {
      const rows = (await ctx.api.get<OrganizationSkillListItem[]>(`/api/orgs/${ctx.orgId}/skills`)) ?? [];
      printOutput(searchOrganizationSkills(rows, query), { json: ctx.json });
    },
    { requireCompany: true },
  );

  addClientResult(
    describeCapability(skill.command("get"))
      .argument("<skillId>", "Skill ID")
      .option("-O, --org-id <id>", "Organization ID"),
    (ctx, skillId: string) => ctx.api.get<OrganizationSkillDetail>(`/api/orgs/${ctx.orgId}/skills/${skillId}`),
    { requireCompany: true },
  );

  addClientResult(
    describeCapability(skill.command("file"))
      .argument("<skillId>", "Skill ID")
      .option("-O, --org-id <id>", "Organization ID")
      .option("--path <path>", "Skill package file path", "SKILL.md")
      .addHelpText("after", formatExamplesAndCautions({
        examples: [
          {
            description: "Read the main skill trigger and workflow instructions:",
            command: "rudder skill file <skill-uuid> --path SKILL.md --org-id <org-id>",
          },
          {
            description: "Inspect a specific reference file in the skill package:",
            command: "rudder skill file <skill-uuid> --path references/usage.md --json",
          },
        ],
        cautions: [
          "Prefer the skill UUID for slashful keys such as local/<hash>/<slug>.",
          "Read SKILL.md before assuming a skill's trigger or workflow behavior.",
        ],
      })),
    async (ctx, skillId: string, opts: SkillFileOptions) => {
      const query = new URLSearchParams({ path: opts.path ?? "SKILL.md" });
      return ctx.api.get<OrganizationSkillFileDetail>(
        `/api/orgs/${ctx.orgId}/skills/${skillId}/files?${query.toString()}`,
      );
    },
    { requireCompany: true },
  );

  addClientResult(
    describeCapability(skill.command("import"))
      .option("-O, --org-id <id>", "Organization ID")
      .requiredOption("--source <source>", "Skill source (local path, URL, or repo ref)")
      .addHelpText("after", formatExamplesAndCautions({
        examples: [
          {
            description: "Import a durable organization-shared skill package:",
            command: "rudder skill import --org-id <org-id> --source /abs/path/to/skill --json",
          },
          {
            description: "List imported skills afterward to get stable ids:",
            command: "rudder skill list --org-id <org-id> --json",
          },
        ],
        cautions: [
          "Import organization-shared skills from durable shared paths, not disposable agent-private work directories.",
          "Importing a skill does not automatically enable it for every agent; update agent skill selections separately.",
        ],
      })),
    async (ctx, opts: SkillImportOptions) => {
      const payload = organizationSkillImportSchema.parse({ source: opts.source });
      return ctx.api.post<OrganizationSkillImportResult>(`/api/orgs/${ctx.orgId}/skills/import`, payload);
    },
    { requireCompany: true },
  );

  addClientResult(
    describeCapability(skill.command("scan-local"))
      .option("-O, --org-id <id>", "Organization ID")
      .option("--roots <csv>", "Comma-separated local roots to scan"),
    async (ctx, opts: SkillScanLocalOptions) => {
      const payload = organizationSkillLocalScanRequestSchema.parse({
        roots: parseOptionalCsv(opts.roots),
      });
      return ctx.api.post<OrganizationSkillLocalScanResult>(
        `/api/orgs/${ctx.orgId}/skills/scan-local`,
        payload,
      );
    },
    { requireCompany: true },
  );

  addClientResult(
    describeCapability(skill.command("scan-projects"))
      .option("-O, --org-id <id>", "Organization ID")
      .option("--project-ids <csv>", "Comma-separated project IDs")
      .option("--workspace-ids <csv>", "Comma-separated workspace IDs"),
    async (ctx, opts: SkillScanProjectsOptions) => {
      const payload = organizationSkillProjectScanRequestSchema.parse({
        projectIds: parseOptionalCsv(opts.projectIds),
        workspaceIds: parseOptionalCsv(opts.workspaceIds),
      });
      return ctx.api.post<OrganizationSkillProjectScanResult>(
        `/api/orgs/${ctx.orgId}/skills/scan-projects`,
        payload,
      );
    },
    { requireCompany: true },
  );
}
