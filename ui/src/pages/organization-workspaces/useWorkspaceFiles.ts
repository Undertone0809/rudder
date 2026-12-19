import { useSearchParams } from "@/lib/router";
import type {
  OrganizationWorkspaceEntryMutationResult,
  OrganizationWorkspaceFileDetail,
  OrganizationWorkspaceFileEntry,
  Project,
  ProjectResourceAttachment,
} from "@rudderhq/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState, type DragEvent } from "react";
import { organizationSkillsApi } from "../../api/organizationSkills";
import { organizationsApi } from "../../api/orgs";
import { projectsApi } from "../../api/projects";
import { useDialog } from "../../context/DialogContext";
import { useI18n } from "../../context/I18nContext";
import { useToast } from "../../context/ToastContext";
import { useViewedOrganization } from "../../hooks/useViewedOrganization";
import { readDesktopShell, type DesktopIdeTarget, type DesktopWorkspaceLaunchTarget } from "../../lib/desktop-shell";
import { libraryCopy } from "../../lib/library-copy";
import { queryKeys } from "../../lib/queryKeys";
import { directoryAndParentDirectories, normalizeRequestedPath, parentDirectories } from "../../lib/workspace-path-policy";
import {
  isWorkspaceFileOpenTarget,
  workspaceFileOpenTargets,
  writeStoredWorkspaceLaunchTargetId,
  type WorkspaceFileOpenTarget,
  type WorkspaceOpenTargetId,
} from "../../lib/workspace-preferences";
import {
  applyMovedWorkspacePath,
  canCopyWorkspaceEntry,
  canCreateInsideWorkspaceDirectory,
  canDeleteWorkspaceEntry,
  canDropWorkspaceEntryIntoDirectory,
  canRenameWorkspaceEntry,
  findProjectResourceSelection,
  getWorkspaceImportDropFiles,
  hasExternalFileDragPayload,
  hasWorkspaceDragPayload,
  isDraggingOverWorkspaceTreeEntry,
  isWorkspaceBackedOrganizationSkill,
  joinWorkspaceEntryPath,
  joinWorkspacePath,
  organizationSkillFileTreePath,
  parentWorkspaceDirectoryPath,
  projectResourceFolderPath,
} from "../../lib/workspace-tree-policy";
import type { WorkspaceEntryCreateTarget, WorkspaceEntryDialogsProps } from "./WorkspaceEntryDialogs";
import { didDragLeaveCurrentTarget, parseWorkspaceDragEntry } from "./WorkspaceFileTree";
import {
  copyWorkspaceText,
  createWorkspaceFilesFromDroppedFiles,
  isHttpUrl,
  requestWorkspaceDraftFlush,
  resolveResourceOpenPath,
  updateSelectedPath,
  useProjectResourceTreeGroups,
} from "./organizationWorkspaceCapabilities";

export function useWorkspaceLocation(surface: "sidebar" | "editor") {
  const { viewedOrganization, viewedOrganizationId } = useViewedOrganization();
  const [searchParams, setSearchParams] = useSearchParams();
  // A legacy document takes over the editor without replacing the sidebar tree.
  const requestedDocumentId = surface === "editor" ? normalizeRequestedPath(searchParams.get("doc")) : null;
  const requestedEntryId = normalizeRequestedPath(searchParams.get("entry"));
  const requestedSkillId = requestedEntryId || requestedDocumentId ? null : normalizeRequestedPath(searchParams.get("skill"));
  const requestedSkillFilePath = requestedSkillId ? (normalizeRequestedPath(searchParams.get("skillFile")) ?? "SKILL.md") : null;
  const direct = !requestedEntryId && !requestedDocumentId && !requestedSkillId;
  return {
    surface, viewedOrganization, viewedOrganizationId, searchParams, setSearchParams,
    requestedDocumentId, requestedEntryId, requestedSkillId, requestedSkillFilePath,
    requestedFilePath: direct ? normalizeRequestedPath(searchParams.get("path")) : null,
    requestedResourceAttachmentId: direct ? normalizeRequestedPath(searchParams.get("resource")) : null,
    requestedDirectoryPath: direct ? normalizeRequestedPath(searchParams.get("directory")) : null,
  };
}

type WorkspaceLocation = ReturnType<typeof useWorkspaceLocation>;

// The sidebar navigates by URL. The inline tree also owns tabs and the editor
// draft, which must be updated before navigation can select another document.
type WorkspaceEditor = {
  initialEntryPath: string | null;
  flushCurrentDraft: () => void;
  openFile: (path: string, detail?: OrganizationWorkspaceFileDetail) => void;
  relocate: (previousPath: string, path: string, operation: "rename" | "move") => void;
  remove: (path: string) => void;
  clearSelection: () => void;
  rememberTarget: (targetId: DesktopWorkspaceLaunchTarget["id"]) => void;
};

export function useWorkspaceFiles(
  location: WorkspaceLocation,
  selectedFilePath: string | null,
  editor?: WorkspaceEditor,
) {
  const {
    viewedOrganizationId, requestedDocumentId, requestedEntryId, requestedSkillId,
    requestedSkillFilePath, requestedResourceAttachmentId, requestedDirectoryPath,
  } = location;
  const [activeEntryPath, setActiveEntryPath] = useState<string | null>(
    editor?.initialEntryPath ?? location.requestedFilePath ?? requestedDirectoryPath,
  );
  const rootQuery = useQuery({
    queryKey: queryKeys.organizations.workspaceFiles(viewedOrganizationId ?? "__none__", ""),
    queryFn: () => organizationsApi.listWorkspaceFiles(viewedOrganizationId!, ""),
    enabled: !!viewedOrganizationId && !requestedDocumentId,
    refetchOnWindowFocus: false,
  });
  const libraryEntryQuery = useQuery({
    queryKey: queryKeys.organizations.libraryEntry(viewedOrganizationId ?? "__none__", requestedEntryId ?? ""),
    queryFn: () => organizationsApi.getLibraryEntry(viewedOrganizationId!, requestedEntryId!),
    enabled: !!viewedOrganizationId && !!requestedEntryId && !requestedDocumentId,
    refetchOnWindowFocus: false,
  });
  const organizationSkillsQuery = useQuery({
    queryKey: queryKeys.organizationSkills.list(viewedOrganizationId ?? "__none__"),
    queryFn: () => organizationSkillsApi.list(viewedOrganizationId!),
    enabled: !!viewedOrganizationId && !requestedDocumentId,
    refetchOnWindowFocus: false,
  });
  const organizationSkills = organizationSkillsQuery.data ?? [];
  const selectedOrganizationSkill = organizationSkills.find((skill) => skill.id === requestedSkillId) ?? null;
  const selectedVirtualOrganizationSkill = selectedOrganizationSkill && !isWorkspaceBackedOrganizationSkill(selectedOrganizationSkill)
    ? selectedOrganizationSkill
    : null;
  const selectedSkillTreePath = selectedVirtualOrganizationSkill && requestedSkillFilePath
    ? organizationSkillFileTreePath(selectedVirtualOrganizationSkill, requestedSkillFilePath)
    : null;
  const projectResourceTree = useProjectResourceTreeGroups(viewedOrganizationId);
  const selectedProjectResource = useMemo(
    () => findProjectResourceSelection(projectResourceTree.projects, requestedResourceAttachmentId),
    [projectResourceTree.projects, requestedResourceAttachmentId],
  );
  const selectedResourcePath = selectedProjectResource?.path ?? null;
  const expandedDirectories = useMemo(
    () => {
      if (selectedFilePath) return parentDirectories(selectedFilePath);
      if (selectedSkillTreePath) return parentDirectories(selectedSkillTreePath);
      if (selectedResourcePath) return parentDirectories(selectedResourcePath);
      if (requestedDirectoryPath) return directoryAndParentDirectories(requestedDirectoryPath);
      return new Set<string>();
    },
    [requestedDirectoryPath, selectedFilePath, selectedResourcePath, selectedSkillTreePath],
  );

  const workspaceRootPath = rootQuery.data?.rootExists ? rootQuery.data.rootPath : null;
  const launcher = useWorkspaceLauncher(workspaceRootPath, editor?.rememberTarget);
  const actions = useWorkspaceEntryActions(location, selectedFilePath, activeEntryPath, setActiveEntryPath, editor);
  return {
    surface: location.surface,
    viewedOrganizationId, selectedFilePath, activeEntryPath, setActiveEntryPath,
    rootQuery, libraryEntryQuery, organizationSkills, selectedOrganizationSkill,
    selectedVirtualOrganizationSkill, selectedSkillTreePath, projectResourceTree,
    selectedProjectResource, selectedResourcePath, expandedDirectories, workspaceRootPath,
    launcher, actions,
  };
}

function useWorkspaceEntryActions(
  location: WorkspaceLocation,
  selectedFilePath: string | null,
  activeEntryPath: string | null,
  setActiveEntryPath: (path: string | null) => void,
  editor?: WorkspaceEditor,
) {
  const { viewedOrganizationId, searchParams, setSearchParams, requestedResourceAttachmentId } = location;
  const queryClient = useQueryClient();
  const { confirm } = useDialog();
  const { pushToast } = useToast();
  const { locale } = useI18n();
  const [createTarget, setCreateTarget] = useState<WorkspaceEntryCreateTarget | null>(null);
  const [createDraft, setCreateDraft] = useState("");
  const [renameTarget, setRenameTarget] = useState<OrganizationWorkspaceFileEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<OrganizationWorkspaceFileEntry | null>(null);
  const [rootDropActive, setRootDropActive] = useState(false);
  const [draggedEntryPath, setDraggedEntryPath] = useState<string | null>(null);

  function onError(fallback: string) {
    return (error: unknown) => {
      pushToast({ title: error instanceof Error ? error.message : fallback, tone: "error" });
    };
  }

  function select(path: string | null) {
    updateSelectedPath(searchParams, setSearchParams, path);
  }

  function openFile(file: OrganizationWorkspaceFileDetail) {
    if (editor) {
      editor.openFile(file.filePath, file);
    } else {
      setActiveEntryPath(file.filePath);
      select(file.filePath);
    }
  }

  const invalidateWorkspaceBrowser = useCallback(async () => {
    if (!viewedOrganizationId) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["organizations", viewedOrganizationId, "workspace-files"] }),
      queryClient.invalidateQueries({ queryKey: ["organizations", viewedOrganizationId, "workspace-file"] }),
    ]);
  }, [queryClient, viewedOrganizationId]);

  const removeProjectResourceAttachment = useMutation({
    mutationFn: (payload: { project: Project; attachment: ProjectResourceAttachment }) =>
      projectsApi.removeResourceAttachment(payload.project.id, payload.attachment.id, payload.project.orgId),
    onSuccess: (removed, payload) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list(payload.project.orgId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.resources(payload.project.id) });
      if (requestedResourceAttachmentId === payload.attachment.id) {
        editor?.clearSelection();
        select(null);
        setActiveEntryPath(projectResourceFolderPath(payload.project));
      }
      pushToast({
        title: "Resource unlinked",
        body: removed.resource.name,
        tone: "success",
      });
    },
    onError: onError("Failed to unlink resource"),
  });

  const confirmAndRemoveProjectResourceAttachment = async (
    project: Project,
    attachment: ProjectResourceAttachment,
  ) => {
    const confirmed = await confirm({
      title: `Remove "${attachment.resource.name}" from this project?`,
      description: "This removes the source from the project. The underlying resource and its files are not deleted.",
      confirmLabel: "Remove source",
      tone: "destructive",
    });
    if (confirmed) removeProjectResourceAttachment.mutate({ project, attachment });
  };

  function closeCreate() {
    setCreateTarget(null);
    setCreateDraft("");
  }

  function closeRename() {
    setRenameTarget(null);
    setRenameDraft("");
  }

  const createWorkspaceEntry = useMutation({
    mutationFn: async (payload: WorkspaceEntryCreateTarget & { name: string }) => {
      requestWorkspaceDraftFlush();
      const entryPath = joinWorkspaceEntryPath(payload.parent.path, payload.name.trim());
      const result = payload.kind === "folder"
        ? await organizationsApi.createWorkspaceDirectory(viewedOrganizationId!, { directoryPath: entryPath })
        : await organizationsApi.createWorkspaceFile(viewedOrganizationId!, { filePath: entryPath, content: "" });
      return { kind: payload.kind, result };
    },
    onSuccess: ({ kind, result }) => {
      if (!viewedOrganizationId) return;
      void invalidateWorkspaceBrowser();
      closeCreate();
      if (kind === "file" && "filePath" in result) {
        queryClient.setQueryData(queryKeys.organizations.workspaceFile(viewedOrganizationId, result.filePath), result);
        openFile(result);
      }
      pushToast({
        title: kind === "file" ? "File created" : "Folder created",
        body: "filePath" in result ? result.filePath : result.path,
        tone: "success",
      });
    },
    onError: onError("Failed to create workspace entry"),
  });

  const importWorkspaceFiles = useMutation({
    mutationFn: async (payload: { files: File[]; destinationDirectoryPath: string; unsupportedCount?: number }) => {
      if (editor) editor.flushCurrentDraft();
      else requestWorkspaceDraftFlush();
      const result = await createWorkspaceFilesFromDroppedFiles(
        viewedOrganizationId!,
        payload.destinationDirectoryPath,
        payload.files,
      );
      return { ...result, unsupportedCount: payload.unsupportedCount ?? 0 };
    },
    onSuccess: ({ imported, failed, unsupportedCount }) => {
      if (!viewedOrganizationId) return;
      if (imported.length > 0) {
        void invalidateWorkspaceBrowser();
        for (const result of imported) {
          queryClient.setQueryData(
            queryKeys.organizations.workspaceFile(viewedOrganizationId, result.filePath),
            result,
          );
        }
      }
      const lastResult = imported.at(-1);
      if (lastResult) {
        openFile(lastResult);
        if (editor) setActiveEntryPath(lastResult.filePath);
      }
      const failedSummary = [
        ...failed.map((failure) => `${failure.fileName}: ${failure.message}`),
        ...(unsupportedCount > 0 ? [`${unsupportedCount} unsupported file${unsupportedCount === 1 ? "" : "s"}`] : []),
      ].join(", ");
      if (imported.length === 0) {
        pushToast({
          title: "No files imported",
          body: failedSummary || "Only text, Markdown, and code files can be imported.",
          tone: failed.length > 0 ? "error" : "warn",
        });
        return;
      }
      pushToast({
        title: failed.length > 0 || unsupportedCount > 0
          ? `Imported ${imported.length} of ${imported.length + failed.length + unsupportedCount} files`
          : imported.length === 1 ? "File imported" : `${imported.length} files imported`,
        body: failedSummary
          ? `${imported.map((result) => result.filePath).join(", ")}. Failed: ${failedSummary}`
          : imported.map((result) => result.filePath).join(", "),
        tone: failed.length > 0 || unsupportedCount > 0 ? "warn" : "success",
      });
    },
    onError: onError("Failed to import files"),
  });

  function notifyEntry(result: OrganizationWorkspaceEntryMutationResult, title: string) {
    pushToast({
      title,
      body: result.previousPath ? `${result.previousPath} -> ${result.path}` : result.path,
      tone: "success",
    });
  }

  function relocate(result: OrganizationWorkspaceEntryMutationResult, operation: "rename" | "move") {
    if (editor && !viewedOrganizationId) return;
    void invalidateWorkspaceBrowser();
    if (operation === "rename") closeRename();
    const { previousPath, path } = result;
    if (previousPath) {
      editor?.relocate(previousPath, path, operation);
      if (selectedFilePath) {
        const next = applyMovedWorkspacePath(selectedFilePath, previousPath, path);
        if (next !== selectedFilePath) select(next);
      }
      if (activeEntryPath) setActiveEntryPath(applyMovedWorkspacePath(activeEntryPath, previousPath, path));
    }
    notifyEntry(result, operation === "rename" ? "Workspace entry renamed" : "Workspace entry moved");
  }

  const renameWorkspaceEntry = useMutation({
    mutationFn: ({ entry, name }: { entry: OrganizationWorkspaceFileEntry; name: string }) =>
      organizationsApi.renameWorkspaceEntry(viewedOrganizationId!, entry.path, { name }),
    onSuccess: (result) => relocate(result, "rename"),
    onError: onError("Failed to rename workspace entry"),
  });

  const moveWorkspaceEntry = useMutation({
    mutationFn: ({ entry, destinationDirectoryPath }: {
      entry: Pick<OrganizationWorkspaceFileEntry, "path" | "isDirectory">;
      destinationDirectoryPath: string;
    }) => organizationsApi.moveWorkspaceEntry(viewedOrganizationId!, entry.path, { destinationDirectoryPath }),
    onSuccess: (result) => relocate(result, "move"),
    onError: onError("Failed to move workspace entry"),
  });

  const copyWorkspaceEntry = useMutation({
    mutationFn: (entry: OrganizationWorkspaceFileEntry) => {
      editor?.flushCurrentDraft();
      return organizationsApi.copyWorkspaceEntry(viewedOrganizationId!, entry.path);
    },
    onSuccess: (result) => {
      if (editor && !viewedOrganizationId) return;
      void invalidateWorkspaceBrowser();
      setActiveEntryPath(result.path);
      if (!result.isDirectory) {
        if (editor) editor.openFile(result.path);
        else select(result.path);
      }
      notifyEntry(result, "Workspace entry copied");
    },
    onError: onError("Failed to copy workspace entry"),
  });

  const deleteWorkspaceEntry = useMutation({
    mutationFn: (entry: OrganizationWorkspaceFileEntry) =>
      organizationsApi.deleteWorkspaceEntry(viewedOrganizationId!, entry.path),
    onSuccess: ({ path }) => {
      if (editor && !viewedOrganizationId) return;
      void invalidateWorkspaceBrowser();
      setDeleteTarget(null);
      editor?.remove(path);
      if (isAtOrBelow(selectedFilePath, path)) select(null);
      if (isAtOrBelow(activeEntryPath, path)) setActiveEntryPath(parentWorkspaceDirectoryPath(path) || null);
      pushToast({ title: "Workspace entry deleted", body: path, tone: "success" });
    },
    onError: onError("Failed to delete workspace entry"),
  });

  const dialogProps: WorkspaceEntryDialogsProps = {
    createTarget, createDraft,
    isCreating: createWorkspaceEntry.isPending,
    onCreateDraftChange: setCreateDraft,
    onCloseCreate: closeCreate,
    onSubmitCreate: (payload) => createWorkspaceEntry.mutate(payload),
    renameTarget, renameDraft,
    isRenaming: renameWorkspaceEntry.isPending,
    onRenameDraftChange: setRenameDraft,
    onCloseRename: closeRename,
    onSubmitRename: (payload) => renameWorkspaceEntry.mutate(payload),
    deleteTarget,
    isDeleting: deleteWorkspaceEntry.isPending,
    onCloseDelete: () => setDeleteTarget(null),
    onSubmitDelete: (entry) => deleteWorkspaceEntry.mutate(entry),
  };

  const startCreate = useCallback((parent: OrganizationWorkspaceFileEntry, kind: "file" | "folder") => {
    if (!parent.isDirectory || !canCreateInsideWorkspaceDirectory(parent.path)) return;
    setCreateTarget({ parent, kind });
    setCreateDraft(kind === "file" ? "untitled.md" : "new-folder");
  }, []);

  const flushCurrentDraft = editor?.flushCurrentDraft;
  const startCreateRoot = useCallback((kind: "file" | "folder") => {
    flushCurrentDraft?.();
    startCreate({ name: "", path: "", isDirectory: true, displayLabel: libraryCopy("library", locale) }, kind);
  }, [flushCurrentDraft, locale, startCreate]);

  function handleStartRename(entry: OrganizationWorkspaceFileEntry) {
    if (!canRenameWorkspaceEntry(entry)) return;
    setRenameTarget(entry);
    setRenameDraft(entry.name);
  }

  function handleStartDelete(entry: OrganizationWorkspaceFileEntry) {
    if (!canDeleteWorkspaceEntry(entry)) return;
    setDeleteTarget(entry);
  }

  function handleCopyEntry(entry: OrganizationWorkspaceFileEntry) {
    if (!canCopyWorkspaceEntry(entry)) return;
    copyWorkspaceEntry.mutate(entry);
  }

  function handleMoveEntry(
    entry: Pick<OrganizationWorkspaceFileEntry, "path" | "isDirectory">,
    destinationDirectoryPath: string,
  ) {
    setRootDropActive(false);
    if (!canDropWorkspaceEntryIntoDirectory(entry, destinationDirectoryPath)) return;
    editor?.flushCurrentDraft();
    moveWorkspaceEntry.mutate({ entry, destinationDirectoryPath });
  }

  function handleImportFiles(files: File[], destinationDirectoryPath: string, unsupportedCount = 0) {
    setRootDropActive(false);
    if (files.length === 0) {
      if (unsupportedCount > 0) {
        pushToast({
          title: "No files imported",
          body: "Only text, Markdown, and code files can be imported.",
          tone: "warn",
        });
      }
      return;
    }
    importWorkspaceFiles.mutate({ files, destinationDirectoryPath, unsupportedCount });
  }

  function handleRootDragOver(event: DragEvent<HTMLElement>) {
    if (!hasWorkspaceDragPayload(event.dataTransfer) && !hasExternalFileDragPayload(event.dataTransfer)) return;
    if (isDraggingOverWorkspaceTreeEntry(event)) {
      setRootDropActive(false);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = hasExternalFileDragPayload(event.dataTransfer) ? "copy" : "move";
    setRootDropActive(true);
  }

  function handleRootDragLeave(event: DragEvent<HTMLElement>) {
    if (didDragLeaveCurrentTarget(event)) {
      setRootDropActive(false);
    }
  }

  function handleRootDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setRootDropActive(false);
    if (hasExternalFileDragPayload(event.dataTransfer)) {
      const { supported, unsupportedCount } = getWorkspaceImportDropFiles(event.dataTransfer);
      handleImportFiles(supported, "", unsupportedCount);
      return;
    }
    const source = parseWorkspaceDragEntry(event);
    if (!source || !canDropWorkspaceEntryIntoDirectory(source, "")) return;
    handleMoveEntry(source, "");
  }

  useEffect(() => {
    const clearRootDropState = () => {
      setRootDropActive(false);
      setDraggedEntryPath(null);
    };
    window.addEventListener("dragend", clearRootDropState);
    window.addEventListener("drop", clearRootDropState, true);
    return () => {
      window.removeEventListener("dragend", clearRootDropState);
      window.removeEventListener("drop", clearRootDropState, true);
    };
  }, []);

  return {
    invalidateWorkspaceBrowser,
    dialogProps,
    startCreate,
    startCreateRoot,
    importing: importWorkspaceFiles.isPending,
    rootDropActive,
    dropHandlers: {
      onDragOver: handleRootDragOver,
      onDragLeave: handleRootDragLeave,
      onDrop: handleRootDrop,
    },
    entryActions: {
      draggedEntryPath,
      onDragStartEntry: setDraggedEntryPath,
      onDragEndEntry: () => setDraggedEntryPath(null),
      onStartCreateEntry: startCreate,
      onCopyEntry: handleCopyEntry,
      onStartRename: handleStartRename,
      onStartDelete: handleStartDelete,
      onMoveEntry: handleMoveEntry,
      onImportFiles: handleImportFiles,
      onUnlinkResource: (project: Project, attachment: ProjectResourceAttachment) => {
        void confirmAndRemoveProjectResourceAttachment(project, attachment);
      },
      unlinkingResourceId: removeProjectResourceAttachment.variables?.attachment.id ?? null,
    },
  };
}

export function isAtOrBelow(filePath: string | null, parent: string) {
  return !!filePath && (filePath === parent || filePath.startsWith(`${parent}/`));
}

function useWorkspaceLauncher(workspaceRootPath: string | null, rememberTarget?: WorkspaceEditor["rememberTarget"]) {
  const { pushToast } = useToast();
  const [availableIdes, setAvailableIdes] = useState<DesktopIdeTarget[]>([]);
  const [workspaceLaunchTargets, setWorkspaceLaunchTargets] = useState<DesktopWorkspaceLaunchTarget[]>([]);
  const [openingWorkspaceTargetId, setOpeningWorkspaceTargetId] = useState<WorkspaceOpenTargetId | null>(null);

  useEffect(() => {
    const desktopShell = readDesktopShell();
    let cancelled = false;
    function load<T>(promise: Promise<T[]> | undefined, setTargets: (targets: T[]) => void) {
      if (!promise) {
        setTargets([]);
        return;
      }
      promise.then((targets) => {
        if (!cancelled) setTargets(targets);
      }).catch(() => {
        if (!cancelled) setTargets([]);
      });
    }
    if (rememberTarget) {
      load(
        typeof desktopShell?.listAvailableIdes === "function" ? desktopShell.listAvailableIdes() : undefined,
        setAvailableIdes,
      );
    }
    load(
      typeof desktopShell?.listWorkspaceLaunchTargets === "function" ? desktopShell.listWorkspaceLaunchTargets() : undefined,
      setWorkspaceLaunchTargets,
    );
    return () => {
      cancelled = true;
    };
  }, [rememberTarget]);

  const handleOpenWorkspaceTarget = useCallback(async (
    rootPath: string,
    target: DesktopWorkspaceLaunchTarget,
    toastLabel = "workspace",
  ) => {
    const desktopShell = readDesktopShell();
    if (!desktopShell?.openWorkspace) return;

    setOpeningWorkspaceTargetId(target.id);
    try {
      await desktopShell.openWorkspace(rootPath, target.id);
      rememberTarget?.(target.id);
      writeStoredWorkspaceLaunchTargetId(target.id);
      pushToast({
        title: `Opened ${toastLabel} in ${target.label}`,
        tone: "info",
      });
    } catch (error) {
      pushToast({
        title: `Failed to open ${toastLabel}`,
        body: error instanceof Error ? error.message : `Could not open the ${toastLabel} in ${target.label}.`,
        tone: "error",
      });
    } finally {
      setOpeningWorkspaceTargetId(null);
    }
  }, [pushToast, rememberTarget]);

  const handleOpenEntryTarget = useCallback(async (
    entry: OrganizationWorkspaceFileEntry,
    target: DesktopWorkspaceLaunchTarget | WorkspaceFileOpenTarget,
  ) => {
    if (entry.isDirectory) {
      if (isWorkspaceFileOpenTarget(target)) return;
      await handleOpenWorkspaceTarget(joinWorkspacePath(workspaceRootPath, entry.path), target, "folder");
      return;
    }

    if (!workspaceRootPath) return;
    const desktopShell = readDesktopShell();
    if (typeof desktopShell?.openWorkspaceFileInIde !== "function") return;

    const fileTarget = isWorkspaceFileOpenTarget(target)
      ? target
      : workspaceFileOpenTargets([target]).find((candidate) => candidate.id === target.id);
    if (!fileTarget) return;

    setOpeningWorkspaceTargetId(fileTarget.id);
    try {
      await desktopShell.openWorkspaceFileInIde(workspaceRootPath, entry.path, fileTarget.id);
      if (fileTarget.workspaceTarget) {
        rememberTarget?.(fileTarget.workspaceTarget.id);
        writeStoredWorkspaceLaunchTargetId(fileTarget.workspaceTarget.id);
      }
      pushToast({
        title: fileTarget.id === "defaultApp" ? "Opened file" : `Opened file in ${fileTarget.label}`,
        body: entry.path,
        tone: "info",
      });
    } catch (error) {
      pushToast({
        title: "Failed to open file",
        body: error instanceof Error ? error.message : `Could not open ${entry.path} in ${fileTarget.label}.`,
        tone: "error",
      });
    } finally {
      setOpeningWorkspaceTargetId(null);
    }
  }, [handleOpenWorkspaceTarget, pushToast, rememberTarget, workspaceRootPath]);

  async function copy(value: string, success: { title: string; body?: string }, failureTitle: string) {
    try {
      await copyWorkspaceText(value);
      pushToast({ ...success, tone: "info" });
    } catch (error) {
      pushToast({ title: failureTitle, body: error instanceof Error ? error.message : value, tone: "error" });
    }
  }

  function copyLink(value: string) {
    return copy(value, { title: "Library link copied" }, "Failed to copy Library link");
  }

  function handleCopyWorkspaceAbsolutePath(entryPath: string) {
    const path = joinWorkspacePath(workspaceRootPath, entryPath);
    return copy(path, { title: "Absolute path copied", body: path }, "Failed to copy absolute path");
  }

  function handleCopyResourceLocator(attachment: ProjectResourceAttachment) {
    const { locator } = attachment.resource;
    return copy(locator, { title: "Resource locator copied", body: locator }, "Failed to copy resource locator");
  }

  async function handleOpenEntryDefault(entry: OrganizationWorkspaceFileEntry) {
    const targetPath = joinWorkspacePath(workspaceRootPath, entry.path);
    const desktopShell = readDesktopShell();
    if (!desktopShell?.openPath) {
      return;
    }

    try {
      await desktopShell.openPath(targetPath);
      pushToast({
        title: entry.isDirectory ? "Opened folder" : "Opened in editor",
        body: targetPath,
        tone: "info",
      });
    } catch (error) {
      pushToast({
        title: entry.isDirectory ? "Failed to open folder" : "Failed to open in editor",
        body: error instanceof Error ? error.message : targetPath,
        tone: "error",
      });
    }
  }

  async function handleOpenResourceDefault(attachment: ProjectResourceAttachment) {
    const locator = attachment.resource.locator.trim();
    const desktopShell = readDesktopShell();
    try {
      if (attachment.resource.kind === "url" || isHttpUrl(locator)) {
        if (desktopShell?.openExternal) {
          await desktopShell.openExternal(locator);
        } else {
          window.open(locator, "_blank", "noopener,noreferrer");
        }
        pushToast({ title: "Opened resource link", body: locator, tone: "info" });
        return;
      }

      const targetPath = resolveResourceOpenPath(attachment, workspaceRootPath);
      if (!targetPath || !desktopShell?.openPath) {
        throw new Error("This resource cannot be opened from the current shell.");
      }
      await desktopShell.openPath(targetPath);
      pushToast({ title: "Opened resource", body: targetPath, tone: "info" });
    } catch (error) {
      pushToast({
        title: "Failed to open resource",
        body: error instanceof Error ? error.message : locator,
        tone: "error",
      });
    }
  }

  return {
    availableIdes, workspaceLaunchTargets, openingWorkspaceTargetId, setOpeningWorkspaceTargetId,
    handleOpenWorkspaceTarget, handleOpenEntryTarget, copyLink, handleCopyWorkspaceAbsolutePath,
    handleOpenEntryDefault, handleCopyResourceLocator, handleOpenResourceDefault,
  };
}
