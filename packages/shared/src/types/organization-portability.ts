import type { z } from "zod";
import type { portabilityManifestSchema } from "../validators/organization-portability.js";

// Use the parsed manifest (including defaults) for persisted fields. Keep named
// interfaces at nested boundaries and the extra fields supplied by exporters.
type Manifest = z.output<typeof portabilityManifestSchema>;
type IncludedEntities = Manifest["includes"];
type EnvInput = Manifest["envInputs"][number];
type SkillEntry = Manifest["skills"][number];
type ProjectEntry = Manifest["projects"][number];
type IssueEntry = Manifest["issues"][number];
type AutomationEntry = NonNullable<IssueEntry["automation"]>;
type WorkspaceEntry = ProjectEntry["workspaces"][number];
type TriggerEntry = AutomationEntry["triggers"][number];

export interface OrganizationPortabilityInclude extends IncludedEntities {}

export interface OrganizationPortabilityEnvInput extends EnvInput {}

export type OrganizationPortabilityFileEntry =
  | string
  | {
      encoding: "base64";
      data: string;
      contentType?: string | null;
    };

export interface OrganizationPortabilityOrganizationManifestEntry
  extends NonNullable<Manifest["organization"]> {}

export interface OrganizationPortabilitySidebarOrder extends NonNullable<Manifest["sidebar"]> {}

export interface OrganizationPortabilityProjectManifestEntry extends Omit<ProjectEntry, "workspaces"> {
  icon: string | null;
  workspaces: OrganizationPortabilityProjectWorkspaceManifestEntry[];
}

export interface OrganizationPortabilityProjectWorkspaceManifestEntry extends WorkspaceEntry {}

export interface OrganizationPortabilityIssueAutomationTriggerManifestEntry extends TriggerEntry {}

export interface OrganizationPortabilityIssueAutomationManifestEntry extends Omit<AutomationEntry, "triggers"> {
  triggers: OrganizationPortabilityIssueAutomationTriggerManifestEntry[];
}

export interface OrganizationPortabilityIssueManifestEntry extends Omit<IssueEntry, "automation"> {
  parentIssueSlug: string | null;
  automation: OrganizationPortabilityIssueAutomationManifestEntry | null;
}

export interface OrganizationPortabilityAgentManifestEntry extends Omit<Manifest["agents"][number], "reportsToSlug"> {
  /**
   * Deprecated v4 compatibility field. New exports always write null and
   * imports ignore historical relationships.
   */
  reportsToSlug?: string | null;
}

export interface OrganizationPortabilitySkillManifestEntry extends SkillEntry {}

export interface OrganizationPortabilityManifest extends Pick<Manifest, "schemaVersion" | "generatedAt" | "source"> {
  includes: OrganizationPortabilityInclude;
  organization: OrganizationPortabilityOrganizationManifestEntry | null;
  sidebar: OrganizationPortabilitySidebarOrder | null;
  agents: OrganizationPortabilityAgentManifestEntry[];
  skills: OrganizationPortabilitySkillManifestEntry[];
  projects: OrganizationPortabilityProjectManifestEntry[];
  issues: OrganizationPortabilityIssueManifestEntry[];
  envInputs: OrganizationPortabilityEnvInput[];
}

interface ExportFiles {
  rootPath: string;
  manifest: OrganizationPortabilityManifest;
  files: Record<string, OrganizationPortabilityFileEntry>;
  warnings: string[];
  rudderExtensionPath: string;
}

export interface OrganizationPortabilityExportResult extends ExportFiles {}

export interface OrganizationPortabilityExportPreviewFile {
  path: string;
  kind: "organization" | "agent" | "skill" | "project" | "issue" | "extension" | "readme" | "other";
}

export interface OrganizationPortabilityExportPreviewResult extends ExportFiles {
  fileInventory: OrganizationPortabilityExportPreviewFile[];
  counts: {
    files: number;
    agents: number;
    skills: number;
    projects: number;
    issues: number;
  };
}

export type OrganizationExportJobStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

export type OrganizationExportJobStage =
  | "queued"
  | "collecting"
  | "resolving_selection"
  | "rendering_skills"
  | "rendering_agents"
  | "rendering_projects"
  | "rendering_tasks"
  | "generating_assets"
  | "finalizing"
  | "ready"
  | "failed"
  | "canceled";

export interface OrganizationExportJobProgress {
  stage: OrganizationExportJobStage;
  message: string;
  completed: number;
  total: number;
  fileCount: number | null;
}

export interface OrganizationExportJob {
  id: string;
  orgId: string;
  status: OrganizationExportJobStatus;
  progress: OrganizationExportJobProgress;
  error: string | null;
  resultAvailable: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface OrganizationExportJobCreateResult {
  job: OrganizationExportJob;
}

export type OrganizationPortabilitySource =
  | {
      type: "inline";
      rootPath?: string | null;
      files: Record<string, OrganizationPortabilityFileEntry>;
    }
  | {
      type: "github";
      url: string;
    };

export type OrganizationPortabilityImportTarget =
  | {
      mode: "new_organization";
      newOrganizationName?: string | null;
      newOrganizationIssueKey?: string | null;
    }
  | {
      mode: "existing_organization";
      orgId: string;
    };

export type OrganizationPortabilityAgentSelection = "all" | string[];

export type OrganizationPortabilityCollisionStrategy = "rename" | "skip" | "replace";

export interface OrganizationPortabilityPreviewRequest {
  source: OrganizationPortabilitySource;
  include?: Partial<OrganizationPortabilityInclude>;
  target: OrganizationPortabilityImportTarget;
  agents?: OrganizationPortabilityAgentSelection;
  collisionStrategy?: OrganizationPortabilityCollisionStrategy;
  nameOverrides?: Record<string, string>;
  selectedFiles?: string[];
}

interface NamedItemPlan {
  slug: string;
  action: "create" | "update" | "skip";
  plannedName: string;
  reason: string | null;
}

export interface OrganizationPortabilityPreviewAgentPlan extends NamedItemPlan {
  existingAgentId: string | null;
}

export interface OrganizationPortabilityPreviewProjectPlan extends NamedItemPlan {
  existingProjectId: string | null;
}

export interface OrganizationPortabilityPreviewIssuePlan {
  slug: string;
  action: "create" | "skip";
  plannedTitle: string;
  reason: string | null;
}

export interface OrganizationPortabilityPreviewResult {
  include: OrganizationPortabilityInclude;
  targetOrganizationId: string | null;
  targetOrganizationName: string | null;
  collisionStrategy: OrganizationPortabilityCollisionStrategy;
  selectedAgentSlugs: string[];
  plan: {
    organizationAction: "none" | "create" | "update";
    agentPlans: OrganizationPortabilityPreviewAgentPlan[];
    projectPlans: OrganizationPortabilityPreviewProjectPlan[];
    issuePlans: OrganizationPortabilityPreviewIssuePlan[];
  };
  manifest: OrganizationPortabilityManifest;
  files: Record<string, OrganizationPortabilityFileEntry>;
  envInputs: OrganizationPortabilityEnvInput[];
  warnings: string[];
  errors: string[];
}

export interface OrganizationPortabilityAgentRuntimeOverride {
  agentRuntimeType: string;
  agentRuntimeConfig?: Record<string, unknown>;
}

export interface OrganizationPortabilityImportRequest extends OrganizationPortabilityPreviewRequest {
  agentRuntimeOverrides?: Record<string, OrganizationPortabilityAgentRuntimeOverride>;
}

type ImportedItem = {
  slug: string;
  id: string | null;
  action: "created" | "updated" | "skipped";
  name: string;
  reason: string | null;
};

export interface OrganizationPortabilityImportResult {
  organization: {
    id: string;
    name: string;
    action: "created" | "updated" | "unchanged";
  };
  agents: ImportedItem[];
  projects: ImportedItem[];
  envInputs: OrganizationPortabilityEnvInput[];
  warnings: string[];
}

export interface OrganizationPortabilityExportRequest {
  include?: Partial<OrganizationPortabilityInclude>;
  agents?: string[];
  skills?: string[];
  projects?: string[];
  issues?: string[];
  projectIssues?: string[];
  selectedFiles?: string[];
  expandReferencedSkills?: boolean;
  sidebarOrder?: Partial<OrganizationPortabilitySidebarOrder>;
}
