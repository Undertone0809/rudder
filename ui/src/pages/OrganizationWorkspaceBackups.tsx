import { Button } from "@/components/ui/button";
import { workspaceBackupsOptions } from "@/lib/query-options/orgs";
import {
  WORKSPACE_BACKUP_DEFAULT_RETENTION_DAYS,
  WORKSPACE_BACKUP_OFFLINE_INTERVAL_HOURS,
  WORKSPACE_BACKUP_RUNNING_INTERVAL_HOURS,
  type WorkspaceBackupSummary,
} from "@rudderhq/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  Download,
  HardDrive,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useEffect } from "react";
import { organizationsApi } from "../api/orgs";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useDialog } from "../context/DialogContext";
import { useToast } from "../context/ToastContext";
import { useSingleBreadcrumb } from "../hooks/usePageBreadcrumbs";
import { useViewedOrganization } from "../hooks/useViewedOrganization";
import { applyOrganizationPrefix, getOrganizationRouteKey } from "../lib/organization-routes";
import { queryKeys } from "../lib/queryKeys";
import { Link, useSearchParams } from "../lib/router";

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatBackupTime(value: string | null) {
  if (!value) return "Running";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(value));
}

function formatBackupDate(value: string | null) {
  if (!value) return "None";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(value));
}

function formatBackupCount(value: number) {
  return `${value} ${value === 1 ? "backup" : "backups"}`;
}

function formatFileCount(value: number) {
  return `${value} ${value === 1 ? "file" : "files"}`;
}

function canBrowseBackup(backup: WorkspaceBackupSummary | null) {
  return backup?.status === "succeeded" || backup?.status === "restored";
}

function backupUnavailableMessage(backup: WorkspaceBackupSummary) {
  if (backup.status === "running") return "This backup is still running. Files will appear after it finishes.";
  if (backup.status === "failed") return backup.error ? `This backup failed: ${backup.error}` : "This backup failed before writing files.";
  return "This backup has no browsable artifact.";
}

function inferLanguageFromPath(filePath: string | null) {
  if (!filePath) return "text";
  const normalized = filePath.toLowerCase();
  if (normalized.endsWith(".md")) return "markdown";
  if (normalized.endsWith(".ts")) return "typescript";
  if (normalized.endsWith(".tsx")) return "tsx";
  if (normalized.endsWith(".js")) return "javascript";
  if (normalized.endsWith(".jsx")) return "jsx";
  if (normalized.endsWith(".json")) return "json";
  if (normalized.endsWith(".yml") || normalized.endsWith(".yaml")) return "yaml";
  if (normalized.endsWith(".sh")) return "bash";
  if (normalized.endsWith(".py")) return "python";
  if (normalized.endsWith(".html")) return "html";
  if (normalized.endsWith(".css")) return "css";
  return "text";
}

function BackupVersionButton({
  backup,
  selected,
  onSelect,
}: {
  backup: WorkspaceBackupSummary;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full rounded-md border px-3 py-2 text-left transition-colors ${
        selected
          ? "border-primary/50 bg-primary/10 text-foreground"
          : "border-border bg-card hover:bg-accent/40"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="truncate text-sm font-medium">{formatBackupTime(backup.finishedAt ?? backup.createdAt)}</div>
        <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] uppercase text-muted-foreground">
          {backup.status}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span>{backup.triggerSource.replace("_", " ")}</span>
        <span>{formatFileCount(backup.fileCount)}</span>
        <span>{formatBytes(backup.byteSize)}</span>
      </div>
    </button>
  );
}

export function OrganizationWorkspaceBackups() {
  const { viewedOrganization, viewedOrganizationId } = useViewedOrganization();
  const { setBreadcrumbs, setHeaderActions } = useBreadcrumbs();
  const { confirm } = useDialog();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedBackupId = searchParams.get("backup");
  const selectedFilePath = searchParams.get("file");

  useSingleBreadcrumb(setBreadcrumbs, "Workspace backups");

  const libraryHref = applyOrganizationPrefix(
    "/library",
    viewedOrganization ? getOrganizationRouteKey(viewedOrganization) : null,
  );

  useEffect(() => {
    if (!viewedOrganization) {
      setHeaderActions(null);
      return () => setHeaderActions(null);
    }

    setHeaderActions(
      <Button asChild size="sm" variant="ghost" className="text-muted-foreground">
        <Link to={libraryHref}>
          <ArrowLeft className="mr-1.5 h-3.5 w-3.5" />
          Back to library
        </Link>
      </Button>,
    );
    return () => setHeaderActions(null);
  }, [libraryHref, setHeaderActions, viewedOrganization]);

  const backupsQuery = useQuery(workspaceBackupsOptions(
    viewedOrganizationId!,
    { enabled: !!viewedOrganizationId, refetchOnWindowFocus: false },
    viewedOrganizationId ?? "__none__",
  ));

  const backups = backupsQuery.data?.backups ?? [];
  const selectedBackup = backups.find((backup) => backup.id === requestedBackupId) ?? backups.find(canBrowseBackup) ?? backups[0] ?? null;
  const selectedBackupCanBrowse = canBrowseBackup(selectedBackup);

  useEffect(() => {
    if (!selectedBackup) {
      if (requestedBackupId || selectedFilePath) {
        setSearchParams(new URLSearchParams(), { replace: true });
      }
      return;
    }
    if (!selectedBackupCanBrowse && selectedFilePath) {
      const next = new URLSearchParams(searchParams);
      next.set("backup", selectedBackup.id);
      next.delete("file");
      setSearchParams(next, { replace: true });
      return;
    }
    if (selectedBackup.id !== requestedBackupId) {
      const next = new URLSearchParams(searchParams);
      next.set("backup", selectedBackup.id);
      next.delete("file");
      setSearchParams(next, { replace: true });
    }
  }, [requestedBackupId, searchParams, selectedBackup, selectedBackupCanBrowse, selectedFilePath, setSearchParams]);

  const rootQuery = useQuery({
    queryKey: queryKeys.organizations.workspaceBackupFiles(
      viewedOrganizationId ?? "__none__",
      selectedBackup?.id ?? "__none__",
      "",
    ),
    queryFn: () => organizationsApi.listWorkspaceBackupFiles(viewedOrganizationId!, selectedBackup!.id, ""),
    enabled: !!viewedOrganizationId && !!selectedBackup && selectedBackupCanBrowse,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (selectedFilePath) return;
    const preferredFile = rootQuery.data?.entries.find((entry) => !entry.isDirectory);
    if (!preferredFile) return;
    const next = new URLSearchParams(searchParams);
    if (selectedBackup) next.set("backup", selectedBackup.id);
    next.set("file", preferredFile.path);
    setSearchParams(next, { replace: true });
  }, [rootQuery.data?.entries, searchParams, selectedBackup, selectedFilePath, setSearchParams]);

  const fileQuery = useQuery({
    queryKey: queryKeys.organizations.workspaceBackupFile(
      viewedOrganizationId ?? "__none__",
      selectedBackup?.id ?? "__none__",
      selectedFilePath ?? "",
    ),
    queryFn: () => organizationsApi.readWorkspaceBackupFile(viewedOrganizationId!, selectedBackup!.id, selectedFilePath!),
    enabled: !!viewedOrganizationId && !!selectedBackup && selectedBackupCanBrowse && !!selectedFilePath,
    refetchOnWindowFocus: false,
  });

  const createBackup = useMutation({
    mutationFn: () => organizationsApi.createWorkspaceBackup(viewedOrganizationId!, { triggerSource: "manual" }),
    onSuccess: (backup) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.organizations.workspaceBackups(viewedOrganizationId!) });
      const next = new URLSearchParams(searchParams);
      next.set("backup", backup.id);
      next.delete("file");
      setSearchParams(next, { replace: true });
      pushToast({ title: "Workspace backup created", body: formatFileCount(backup.fileCount) });
    },
    onError: (error) => {
      pushToast({
        title: "Backup failed",
        body: error instanceof Error ? error.message : "Could not create workspace backup.",
        tone: "error",
      });
    },
  });

  const restoreBackup = useMutation({
    mutationFn: (backupId: string) => organizationsApi.restoreWorkspaceBackup(viewedOrganizationId!, backupId, { confirm: true }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.organizations.workspaceBackups(viewedOrganizationId!) });
      queryClient.invalidateQueries({ queryKey: ["organizations", viewedOrganizationId, "workspace-files"] });
      queryClient.invalidateQueries({ queryKey: ["organizations", viewedOrganizationId, "workspace-file"] });
      pushToast({ title: "Workspace restored" });
    },
    onError: (error) => {
      pushToast({
        title: "Restore failed",
        body: error instanceof Error ? error.message : "Could not restore workspace backup.",
        tone: "error",
      });
    },
  });

  const deleteBackup = useMutation({
    mutationFn: (backupId: string) => organizationsApi.deleteWorkspaceBackup(viewedOrganizationId!, backupId),
    onSuccess: (_, backupId) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.organizations.workspaceBackups(viewedOrganizationId!) });
      if (requestedBackupId === backupId || selectedBackup?.id === backupId) {
        const next = new URLSearchParams(searchParams);
        next.delete("backup");
        next.delete("file");
        setSearchParams(next, { replace: true });
      }
      pushToast({ title: "Workspace backup deleted" });
    },
    onError: (error) => {
      pushToast({
        title: "Delete failed",
        body: error instanceof Error ? error.message : "Could not delete workspace backup.",
        tone: "error",
      });
    },
  });

  if (!viewedOrganizationId || !viewedOrganization) {
    return <EmptyState icon={HardDrive} message="Select an organization to manage workspace backups." />;
  }

  if (backupsQuery.isLoading) {
    return <PageSkeleton variant="detail" />;
  }

  if (backupsQuery.error) {
    return <p className="text-sm text-destructive">{backupsQuery.error.message}</p>;
  }

  const selectedLanguage = inferLanguageFromPath(selectedFilePath);
  const selectedFileDetail = fileQuery.data;
  const canRestore = Boolean(
    selectedBackup &&
      (selectedBackup.status === "succeeded" || selectedBackup.status === "restored") &&
      restoreBackup.variables !== selectedBackup.id,
  );
  const canDownload = Boolean(selectedBackup && selectedBackupCanBrowse);
  const canDelete = Boolean(selectedBackup && selectedBackup.status !== "running" && deleteBackup.variables !== selectedBackup.id);
  const downloadUrl = selectedBackup && viewedOrganizationId
    ? organizationsApi.workspaceBackupDownloadUrl(viewedOrganizationId, selectedBackup.id)
    : undefined;

  async function handleRestore() {
    if (!selectedBackup) return;
    const backupTime = formatBackupTime(selectedBackup.finishedAt ?? selectedBackup.createdAt);
    const confirmed = await confirm({
      title: "Restore workspace backup",
      description: `Restore workspace files from ${backupTime}? Rudder will create a safety backup before replacing the current files.`,
      confirmLabel: "Restore",
      tone: "destructive",
    });
    if (!confirmed) return;
    restoreBackup.mutate(selectedBackup.id);
  }

  async function handleDelete() {
    if (!selectedBackup) return;
    const backupTime = formatBackupTime(selectedBackup.finishedAt ?? selectedBackup.createdAt);
    const confirmed = await confirm({
      title: "Delete workspace backup",
      description: `Delete workspace backup from ${backupTime}? This cannot be undone.`,
      confirmLabel: "Delete",
      tone: "destructive",
    });
    if (!confirmed) return;
    deleteBackup.mutate(selectedBackup.id);
  }

  function selectBackupVersion(backupId: string) {
    const next = new URLSearchParams(searchParams);
    next.set("backup", backupId);
    next.delete("file");
    setSearchParams(next, { replace: true });
  }

  return (
    <div className="grid h-[calc(100vh-7.75rem)] min-h-[560px] min-w-0 grid-cols-1 overflow-hidden lg:grid-cols-[minmax(0,1fr)_292px]">
      <section className="flex min-h-0 min-w-0 flex-col">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">Content</div>
            <div className="truncate text-xs text-muted-foreground">
              {selectedFilePath ?? "Select a file"}
            </div>
          </div>
          {selectedFilePath ? (
            <span className="rounded-full border border-border px-2 py-0.5 text-xs font-mono text-muted-foreground">
              {selectedLanguage}
            </span>
          ) : null}
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          {!selectedBackup ? (
            <div className="px-4 py-6 text-sm text-muted-foreground">Select a backup version.</div>
          ) : !selectedBackupCanBrowse ? (
            <div className="px-4 py-6 text-sm text-muted-foreground">{backupUnavailableMessage(selectedBackup)}</div>
          ) : !selectedFilePath ? (
            <div className="px-4 py-6 text-sm text-muted-foreground">Select a file.</div>
          ) : fileQuery.isLoading ? (
            <div className="px-4 py-6 text-sm text-muted-foreground">Loading file...</div>
          ) : fileQuery.error ? (
            <div className="px-4 py-6 text-sm text-destructive">{fileQuery.error.message}</div>
          ) : selectedFileDetail?.content !== null && selectedFileDetail?.content !== undefined ? (
            <div className="h-full min-h-0 overflow-auto">
              {selectedFileDetail.message ? (
                <div className="border-b border-border/70 px-4 py-2 text-xs text-muted-foreground">
                  {selectedFileDetail.message}
                </div>
              ) : null}
              <pre className="overflow-x-auto px-4 py-4 text-xs leading-6 text-foreground">
                <code>{selectedFileDetail.content}</code>
              </pre>
            </div>
          ) : (
            <div className="px-4 py-6 text-sm text-muted-foreground">
              {selectedFileDetail?.message ?? "This file cannot be previewed."}
            </div>
          )}
        </div>
      </section>

      <aside className="flex min-h-0 flex-col border-t border-border/70 lg:border-l lg:border-t-0">
        <div className="border-b border-border/70 px-4 py-3">
          <div className="text-sm font-medium">Policy</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            Running snapshots with daily startup catch-up. 30-day retention.
          </div>
          <div className="mt-3 space-y-1 text-xs text-muted-foreground">
            <div className="flex justify-between gap-3"><span>Running</span><span>Every {WORKSPACE_BACKUP_RUNNING_INTERVAL_HOURS}h</span></div>
            <div className="flex justify-between gap-3"><span>Startup</span><span>After {WORKSPACE_BACKUP_OFFLINE_INTERVAL_HOURS}h offline</span></div>
            <div className="flex justify-between gap-3"><span>Retention</span><span>{WORKSPACE_BACKUP_DEFAULT_RETENTION_DAYS} days</span></div>
            <div className="flex justify-between gap-3"><span>Scope</span><span>Workspace files</span></div>
            <div className="flex justify-between gap-3"><span>Safety</span><span>Pre-restore backup</span></div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
          <div>
            <div className="text-sm font-medium">Versions</div>
            <div className="text-xs text-muted-foreground">{formatBackupCount(backups.length)}</div>
          </div>
          <Button
            type="button"
            size="icon"
            variant="outline"
            className="h-8 w-8"
            aria-label="Back up now"
            onClick={() => createBackup.mutate()}
            disabled={createBackup.isPending}
          >
            {createBackup.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
          {backups.length === 0 ? (
            <EmptyState icon={Archive} message="No workspace backups yet." />
          ) : (
            <div className="space-y-2">
              {backups.map((backup) => (
                <BackupVersionButton
                  key={backup.id}
                  backup={backup}
                  selected={backup.id === selectedBackup?.id}
                  onSelect={() => selectBackupVersion(backup.id)}
                />
              ))}
            </div>
          )}
        </div>

        <div className="space-y-3 border-t border-border/70 px-4 py-3">
          {selectedBackup ? (
            <div className="space-y-1 text-xs text-muted-foreground">
              <div className="flex justify-between gap-3"><span>Status</span><span>{selectedBackup.status}</span></div>
              <div className="flex justify-between gap-3"><span>Files</span><span>{selectedBackup.fileCount}</span></div>
              <div className="flex justify-between gap-3"><span>Size</span><span>{formatBytes(selectedBackup.byteSize)}</span></div>
              <div className="flex justify-between gap-3"><span>Source</span><span>{selectedBackup.triggerSource.replace("_", " ")}</span></div>
              <div className="flex justify-between gap-3"><span>Expires</span><span>{formatBackupDate(selectedBackup.expiresAt)}</span></div>
            </div>
          ) : null}
          <Button
            asChild
            size="sm"
            variant="outline"
            className={`w-full ${canDownload ? "" : "pointer-events-none opacity-50"}`}
          >
            <a
              href={downloadUrl}
              download
              aria-disabled={!canDownload}
              tabIndex={canDownload ? undefined : -1}
            >
              <Download className="mr-1.5 h-3.5 w-3.5" />
              Download
            </a>
          </Button>
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleRestore}
              disabled={!canRestore || restoreBackup.isPending}
            >
              {restoreBackup.isPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
              )}
              Restore
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleDelete}
              disabled={!canDelete || deleteBackup.isPending}
            >
              {deleteBackup.isPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="mr-1.5 h-3.5 w-3.5" />
              )}
              Delete
            </Button>
          </div>
        </div>
      </aside>
    </div>
  );
}
