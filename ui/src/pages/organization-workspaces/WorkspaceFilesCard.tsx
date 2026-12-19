import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNavigate } from "@/lib/router";
import { cn } from "@/lib/utils";
import { FilePlus2, FolderPlus } from "lucide-react";
import { useMemo, type ComponentProps, type ReactNode, type RefCallback } from "react";
import { WorkspaceLaunchMenu } from "../../components/workspaces/WorkspaceLaunchControls";
import { readDesktopShell } from "../../lib/desktop-shell";
import { workspaceLaunchMenuOpeningId } from "../../lib/workspace-preferences";
import {
  buildWorkspaceEntryLinkMarkdown,
  mergeWorkspaceAndVirtualSkillEntries,
} from "../../lib/workspace-tree-policy";
import { WorkspaceTreeNode } from "./WorkspaceFileTree";
import type { useWorkspaceFiles } from "./useWorkspaceFiles";

type WorkspaceFiles = ReturnType<typeof useWorkspaceFiles>;

export function WorkspaceCreateButtons({
  placement,
  disabled,
  onCreate,
}: {
  placement: "header" | "sidebar" | "inline";
  disabled: boolean;
  onCreate: (kind: "file" | "folder") => void;
}) {
  return (["file", "folder"] as const).map((kind) => {
    const Icon = kind === "file" ? FilePlus2 : FolderPlus;
    const label = `New ${kind}`;
    const button = (
      <Button
        key={kind}
        type="button"
        variant="ghost"
        size="icon"
        className={placement === "header" ? "h-8 w-8" : "h-7 w-7"}
        onClick={() => onCreate(kind)}
        disabled={disabled}
        aria-label={label}
        data-testid={`org-workspaces-${placement === "inline" ? "inline-" : ""}new-${kind}-button`}
      >
        <Icon className="h-3.5 w-3.5" />
      </Button>
    );
    return placement === "header" ? button : (
      <Tooltip key={kind}>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    );
  });
}

export function WorkspaceTreeTools({ files }: { files: WorkspaceFiles }) {
  const inline = files.surface === "editor";
  const { workspaceRootPath, selectedProjectResource, launcher, actions } = files;
  return (
    <>
      {workspaceRootPath && (!inline || !selectedProjectResource) ? (
        <WorkspaceLaunchMenu
          rootPath={workspaceRootPath}
          targets={launcher.workspaceLaunchTargets}
          openingTargetId={workspaceLaunchMenuOpeningId(launcher.openingWorkspaceTargetId)}
          onOpenTarget={launcher.handleOpenWorkspaceTarget}
          contentAlign="start"
          testId="org-workspaces-sidebar-launcher"
          targetTestIdPrefix="org-workspaces-sidebar-launch-target"
        />
      ) : null}
      <WorkspaceCreateButtons
        placement={inline ? "inline" : "sidebar"}
        disabled={!workspaceRootPath}
        onCreate={actions.startCreateRoot}
      />
    </>
  );
}

type WorkspaceFilesCardProps = Pick<
  ComponentProps<typeof WorkspaceTreeNode>,
  "onSelectFile" | "onSelectSkillFile" | "onSelectResource"
> & {
  files: WorkspaceFiles;
  className: string;
  scrollRef: RefCallback<HTMLElement>;
  children?: ReactNode;
};

export function WorkspaceFilesCard({
  files,
  className,
  scrollRef,
  children,
  ...selection
}: WorkspaceFilesCardProps) {
  const navigate = useNavigate();
  const { viewedOrganizationId, rootQuery, organizationSkills, launcher, actions } = files;
  // The editor already handles the root query before it renders its inline tree.
  const sidebar = files.surface === "sidebar";
  const rootTreeEntries = useMemo(
    () => mergeWorkspaceAndVirtualSkillEntries("", rootQuery.data?.entries ?? [], organizationSkills),
    [organizationSkills, rootQuery.data?.entries],
  );

  return (
    <section
      data-testid="org-workspaces-files-card"
      data-active-surface={actions.importing ? "workspace-import" : undefined}
      className={cn(
        className,
        actions.rootDropActive && "bg-[#2f80ed]/5 ring-1 ring-inset ring-[#2f80ed]/25",
        actions.importing && "active-surface-ring",
      )}
      {...actions.dropHandlers}
    >
      {children}
      <div ref={scrollRef} data-testid="org-workspaces-files-scroll" className="scrollbar-auto-hide min-h-0 flex-1 overflow-auto">
        <div className="px-2 py-2">
          {!viewedOrganizationId ? (
            <div className="px-2 py-3 text-sm text-muted-foreground">Select an organization.</div>
          ) : sidebar && rootQuery.isLoading ? (
            <div className="px-2 py-3 text-sm text-muted-foreground">Loading files...</div>
          ) : sidebar && rootQuery.error ? (
            <div className="px-2 py-3 text-sm text-destructive">{rootQuery.error.message}</div>
          ) : sidebar && !rootQuery.data?.rootExists ? (
            <div className="px-2 py-3 text-sm text-muted-foreground">
              {rootQuery.data?.message ?? "The shared Library root is not available on this machine yet."}
            </div>
          ) : rootTreeEntries.length === 0 ? (
            <div className="px-2 py-3 text-sm text-muted-foreground">
              {rootQuery.data?.message ?? "This folder is empty."}
            </div>
          ) : (
            <ul className="space-y-0.5">
              {rootTreeEntries.map((entry) => (
                <WorkspaceTreeNode
                  key={entry.path}
                  entry={entry}
                  orgId={viewedOrganizationId}
                  organizationSkills={organizationSkills}
                  selectedFilePath={files.selectedFilePath}
                  selectedSkillTreePath={files.selectedSkillTreePath}
                  selectedResourcePath={files.selectedResourcePath}
                  activeEntryPath={files.activeEntryPath}
                  onFocusEntry={files.setActiveEntryPath}
                  {...selection}
                  {...actions.entryActions}
                  onCopyLink={(item) => void launcher.copyLink(buildWorkspaceEntryLinkMarkdown(item))}
                  onCopyAbsolutePath={(item) => void launcher.handleCopyWorkspaceAbsolutePath(item.path)}
                  onOpenEntry={readDesktopShell()?.openPath
                    ? (item) => void launcher.handleOpenEntryDefault(item)
                    : undefined}
                  onOpenEntryTarget={(item, target) => void launcher.handleOpenEntryTarget(item, target)}
                  onAddResources={(project) => navigate(`/projects/${project.urlKey ?? project.id}/resources`)}
                  onCopyResourceLocator={(attachment) => void launcher.handleCopyResourceLocator(attachment)}
                  onOpenResource={(attachment) => void launcher.handleOpenResourceDefault(attachment)}
                  onOpenSkillAddDialog={() => navigate("/hub?tab=skills")}
                  expandedDirectories={files.expandedDirectories}
                  workspaceLaunchTargets={launcher.workspaceLaunchTargets}
                  openingWorkspaceTargetId={launcher.openingWorkspaceTargetId}
                  projectResourceGroupsByLibraryPath={files.projectResourceTree.groupsByLibraryPath}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
