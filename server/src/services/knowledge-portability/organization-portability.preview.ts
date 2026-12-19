import type {
  OrganizationPortabilityInclude,
  OrganizationPortabilityPreview,
  OrganizationPortabilityPreviewAgentPlan,
  OrganizationPortabilityPreviewResult
} from "@rudderhq/shared";
import {
  deriveProjectUrlKey,
  normalizeAgentUrlKey
} from "@rudderhq/shared";
import { notFound, unprocessable } from "../../errors.js";
import { agentService } from "../agents.js";
import { organizationSkillService } from "../organization-skills.js";
import { organizationService } from "../orgs.js";
import { projectService } from "../projects.js";

import {
  DEFAULT_COLLISION_STRATEGY,
  normalizeSkillSlug,
  resolveImportMode,
  resolvePortableAutomationDefinition,
  uniqueNameBySlug,
  uniqueProjectName,
  type ImportBehaviorOptions,
  type ImportPlanInternal
} from "./organization-portability.core.js";
import {
  applySelectedFilesToSource,
  ensureMarkdownPath,
  normalizeInclude,
  readPortableTextFile,
} from "./organization-portability.files.js";
import { parseFrontmatterMarkdown } from "./organization-portability.package.js";
import { resolveSource } from "./organization-portability.resolve-source.js";

type PreviewContext = {
  organizations: ReturnType<typeof organizationService>;
  agents: ReturnType<typeof agentService>;
  projects: ReturnType<typeof projectService>;
  organizationSkills: ReturnType<typeof organizationSkillService>;
};

export function createOrganizationPortabilityPreviewHandlers(context: PreviewContext) {
  const { organizations, agents, projects, organizationSkills } = context;

  async function buildPreview(
    input: OrganizationPortabilityPreview,
    options?: ImportBehaviorOptions,
  ): Promise<ImportPlanInternal & { requiresAutomationCreation: boolean }> {
    const mode = resolveImportMode(options);
    const requestedInclude = normalizeInclude(input.include);
    const source = applySelectedFilesToSource(await resolveSource(input.source), input.selectedFiles);
    const manifest = source.manifest;
    const include: OrganizationPortabilityInclude = {
      organization: requestedInclude.organization && manifest.organization !== null,
      agents: requestedInclude.agents && manifest.agents.length > 0,
      projects: requestedInclude.projects && manifest.projects.length > 0,
      issues: requestedInclude.issues && manifest.issues.length > 0,
      skills: requestedInclude.skills && manifest.skills.length > 0,
    };
    const collisionStrategy = input.collisionStrategy ?? DEFAULT_COLLISION_STRATEGY;
    if (mode === "agent_safe" && collisionStrategy === "replace") {
      throw unprocessable("Safe import routes do not allow replace collision strategy.");
    }
    const warnings = [...source.warnings];
    const errors: string[] = [];

    if (include.organization && !manifest.organization) {
      errors.push("Manifest does not include organization metadata.");
    }

    const selectedSlugs = include.agents
      ? (
          input.agents && input.agents !== "all"
            ? Array.from(new Set(input.agents))
            : manifest.agents.map((agent) => agent.slug)
        )
      : [];

    const selectedAgents = include.agents
      ? manifest.agents.filter((agent) => selectedSlugs.includes(agent.slug))
      : [];
    const selectedMissing = selectedSlugs.filter((slug) => !manifest.agents.some((agent) => agent.slug === slug));
    for (const missing of selectedMissing) {
      errors.push(`Selected agent slug not found in manifest: ${missing}`);
    }

    if (include.agents && selectedAgents.length === 0) {
      warnings.push("No agents selected for import.");
    }

    const availableSkillKeys = new Set(manifest.skills.map((skill) => skill.key));
    const skillSlugCounts = new Map<string, number>();
    for (const { slug } of manifest.skills) skillSlugCounts.set(slug, (skillSlugCounts.get(slug) ?? 0) + 1);

    function readManifestDocument(entry: { path: string; slug: string }, kind: "agent" | "project" | "task") {
      const filePath = ensureMarkdownPath(entry.path);
      const displayPath = kind === "agent" ? filePath : entry.path;
      const markdown = readPortableTextFile(source.files, filePath);
      if (markdown === null) {
        errors.push(`Missing markdown file for ${kind} ${entry.slug}: ${displayPath}`);
        return null;
      }
      const { frontmatter } = parseFrontmatterMarkdown(markdown);
      if (frontmatter.kind && frontmatter.kind !== kind) {
        const label = kind === "agent" ? "Agent" : kind === "project" ? "Project" : "Task";
        warnings.push(`${label} markdown ${displayPath} does not declare kind: ${kind} in frontmatter.`);
      }
      return frontmatter;
    }

    for (const agent of selectedAgents) {
      if (!readManifestDocument(agent, "agent")) continue;
      for (const skillRef of agent.skills) {
        if (!availableSkillKeys.has(skillRef) && skillSlugCounts.get(skillRef) !== 1) {
          warnings.push(`Agent ${agent.slug} references skill ${skillRef}, but that skill is not present in the package.`);
        }
      }
    }

    if (include.projects) {
      for (const project of manifest.projects) readManifestDocument(project, "project");
    }

    let requiresAutomationCreation = false;
    if (include.issues) {
      const projectBySlug = new Map(manifest.projects.map((project) => [project.slug, project]));
      for (const issue of manifest.issues) {
        const frontmatter = readManifestDocument(issue, "task");
        if (!frontmatter) continue;
        if (issue.projectWorkspaceKey) {
          const project = issue.projectSlug ? projectBySlug.get(issue.projectSlug) ?? null : null;
          if (!project) {
            warnings.push(`Task ${issue.slug} references workspace key ${issue.projectWorkspaceKey}, but its project is not present in the package.`);
          } else if (!project.workspaces.some((workspace) => workspace.key === issue.projectWorkspaceKey)) {
            warnings.push(`Task ${issue.slug} references missing project workspace key ${issue.projectWorkspaceKey}.`);
          }
        }
        if (issue.recurring) {
          if (!issue.projectSlug) {
            errors.push(`Recurring task ${issue.slug} must declare a project to import as an automation.`);
          }
          if (!issue.assigneeAgentSlug) {
            errors.push(`Recurring task ${issue.slug} must declare an assignee to import as an automation.`);
          }
          const resolvedAutomation = resolvePortableAutomationDefinition(issue, frontmatter.schedule);
          requiresAutomationCreation = true;
          warnings.push(...resolvedAutomation.warnings);
          errors.push(...resolvedAutomation.errors);
        }
      }
    }

    for (const envInput of manifest.envInputs) {
      if (envInput.portability === "system_dependent") {
        warnings.push(`Environment input ${envInput.key}${envInput.agentSlug ? ` for ${envInput.agentSlug}` : ""} is system-dependent and may need manual adjustment after import.`);
      }
    }

    let targetOrganizationId: string | null = null;
    let targetOrganizationName: string | null = null;

    if (input.target.mode === "existing_organization") {
      const targetOrganization = await organizations.getById(input.target.orgId);
      if (!targetOrganization) throw notFound("Target organization not found");
      targetOrganizationId = targetOrganization.id;
      targetOrganizationName = targetOrganization.name;
    }

    const agentPlans: OrganizationPortabilityPreviewAgentPlan[] = [];
    const existingSlugToAgent = new Map<string, { id: string; name: string }>();
    const existingSlugs = new Set<string>();
    const projectPlans: OrganizationPortabilityPreviewResult["plan"]["projectPlans"] = [];
    const issuePlans: OrganizationPortabilityPreviewResult["plan"]["issuePlans"] = [];
    const existingProjectSlugToProject = new Map<string, { id: string; name: string }>();
    const existingProjectSlugs = new Set<string>();

    if (input.target.mode === "existing_organization") {
      const existingAgents = await agents.list(input.target.orgId);
      for (const existing of existingAgents) {
        const slug = normalizeAgentUrlKey(existing.name) ?? existing.id;
        if (!existingSlugToAgent.has(slug)) existingSlugToAgent.set(slug, existing);
        existingSlugs.add(slug);
      }
      const existingProjects = await projects.list(input.target.orgId);
      for (const existing of existingProjects) {
        if (!existingProjectSlugToProject.has(existing.urlKey)) {
          existingProjectSlugToProject.set(existing.urlKey, { id: existing.id, name: existing.name });
        }
        existingProjectSlugs.add(existing.urlKey);
      }

      const existingSkills = await organizationSkills.listFull(input.target.orgId);
      const existingSkillKeys = new Set(existingSkills.map((skill) => skill.key));
      const existingSkillSlugs = new Set(existingSkills.map((skill) => normalizeSkillSlug(skill.slug) ?? skill.slug));
      for (const skill of manifest.skills) {
        const skillSlug = normalizeSkillSlug(skill.slug) ?? skill.slug;
        if (existingSkillKeys.has(skill.key) || existingSkillSlugs.has(skillSlug)) {
          if (mode === "agent_safe") {
            warnings.push(`Existing skill "${skill.slug}" matched during safe import and will ${collisionStrategy === "skip" ? "be skipped" : "be renamed"} instead of overwritten.`);
          } else if (collisionStrategy === "replace") {
            warnings.push(`Existing skill "${skill.slug}" (${skill.key}) will be overwritten by import.`);
          }
        }
      }
    }

    function planEntry(
      kind: "agent" | "project",
      entry: { slug: string; name: string },
      existing: { id: string; name: string } | undefined,
    ) {
      const { slug, name } = entry;
      let action: OrganizationPortabilityPreviewAgentPlan["action"] = "create";
      let plannedName = name;
      let reason: string | null = null;
      if (existing) {
        if (mode === "board_full" && collisionStrategy === "replace") {
          action = "update";
          plannedName = existing.name;
          reason = "Existing slug matched; replace strategy.";
        } else if (collisionStrategy === "skip") {
          action = "skip";
          plannedName = existing.name;
          reason = "Existing slug matched; skip strategy.";
        } else {
          if (kind === "agent") {
            plannedName = uniqueNameBySlug(name, existingSlugs);
            existingSlugs.add(normalizeAgentUrlKey(plannedName) ?? slug);
          } else {
            plannedName = uniqueProjectName(name, existingProjectSlugs);
            existingProjectSlugs.add(deriveProjectUrlKey(plannedName, plannedName));
          }
          reason = "Existing slug matched; rename strategy.";
        }
      }
      // Reserve the collision-free slug before applying display name overrides.
      plannedName = input.nameOverrides?.[slug] || plannedName;
      if (action === "update") warnings.push(`Existing ${kind} "${plannedName}" (${slug}) will be overwritten by import.`);
      return { slug, action, plannedName, reason };
    }

    for (const agent of selectedAgents) {
      const existing = existingSlugToAgent.get(agent.slug);
      const { reason, ...plan } = planEntry("agent", agent, existing);
      agentPlans.push({ ...plan, existingAgentId: existing?.id ?? null, reason });
    }
    if (include.projects) {
      for (const project of manifest.projects) {
        const existing = existingProjectSlugToProject.get(project.slug);
        const { reason, ...plan } = planEntry("project", project, existing);
        projectPlans.push({ ...plan, existingProjectId: existing?.id ?? null, reason });
      }
    }

    if (include.issues) {
      for (const manifestIssue of manifest.issues) {
        issuePlans.push({
          slug: manifestIssue.slug,
          action: "create",
          plannedTitle: manifestIssue.title,
          reason: manifestIssue.recurring ? "Recurring task will be imported as an automation." : null,
        });
      }
    }

    const preview: OrganizationPortabilityPreviewResult = {
      include,
      targetOrganizationId,
      targetOrganizationName,
      collisionStrategy,
      selectedAgentSlugs: selectedAgents.map((agent) => agent.slug),
      plan: {
        organizationAction: input.target.mode === "new_organization"
          ? "create"
          : include.organization && mode === "board_full"
            ? "update"
            : "none",
        agentPlans,
        projectPlans,
        issuePlans,
      },
      manifest,
      files: source.files,
      envInputs: manifest.envInputs ?? [],
      warnings,
      errors,
    };

    return {
      preview,
      source,
      include,
      collisionStrategy,
      selectedAgents,
      requiresAutomationCreation,
    };
  }

  async function previewImport(
    input: OrganizationPortabilityPreview,
    options?: ImportBehaviorOptions,
  ): Promise<OrganizationPortabilityPreviewResult> {
    const plan = await buildPreview(input, options);
    return plan.preview;
  }

  return { buildPreview, previewImport };
}
