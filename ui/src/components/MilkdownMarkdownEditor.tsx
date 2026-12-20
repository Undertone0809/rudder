import { useI18n } from "@/context/I18nContext";
import { translateLegacyString } from "@/i18n/legacyPhrases";
import { useNavigate } from "@/lib/router";
import { commandsCtx, defaultValueCtx, Editor, editorViewCtx, rootCtx } from "@milkdown/kit/core";
import { history, redoCommand, undoCommand } from "@milkdown/kit/plugin/history";
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { redoDepth, undoDepth } from "@milkdown/kit/prose/history";
import { Plugin as ProsePlugin, TextSelection } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose, getMarkdown, insert, replaceAll } from "@milkdown/kit/utils";
import { Milkdown, MilkdownProvider, useEditor, useInstance } from "@milkdown/react";
import { resolveKnownWebsiteIcon } from "@rudderhq/shared";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useResolvedIssueMentions } from "../hooks/useResolvedIssueMention";
import { useScrollbarActivityRef } from "../hooks/useScrollbarActivityRef";
import { mentionTokenDetails } from "../lib/markdown-mention-token";
import { normalizeRelaxedMarkdownSyntax } from "../lib/markdown-normalize";
import {
  applyMentionChipDecoration,
  clearMentionChipDecoration,
  mentionChipInlineStyle,
  mentionChipNavigationPath,
  parseMentionChipHref,
  stripMentionChipLabelPrefix,
  type ParsedMentionChip,
} from "../lib/mention-chips";
import { filterMentionOptions } from "../lib/mention-filter";
import {
  parseSkillReference,
  skillTokenIconInlineStyle,
} from "../lib/skill-reference";
import { cn } from "../lib/utils";
import {
  canRequestWebsiteMetadata,
  getWebsiteMetadata,
} from "../lib/website-metadata-cache";
import type { InlineTokenClickEvent, MarkdownEditorProps, MarkdownEditorRef, MentionOption } from "./MarkdownEditor";
import {
  findActiveMentionIndex,
  mentionOptionMap,
  replaceMentionAt,
  resolveMentionChip,
  useMentionControls,
  useMentionState,
  type MentionState,
} from "./MarkdownEditor.mentions";
import { normalizeVisibleCopyText, useEditorImages } from "./MarkdownEditor.parts";
import { MarkdownMentionOptions } from "./MarkdownMentionMenu";

export type { MentionState } from "./MarkdownEditor.mentions";

type ProseMirrorTextNode = {
  isText?: boolean;
  nodeSize: number;
  text?: string;
  marks?: ReadonlyArray<{
    type?: { name?: string };
    attrs?: { href?: string | null };
  }>;
};

type ProseMirrorDoc = {
  content: { size: number };
  descendants: (callback: (node: ProseMirrorTextNode, pos: number) => boolean | void) => void;
  textBetween?: (from: number, to: number, blockSeparator?: string, leafText?: string) => string;
};

type ProseMirrorTransaction = {
  delete: (from: number, to: number) => ProseMirrorTransaction;
  doc?: unknown;
  insert: (pos: number, content: unknown) => ProseMirrorTransaction;
  insertText: (text: string, from?: number, to?: number) => ProseMirrorTransaction;
  replaceWith: (from: number, to: number, content: unknown) => ProseMirrorTransaction;
  setSelection: (selection: unknown) => ProseMirrorTransaction;
  setMeta?: (key: string, value: unknown) => ProseMirrorTransaction;
  setStoredMarks: (marks: readonly unknown[] | null) => ProseMirrorTransaction;
};

type ProseMirrorState = {
  doc: ProseMirrorDoc;
  schema: {
    marks: {
      link?: { create: (attrs: { href: string }) => unknown };
    };
    text: (text: string, marks?: readonly unknown[]) => unknown;
  };
  selection: { empty?: boolean; from: number; to: number };
  tr: ProseMirrorTransaction;
};

type ProseMirrorView = {
  state: ProseMirrorState;
  dispatch: (transaction: ProseMirrorTransaction) => void;
  focus?: () => void;
  posAtDOM?: (node: Node, offset: number) => number;
  setProps?: (props: { editable?: () => boolean }) => void;
};

type MilkdownActionContext = {
  get: (key: typeof editorViewCtx) => unknown;
};

type RudderTokenRange = {
  from: number;
  to: number;
  href: string;
  label: string;
};

function linkHrefFromTextNode(node: {
  marks?: ReadonlyArray<{ type?: { name?: string }; attrs?: { href?: string | null } }>;
}) {
  return node.marks?.find((mark) => mark.type?.name === "link" && mark.attrs?.href)?.attrs?.href?.trim() ?? "";
}

export function milkdownWebsiteUrlFromHref(value: string | null | undefined) {
  const href = value?.trim() ?? "";
  if (!href) return null;
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (typeof window !== "undefined" && url.origin === window.location.origin) return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

type MilkdownWebsiteLinkRange = {
  from: number;
  to: number;
  href: string;
};

export function milkdownWebsiteLinkRanges(doc: ProseMirrorDoc): MilkdownWebsiteLinkRange[] {
  const ranges: MilkdownWebsiteLinkRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const href = linkHrefFromTextNode(node);
    const url = milkdownWebsiteUrlFromHref(href);
    if (!url || isRudderTokenHref(href, node.text)) return;
    const from = pos;
    const to = pos + node.nodeSize;
    const previous = ranges.at(-1);
    if (previous?.href === url.href && previous.to === from) {
      previous.to = to;
      return;
    }
    ranges.push({ from, to, href: url.href });
  });
  return ranges;
}

export function createMilkdownWebsiteIconElement(href: string) {
  const host = document.createElement("span");
  host.className = "rudder-milkdown-website-icon rudder-website-link-icon";
  host.dataset.websiteIcon = "generic";
  host.setAttribute("aria-hidden", "true");
  host.setAttribute("contenteditable", "false");

  const image = document.createElement("img");
  image.alt = "";
  image.className = "rudder-website-link-logo";
  image.setAttribute("aria-hidden", "true");
  image.referrerPolicy = "no-referrer";
  image.style.visibility = "hidden";
  host.append(image);

  const showIcon = (iconUrl: string | null | undefined, darkMode?: string) => {
    if (!iconUrl) return;
    image.onload = () => {
      image.style.visibility = "visible";
      host.dataset.websiteIcon = "metadata";
      image.dataset.websiteIcon = "metadata";
      if (darkMode) image.dataset.darkMode = darkMode;
      else delete image.dataset.darkMode;
    };
    image.onerror = () => {
      image.removeAttribute("src");
      image.style.visibility = "hidden";
      host.dataset.websiteIcon = "generic";
      delete image.dataset.websiteIcon;
    };
    image.src = iconUrl;
  };

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return host;
  }
  const knownIcon = resolveKnownWebsiteIcon(url);
  if (knownIcon) {
    showIcon(knownIcon.iconDataUrl, knownIcon.darkMode);
  } else if (canRequestWebsiteMetadata(url.href)) {
    void getWebsiteMetadata(url.href, "preview")
      .then((metadata) => showIcon(metadata?.iconUrl))
      .catch(() => undefined);
  }
  return host;
}

export function getMilkdownProseMirrorView(ctx: MilkdownActionContext) {
  try {
    return ctx.get(editorViewCtx) as ProseMirrorView;
  } catch {
    return null;
  }
}

function runWhenMilkdownViewReady<T>(command: (ctx: never) => T) {
  return (ctx: MilkdownActionContext) => {
    if (!getMilkdownProseMirrorView(ctx)) return undefined;
    return command(ctx as never);
  };
}

export function mentionMarkdown(option: MentionOption, agentMentionIntent?: "reference" | "wake"): string {
  const token = mentionTokenDetails(option, agentMentionIntent);
  return token ? `[${token.label}](${token.href}) ` : "";
}

function canonicalMarkdownLink(label: string, href: string) {
  return `[${label}](${href})`;
}

function escapeInlineCode(value: string) {
  return value.replace(/`/g, "\\`");
}

export function isRudderTokenHref(href: string, label: string) {
  return Boolean(
    parseMentionChipHref(href)
    || parseSkillReference(href, label)
    || (href.trim().startsWith("skill://") && label.trim().startsWith("$")),
  );
}

export function shouldActivateMilkdownInlineTokenClick(
  event: Pick<InlineTokenClickEvent, "ctrlKey" | "metaKey">,
  activateInlineTokensOnPlainClick?: boolean,
) {
  return Boolean(activateInlineTokensOnPlainClick || event.metaKey || event.ctrlKey);
}

const MARKDOWN_LINK_FRAGMENT_RE = /\[([^\]\n]*)]\(([^)\n]+)\)/g;

function unescapeMarkdownLinkDestination(value: string) {
  return value.replace(/\\([\\`*_[\]()#+\-.!{}>|&])/g, "$1").trim();
}

export function hasRudderMarkdownReference(markdown: string) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const re = new RegExp(MARKDOWN_LINK_FRAGMENT_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(normalized)) !== null) {
    const label = match[1]?.trim() ?? "";
    const href = unescapeMarkdownLinkDestination(match[2] ?? "");
    if (isRudderTokenHref(href, label)) return true;
  }
  return false;
}

export function issueMentionsFromMarkdown(markdown: string): Array<Extract<ParsedMentionChip, { kind: "issue" }>> {
  const mentionsById = new Map<string, Extract<ParsedMentionChip, { kind: "issue" }>>();
  const normalized = markdown.replace(/\r\n/g, "\n");
  const re = new RegExp(MARKDOWN_LINK_FRAGMENT_RE);
  let match: RegExpExecArray | null;
  while ((match = re.exec(normalized)) !== null) {
    const href = unescapeMarkdownLinkDestination(match[2] ?? "");
    const mention = parseMentionChipHref(href);
    if (mention?.kind !== "issue") continue;
    const current = mentionsById.get(mention.issueId);
    if (!current || (!current.status && mention.status)) {
      mentionsById.set(mention.issueId, mention);
    }
  }
  return Array.from(mentionsById.values());
}

export function rudderTokenNavigationPath(href: string) {
  const parsed = parseMentionChipHref(href);
  if (parsed) {
    return mentionChipNavigationPath(parsed);
  }

  return null;
}

export function shouldParsePastedMarkdown(markdown: string) {
  const trimmed = markdown.trim();
  if (!trimmed) return false;
  if (hasRudderMarkdownReference(markdown)) return true;
  return /(^|\n)\s{0,3}#{1,6}\s+\S/.test(markdown)
    || /(^|\n)\s{0,3}(?:[-*+]\s+\S|\d+[.)]\s+\S|>\s+\S)/.test(markdown)
    || /(^|\n)\s{0,3}(?:```|~~~)/.test(markdown)
    || /!\[[^\]]*]\([^)]+\)/.test(markdown)
    || /\[[^\]]+]\([^)]+\)/.test(markdown)
    || /(^|\n)\s*\|.+\|\s*(?:\n|$)/.test(markdown);
}

function serializeInlineStyle(style: CSSProperties | undefined) {
  if (!style) return undefined;
  const declarations = Object.entries(style)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}: ${value};`);
  return declarations.length > 0 ? declarations.join(" ") : undefined;
}

export function milkdownMentionDecorationAttrs(mention: ParsedMentionChip, label: string, href: string) {
  const classNames = ["rudder-mention-chip", `rudder-mention-chip--${mention.kind}`];
  if (mention.kind === "issue" && mention.status) {
    classNames.push("rudder-mention-chip--with-status-icon");
  }
  if (mention.kind === "project") {
    classNames.push("rudder-project-mention-chip");
  }
  const attrs: Record<string, string> = {
    class: classNames.join(" "),
    "data-mention-kind": mention.kind,
    "data-mention-href": href,
  };
  if (mention.kind === "issue" && mention.status) {
    attrs["data-mention-status"] = mention.status;
  }
  if (mention.kind === "issue" && mention.commentId) {
    attrs["data-mention-comment"] = "true";
  }
  const navigationPath = rudderTokenNavigationPath(href);
  attrs.title = navigationPath ? `Open ${label}` : label;
  const style = serializeInlineStyle(mentionChipInlineStyle(mention));
  if (style) {
    attrs.style = style;
  }
  return attrs;
}

function applyMentionStyleProperties(element: HTMLElement, mention: ParsedMentionChip) {
  element.style.removeProperty("--rudder-mention-project-color");
  element.style.removeProperty("--rudder-mention-agent-avatar-background");
  element.style.removeProperty("--rudder-mention-agent-avatar-shell-background");
  element.style.removeProperty("--rudder-mention-icon-mask");
  const style = mentionChipInlineStyle(mention);
  if (!style) return;
  for (const [key, value] of Object.entries(style)) {
    if (typeof value !== "string") continue;
    if (key.startsWith("--")) {
      element.style.setProperty(key, value);
    } else {
      (element.style as CSSStyleDeclaration & Record<string, string>)[key] = value;
    }
  }
}

function applyMentionStatusProperties(element: HTMLElement, mention: ParsedMentionChip) {
  if (mention.kind === "issue" && mention.commentId) {
    element.dataset.mentionComment = "true";
  } else {
    delete element.dataset.mentionComment;
  }
  delete element.dataset.mentionStatus;
  element.classList.remove("rudder-mention-chip--with-status-icon");
  if (mention.kind === "issue" && mention.status) {
    element.dataset.mentionStatus = mention.status;
    element.classList.add("rudder-mention-chip--with-status-icon");
  }
}

function isMilkdownTokenWrapper(element: HTMLElement) {
  return element instanceof HTMLAnchorElement
    && Array.from(element.children).some((child) => (
      child.classList.contains("rudder-mention-chip")
      || child.classList.contains("rudder-skill-token")
    ));
}

export function refreshMilkdownMentionTokenStyles(root: HTMLElement | null, mentions: MentionOption[]) {
  if (!root) return;
  const optionByKey = mentionOptionMap(mentions);
  for (const element of root.querySelectorAll<HTMLElement>("[data-mention-href], a[href]")) {
    const href = element.dataset.mentionHref ?? element.getAttribute("href") ?? "";
    const parsed = parseMentionChipHref(href);
    if (!parsed) continue;
    if (isMilkdownTokenWrapper(element)) {
      clearMentionChipDecoration(element);
      continue;
    }
    const mention = resolveMentionChip(parsed, optionByKey, "milkdown");
    if (!element.dataset.mentionHref) {
      applyMentionChipDecoration(element, mention);
      element.dataset.mentionHref = href;
    } else if (mention.kind === "automation" && mention.title?.trim()) {
      element.textContent = mention.title.trim();
    } else if (mention.kind === "issue" && mention.ref?.trim()) {
      element.textContent = mention.ref.trim();
    }
    applyMentionStatusProperties(element, mention);
    applyMentionStyleProperties(element, mention);
  }
}

function milkdownSkillDecorationAttrs(href: string, label: string) {
  const attrs: Record<string, string> = {
    class: "rudder-skill-token",
    "data-skill-token": "true",
    "data-skill-href": href,
    title: label,
  };
  const style = serializeInlineStyle(skillTokenIconInlineStyle());
  if (style) {
    attrs.style = style;
  }
  return attrs;
}

function buildMilkdownTokenDecorations(doc: ProseMirrorDoc, mentions: MentionOption[]) {
  const optionByKey = mentionOptionMap(mentions);
  const decorations: Decoration[] = [];
  for (const link of milkdownWebsiteLinkRanges(doc)) {
    decorations.push(
      Decoration.widget(
        link.from,
        () => createMilkdownWebsiteIconElement(link.href),
        {
          ignoreSelection: true,
          key: `website:${link.from}:${link.to}:${link.href}`,
          side: 1,
          stopEvent: () => true,
        },
      ),
    );
  }
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const href = linkHrefFromTextNode(node);
    if (!href) return;

    const parsed = parseMentionChipHref(href);
    if (parsed) {
      const label = node.text.replace(/^@(?=\S)/, "");
      const mention = resolveMentionChip(parsed, optionByKey, "milkdown");
      decorations.push(Decoration.inline(pos, pos + node.nodeSize, milkdownMentionDecorationAttrs(mention, label, href)));
      return;
    }

    const skillReference = parseSkillReference(href, node.text);
    if (skillReference) {
      decorations.push(Decoration.inline(pos, pos + node.nodeSize, milkdownSkillDecorationAttrs(skillReference.href, skillReference.label)));
    }
  });
  return DecorationSet.create(doc as never, decorations);
}

function findRudderTokenRangeAt(doc: ProseMirrorDoc, targetPos: number): RudderTokenRange | null {
  if (targetPos < 0 || targetPos >= doc.content.size) return null;
  let match: RudderTokenRange | null = null;
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const href = linkHrefFromTextNode(node);
    if (!href) return;
    const from = pos;
    const to = pos + node.nodeSize;
    if (targetPos < from || targetPos >= to) return;
    if (!isRudderTokenHref(href, node.text)) return;
    match = { from, to, href, label: node.text };
    return false;
  });
  return match;
}

export function findSelectedRudderTokenRangeFromDom(
  view: {
    state: { doc: ProseMirrorDoc };
    posAtDOM?: (node: Node, offset: number) => number;
  },
  root: HTMLElement | null,
) {
  if (!root || !view.posAtDOM || typeof window === "undefined") return null;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const domRange = selection.getRangeAt(0);
  const selectedText = selection.toString().replace(/\u200B/g, "").trim();
  if (!selectedText) return null;

  const selectedTokens = Array.from(root.querySelectorAll<HTMLElement>(
    "a[data-mention-kind], a[data-skill-token='true']",
  )).filter((element) => {
    try {
      return domRange.intersectsNode(element)
        && (element.textContent ?? "").replace(/\u200B/g, "").trim() === selectedText;
    } catch {
      return false;
    }
  });
  if (selectedTokens.length !== 1) return null;

  const element = selectedTokens[0]!;
  const href = element.dataset.mentionHref
    ?? element.dataset.skillHref
    ?? element.getAttribute("href")
    ?? "";
  try {
    const start = view.posAtDOM(element, 0);
    const end = view.posAtDOM(element, element.childNodes.length);
    for (const candidate of [start, start - 1, end - 1, end]) {
      const range = findRudderTokenRangeAt(view.state.doc, candidate);
      if (range && (!href || range.href === href)) return range;
    }
  } catch {
    return null;
  }
  return null;
}

function findAdjacentRudderTokenRange(state: ProseMirrorState, direction: "backward" | "forward") {
  if (!state.selection.empty) return null;
  const { from } = state.selection;
  if (direction === "backward" && isWhitespaceText(textAt(state.doc, from - 1, from))) {
    return null;
  }
  const candidates = direction === "backward" ? [from - 1] : [from, from + 1];
  for (const candidate of candidates) {
    const range = findRudderTokenRangeAt(state.doc, candidate);
    if (range) return range;
  }
  return null;
}

function findContainingRudderTokenRange(state: ProseMirrorState) {
  if (!state.selection.empty) return null;
  const { from } = state.selection;
  const candidates = [from, from - 1];
  for (const candidate of candidates) {
    const range = findRudderTokenRangeAt(state.doc, candidate);
    if (range && from > range.from && from < range.to) return range;
  }
  return null;
}

function findRudderTokenRangeBeforeBoundarySpace(state: ProseMirrorState) {
  if (!state.selection.empty) return null;
  const { from } = state.selection;
  if (!isWhitespaceText(textAt(state.doc, from - 1, from))) return null;
  const range = findRudderTokenRangeAt(state.doc, from - 2);
  return range?.to === from - 1 ? range : null;
}

function isPrintableInputKey(event: React.KeyboardEvent) {
  return event.key.length === 1
    && !event.nativeEvent.isComposing
    && !event.metaKey
    && !event.ctrlKey
    && !event.altKey;
}

function textAt(doc: ProseMirrorDoc, from: number, to: number) {
  if (from < 0 || to <= from || from >= doc.content.size) return "";
  return doc.textBetween?.(from, Math.min(to, doc.content.size), "\n", "\n") ?? "";
}

function isWhitespaceText(value: string) {
  return value.length > 0 && /^\s$/u.test(value);
}

function shouldInsertTokenBoundarySpace(value: string) {
  const firstChar = Array.from(value)[0] ?? "";
  return Boolean(firstChar) && !/^[\p{P}\p{S}]$/u.test(firstChar);
}

type FragmentMarkdownOptions = {
  bareListKind?: "ordered" | "unordered";
  bareListStart?: number;
};

export function readCanonicalFragmentMarkdown(fragment: DocumentFragment, options: FragmentMarkdownOptions = {}) {
  const normalize = (value: string) => value
    .replace(/\u200B/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  function readInline(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (node instanceof HTMLBRElement) return "\n";
    if (node instanceof HTMLAnchorElement) {
      const label = node.textContent ?? "";
      const href = node.getAttribute("href") ?? "";
      if (href) {
        return canonicalMarkdownLink(label, href);
      }
    }
    if (node instanceof HTMLElement) {
      const tokenHref = node.dataset.skillHref ?? node.dataset.mentionHref ?? "";
      if (tokenHref && (node.dataset.skillToken === "true" || node.dataset.mentionKind)) {
        return canonicalMarkdownLink(node.textContent ?? "", tokenHref);
      }
    }
    if (node instanceof HTMLElement && node.tagName === "CODE" && !(node.parentElement instanceof HTMLPreElement)) {
      return `\`${escapeInlineCode(node.textContent ?? "")}\``;
    }
    if (node instanceof HTMLElement && (node.tagName === "STRONG" || node.tagName === "B")) {
      return `**${Array.from(node.childNodes).map(readInline).join("")}**`;
    }
    if (node instanceof HTMLElement && (node.tagName === "EM" || node.tagName === "I")) {
      return `*${Array.from(node.childNodes).map(readInline).join("")}*`;
    }
    if (node instanceof HTMLUListElement || node instanceof HTMLOListElement) {
      return `\n${readList(node, 0)}\n`;
    }
    if (node instanceof HTMLLIElement) {
      const marker = options.bareListKind === "ordered" ? `${bareListOrdinal}.` : "-";
      bareListOrdinal += 1;
      return `${readListItem(node, marker, 0)}\n`;
    }
    if (node instanceof HTMLParagraphElement || node instanceof HTMLDivElement) {
      return `${Array.from(node.childNodes).map(readInline).join("")}\n`;
    }
    return Array.from(node.childNodes).map(readInline).join("");
  }

  function readListItem(item: HTMLLIElement, marker: string, indentLevel: number) {
    const indent = "  ".repeat(indentLevel);
    const nestedLists: string[] = [];
    const bodyParts: string[] = [];

    for (const child of Array.from(item.childNodes)) {
      if (child instanceof HTMLUListElement || child instanceof HTMLOListElement) {
        nestedLists.push(readList(child, indentLevel + 1));
        continue;
      }
      bodyParts.push(readInline(child));
    }

    const body = normalize(bodyParts.join(""));
    const lines = body ? body.split("\n") : [""];
    const rendered = [`${indent}${marker} ${lines[0] ?? ""}`.trimEnd()];
    for (const line of lines.slice(1)) {
      rendered.push(`${indent}  ${line}`.trimEnd());
    }
    for (const nested of nestedLists) {
      if (nested.trim()) rendered.push(nested);
    }
    return rendered.join("\n");
  }

  function readList(list: HTMLUListElement | HTMLOListElement, indentLevel: number) {
    const ordered = list instanceof HTMLOListElement;
    const start = Number.parseInt(list.getAttribute("start") ?? "1", 10);
    let ordinal = Number.isFinite(start) ? start : 1;
    const items: string[] = [];

    for (const child of Array.from(list.children)) {
      if (!(child instanceof HTMLLIElement)) continue;
      const marker = ordered ? `${ordinal}.` : "-";
      items.push(readListItem(child, marker, indentLevel));
      ordinal += 1;
    }

    return items.join("\n");
  }

  let bareListOrdinal = options.bareListStart ?? 1;
  return normalize(Array.from(fragment.childNodes).map(readInline).join(""));
}

function fragmentContainsList(fragment: DocumentFragment) {
  return Boolean(fragment.querySelector("ul, ol, li"));
}

export function fragmentContainsRudderToken(fragment: DocumentFragment) {
  return Boolean(fragment.querySelector(
    "[data-skill-token='true'][data-skill-href], [data-mention-kind][data-mention-href]",
  ));
}

function listMarkdownOptionsForSelection(selection: Selection): FragmentMarkdownOptions {
  if (selection.rangeCount === 0) return {};
  const range = selection.getRangeAt(0);
  const ancestor = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement;
  const list = ancestor?.closest("ol, ul");
  if (!(list instanceof HTMLOListElement)) {
    return list instanceof HTMLUListElement ? { bareListKind: "unordered" } : {};
  }

  const selectedListItems = Array.from(list.children)
    .filter((child): child is HTMLLIElement => child instanceof HTMLLIElement && range.intersectsNode(child));
  const firstSelectedIndex = selectedListItems.length > 0
    ? Array.from(list.children).indexOf(selectedListItems[0]!)
    : 0;
  const start = Number.parseInt(list.getAttribute("start") ?? "1", 10);
  return {
    bareListKind: "ordered",
    bareListStart: (Number.isFinite(start) ? start : 1) + Math.max(0, firstSelectedIndex),
  };
}

export function shouldCopySelectionAsMarkdown(visibleSelectionText: string) {
  const normalized = visibleSelectionText
    .replace(/\r\n?/g, "\n")
    .replace(/\u200B/g, "")
    .replace(/\u00A0/g, " ")
    .trim();
  if (!normalized) return false;
  return normalized.split("\n").some((line, index) => index > 0 && line.trim().length > 0);
}

export function applyMention(
  markdown: string,
  state: MentionState,
  option: MentionOption,
  editable: HTMLElement | null,
  agentMentionIntent?: "reference" | "wake",
): string {
  const replacement = mentionMarkdown(option, agentMentionIntent);
  if (!replacement) return markdown;
  const index = findActiveMentionIndex(markdown, state, editable);
  if (index === -1) {
    const text = state.textNode.textContent ?? "";
    if (!text) return markdown;
    return text.slice(0, state.atPos) + replacement + text.slice(state.endPos);
  }
  return replaceMentionAt(markdown, index, state, replacement);
}

export function insertMentionIntoProseMirrorView(
  view: ProseMirrorView,
  state: MentionState,
  option: MentionOption,
  agentMentionIntent?: "reference" | "wake",
) {
  const token = mentionTokenDetails(option, agentMentionIntent);
  if (!token) return false;
  const triggerText = `${state.trigger}${state.query}`;
  const { from, to } = view.state.selection;
  const start = Math.max(0, from - triggerText.length);
  const replaceTo = isWhitespaceText(textAt(view.state.doc, to, to + 1)) ? to + 1 : to;
  const linkMark = view.state.schema.marks.link?.create({ href: token.href });
  const mentionNode = view.state.schema.text(token.label, linkMark ? [linkMark] : undefined);
  const spaceNode = view.state.schema.text(" ");
  const tr = view.state.tr
    .replaceWith(start, replaceTo, [mentionNode, spaceNode])
    .setStoredMarks([]);
  const selectionPos = start + token.label.length + 1;
  if (tr.doc) {
    tr.setSelection(TextSelection.create(tr.doc as Parameters<typeof TextSelection.create>[0], selectionPos));
  }
  view.dispatch(tr);
  return true;
}

export function insertTextAfterRudderTokenBoundary(view: ProseMirrorView, text: string) {
  if (!text || !view.state.selection.empty) return false;
  const containingRange = findContainingRudderTokenRange(view.state);
  const adjacentRange = findAdjacentRudderTokenRange(view.state, "backward");
  const boundarySpaceRange = findRudderTokenRangeBeforeBoundarySpace(view.state);
  const range = containingRange ?? adjacentRange ?? boundarySpaceRange;
  if (!range) return false;

  const followingText = textAt(view.state.doc, range.to, range.to + 1);
  const insertPos = isWhitespaceText(followingText) ? range.to + 1 : range.to;
  const textToInsert = isWhitespaceText(followingText) || text === " " || !shouldInsertTokenBoundarySpace(text)
    ? text
    : ` ${text}`;
  const tr = view.state.tr
    .insert(insertPos, view.state.schema.text(textToInsert))
    .setStoredMarks([]);
  if (tr.doc) {
    tr.setSelection(TextSelection.create(
      tr.doc as Parameters<typeof TextSelection.create>[0],
      insertPos + textToInsert.length,
    ));
  }
  view.dispatch(tr);
  return true;
}

export function moveSelectionAfterRudderTokenBoundary(view: ProseMirrorView) {
  if (!view.state.selection.empty) return false;
  const containingRange = findContainingRudderTokenRange(view.state);
  const adjacentRange = findAdjacentRudderTokenRange(view.state, "backward");
  const boundarySpaceRange = findRudderTokenRangeBeforeBoundarySpace(view.state);
  const range = containingRange ?? adjacentRange ?? boundarySpaceRange;
  if (!range) return false;

  const followingText = textAt(view.state.doc, range.to, range.to + 1);
  const tr = isWhitespaceText(followingText)
    ? view.state.tr
    : view.state.tr.insert(range.to, view.state.schema.text(" "));
  const selectionPos = isWhitespaceText(followingText) ? range.to + 1 : range.to + 1;
  if (tr.doc) {
    tr.setSelection(TextSelection.create(
      tr.doc as Parameters<typeof TextSelection.create>[0],
      selectionPos,
    ));
  }
  tr.setStoredMarks([]);
  view.dispatch(tr);
  return true;
}

export function stabilizeRudderTokenBoundary(view: ProseMirrorView) {
  const moved = moveSelectionAfterRudderTokenBoundary(view);
  view.focus?.();
  return moved;
}

function placeSelectionAfterRudderTokenAnchor(view: ProseMirrorView, anchor: HTMLAnchorElement) {
  if (!view.posAtDOM) return false;
  const lastChild = anchor.lastChild;
  const targetNode = lastChild ?? anchor;
  const targetOffset = targetNode.nodeType === Node.TEXT_NODE
    ? (targetNode.textContent ?? "").length
    : anchor.childNodes.length;
  let targetPos: number;
  try {
    targetPos = view.posAtDOM(targetNode, targetOffset);
  } catch {
    return false;
  }
  const range =
    findRudderTokenRangeAt(view.state.doc, Math.max(0, targetPos - 1))
    ?? findRudderTokenRangeAt(view.state.doc, targetPos);
  if (!range) return false;
  const tr = view.state.tr
    .setSelection(TextSelection.create(
      view.state.doc as unknown as Parameters<typeof TextSelection.create>[0],
      range.to,
    ))
    .setStoredMarks([]);
  view.dispatch(tr);
  moveSelectionAfterRudderTokenBoundary(view);
  view.focus?.();
  return true;
}

export function focusProseMirrorViewAtEnd(view: ProseMirrorView) {
  const endPos = Math.max(1, view.state.doc.content.size);
  const tr = view.state.tr
    .setSelection(TextSelection.create(
      view.state.doc as unknown as Parameters<typeof TextSelection.create>[0],
      endPos,
    ))
    .setStoredMarks([]);
  view.dispatch(tr);
  view.focus?.();
}

export function insertMissingRudderTokenBoundarySpaces(view: ProseMirrorView) {
  if (!view.state.selection.empty) return false;
  const selectionFrom = view.state.selection.from;
  let insertionPos: number | null = null;
  view.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const href = linkHrefFromTextNode(node);
    if (!href || !isRudderTokenHref(href, node.text)) return;
    const range = { from: pos, to: pos + node.nodeSize, href, label: node.text };
    if (range.to > selectionFrom) return;
    const followingText = textAt(view.state.doc, range.to, range.to + 1);
    const textToSelection = textAt(view.state.doc, range.to, selectionFrom);
    if (
      followingText
      && !isWhitespaceText(followingText)
      && shouldInsertTokenBoundarySpace(followingText)
      && textToSelection
      && !/\s/u.test(textToSelection)
    ) {
      insertionPos = range.to;
    }
  });
  if (insertionPos === null) return false;

  const { from } = view.state.selection;
  const tr = view.state.tr
    .insert(insertionPos, view.state.schema.text(" "))
    .setStoredMarks([]);
  if (tr.doc) {
    const selectionPos = from >= insertionPos ? from + 1 : from;
    tr.setSelection(TextSelection.create(
      tr.doc as Parameters<typeof TextSelection.create>[0],
      selectionPos,
    ));
  }
  view.dispatch(tr);
  return true;
}

function hasFilePayload(evt: DragEvent<HTMLDivElement> | ClipboardEvent<HTMLDivElement>) {
  if ("dataTransfer" in evt) return Array.from(evt.dataTransfer?.types ?? []).includes("Files");
  return Array.from(evt.clipboardData?.types ?? []).includes("Files");
}

export function imageFilesFromFileList(files: FileList | File[] | null | undefined) {
  return Array.from(files ?? []).filter((file) => file.type.startsWith("image/"));
}

function BrowserPortal({ children }: { children: ReactNode }) {
  return typeof document === "undefined" ? <>{children}</> : createPortal(children, document.body);
}

export function isMilkdownEditableUnexpectedlyBlank(
  editable: HTMLElement | null,
  expectedMarkdown: string,
): boolean {
  if (!editable) return false;
  if (!expectedMarkdown.trim()) return false;

  const visibleText = (editable.textContent ?? "").replace(/\u200b/g, "").trim();
  if (visibleText) return false;

  const meaningfulElement = editable.querySelector(
    [
      "img",
      "svg",
      "video",
      "audio",
      "iframe",
      "table",
      "pre",
      "code",
      "blockquote",
      "ul",
      "ol",
      "li",
      "hr",
      "a[href]",
      "[data-mention-href]",
      "[data-skill-token='true']",
    ].join(","),
  );
  return !meaningfulElement;
}

const MilkdownEditorInner = forwardRef<MarkdownEditorRef, MarkdownEditorProps>(function MilkdownEditorInner({
  value,
  onChange,
  readOnly = false,
  placeholder,
  className,
  contentClassName,
  onBlur,
  imageUploadHandler,
  bordered = true,
  mentions,
  onMentionQueryChange,
  mentionMenuAnchorRef,
  mentionMenuPlacement = "caret",
  mentionMenuSize = "default",
  onSubmit,
  submitShortcut = "mod-enter",
  agentMentionIntent = "reference",
  onInlineTokenClick,
  activateInlineTokensOnPlainClick,
}: MarkdownEditorProps, forwardedRef) {
  const { locale } = useI18n();
  const navigate = useNavigate();
  const editorValue = useMemo(() => normalizeRelaxedMarkdownSyntax(value), [value]);
  const issueMentions = useMemo(() => {
    const optionByKey = mentionOptionMap(mentions ?? []);
    return issueMentionsFromMarkdown(editorValue).map((mention) => {
      const current = optionByKey.get(`issue:${mention.issueId}`);
      return {
        ...mention,
        ref: current?.issueIdentifier ?? mention.ref ?? null,
        status: current?.issueStatus ?? mention.status ?? null,
      };
    });
  }, [editorValue, mentions]);
  const resolvedIssueMentions = useResolvedIssueMentions(issueMentions);
  const decorationMentions = useMemo(() => {
    const resolvedById = new Map(resolvedIssueMentions.map((mention) => [mention.issueId, mention]));
    const existingIssueIds = new Set<string>();
    const next = (mentions ?? []).map((option) => {
      if (option.kind !== "issue" || !option.issueId) return option;
      existingIssueIds.add(option.issueId);
      const resolved = resolvedById.get(option.issueId);
      if (!resolved) return option;
      return {
        ...option,
        issueIdentifier: resolved.ref ?? option.issueIdentifier,
        issueStatus: resolved.status ?? option.issueStatus,
      };
    });
    for (const mention of resolvedIssueMentions) {
      if (existingIssueIds.has(mention.issueId)) continue;
      next.push({
        id: `issue:${mention.issueId}`,
        name: mention.ref ?? mention.issueId,
        kind: "issue",
        issueId: mention.issueId,
        issueIdentifier: mention.ref,
        issueStatus: mention.status,
      });
    }
    return next;
  }, [mentions, resolvedIssueMentions]);
  const containerRef = useRef<HTMLDivElement>(null);
  const latestValueRef = useRef(editorValue);
  const userEditPendingRef = useRef(false);
  const userEditPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const imageUploadHandlerRef = useRef(imageUploadHandler);
  const mentionsRef = useRef<MentionOption[]>(decorationMentions);
  const mentionSelection = useMentionState();
  const { mentionState, mentionStateRef, setMentionState } = mentionSelection;
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const images = useEditorImages();
  const mentionMenuRef = useScrollbarActivityRef();
  const translatedPlaceholder = useMemo(
    () => (placeholder ? translateLegacyString(locale, placeholder) : undefined),
    [locale, placeholder],
  );

  useEffect(() => {
    onChangeRef.current = onChange;
    onBlurRef.current = onBlur;
    imageUploadHandlerRef.current = readOnly ? undefined : imageUploadHandler;
  }, [imageUploadHandler, onBlur, onChange, readOnly]);

  const clearUserEditPending = useCallback(() => {
    if (userEditPendingTimerRef.current) {
      clearTimeout(userEditPendingTimerRef.current);
      userEditPendingTimerRef.current = null;
    }
  }, []);

  const markUserEditPending = useCallback(() => {
    clearUserEditPending();
    userEditPendingRef.current = true;
    userEditPendingTimerRef.current = setTimeout(() => {
      userEditPendingRef.current = false;
      userEditPendingTimerRef.current = null;
    }, 1_000);
  }, [clearUserEditPending]);

  useEffect(() => () => {
    if (userEditPendingTimerRef.current) {
      clearTimeout(userEditPendingTimerRef.current);
    }
  }, []);

  const finishUserEdit = useCallback(() => {
    userEditPendingRef.current = false;
    if (userEditPendingTimerRef.current) {
      clearTimeout(userEditPendingTimerRef.current);
      userEditPendingTimerRef.current = null;
    }
  }, []);

  const publishUserMarkdown = useCallback((markdown: string) => {
    if (markdown === latestValueRef.current) return false;
    latestValueRef.current = markdown;
    finishUserEdit();
    onChangeRef.current(markdown);
    return true;
  }, [finishUserEdit]);

  const tokenDecorationsPlugin = useMemo(
    () => $prose(() => new ProsePlugin({
      props: {
        decorations: (state) => buildMilkdownTokenDecorations(state.doc as unknown as ProseMirrorDoc, mentionsRef.current),
        handleDOMEvents: {
          beforeinput: (view, event) => {
            markUserEditPending();
            const inputEvent = event as InputEvent;
            if (inputEvent.inputType === "insertCompositionText") {
              moveSelectionAfterRudderTokenBoundary(view as unknown as ProseMirrorView);
              return false;
            }
            if (inputEvent.inputType !== "insertText" || !inputEvent.data) return false;
            const repaired = insertTextAfterRudderTokenBoundary(view as unknown as ProseMirrorView, inputEvent.data);
            if (!repaired) return false;
            event.preventDefault();
            queueMicrotask(() => view.dom.dispatchEvent(new Event("input", { bubbles: true })));
            return true;
          },
          input: (view) => {
            markUserEditPending();
            insertMissingRudderTokenBoundarySpaces(view as unknown as ProseMirrorView);
            return false;
          },
        },
      },
    })),
    [markUserEditPending],
  );

  const { get } = useEditor((root) =>
    Editor
      .make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, editorValue);
        const listenerManager = ctx.get(listenerCtx);
        listenerManager.markdownUpdated((listenerCtx, markdown) => {
          if (!getMilkdownProseMirrorView(listenerCtx)) return;
          const shouldPublish = userEditPendingRef.current;
          const changed = markdown !== latestValueRef.current;
          latestValueRef.current = markdown;
          if (!shouldPublish || !changed) return;
          finishUserEdit();
          onChangeRef.current(markdown);
        });
        listenerManager.blur((listenerCtx) => {
          if (userEditPendingRef.current && getMilkdownProseMirrorView(listenerCtx)) {
            publishUserMarkdown(getMarkdown()(listenerCtx));
          }
          onBlurRef.current?.();
        });
      })
      .use(listener)
      .use(history)
      .use(commonmark)
      .use(gfm)
      .use(tokenDecorationsPlugin),
  [tokenDecorationsPlugin]);

  const [loading, getInstance] = useInstance();

  useEffect(() => {
    const editor = loading ? get() : getInstance();
    editor?.action((ctx) => {
      getMilkdownProseMirrorView(ctx)?.setProps?.({ editable: () => !readOnly });
    });
    if (readOnly) {
      mentionStateRef.current = null;
      setMentionState(null);
      setIsDragOver(false);
    }
  }, [get, getInstance, loading, readOnly]);

  useEffect(() => {
    const activeElement = typeof document !== "undefined" ? document.activeElement : null;
    const editable = containerRef.current?.querySelector('[contenteditable="true"]');
    const isFocusedMentionQuery = Boolean(
      mentionStateRef.current
      && editable instanceof HTMLElement
      && activeElement === editable,
    );
    mentionsRef.current = decorationMentions;
    // Async mention results only affect the open React menu. Dispatching an
    // editor decoration transaction while the user is still typing can restore
    // a stale ProseMirror selection and move the browser caret.
    if (!isFocusedMentionQuery) {
      const editor = loading ? get() : getInstance();
      editor?.action((ctx) => {
        const view = getMilkdownProseMirrorView(ctx);
        if (!view) return;
        const transaction = view.state.tr.setMeta?.("rudderMentionOptionsUpdated", true) ?? view.state.tr;
        view.dispatch(transaction);
      });
    }
    requestAnimationFrame(() => refreshMilkdownMentionTokenStyles(containerRef.current, mentionsRef.current));
  }, [decorationMentions, get, getInstance, loading]);

  useEffect(() => {
    requestAnimationFrame(() => refreshMilkdownMentionTokenStyles(containerRef.current, mentionsRef.current));
  }, [value]);

  const focus = useCallback(() => {
    const editor = loading ? get() : getInstance();
    editor?.action((ctx) => {
      const view = getMilkdownProseMirrorView(ctx);
      if (!view) return;
      focusProseMirrorViewAtEnd(view);
    });
  }, [get, getInstance, loading]);

  const getCurrentMarkdown = useCallback(() => {
    let markdown = latestValueRef.current;
    const editor = loading ? get() : getInstance();
    editor?.action((ctx) => {
      if (!getMilkdownProseMirrorView(ctx)) return;
      markdown = getMarkdown()(ctx);
    });
    return markdown;
  }, [get, getInstance, loading]);

  const runHistoryCommand = useCallback((direction: "undo" | "redo") => {
    let handled = false;
    markUserEditPending();
    const editor = loading ? get() : getInstance();
    editor?.action((ctx) => {
      const view = getMilkdownProseMirrorView(ctx);
      if (!view) return;
      handled = ctx.get(commandsCtx).call(direction === "undo" ? undoCommand.key : redoCommand.key);
      if (handled) view.focus?.();
    });
    if (!handled) finishUserEdit();
    return handled;
  }, [finishUserEdit, get, getInstance, loading, markUserEditPending]);

  const getHistoryAvailability = useCallback((direction: "undo" | "redo") => {
    let available = false;
    const editor = loading ? get() : getInstance();
    editor?.action((ctx) => {
      const view = getMilkdownProseMirrorView(ctx);
      if (!view) return;
      const historyState = view.state as unknown as Parameters<typeof undoDepth>[0];
      available = (direction === "undo" ? undoDepth(historyState) : redoDepth(historyState)) > 0;
    });
    return available;
  }, [get, getInstance, loading]);

  const insertTextAtSelection = useCallback((text: string) => {
    if (!text) return false;
    let inserted = false;
    markUserEditPending();
    const editor = loading ? get() : getInstance();
    editor?.action((ctx) => {
      const view = getMilkdownProseMirrorView(ctx);
      if (!view) return;
      const { from, to } = view.state.selection;
      view.dispatch(view.state.tr.insertText(text, from, to));
      view.focus?.();
      inserted = true;
    });
    if (!inserted) finishUserEdit();
    return inserted;
  }, [finishUserEdit, get, getInstance, loading, markUserEditPending]);

  const repairUnexpectedBlankDom = useCallback(() => {
    const editable = containerRef.current?.querySelector('[contenteditable="true"]');
    if (!(editable instanceof HTMLElement)) return;
    if (!isMilkdownEditableUnexpectedlyBlank(editable, latestValueRef.current)) return;

    const editor = loading ? get() : getInstance();
    editor?.action(runWhenMilkdownViewReady(replaceAll(latestValueRef.current, true)));
    requestAnimationFrame(() => refreshMilkdownMentionTokenStyles(containerRef.current, mentionsRef.current));
  }, [get, getInstance, loading]);

  useImperativeHandle(forwardedRef, () => ({
    focus,
    insertTextAtSelection,
    getMarkdown: getCurrentMarkdown,
    undo: () => runHistoryCommand("undo"),
    redo: () => runHistoryCommand("redo"),
    canUndo: () => getHistoryAvailability("undo"),
    canRedo: () => getHistoryAvailability("redo"),
  }), [focus, getCurrentMarkdown, getHistoryAvailability, insertTextAtSelection, runHistoryCommand]);

  useEffect(() => {
    if (editorValue === latestValueRef.current) return;
    latestValueRef.current = editorValue;
    const editor = loading ? get() : getInstance();
    editor?.action(runWhenMilkdownViewReady(replaceAll(editorValue, true)));
  }, [editorValue, get, getInstance, loading]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    let frameId: number | null = null;
    const scheduleRepair = () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        repairUnexpectedBlankDom();
      });
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") scheduleRepair();
    };

    window.addEventListener("focus", scheduleRepair);
    window.addEventListener("pageshow", scheduleRepair);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      window.removeEventListener("focus", scheduleRepair);
      window.removeEventListener("pageshow", scheduleRepair);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [repairUnexpectedBlankDom]);

  const filteredMentions = useMemo(() => {
    if (!mentionState || !mentions) return [];
    return filterMentionOptions(mentions, mentionState.trigger, mentionState.query);
  }, [mentionState, mentions]);

  const { checkMention, mentionMenuPosition, mentionIndex, mentionIndexRef, setActiveMentionIndex } =
    useMentionControls("milkdown", containerRef, mentionSelection, filteredMentions.length, {
      mentions,
      mentionMenuAnchorRef,
      mentionMenuPlacement,
      mentionMenuSize,
      onMentionQueryChange,
    });

  const selectMention = useCallback((option: MentionOption) => {
    const state = mentionStateRef.current;
    if (!state) return;
    const editor = loading ? get() : getInstance();
    const editable = containerRef.current?.querySelector('[contenteditable="true"]');
    const next = applyMention(
      latestValueRef.current,
      state,
      option,
      editable instanceof HTMLElement ? editable : null,
      agentMentionIntent,
    );
    let insertedInEditor = false;
    editor?.action((ctx) => {
      const view = getMilkdownProseMirrorView(ctx);
      if (!view) return;
      insertedInEditor = insertMentionIntoProseMirrorView(
        view,
        state,
        option,
        agentMentionIntent,
      );
    });
    if (insertedInEditor && next !== latestValueRef.current) {
      publishUserMarkdown(next);
    }
    if (!insertedInEditor) {
      if (next !== latestValueRef.current) {
        publishUserMarkdown(next);
        editor?.action(runWhenMilkdownViewReady(replaceAll(next, true)));
      }
    }
    requestAnimationFrame(() => {
      const currentEditor = loading ? get() : getInstance();
      currentEditor?.action((ctx) => {
        const view = getMilkdownProseMirrorView(ctx);
        if (!view) return;
        if (insertedInEditor) {
          stabilizeRudderTokenBoundary(view);
          return;
        }
        focusProseMirrorViewAtEnd(view);
      });
    });
    mentionStateRef.current = null;
    setMentionState(null);
  }, [get, getInstance, loading, publishUserMarkdown]);

  const removeAdjacentRudderToken = useCallback((direction: "backward" | "forward") => {
    const editor = loading ? get() : getInstance();
    let removed = false;
    editor?.action((ctx) => {
      const view = getMilkdownProseMirrorView(ctx);
      if (!view) return;
      const range = findSelectedRudderTokenRangeFromDom(view, containerRef.current)
        ?? findAdjacentRudderTokenRange(view.state, direction);
      if (!range) return;
      let deleteTo = range.to;
      const followingText = view.state.doc.content.size > range.to
        ? view.state.doc.textBetween?.(range.to, Math.min(range.to + 1, view.state.doc.content.size), "\n", "\n")
        : "";
      if (followingText === " ") {
        deleteTo += 1;
      }
      view.dispatch(view.state.tr.delete(range.from, deleteTo));
      removed = true;
    });
    return removed;
  }, [get, getInstance, loading]);

  const uploadImage = useCallback(async (file: File) => {
    if (readOnly) return;
    const handler = imageUploadHandlerRef.current;
    if (!handler) return;
    try {
      const src = await handler(file);
      setUploadError(null);
      const markdown = `![${file.name}](${src})\n\n`;
      const editor = loading ? get() : getInstance();
      markUserEditPending();
      editor?.action(runWhenMilkdownViewReady(insert(markdown, false)));
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "Image upload failed");
    }
  }, [get, getInstance, loading, markUserEditPending, readOnly]);
  const uploadImages = useCallback(async (files: File[]) => {
    for (const file of files) {
      await uploadImage(file);
    }
  }, [uploadImage]);

  const canDropImage = Boolean(imageUploadHandler) && !readOnly;

  return (
    <div
      ref={containerRef}
      data-inline-token-click-mode={activateInlineTokensOnPlainClick ? "plain" : "modified"}
      data-read-only={readOnly ? "true" : undefined}
      className={cn(
        "relative rudder-milkdown-scope",
        bordered ? "rounded-md border border-border bg-transparent" : "bg-transparent",
        isDragOver && "bg-accent/20 ring-1 ring-primary/60",
        className,
      )}
      onKeyDownCapture={(event) => {
        if (readOnly) return;
        const shouldSubmitOnModEnter =
          submitShortcut === "mod-enter" && event.key === "Enter" && (event.metaKey || event.ctrlKey);
        const shouldSubmitOnEnter =
          submitShortcut === "enter"
          && event.key === "Enter"
          && !event.shiftKey
          && !event.ctrlKey
          && !event.metaKey
          && !event.altKey;

        if (onSubmit && (shouldSubmitOnModEnter || shouldSubmitOnEnter)) {
          event.preventDefault();
          event.stopPropagation();
          onSubmit();
          return;
        }

        if (
          isPrintableInputKey(event)
          || event.key === "Backspace"
          || event.key === "Delete"
          || event.key === "Enter"
          || ((event.metaKey || event.ctrlKey) && (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "y"))
        ) {
          markUserEditPending();
        }

        if (event.key === "Backspace" || event.key === "Delete") {
          const direction = event.key === "Backspace" ? "backward" : "forward";
          if (removeAdjacentRudderToken(direction)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        }

        if (isPrintableInputKey(event)) {
          const editor = loading ? get() : getInstance();
          let repairedTokenBoundary = false;
          editor?.action((ctx) => {
            const view = getMilkdownProseMirrorView(ctx);
            if (!view) return;
            repairedTokenBoundary = insertTextAfterRudderTokenBoundary(view, event.key);
          });
          if (repairedTokenBoundary) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        }

        if (mentionState && filteredMentions.length > 0) {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActiveMentionIndex((index) => Math.min(index + 1, filteredMentions.length - 1));
            return;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            setActiveMentionIndex((index) => Math.max(index - 1, 0));
            return;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            selectMention(filteredMentions[Math.min(mentionIndexRef.current, filteredMentions.length - 1)]!);
            return;
          }
        }

        if (mentionState && event.key === "Escape") {
          event.preventDefault();
          mentionStateRef.current = null;
          setMentionState(null);
        }
      }}
      onInputCapture={() => {
        markUserEditPending();
        const editor = loading ? get() : getInstance();
        editor?.action((ctx) => {
          const view = getMilkdownProseMirrorView(ctx);
          if (!view) return;
          insertMissingRudderTokenBoundarySpaces(view);
          const markdown = getMarkdown()(ctx);
          publishUserMarkdown(markdown);
        });
      }}
      onCutCapture={markUserEditPending}
      onCopyCapture={(event) => {
        const selection = window.getSelection();
        const editable = containerRef.current?.querySelector('[contenteditable="true"]');
        if (
          !selection
          || selection.rangeCount === 0
          || selection.isCollapsed
          || !(editable instanceof HTMLElement)
          || !editable.contains(selection.anchorNode)
          || !editable.contains(selection.focusNode)
        ) {
          return;
        }
        const selectedFragment = selection.getRangeAt(0).cloneContents();
        const fragmentMarkdownOptions = listMarkdownOptionsForSelection(selection);
        let canonicalMarkdown = "";
        const selectedRawText = selection.toString();
        if (!shouldCopySelectionAsMarkdown(selectedRawText) && !fragmentContainsRudderToken(selectedFragment)) {
          return;
        }
        const selectedVisibleText = normalizeVisibleCopyText(selectedRawText);
        const fullVisibleText = normalizeVisibleCopyText(editable.innerText ?? editable.textContent ?? "");
        if (selectedVisibleText && selectedVisibleText === fullVisibleText) {
          canonicalMarkdown = latestValueRef.current;
        }
        if (!canonicalMarkdown && fragmentContainsList(selectedFragment)) {
          canonicalMarkdown = readCanonicalFragmentMarkdown(selectedFragment, fragmentMarkdownOptions);
        }
        const editor = loading ? get() : getInstance();
        if (!canonicalMarkdown) {
          editor?.action((ctx) => {
            const view = getMilkdownProseMirrorView(ctx);
            if (!view) return;
            if (view.state.selection.empty) return;
            canonicalMarkdown = getMarkdown({
              from: view.state.selection.from,
              to: view.state.selection.to,
            })(ctx);
          });
        }
        if (!canonicalMarkdown) {
          canonicalMarkdown = selectedVisibleText && selectedVisibleText === fullVisibleText
            ? latestValueRef.current
            : "";
        }
        if (!canonicalMarkdown) {
          canonicalMarkdown = readCanonicalFragmentMarkdown(selectedFragment, fragmentMarkdownOptions);
        }
        if (!canonicalMarkdown.trim()) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", canonicalMarkdown);
      }}
      onClickCapture={(event) => {
        const anchor = event.target instanceof HTMLElement ? event.target.closest("a") : null;
        if (!(anchor instanceof HTMLAnchorElement)) return;
        const label = anchor.textContent ?? "";
        const href = anchor.getAttribute("href") ?? "";
        if (!href || !isRudderTokenHref(href, label)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!shouldActivateMilkdownInlineTokenClick(event, activateInlineTokensOnPlainClick)) {
          const editor = loading ? get() : getInstance();
          editor?.action((ctx) => {
            const view = getMilkdownProseMirrorView(ctx);
            if (!view) return;
            placeSelectionAfterRudderTokenAnchor(view, anchor);
          });
          return;
        }
        if (onInlineTokenClick) {
          const skillReference = parseSkillReference(href, label);
          onInlineTokenClick(
            skillReference
              ? {
                  element: anchor,
                  href: skillReference.href,
                  kind: "skill",
                  label: skillReference.label,
                }
              : {
                  element: anchor,
                  href,
                  kind: "mention",
                  label: stripMentionChipLabelPrefix(label),
                },
            event,
          );
          return;
        }
        const navigationPath = rudderTokenNavigationPath(href);
        if (!navigationPath) return;
        navigate(navigationPath);
      }}
      onDoubleClickCapture={images.onDoubleClickCapture}
      onContextMenuCapture={images.onContextMenuCapture}
      onKeyUpCapture={checkMention}
      onMouseUpCapture={checkMention}
      onPasteCapture={(event) => {
        if (readOnly) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        markUserEditPending();
        if (canDropImage && hasFilePayload(event)) {
          const files = imageFilesFromFileList(event.clipboardData.files);
          if (files.length === 0) return;
          event.preventDefault();
          void uploadImages(files);
          return;
        }

        const markdown = normalizeRelaxedMarkdownSyntax(event.clipboardData.getData("text/plain"));
        if (!markdown || !shouldParsePastedMarkdown(markdown)) return;
        event.preventDefault();
        const editor = loading ? get() : getInstance();
        editor?.action(runWhenMilkdownViewReady(insert(markdown, false)));
        requestAnimationFrame(checkMention);
      }}
      onDragEnter={(event) => {
        if (!canDropImage || !hasFilePayload(event)) return;
        setIsDragOver(true);
      }}
      onDragOver={(event) => {
        if (!canDropImage || !hasFilePayload(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={() => {
        setIsDragOver(false);
      }}
      onDropCapture={() => {
        markUserEditPending();
      }}
      onDrop={(event) => {
        setIsDragOver(false);
        if (!canDropImage || !hasFilePayload(event)) return;
        const files = imageFilesFromFileList(event.dataTransfer.files);
        if (files.length === 0) return;
        event.preventDefault();
        void uploadImages(files);
      }}
    >
      <div
        className={cn(
          "rudder-milkdown-content focus:outline-none [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5",
          !bordered && "rudder-milkdown-content--borderless",
          contentClassName,
        )}
        data-placeholder={translatedPlaceholder}
      >
        <Milkdown />
      </div>
      {uploadError ? (
        <div className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {uploadError}
        </div>
      ) : null}
      {mentionState && filteredMentions.length > 0 && mentionMenuPosition ? (
        <BrowserPortal>
          <div
            ref={mentionMenuRef}
            role={mentionMenuPlacement === "container" ? "menu" : "listbox"}
            data-testid="markdown-mention-menu"
            className={cn(
              "scrollbar-auto-hide fixed z-[70] overflow-y-auto rounded-lg border border-border p-1.5 shadow-lg",
              mentionMenuPlacement === "container"
                ? "chat-composer-context-menu motion-chat-composer-menu-pop surface-overlay text-foreground"
                : "bg-popover text-popover-foreground",
            )}
            style={mentionMenuPosition}
          >
            <MarkdownMentionOptions
              engine="milkdown"
              activeIndex={mentionIndex}
              onActiveIndexChange={setActiveMentionIndex}
              onSelect={selectMention}
              options={filteredMentions}
              placement={mentionMenuPlacement}
            />
          </div>
        </BrowserPortal>
      ) : null}
      {images.menu}
    </div>
  );
});

export const MilkdownMarkdownEditor = forwardRef<MarkdownEditorRef, MarkdownEditorProps>(function MilkdownMarkdownEditor(
  props,
  ref,
) {
  return (
    <MilkdownProvider>
      <MilkdownEditorInner {...props} ref={ref} />
    </MilkdownProvider>
  );
});
