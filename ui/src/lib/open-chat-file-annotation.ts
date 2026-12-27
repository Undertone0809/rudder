import { organizationsApi } from "@/api/orgs";
import { requestChatFileAnnotationLocation } from "@/lib/chat-file-annotation-events";
import { hashChatAnnotationSource } from "@/lib/chat-response-annotation-selection";
import { readDesktopShell } from "@/lib/desktop-shell";
import type { SidePanelTarget } from "@/lib/side-panel-targets";
import type { ChatInlineAnnotation } from "@rudderhq/shared";

export async function openChatFileAnnotation(
  annotation: Extract<ChatInlineAnnotation, { surface: "workspace_file" | "local_file" }>,
  selectedOrganizationId: string | null | undefined,
  openTarget: (target: SidePanelTarget) => void,
  onUnavailable: () => void,
) {
  try {
    let resolvedPath = annotation.sourceFilePath;
    let source: string | null;
    if (annotation.surface === "workspace_file") {
      if (!selectedOrganizationId) throw new Error("No organization selected");
      if (annotation.sourceLibraryEntryId) {
        const entry = await organizationsApi.getLibraryEntry(
          selectedOrganizationId,
          annotation.sourceLibraryEntryId,
        );
        if (entry.status !== "active" || !entry.currentPath) {
          throw new Error("Library source is unavailable");
        }
        resolvedPath = entry.currentPath;
      }
      source = (
        await organizationsApi.readWorkspaceFile(
          selectedOrganizationId,
          resolvedPath,
        )
      ).content;
    } else {
      const desktopShell = readDesktopShell();
      if (!desktopShell) throw new Error("Desktop file access is unavailable");
      source = (await desktopShell.previewLocalFile(resolvedPath)).content;
    }
    if (
      source === null
      || await hashChatAnnotationSource(source) !== annotation.sourceHash
      || source.slice(
        Math.max(0, annotation.start - annotation.prefix.length),
        annotation.start,
      ) !== annotation.prefix
      || source.slice(
        annotation.end,
        annotation.end + annotation.suffix.length,
      ) !== annotation.suffix
    ) {
      throw new Error("Annotation source changed");
    }
    const label = resolvedPath.split(/[\\/]/u).filter(Boolean).at(-1)
      ?? resolvedPath;
    requestChatFileAnnotationLocation({
      surface: annotation.surface,
      sourceFilePath: resolvedPath,
      sourceHash: annotation.sourceHash,
      sourceRenderMode: annotation.sourceRenderMode,
      start: annotation.start,
      end: annotation.end,
    });
    openTarget(
      annotation.surface === "workspace_file"
        ? annotation.sourceLibraryEntryId
          ? {
              kind: "library_entry",
              entryId: annotation.sourceLibraryEntryId,
              path: resolvedPath,
              label,
            }
          : { kind: "library_file", filePath: resolvedPath, label }
        : { kind: "local_file", filePath: resolvedPath, label },
    );
  } catch {
    onUnavailable();
  }
}
