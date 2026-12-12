import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { OrganizationWorkspaceFileEntry } from "@rudderhq/shared";
import { isValidWorkspaceEntryName } from "../../lib/workspace-tree-policy";

export type WorkspaceEntryCreateTarget = {
  parent: OrganizationWorkspaceFileEntry;
  kind: "file" | "folder";
};

export type WorkspaceEntryDialogsProps = {
  createTarget: WorkspaceEntryCreateTarget | null;
  createDraft: string;
  isCreating: boolean;
  onCreateDraftChange: (value: string) => void;
  onCloseCreate: () => void;
  onSubmitCreate: (payload: {
    parent: OrganizationWorkspaceFileEntry;
    kind: "file" | "folder";
    name: string;
  }) => void;
  renameTarget: OrganizationWorkspaceFileEntry | null;
  renameDraft: string;
  isRenaming: boolean;
  onRenameDraftChange: (value: string) => void;
  onCloseRename: () => void;
  onSubmitRename: (payload: {
    entry: OrganizationWorkspaceFileEntry;
    name: string;
  }) => void;
  deleteTarget: OrganizationWorkspaceFileEntry | null;
  isDeleting: boolean;
  onCloseDelete: () => void;
  onSubmitDelete: (entry: OrganizationWorkspaceFileEntry) => void;
};

export function WorkspaceEntryDialogs({
  createTarget,
  createDraft,
  isCreating,
  onCreateDraftChange,
  onCloseCreate,
  onSubmitCreate,
  renameTarget,
  renameDraft,
  isRenaming,
  onRenameDraftChange,
  onCloseRename,
  onSubmitRename,
  deleteTarget,
  isDeleting,
  onCloseDelete,
  onSubmitDelete,
}: WorkspaceEntryDialogsProps) {
  return (
    <>
      <Dialog open={createTarget !== null} onOpenChange={(open) => {
        if (!open && !isCreating) onCloseCreate();
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{createTarget?.kind === "folder" ? "New folder" : "New file"}</DialogTitle>
            <DialogDescription>
              Create inside {createTarget?.parent.path ?? "this folder"}.
            </DialogDescription>
          </DialogHeader>
          <label className="space-y-1.5">
            <span className="text-xs text-muted-foreground">Name</span>
            <Input
              value={createDraft}
              onChange={(event) => onCreateDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || !createTarget || !isValidWorkspaceEntryName(createDraft)) return;
                event.preventDefault();
                onSubmitCreate({
                  parent: createTarget.parent,
                  kind: createTarget.kind,
                  name: createDraft,
                });
              }}
              autoFocus
            />
          </label>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onCloseCreate}
              disabled={isCreating}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (!createTarget) return;
                onSubmitCreate({
                  parent: createTarget.parent,
                  kind: createTarget.kind,
                  name: createDraft,
                });
              }}
              disabled={!createTarget || !isValidWorkspaceEntryName(createDraft) || isCreating}
            >
              {isCreating
                ? "Creating..."
                : createTarget?.kind === "folder"
                  ? "Create folder"
                  : "Create file"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={renameTarget !== null} onOpenChange={(open) => {
        if (!open && !isRenaming) onCloseRename();
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename entry</DialogTitle>
            <DialogDescription>
              Rename this workspace file or folder without changing its parent folder.
            </DialogDescription>
          </DialogHeader>
          <label className="space-y-1.5">
            <span className="text-xs text-muted-foreground">Name</span>
            <Input
              value={renameDraft}
              onChange={(event) => onRenameDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || !renameTarget) return;
                event.preventDefault();
                onSubmitRename({ entry: renameTarget, name: renameDraft });
              }}
              autoFocus
            />
          </label>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onCloseRename}
              disabled={isRenaming}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (!renameTarget) return;
                onSubmitRename({ entry: renameTarget, name: renameDraft });
              }}
              disabled={
                !renameTarget
                || renameDraft.trim().length === 0
                || renameDraft.trim() === renameTarget.name
                || isRenaming
              }
            >
              {isRenaming ? "Renaming..." : "Rename"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteTarget !== null} onOpenChange={(open) => {
        if (!open && !isDeleting) onCloseDelete();
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {deleteTarget?.entityType === "orphaned_agent_workspace"
                ? "Delete deleted agent folder?"
                : "Delete entry"}
            </DialogTitle>
            <DialogDescription>
              {deleteTarget?.entityType === "orphaned_agent_workspace"
                ? `This folder is no longer linked to an active agent. This will permanently delete ${deleteTarget.path} and everything inside it from the organization Library.`
                : `This will permanently delete ${deleteTarget?.path ?? "this entry"} from the organization Library.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onCloseDelete}
              disabled={isDeleting}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                if (!deleteTarget) return;
                onSubmitDelete(deleteTarget);
              }}
              disabled={!deleteTarget || isDeleting}
            >
              {isDeleting ? "Deleting..." : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
