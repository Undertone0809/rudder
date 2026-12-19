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

function readMention(href: string, scheme: string) {
  const url = parseMentionUrl(href, scheme);
  if (!url) return null;
  const id = `${url.hostname}${url.pathname}`.replace(/^\/+/, "").trim();
  return id ? { id, url } : null;
}

function libraryPath(url: URL | null): string | null {
  const params = url?.searchParams;
  return (params?.get("p") ?? params?.get("path") ?? "").trim() || null;
}

function buildMentionHref(scheme: string, id: string, query: Record<string, string | null | undefined>) {
  const href = scheme + id.trim();
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    const trimmed = value?.trim();
    if (trimmed) params.set(key, trimmed);
  }
  const search = params.toString();
  return search ? `${href}?${search}` : href;
}

export function buildProjectMentionHref(projectId: string, color?: string | null, icon?: string | null): string {
  void color;
  void icon;
  return PROJECT_MENTION_SCHEME + projectId.trim();
}

export function parseProjectMentionHref(href: string): ParsedProjectMention | null {
  const mention = readMention(href, PROJECT_MENTION_SCHEME);
  return mention && { projectId: mention.id, color: null };
}

export function buildAgentMentionHref(agentId: string, icon?: string | null, intent?: "reference" | "wake" | null): string {
  void icon;
  return buildMentionHref(AGENT_MENTION_SCHEME, agentId, { intent: intent === "wake" ? intent : null });
}

export function buildPluginMentionHref(pluginId: string): string {
  return `${PLUGIN_MENTION_SCHEME}${pluginId.trim()}`;
}

export function parsePluginMentionHref(href: string): ParsedPluginMention | null {
  const mention = readMention(href, PLUGIN_MENTION_SCHEME);
  return mention && { pluginId: mention.id };
}

export function parseAgentMentionHref(href: string): ParsedAgentMention | null {
  const mention = readMention(href, AGENT_MENTION_SCHEME);
  return mention && {
    agentId: mention.id,
    icon: null,
    intent: mention.url.searchParams.get("intent") === "wake" ? "wake" : "reference",
  };
}

export function buildAutomationMentionHref(automationId: string, title?: string | null): string {
  return buildMentionHref(AUTOMATION_MENTION_SCHEME, automationId, { t: title });
}

export function parseAutomationMentionHref(href: string): ParsedAutomationMention | null {
  const mention = readMention(href, AUTOMATION_MENTION_SCHEME);
  return mention && {
    automationId: mention.id,
    title: mention.url.searchParams.get("t") ?? mention.url.searchParams.get("title"),
  };
}

export function buildIssueMentionHref(issueId: string, ref?: string | null, commentId?: string | null, status?: string | null): string {
  void status;
  return buildMentionHref(ISSUE_MENTION_SCHEME, issueId, { r: ref, c: commentId });
}

export function parseIssueMentionHref(href: string): ParsedIssueMention | null {
  const mention = readMention(href, ISSUE_MENTION_SCHEME);
  if (!mention) return null;
  const params = mention.url.searchParams;
  return {
    issueId: mention.id,
    ref: (params.get("r") ?? params.get("ref") ?? "").trim() || null,
    commentId: (params.get("c") ?? params.get("commentId") ?? "").trim() || null,
    status: null,
  };
}

export function buildChatMentionHref(conversationId: string, title?: string | null): string {
  void title;
  return CHAT_MENTION_SCHEME + conversationId.trim();
}

export function parseChatMentionHref(href: string): ParsedChatMention | null {
  const mention = readMention(href, CHAT_MENTION_SCHEME);
  return mention && { conversationId: mention.id, title: null };
}

export function buildLibraryDocMentionHref(documentId: string, title?: string | null): string {
  void title;
  return LIBRARY_DOC_MENTION_SCHEME + documentId.trim();
}

export function parseLibraryDocMentionHref(href: string): ParsedLibraryDocMention | null {
  const mention = readMention(href, LIBRARY_DOC_MENTION_SCHEME);
  return mention && { documentId: mention.id, title: null };
}

export function buildLibraryEntryMentionHref(entryId: string, title?: string | null, pathHint?: string | null): string {
  void title;
  return buildMentionHref(LIBRARY_ENTRY_MENTION_SCHEME, entryId, { p: pathHint });
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([\\[\]])/g, "\\$1");
}

export function buildLibraryEntryMentionMarkdown(entryId: string, label: string, pathHint?: string | null): string {
  return `[${escapeMarkdownLinkLabel(label)}](${buildLibraryEntryMentionHref(entryId, label, pathHint)})`;
}

export function parseLibraryEntryMentionHref(href: string): ParsedLibraryEntryMention | null {
  const mention = readMention(href, LIBRARY_ENTRY_MENTION_SCHEME);
  return mention && { entryId: mention.id, title: null, path: libraryPath(mention.url) };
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
  const filePath = libraryPath(parseMentionUrl(href, LIBRARY_FILE_MENTION_SCHEME));
  return filePath ? { filePath, title: null } : null;
}

export function buildLibraryDirectoryMentionHref(directoryPath: string, title?: string | null): string {
  void title;
  const trimmedDirectoryPath = directoryPath.trim();
  const search = new URLSearchParams({ p: trimmedDirectoryPath });
  return `${LIBRARY_DIRECTORY_MENTION_SCHEME}directory?${search.toString()}`;
}

export function parseLibraryDirectoryMentionHref(href: string): ParsedLibraryDirectoryMention | null {
  const directoryPath = libraryPath(parseMentionUrl(href, LIBRARY_DIRECTORY_MENTION_SCHEME));
  return directoryPath ? { directoryPath, title: null } : null;
}

function mentionPattern(scheme: string) {
  return new RegExp(String.raw`\[[^\]]*]\((${scheme}[^)\s]+)\)`, "gi");
}

function extractMentions(
  markdown: string,
  scheme: string,
  select: (href: string) => string | null = href => readMention(href, scheme)?.id ?? null,
): string[] {
  if (!markdown) return [];
  const values = new Set<string>();
  for (const match of stripMarkdownCode(markdown).matchAll(mentionPattern(scheme))) {
    const value = select(match[1]);
    if (value !== null) values.add(value);
  }
  return [...values];
}

export function extractProjectMentionIds(markdown: string): string[] {
  return extractMentions(markdown, PROJECT_MENTION_SCHEME);
}

export function extractPluginMentionIds(markdown: string): string[] {
  return extractMentions(markdown, PLUGIN_MENTION_SCHEME);
}

export function extractAgentMentionIds(markdown: string): string[] {
  return extractMentions(markdown, AGENT_MENTION_SCHEME);
}

export function extractAgentWakeMentionIds(markdown: string): string[] {
  return extractMentions(markdown, AGENT_MENTION_SCHEME, href => {
    const agent = parseAgentMentionHref(href);
    return agent?.intent === "wake" ? agent.agentId : null;
  });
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
    mentionPattern(AGENT_MENTION_SCHEME),
    (link, href: string) => {
      const mention = readMention(href, AGENT_MENTION_SCHEME);
      if (mention?.id !== normalizedAgentId) return link;
      const { url } = mention;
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
  return extractMentions(markdown, AUTOMATION_MENTION_SCHEME);
}

export function extractIssueMentionIds(markdown: string): string[] {
  return extractMentions(markdown, ISSUE_MENTION_SCHEME);
}

export function extractChatMentionIds(markdown: string): string[] {
  return extractMentions(markdown, CHAT_MENTION_SCHEME);
}

export function extractLibraryDocMentionIds(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_DOC_MENTION_SCHEME);
}

export function extractLibraryEntryMentionIds(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_ENTRY_MENTION_SCHEME);
}

export function extractLibraryFileMentionPaths(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_FILE_MENTION_SCHEME, href => parseLibraryFileMentionHref(href)?.filePath ?? null);
}

export function extractLibraryDirectoryMentionPaths(markdown: string): string[] {
  return extractMentions(markdown, LIBRARY_DIRECTORY_MENTION_SCHEME, href => parseLibraryDirectoryMentionHref(href)?.directoryPath ?? null);
}
