import type {
  OrganizationSkill,
  OrganizationSkillLocalScanConflict,
  OrganizationSkillLocalScanRequest,
  OrganizationSkillLocalScanResult,
  OrganizationSkillLocalScanSkipped,
  OrganizationSkillProjectScanConflict,
  OrganizationSkillProjectScanRequest,
  OrganizationSkillProjectScanResult,
  OrganizationSkillProjectScanSkipped,
} from "@rudderhq/shared";
import path from "node:path";
import type { projectService } from "../projects.js";
import type { ImportedSkill, ProjectSkillScanTarget } from "./organization-skills.catalog.js";
import {
  asString,
  normalizeSkillDirectory,
  normalizeSourceLocatorDirectory,
  resolveManagedSkillsRoot,
  statPath
} from "./organization-skills.catalog.js";
import {
  discoverProjectWorkspaceSkillDirectories,
  readLocalSkillImportFromDirectory,
  readLocalSkillImports,
} from "./organization-skills.sources.js";

type ProjectLookup = Pick<ReturnType<typeof projectService>, "list" | "listByIds">;

type OrganizationSkillScanContext = {
  ensureSkillInventoryCurrent: (orgId: string) => Promise<void>;
  listFull: (orgId: string) => Promise<OrganizationSkill[]>;
  projects: ProjectLookup;
  upsertImportedSkills: (orgId: string, imported: ImportedSkill[]) => Promise<OrganizationSkill[]>;
};

export function createOrganizationSkillScanHandlers(context: OrganizationSkillScanContext) {
  const { ensureSkillInventoryCurrent, listFull, projects, upsertImportedSkills } = context;

  const applyLocalScanMetadata = (skill: ImportedSkill, root: string): ImportedSkill => ({
    ...skill,
    metadata: {
      ...(skill.metadata ?? {}),
      sourceKind: "local_scan",
      sourceRoot: root,
    },
  });

  const prepareSameDirectoryLocalScanUpdate = (
    existingSkill: OrganizationSkill,
    nextSkill: ImportedSkill,
    root: string,
  ): ImportedSkill => {
    const existingMetadata = existingSkill.metadata ?? {};
    const existingSourceKind = asString(existingMetadata.sourceKind);
    const metadata: Record<string, unknown> = {
      ...(nextSkill.metadata ?? {}),
      ...existingMetadata,
      sourceKind: existingSourceKind || "local_scan",
    };

    if (metadata.sourceKind === "local_scan") {
      metadata.sourceRoot = root;
    } else {
      delete metadata.sourceRoot;
    }

    return {
      ...nextSkill,
      key: existingSkill.key,
      slug: existingSkill.slug,
      metadata,
    };
  };

  async function beginScan(orgId: string) {
    const imported: OrganizationSkill[] = [];
    const updated: OrganizationSkill[] = [];
    const warnings: string[] = [];
    const accepted = [...await listFull(orgId)];
    const byKey = new Map(accepted.map((skill) => [skill.key, skill]));

    function trackWarning(message: string) {
      warnings.push(message);
      return message;
    }

    async function accept(skill: ImportedSkill, localRoot?: string) {
      const sourceDir = normalizeSourceLocatorDirectory(skill.sourceLocator);
      function sameLocalDirectory(existing: OrganizationSkill) {
        return existing.sourceType === "local_path" && sourceDir && normalizeSkillDirectory(existing) === sourceDir;
      }

      let existing = byKey.get(skill.key);
      if (existing && !sameLocalDirectory(existing)) {
        return {
          existingSkillId: existing.id,
          existingSkillKey: existing.key,
          existingSourceLocator: existing.sourceLocator,
          reason: `Skill key ${skill.key} already points at ${existing.sourceLocator ?? "another source"}.`,
        };
      }
      // Local scans may rediscover a managed skill under a new key. Project
      // scans only replace a matching key at the same local directory.
      if (!existing && localRoot !== undefined) existing = accepted.find(sameLocalDirectory);
      if (!existing) {
        const conflict = accepted.find((entry) =>
          entry.slug === skill.slug && normalizeSkillDirectory(entry) !== sourceDir);
        if (conflict) {
          return {
            existingSkillId: conflict.id,
            existingSkillKey: conflict.key,
            existingSourceLocator: conflict.sourceLocator,
            reason: `Slug ${skill.slug} is already in use by ${conflict.sourceLocator ?? conflict.key}.`,
          };
        }
      }

      const next = existing && localRoot !== undefined
        ? prepareSameDirectoryLocalScanUpdate(existing, skill, localRoot)
        : skill;
      const [persisted] = await upsertImportedSkills(orgId, [next]);
      if (!persisted) return;
      (existing ? updated : imported).push(persisted);
      const index = accepted.findIndex((entry) => entry.id === persisted.id || entry.key === persisted.key);
      if (index >= 0) accepted[index] = persisted;
      else accepted.push(persisted);
      byKey.set(persisted.key, persisted);
    }

    return { imported, updated, warnings, trackWarning, accept };
  }

  async function scanProjectWorkspaces(
    orgId: string,
    input: OrganizationSkillProjectScanRequest = {},
  ): Promise<OrganizationSkillProjectScanResult> {
    await ensureSkillInventoryCurrent(orgId);
    const projectRows = input.projectIds?.length
      ? await projects.listByIds(orgId, input.projectIds)
      : await projects.list(orgId);
    const workspaceFilter = new Set(input.workspaceIds ?? []);
    const skipped: OrganizationSkillProjectScanSkipped[] = [];
    const conflicts: OrganizationSkillProjectScanConflict[] = [];
    const { imported, updated, warnings, trackWarning, accept } = await beginScan(orgId);
    const scanTargets: ProjectSkillScanTarget[] = [];
    const scannedProjectIds = new Set<string>();
    let discovered = 0;

    for (const project of projectRows) {
      for (const workspace of project.workspaces) {
        if (workspaceFilter.size > 0 && !workspaceFilter.has(workspace.id)) continue;
        const location = {
          projectId: project.id,
          projectName: project.name,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
        };
        const workspaceCwd = asString(workspace.cwd);
        if (!workspaceCwd || !(await statPath(workspaceCwd))?.isDirectory()) {
          const detail = workspaceCwd
            ? `local workspace path is not available at ${workspaceCwd}.`
            : "no local workspace path is configured.";
          skipped.push({
            ...location,
            path: workspaceCwd,
            reason: trackWarning(`Skipped ${project.name} / ${workspace.name}: ${detail}`),
          });
          continue;
        }
        scanTargets.push({ ...location, workspaceCwd });
      }
    }

    for (const target of scanTargets) {
      scannedProjectIds.add(target.projectId);
      const directories = await discoverProjectWorkspaceSkillDirectories(target);
      const { workspaceCwd, ...location } = target;

      for (const directory of directories) {
        discovered += 1;

        let nextSkill: ImportedSkill;
        try {
          nextSkill = await readLocalSkillImportFromDirectory(orgId, directory.skillDir, {
            inventoryMode: directory.inventoryMode,
            metadata: { sourceKind: "project_scan", ...location, workspaceCwd },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          skipped.push({
            ...location,
            path: directory.skillDir,
            reason: trackWarning(`Skipped ${directory.skillDir}: ${message}`),
          });
          continue;
        }

        const conflict = await accept(nextSkill);
        if (conflict) {
          conflicts.push({
            slug: nextSkill.slug,
            key: nextSkill.key,
            ...location,
            path: directory.skillDir,
            ...conflict,
          });
        }
      }
    }

    return {
      scannedProjects: scannedProjectIds.size,
      scannedWorkspaces: scanTargets.length,
      discovered,
      imported,
      updated,
      skipped,
      conflicts,
      warnings,
    };
  }

  async function scanLocalSkillRoots(
    orgId: string,
    input: OrganizationSkillLocalScanRequest = {},
  ): Promise<OrganizationSkillLocalScanResult> {
    await ensureSkillInventoryCurrent(orgId);

    const requestedRoots = input.roots?.length
      ? input.roots
      : [resolveManagedSkillsRoot(orgId)];
    const roots = Array.from(
      new Set(
        requestedRoots
          .map((root) => root.trim())
          .filter(Boolean)
          .map((root) => path.resolve(root)),
      ),
    );

    const skipped: OrganizationSkillLocalScanSkipped[] = [];
    const conflicts: OrganizationSkillLocalScanConflict[] = [];
    const { imported, updated, warnings, trackWarning, accept } = await beginScan(orgId);
    let discovered = 0;

    for (const root of roots) {
      const rootStat = await statPath(root);
      if (!rootStat?.isDirectory()) {
        skipped.push({
          root,
          path: null,
          reason: trackWarning(`Skipped ${root}: local skill root is not available.`),
        });
        continue;
      }

      let discoveredSkills: ImportedSkill[];
      try {
        discoveredSkills = await readLocalSkillImports(orgId, root);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        skipped.push({
          root,
          path: root,
          reason: trackWarning(`Skipped ${root}: ${message}`),
        });
        continue;
      }

      discovered += discoveredSkills.length;

      for (const discoveredSkill of discoveredSkills) {
        const nextSkill = applyLocalScanMetadata(discoveredSkill, root);
        const conflict = await accept(nextSkill, root);
        if (conflict) {
          conflicts.push({
            root,
            slug: nextSkill.slug,
            key: nextSkill.key,
            path: nextSkill.sourceLocator ?? root,
            ...conflict,
          });
        }
      }
    }

    return {
      scannedRoots: roots.length,
      discovered,
      imported,
      updated,
      skipped,
      conflicts,
      warnings,
    };
  }

  return {
    scanProjectWorkspaces,
    scanLocalSkillRoots,
  };
}
