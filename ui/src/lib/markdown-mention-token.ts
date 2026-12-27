import {
  buildAgentMentionHref,
  buildAutomationMentionHref,
  buildChatMentionHref,
  buildIssueMentionHref,
  buildLibraryDirectoryMentionHref,
  buildLibraryDocMentionHref,
  buildLibraryEntryMentionHref,
  buildLibraryFileMentionHref,
  buildProjectMentionHref,
} from "@rudderhq/shared";
import type { MentionOption } from "../components/MarkdownEditor";

export function mentionTokenDetails(
  option: MentionOption,
  agentMentionIntent?: "reference" | "wake",
): { href: string; label: string } | null {
  if (option.kind === "skill") {
    if (!option.skillMarkdownTarget || !option.skillRefLabel) return null;
    return { href: option.skillMarkdownTarget, label: option.skillRefLabel };
  }
  if (option.kind === "issue" && option.issueId) {
    return {
      href: buildIssueMentionHref(option.issueId, option.issueIdentifier ?? null, null, option.issueStatus ?? null),
      label: option.name,
    };
  }
  if (option.kind === "automation" && option.automationId) {
    const label = option.automationTitle ?? option.name;
    return { href: buildAutomationMentionHref(option.automationId, label), label };
  }
  if (option.kind === "chat" && option.chatConversationId) {
    return { href: buildChatMentionHref(option.chatConversationId, option.chatTitle ?? option.name), label: option.name };
  }
  if (option.kind === "library_doc" && option.libraryDocumentId) {
    return {
      href: buildLibraryDocMentionHref(option.libraryDocumentId, option.libraryDocumentTitle ?? option.name),
      label: option.name,
    };
  }
  if (option.kind === "library_file" && option.libraryFilePath) {
    return {
      href: option.libraryEntryId
        ? buildLibraryEntryMentionHref(option.libraryEntryId, option.name, option.libraryFilePath)
        : buildLibraryFileMentionHref(option.libraryFilePath, option.name),
      label: option.name,
    };
  }
  if (option.kind === "library_directory" && option.libraryDirectoryPath) {
    return { href: buildLibraryDirectoryMentionHref(option.libraryDirectoryPath, option.name), label: option.name };
  }
  if (option.kind === "project" && option.projectId) {
    return {
      href: buildProjectMentionHref(option.projectId, option.projectColor ?? null, option.projectIcon ?? null),
      label: option.name,
    };
  }
  const agentId = option.agentId ?? option.id.replace(/^agent:/, "");
  return { href: buildAgentMentionHref(agentId, option.agentIcon ?? null, agentMentionIntent), label: option.name };
}
