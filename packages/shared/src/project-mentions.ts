export const PROJECT_MENTION_SCHEME = "project://";
export const AGENT_MENTION_SCHEME = "agent://";
export const AUTOMATION_MENTION_SCHEME = "automation://";
export const ISSUE_MENTION_SCHEME = "issue://";
export const CHAT_MENTION_SCHEME = "chat://";
export const LIBRARY_DOC_MENTION_SCHEME = "library-doc://";
export const LIBRARY_ENTRY_MENTION_SCHEME = "library-entry://";
export const LIBRARY_FILE_MENTION_SCHEME = "library-file://";
export const LIBRARY_DIRECTORY_MENTION_SCHEME = "library-directory://";
export const PLUGIN_MENTION_SCHEME = "plugin://";

const PROJECT_MENTION_LINK_RE = /\[[^\]]*]\((project:\/\/[^)\s]+)\)/gi;
const AGENT_MENTION_LINK_RE = /\[[^\]]*]\((agent:\/\/[^)\s]+)\)/gi;
const AUTOMATION_MENTION_LINK_RE = /\[[^\]]*]\((automation:\/\/[^)\s]+)\)/gi;
const ISSUE_MENTION_LINK_RE = /\[[^\]]*]\((issue:\/\/[^)\s]+)\)/gi;
const CHAT_MENTION_LINK_RE = /\[[^\]]*]\((chat:\/\/[^)\s]+)\)/gi;
const LIBRARY_DOC_MENTION_LINK_RE = /\[[^\]]*]\((library-doc:\/\/[^)\s]+)\)/gi;
const LIBRARY_ENTRY_MENTION_LINK_RE = /\[[^\]]*]\((library-entry:\/\/[^)\s]+)\)/gi;
const LIBRARY_FILE_MENTION_LINK_RE = /\[[^\]]*]\((library-file:\/\/[^)\s]+)\)/gi;
const LIBRARY_DIRECTORY_MENTION_LINK_RE = /\[[^\]]*]\((library-directory:\/\/[^)\s]+)\)/gi;
const PLUGIN_MENTION_LINK_RE = /\[[^\]]*]\((plugin:\/\/[^)\s]+)\)/gi;

export interface ParsedProjectMention {
  projectId: string;
  color: string | null;
  icon?: string | null;
}

export interface ParsedAgentMention {
  agentId: string;
  icon: string | null;
  intent: "reference" | "wake";
}

export interface ParsedAutomationMention {
  automationId: string;
  title: string | null;
}

export interface ParsedIssueMention {
  issueId: string;
  ref: string | null;
  commentId: string | null;
  status: string | null;
}

export interface ParsedChatMention {
  conversationId: string;
  title: string | null;
}

export interface ParsedLibraryDocMention {
  documentId: string;
  title: string | null;
}

export interface ParsedLibraryEntryMention {
  entryId: string;
  title: string | null;
  path: string | null;
}

export interface ParsedLibraryFileMention {
  filePath: string;
  title: string | null;
}

export interface ParsedLibraryDirectoryMention {
  directoryPath: string;
  title: string | null;
}

export interface ParsedPluginMention {
  pluginId: string;
}

function stripMarkdownCode(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");
}

function parseMentionUrl(href: string, scheme: string): URL | null {
  if (!href.startsWith(scheme)) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  return `${url.protocol}//` === scheme ? url : null;
}

function mentionId(url: URL): string {
  return `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
}

function libraryPath(url: URL): string {
  return (url.searchParams.get("p") ?? url.searchParams.get("path") ?? "").trim();
}

function extractMentions<T>(
  markdown: string,
  pattern: RegExp,
  parse: (href: string) => T | null,
  select: (mention: T) => string | null,
): string[] {
  if (!markdown) return [];
  const values = new Set<string>();
  const re = new RegExp(pattern);
  const source = stripMarkdownCode(markdown);
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const parsed = parse(match[1]);
    if (!parsed) continue;
    const value = select(parsed);
    if (value !== null) values.add(value);
  }
  return [...values];
}

export function buildProjectMentionHref(projectId: string, color?: string | null, icon?: string | null): string {
  void color;
  void icon;
  const trimmedProjectId = projectId.trim();
  return `${PROJECT_MENTION_SCHEME}${trimmedProjectId}`;
}

export function parseProjectMentionHref(href: string): ParsedProjectMention | null {
  const url = parseMentionUrl(href, PROJECT_MENTION_SCHEME);
  if (!url) return null;

  const projectId = mentionId(url);
  if (!projectId) return null;

  return {
    projectId,
    color: null,
  };
}

export function buildAgentMentionHref(agentId: string, icon?: string | null, intent?: "reference" | "wake" | null): string {
  void icon;
  const trimmedAgentId = agentId.trim();
  const params = new URLSearchParams();
  if (intent === "wake") params.set("intent", "wake");
  const search = params.toString();
  if (!search) {
    return `${AGENT_MENTION_SCHEME}${trimmedAgentId}`;
  }
  return `${AGENT_MENTION_SCHEME}${trimmedAgentId}?${search}`;
}

export function buildPluginMentionHref(pluginId: string): string {
  return `${PLUGIN_MENTION_SCHEME}${pluginId.trim()}`;
}

export function parsePluginMentionHref(href: string): ParsedPluginMention | null {
  const url = parseMentionUrl(href, PLUGIN_MENTION_SCHEME);
  if (!url) return null;
  const pluginId = mentionId(url);
  return pluginId ? { pluginId } : null;
}

export function parseAgentMentionHref(href: string): ParsedAgentMention | null {
  const url = parseMentionUrl(href, AGENT_MENTION_SCHEME);
  if (!url) return null;

  const agentId = mentionId(url);
  if (!agentId) return null;

  return {
    agentId,
    icon: null,
    intent: url.searchParams.get("intent") === "wake" ? "wake" : "reference",
  };
}

export function buildAutomationMentionHref(automationId: string, title?: string | null): string {
  const trimmedAutomationId = automationId.trim();
  const trimmedTitle = title?.trim();
  if (!trimmedTitle) return `${AUTOMATION_MENTION_SCHEME}${trimmedAutomationId}`;
  const params = new URLSearchParams({ t: trimmedTitle });
  return `${AUTOMATION_MENTION_SCHEME}${trimmedAutomationId}?${params.toString()}`;
}

export function parseAutomationMentionHref(href: string): ParsedAutomationMention | null {
  const url = parseMentionUrl(href, AUTOMATION_MENTION_SCHEME);
  if (!url) return null;

  const automationId = mentionId(url);
  if (!automationId) return null;

  return {
    automationId,
    title: url.searchParams.get("t") ?? url.searchParams.get("title"),
  };
}

export function buildIssueMentionHref(issueId: string, ref?: string | null, commentId?: string | null, status?: string | null): string {
  void status;
  const trimmedIssueId = issueId.trim();
  const trimmedRef = ref?.trim();
  const trimmedCommentId = commentId?.trim();
  const params = new URLSearchParams();
  if (trimmedRef) params.set("r", trimmedRef);
  if (trimmedCommentId) params.set("c", trimmedCommentId);
  const query = params.toString();
  return query ? `${ISSUE_MENTION_SCHEME}${trimmedIssueId}?${query}` : `${ISSUE_MENTION_SCHEME}${trimmedIssueId}`;
}

export function parseIssueMentionHref(href: string): ParsedIssueMention | null {
  const url = parseMentionUrl(href, ISSUE_MENTION_SCHEME);
  if (!url) return null;

  const issueId = mentionId(url);
  if (!issueId) return null;

  const commentId = (url.searchParams.get("c") ?? url.searchParams.get("commentId") ?? "").trim() || null;
  const ref = (url.searchParams.get("r") ?? url.searchParams.get("ref") ?? "").trim() || null;

  return {
    issueId,
    ref,
    commentId,
    status: null,
  };
}

export function buildChatMentionHref(conversationId: string, title?: string | null): string {
  void title;
  const trimmedConversationId = conversationId.trim();
  return `${CHAT_MENTION_SCHEME}${trimmedConversationId}`;
}

export function parseChatMentionHref(href: string): ParsedChatMention | null {
  const url = parseMentionUrl(href, CHAT_MENTION_SCHEME);
  if (!url) return null;

  const conversationId = mentionId(url);
  if (!conversationId) return null;

  return {
    conversationId,
    title: null,
  };
}

export function buildLibraryDocMentionHref(documentId: string, title?: string | null): string {
  void title;
  const trimmedDocumentId = documentId.trim();
  return `${LIBRARY_DOC_MENTION_SCHEME}${trimmedDocumentId}`;
}

export function parseLibraryDocMentionHref(href: string): ParsedLibraryDocMention | null {
  const url = parseMentionUrl(href, LIBRARY_DOC_MENTION_SCHEME);
  if (!url) return null;

  const documentId = mentionId(url);
  if (!documentId) return null;

  return {
    documentId,
    title: null,
  };
}

export function buildLibraryEntryMentionHref(entryId: string, title?: string | null, pathHint?: string | null): string {
  void title;
  const trimmedEntryId = entryId.trim();
  const trimmedPathHint = pathHint?.trim() ?? "";
  if (!trimmedPathHint) return `${LIBRARY_ENTRY_MENTION_SCHEME}${trimmedEntryId}`;
  const search = new URLSearchParams({ p: trimmedPathHint });
  return `${LIBRARY_ENTRY_MENTION_SCHEME}${trimmedEntryId}?${search.toString()}`;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([\\[\]])/g, "\\$1");
}

export function buildLibraryEntryMentionMarkdown(entryId: string, label: string, pathHint?: string | null): string {
  return `[${escapeMarkdownLinkLabel(label)}](${buildLibraryEntryMentionHref(entryId, label, pathHint)})`;
}

export function parseLibraryEntryMentionHref(href: string): ParsedLibraryEntryMention | null {
  const url = parseMentionUrl(href, LIBRARY_ENTRY_MENTION_SCHEME);
  if (!url) return null;

  const entryId = mentionId(url);
  if (!entryId) return null;
  const path = libraryPath(url);

  return {
    entryId,
    title: null,
    path: path || null,
  };
}

export function buildLibraryFileMentionHref(filePath: string, title?: string | null): string {
  void title;
  const trimmedFilePath = filePath.trim();
  const search = new URLSearchParams({ p: trimmedFilePath });
  return `${LIBRARY_FILE_MENTION_SCHEME}file?${search.toString()}`;
}

export function buildLibraryFileMentionMarkdown(filePath: string, label: string): string {
  return `[${escapeMarkdownLinkLabel(label)}](${buildLibraryFileMentionHref(filePath, label)})`;
}

export function parseLibraryFileMentionHref(href: string): ParsedLibraryFileMention | null {
  const url = parseMentionUrl(href, LIBRARY_FILE_MENTION_SCHEME);
  if (!url) return null;

  const filePath = libraryPath(url);
  if (!filePath) return null;

  return {
    filePath,
    title: null,
  };
}

export function buildLibraryDirectoryMentionHref(directoryPath: string, title?: string | null): string {
  void title;
  const trimmedDirectoryPath = directoryPath.trim();
  const search = new URLSearchParams({ p: trimmedDirectoryPath });
  return `${LIBRARY_DIRECTORY_MENTION_SCHEME}directory?${search.toString()}`;
}

export function parseLibraryDirectoryMentionHref(href: string): ParsedLibraryDirectoryMention | null {
  const url = parseMentionUrl(href, LIBRARY_DIRECTORY_MENTION_SCHEME);
  if (!url) return null;

  const directoryPath = libraryPath(url);
  if (!directoryPath) return null;

  return {
    directoryPath,
    title: null,
  };
}

export function extractProjectMentionIds(markdown: string): string[] {
  return extractMentions(markdown, PROJECT_MENTION_LINK_RE, parseProjectMentionHref, parsed => parsed.projectId);
}

export function extractPluginMentionIds(markdown: string): string[] {
  return extractMentions(markdown, PLUGIN_MENTION_LINK_RE, parsePluginMentionHref, parsed => parsed.pluginId);
}

export function extractAgentMentionIds(markdown: string): string[] {
  return extractMentions(markdown, AGENT_MENTION_LINK_RE, parseAgentMentionHref, parsed => parsed.agentId);
}

export function extractAgentWakeMentionIds(markdown: string): string[] {
  return extractMentions(markdown, AGENT_MENTION_LINK_RE, parseAgentMentionHref, parsed =>
    parsed.intent === "wake" ? parsed.agentId : null,
  );
}

function replaceOutsideMarkdownCode(
  markdown: string,
  replaceSegment: (segment: string) => string,
): string {
  const codeRe = /```[\s\S]*?```|`[^`\n]*`/g;
  let cursor = 0;
  let result = "";
  let match: RegExpExecArray | null;
  while ((match = codeRe.exec(markdown)) !== null) {
    result += replaceSegment(markdown.slice(cursor, match.index));
    result += match[0];
    cursor = match.index + match[0].length;
  }
  return result + replaceSegment(markdown.slice(cursor));
}

export function setAgentMentionIntent(
  markdown: string,
  agentId: string,
  intent: "reference" | "wake",
): string {
  const normalizedAgentId = agentId.trim();
  if (!markdown || !normalizedAgentId) return markdown;

  return replaceOutsideMarkdownCode(markdown, (segment) => segment.replace(
    AGENT_MENTION_LINK_RE,
    (link, href: string) => {
      const parsed = parseAgentMentionHref(href);
      if (!parsed || parsed.agentId !== normalizedAgentId) return link;
      let url: URL;
      try {
        url = new URL(href);
      } catch {
        return link;
      }
      if (intent === "wake") {
        url.searchParams.set("intent", "wake");
      } else {
        url.searchParams.delete("intent");
      }
      return link.replace(href, url.toString());
    },
  ));
}

export function extractAutomationMentionIds(markdown: string): string[] {
  return extractMentions(markdown, AUTOMATION_MENTION_LINK_RE, parseAutomationMentionHref, parsed => parsed.automationId);
}

export function extractIssueMentionIds(markdown: string): string[] {
  return extractMentions(markdown, ISSUE_MENTION_LINK_RE, parseIssueMentionHref, parsed => parsed.issueId);
}

export function extractChatMentionIds(markdown: string): string[] {
  return extractMentions(markdown, CHAT_MENTION_LINK_RE, parseChatMentionHref, parsed => parsed.conversationId);
}

export function extractLibraryDocMentionIds(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_DOC_MENTION_LINK_RE, parseLibraryDocMentionHref, parsed => parsed.documentId);
}

export function extractLibraryEntryMentionIds(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_ENTRY_MENTION_LINK_RE, parseLibraryEntryMentionHref, parsed => parsed.entryId);
}

export function extractLibraryFileMentionPaths(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_FILE_MENTION_LINK_RE, parseLibraryFileMentionHref, parsed => parsed.filePath);
}

export function extractLibraryDirectoryMentionPaths(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_DIRECTORY_MENTION_LINK_RE, parseLibraryDirectoryMentionHref, parsed => parsed.directoryPath);
}
