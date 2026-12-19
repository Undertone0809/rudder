import type { z } from "zod";
import type * as validators from "../validators/organization-skill.js";

type Skill = z.output<typeof validators.organizationSkillSchema>;
type SkillDisplay = Omit<z.output<typeof validators.organizationSkillListItemSchema>, keyof Skill>;

export type OrganizationSkillSourceType = Skill["sourceType"];
export type OrganizationSkillTrustLevel = Skill["trustLevel"];
export type OrganizationSkillCompatibility = Skill["compatibility"];
export type OrganizationSkillSourceBadge = SkillDisplay["sourceBadge"];
export type OrganizationSkillWorkspaceEditPath = SkillDisplay["workspaceEditPath"];

export interface OrganizationSkillFileInventoryEntry
  extends z.output<typeof validators.organizationSkillFileInventoryEntrySchema> {}

interface SkillSummary extends Omit<Skill, "markdown" | "metadata" | "fileInventory"> {
  fileInventory: OrganizationSkillFileInventoryEntry[];
}

export interface OrganizationSkill extends SkillSummary {
  markdown: string;
  metadata: Record<string, unknown> | null;
}

export interface OrganizationSkillListItem extends SkillSummary, SkillDisplay {
  installedPluginId?: string | null;
}

export interface OrganizationSkillUsageAgent extends z.output<typeof validators.organizationSkillUsageAgentSchema> {}

export interface OrganizationSkillDetail extends OrganizationSkill, SkillDisplay {
  usedByAgents: OrganizationSkillUsageAgent[];
}

export interface OrganizationSkillUpdateStatus extends z.output<typeof validators.organizationSkillUpdateStatusSchema> {}

export interface OrganizationSkillImportRequest {
  source: string;
}

export interface OrganizationSkillImportResult {
  imported: OrganizationSkill[];
  warnings: string[];
}

export interface OrganizationSkillUploadFileInput {
  path: string;
  content: string;
}

export interface OrganizationSkillUploadRequest {
  files: OrganizationSkillUploadFileInput[];
}

export interface OrganizationSkillProjectScanRequest {
  projectIds?: string[];
  workspaceIds?: string[];
}

export interface OrganizationSkillProjectScanSkipped
  extends z.output<typeof validators.organizationSkillProjectScanSkippedSchema> {}

export interface OrganizationSkillProjectScanConflict
  extends z.output<typeof validators.organizationSkillProjectScanConflictSchema> {}

interface ScanResult<Skipped, Conflict> {
  discovered: number;
  imported: OrganizationSkill[];
  updated: OrganizationSkill[];
  skipped: Skipped[];
  conflicts: Conflict[];
  warnings: string[];
}

export interface OrganizationSkillProjectScanResult
  extends ScanResult<OrganizationSkillProjectScanSkipped, OrganizationSkillProjectScanConflict> {
  scannedProjects: number;
  scannedWorkspaces: number;
}

export interface OrganizationSkillLocalScanRequest {
  roots?: string[];
}

export interface OrganizationSkillLocalScanSkipped
  extends z.output<typeof validators.organizationSkillLocalScanSkippedSchema> {}

export interface OrganizationSkillLocalScanConflict
  extends z.output<typeof validators.organizationSkillLocalScanConflictSchema> {}

export interface OrganizationSkillLocalScanResult
  extends ScanResult<OrganizationSkillLocalScanSkipped, OrganizationSkillLocalScanConflict> {
  scannedRoots: number;
}

export interface OrganizationSkillCreateRequest {
  name: string;
  slug?: string | null;
  description?: string | null;
  markdown?: string | null;
}

export interface OrganizationSkillFileDetail extends z.output<typeof validators.organizationSkillFileDetailSchema> {}

export interface OrganizationSkillFileUpdateRequest {
  path: string;
  content: string;
}
