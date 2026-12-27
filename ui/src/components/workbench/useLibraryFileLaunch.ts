import { useToast } from "@/context/ToastContext";
import { readDesktopShell, type DesktopFileLaunchTargetId, type DesktopWorkspaceLaunchTarget } from "@/lib/desktop-shell";
import { isWorkspaceFileOpenTarget, type WorkspaceOpenTargetId, type WorkspaceUnsupportedFileLaunchTarget } from "@/lib/workspace-preferences";
import type { OrganizationWorkspaceFileDetail } from "@rudderhq/shared";
import { useEffect, useState } from "react";

export function useLibraryFileLaunch(
  file: OrganizationWorkspaceFileDetail | undefined,
  surface: "workbench" | "side_panel",
) {
  const { pushToast } = useToast();
  const [launchTargets, setLaunchTargets] = useState<DesktopWorkspaceLaunchTarget[]>([]);
  const [openingTargetId, setOpeningTargetId] = useState<WorkspaceOpenTargetId | null>(null);
  const desktopShell = readDesktopShell();
  const panel = surface === "side_panel";
  const canOpenFile = Boolean(file?.rootPath && (panel
    ? desktopShell?.openWorkspaceFileInIde
    : typeof desktopShell?.openWorkspaceFileInIde === "function"));
  const canOpenLocation = panel
    ? Boolean(desktopShell?.openWorkspaceFileLocation)
    : Boolean(file?.rootPath && typeof desktopShell?.openWorkspaceFileLocation === "function");

  // The panel tracks capability changes. The workbench reloads apps on a root switch.
  const lookup = panel ? canOpenFile : file?.rootPath;
  useEffect(() => {
    if (!lookup || !desktopShell?.listWorkspaceLaunchTargets
      || (!panel && typeof desktopShell.listWorkspaceLaunchTargets !== "function")) {
      setLaunchTargets([]);
      return;
    }
    let cancelled = false;
    void desktopShell.listWorkspaceLaunchTargets()
      .then((targets) => {
        if (!cancelled) setLaunchTargets(targets);
      })
      .catch(() => {
        if (!cancelled) setLaunchTargets([]);
      });
    return () => { cancelled = true; };
  }, [desktopShell, lookup, panel]);

  async function openTarget(target: WorkspaceUnsupportedFileLaunchTarget) {
    if (!file?.rootPath || !desktopShell) return;
    setOpeningTargetId(target.id);
    try {
      // The panel receives the shell's IDE entries directly. The workbench
      // wraps them in file targets before passing them to the launch menu.
      if (isWorkspaceFileOpenTarget(target) || (panel && target.kind === "ide")) {
        await desktopShell.openWorkspaceFileInIde(file.rootPath, file.filePath, target.id as DesktopFileLaunchTargetId);
      } else {
        await desktopShell.openWorkspaceFileLocation?.(file.rootPath, file.filePath, target.id);
      }
      pushToast({ title: `Opened in ${target.label}`, tone: "success" });
    } catch (error) {
      pushToast({
        title: `Could not open in ${target.label}`,
        body: error instanceof Error ? error.message : "Try another app.",
        tone: "error",
      });
    } finally {
      setOpeningTargetId(null);
    }
  }

  return { canOpenFile, canOpenLocation, launchTargets, openTarget, openingTargetId };
}
