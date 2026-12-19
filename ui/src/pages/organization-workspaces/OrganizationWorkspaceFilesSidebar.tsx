import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { WorkspaceContextSidebar } from "@/components/workbench/WorkspaceContextSidebar";
import { cn } from "@/lib/utils";
import { PanelLeft } from "lucide-react";
import { useEffect } from "react";
import { useI18n } from "../../context/I18nContext";
import { useScrollbarActivityRef } from "../../hooks/useScrollbarActivityRef";
import { libraryCopy } from "../../lib/library-copy";
import { normalizeRequestedPath } from "../../lib/workspace-path-policy";
import { readStoredWorkspaceOpenFileTabState } from "../../lib/workspace-preferences";
import { isWorkspaceBackedOrganizationSkill } from "../../lib/workspace-tree-policy";
import {
  updateSelectedPath,
  updateSelectedResource,
  updateSelectedSkillFile,
} from "./organizationWorkspaceCapabilities";
import { useWorkspaceFiles, useWorkspaceLocation } from "./useWorkspaceFiles";
import { WorkspaceEntryDialogs } from "./WorkspaceEntryDialogs";
import { WorkspaceFilesCard, WorkspaceTreeTools } from "./WorkspaceFilesCard";

export function OrganizationWorkspaceFilesSidebar({ onCollapseSidebar }: { onCollapseSidebar?: () => void } = {}) {
  const { locale } = useI18n();
  const location = useWorkspaceLocation("sidebar");
  const {
    viewedOrganizationId, searchParams, setSearchParams, requestedEntryId,
    requestedSkillId, requestedDirectoryPath, requestedFilePath: selectedFilePath,
  } = location;
  const files = useWorkspaceFiles(location, selectedFilePath);
  const {
    setActiveEntryPath, libraryEntryQuery, selectedOrganizationSkill, selectedSkillTreePath, selectedResourcePath,
  } = files;
  const filesScrollRef = useScrollbarActivityRef("org-workspaces:files-sidebar");
  const storedOpenFileTabState = readStoredWorkspaceOpenFileTabState(viewedOrganizationId);
  const sidebarHasTabStrip = Boolean(selectedFilePath || storedOpenFileTabState.openFilePaths.length > 0);
  const sidebarHasBreadcrumb = Boolean(selectedFilePath || selectedSkillTreePath || requestedDirectoryPath);

  useEffect(() => {
    if (requestedSkillId && selectedOrganizationSkill && isWorkspaceBackedOrganizationSkill(selectedOrganizationSkill)) {
      const editablePath = normalizeRequestedPath(selectedOrganizationSkill.workspaceEditPath);
      if (editablePath) {
        updateSelectedPath(searchParams, setSearchParams, editablePath);
      }
      return;
    }
    if (requestedEntryId) {
      if (libraryEntryQuery.data?.status === "active" && libraryEntryQuery.data.currentPath) {
        updateSelectedPath(searchParams, setSearchParams, libraryEntryQuery.data.currentPath);
      } else {
        setActiveEntryPath(null);
      }
      return;
    }
    if (selectedFilePath) setActiveEntryPath(selectedFilePath);
    else if (selectedSkillTreePath) setActiveEntryPath(selectedSkillTreePath);
    else if (selectedResourcePath) setActiveEntryPath(selectedResourcePath);
    else if (requestedDirectoryPath) setActiveEntryPath(requestedDirectoryPath);
  }, [libraryEntryQuery.data?.currentPath, requestedDirectoryPath, requestedEntryId, requestedSkillId, searchParams, selectedFilePath, selectedOrganizationSkill, selectedResourcePath, selectedSkillTreePath, setSearchParams]);

  function handleSelectFile(filePath: string) {
    updateSelectedPath(searchParams, setSearchParams, filePath);
  }

  function handleSelectSkillFile(skillId: string, filePath: string, treePath: string) {
    setActiveEntryPath(treePath);
    updateSelectedSkillFile(searchParams, setSearchParams, skillId, filePath);
  }

  function handleSelectResource(attachmentId: string) {
    updateSelectedResource(searchParams, setSearchParams, attachmentId);
  }

  return (
    <>
      <WorkspaceContextSidebar>
        <header
          data-testid="workspace-context-header"
          aria-label={libraryCopy("library", locale)}
          className={cn(
            "workspace-context-header rudder-doc-editor-sidebar-header desktop-chrome flex shrink-0 items-center justify-between gap-3 px-4",
            sidebarHasTabStrip && !sidebarHasBreadcrumb && "rudder-doc-editor-sidebar-header--tabs-only",
            !sidebarHasTabStrip && sidebarHasBreadcrumb && "rudder-doc-editor-sidebar-header--breadcrumb-only",
            sidebarHasTabStrip && sidebarHasBreadcrumb && "rudder-doc-editor-sidebar-header--tabs-and-breadcrumb",
          )}
        >
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <WorkspaceTreeTools files={files} />
            {onCollapseSidebar ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={onCollapseSidebar}
                    aria-label="Hide Library sidebar"
                    data-testid="org-workspaces-hide-sidebar-button"
                  >
                    <PanelLeft className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Hide Library sidebar</TooltipContent>
              </Tooltip>
            ) : null}
          </div>
        </header>

        <WorkspaceFilesCard
          files={files}
          className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border transition-colors"
          scrollRef={filesScrollRef}
          onSelectFile={handleSelectFile}
          onSelectSkillFile={handleSelectSkillFile}
          onSelectResource={handleSelectResource}
        />
      </WorkspaceContextSidebar>

      <WorkspaceEntryDialogs {...files.actions.dialogProps} />
    </>
  );
}
