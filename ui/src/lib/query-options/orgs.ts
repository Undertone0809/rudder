import { organizationsApi } from "../../api/orgs";
import { queryKeys } from "../queryKeys";
import { idQuery, pairQuery, staticQuery } from "./timing";

export const organizationsListOptions = staticQuery(() => queryKeys.organizations.all, () => organizationsApi.list());

export const intelligenceProfilesOptions = idQuery(
  queryKeys.organizations.intelligenceProfiles,
  organizationId => organizationsApi.listIntelligenceProfiles(organizationId),
);

export const libraryDocumentsOptions = idQuery(
  queryKeys.organizations.libraryDocuments,
  organizationId => organizationsApi.listLibraryDocuments(organizationId),
);

export const organizationResourcesOptions = idQuery(
  queryKeys.organizations.resources,
  organizationId => organizationsApi.listResources(organizationId),
);

export const workspaceBackupsOptions = idQuery(
  queryKeys.organizations.workspaceBackups,
  organizationId => organizationsApi.listWorkspaceBackups(organizationId),
);

export const workspaceFilesOptions = pairQuery(
  queryKeys.organizations.workspaceFiles,
  (organizationId, directoryPath) => organizationsApi.listWorkspaceFiles(organizationId, directoryPath),
);

export const workspaceFileOptions = pairQuery(
  queryKeys.organizations.workspaceFile,
  (organizationId, filePath) => organizationsApi.readWorkspaceFile(organizationId, filePath),
);
