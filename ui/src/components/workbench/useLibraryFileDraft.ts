import { organizationsApi } from "@/api/orgs";
import { queryKeys } from "@/lib/queryKeys";
import {
  clearChatSidePanelMarkdownDraft,
  restoreChatSidePanelMarkdownDraft,
  storeChatSidePanelMarkdownDraft,
  type RestoredChatSidePanelMarkdownDraft,
} from "@/pages/Chat.side-panel.helpers";
import type { OrganizationWorkspaceFileDetail } from "@rudderhq/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

const CONFLICT_MESSAGE = "This file changed while you were editing it.";

// One queue per mounted editor. Its last successful base is distinct from
// both the local draft and the most recent response seen in the query cache.
export function useLibraryFileDraft(
  organizationId: string,
  file: OrganizationWorkspaceFileDetail,
  surface: "workbench" | "side_panel",
) {
  const queryClient = useQueryClient();
  const { filePath } = file;
  const serverContent = file.content ?? "";
  const panel = surface === "side_panel";
  // The workbench also rechecks storage on render to clear stale entries.
  const initial = useRef<RestoredChatSidePanelMarkdownDraft | null>(
    panel ? null : restoreChatSidePanelMarkdownDraft(organizationId, filePath, serverContent),
  );
  initial.current ??= restoreChatSidePanelMarkdownDraft(organizationId, filePath, serverContent);
  const restored = initial.current;
  const mounted = useRef(true);
  const synced = useRef(restored.baseContent);
  const latest = useRef(serverContent);
  const local = useRef(restored.content);
  const queued = useRef<string | null>(null);
  const saving = useRef(false);
  const conflict = useRef(restored.conflicted);
  const resolution = useRef(0);
  const [draft, setDraft] = useState(restored.content);
  const [status, setStatus] = useState<"error" | "saved" | "saving">(
    restored.conflicted ? "error" : draft === serverContent ? "saved" : "saving",
  );
  const [errorMessage, setError] = useState<string | null>(restored.conflicted ? CONFLICT_MESSAGE : null);
  const [panelConflict, setPanelConflict] = useState(restored.conflicted);
  local.current = draft;
  latest.current = serverContent;

  const persist = useCallback(() => {
    storeChatSidePanelMarkdownDraft(organizationId, filePath, synced.current, local.current);
  }, [filePath, organizationId]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      persist();
    };
  }, [persist]);

  useEffect(() => {
    if (serverContent === synced.current) return;
    if (serverContent === local.current || local.current === synced.current) {
      if (serverContent !== local.current) {
        local.current = serverContent;
        setDraft(serverContent);
      }
      synced.current = serverContent;
      conflict.current = false;
      if (panel) setPanelConflict(false);
      setStatus("saved");
      setError(null);
      clearChatSidePanelMarkdownDraft(organizationId, filePath);
      return;
    }
    queued.current = null;
    resolution.current += 1;
    conflict.current = true;
    if (panel) setPanelConflict(true);
    setStatus("error");
    setError(CONFLICT_MESSAGE);
    persist();
  }, [filePath, organizationId, panel, persist, serverContent]);

  const cache = useCallback((detail: OrganizationWorkspaceFileDetail) => {
    queryClient.setQueryData(queryKeys.organizations.workspaceFile(organizationId, filePath), detail);
  }, [filePath, organizationId, queryClient]);

  const accept = useCallback((detail: OrganizationWorkspaceFileDetail, attempted: string) => {
    const saved = detail.content ?? attempted;
    synced.current = saved;
    latest.current = saved;
    conflict.current = false;
    if (panel && mounted.current) {
      setPanelConflict(false);
      setError(null);
    }
    cache(detail);
    persist();
    if (local.current !== saved) queued.current = local.current;
    if (!panel && mounted.current) {
      setError(null);
      setStatus(local.current === saved ? "saved" : "saving");
    }
  }, [cache, panel, persist]);

  const drain = useCallback(async () => {
    if (saving.current) return;
    saving.current = true;
    try {
      while (queued.current !== null) {
        const content = queued.current;
        const version = resolution.current;
        queued.current = null;
        if (conflict.current) return;
        if (content === synced.current) continue;
        if (mounted.current) {
          setStatus("saving");
          setError(null);
        }
        try {
          const saved = await organizationsApi.updateWorkspaceFile(organizationId, filePath, {
            content,
            expectedContent: synced.current,
          });
          if (version !== resolution.current) continue;
          accept(saved, content);
        } catch (error) {
          if (version !== resolution.current) continue;
          let current: OrganizationWorkspaceFileDetail | null = null;
          try {
            current = await organizationsApi.readWorkspaceFile(organizationId, filePath);
          } catch {
            // If verification fails, keep the original save error.
          }
          if (version !== resolution.current) continue;
          if (current) {
            latest.current = current.content ?? "";
            cache(current);
          }
          if (current?.content === content) {
            accept(current, content);
            continue;
          }
          if (current && current.content !== synced.current) {
            queued.current = null;
            conflict.current = true;
            persist();
          }
          if (mounted.current) {
            setStatus("error");
            if (panel) setPanelConflict(conflict.current);
            setError(conflict.current ? CONFLICT_MESSAGE : error instanceof Error ? error.message : "Could not save this file.");
          }
          return;
        }
      }
      if (mounted.current) setStatus(local.current === synced.current ? "saved" : "saving");
    } finally {
      saving.current = false;
      if (queued.current !== null && !conflict.current) void drain();
    }
  }, [accept, cache, filePath, organizationId, panel, persist]);

  const enqueue = useCallback((content: string) => {
    queued.current = content;
    void drain();
  }, [drain]);

  useEffect(() => {
    storeChatSidePanelMarkdownDraft(organizationId, filePath, synced.current, draft);
    if (conflict.current) return;
    if (draft === synced.current) {
      setStatus(saving.current || queued.current !== null ? "saving" : "saved");
      if (panel) setError(null);
      return;
    }
    const timer = window.setTimeout(() => enqueue(draft), 700);
    return () => window.clearTimeout(timer);
  }, [draft, enqueue, filePath, organizationId, panel]);

  function edit(content: string) {
    local.current = content;
    setDraft(content);
    setStatus(conflict.current ? "error" : "saving");
    if (!conflict.current) setError(null);
  }

  function resolve(keepLocal: boolean) {
    resolution.current += 1;
    synced.current = latest.current;
    conflict.current = false;
    if (panel) setPanelConflict(false);
    if (keepLocal) {
      setStatus("saving");
      setError(null);
      enqueue(local.current);
    } else {
      local.current = latest.current;
      queued.current = null;
      setDraft(latest.current);
      setStatus("saved");
      setError(null);
      clearChatSidePanelMarkdownDraft(organizationId, filePath);
    }
  }

  const conflicted = panel ? panelConflict : conflict.current;
  return {
    draft,
    status,
    errorMessage,
    conflicted,
    saved: status === "saved" && !conflicted && draft === synced.current,
    edit,
    keepMine: () => resolve(true),
    useLatest: () => resolve(false),
    retry: () => enqueue(local.current),
  };
}
