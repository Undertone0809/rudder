import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ParsedMentionChip } from "../lib/mention-chips";
import {
  getMentionMenuPositionForViewport,
  getMentionPanelPositionForViewport,
} from "../lib/mention-menu-position";
import type { MarkdownEditorProps, MentionOption } from "./MarkdownEditor";

type RichEditor = "legacy" | "milkdown";

export type MentionState = {
  trigger: "@" | "$";
  query: string;
  top: number;
  left: number;
  viewportTop: number;
  viewportBottom: number;
  viewportLeft: number;
  textNode: Text;
  atPos: number;
  endPos: number;
};

export function mentionOptionMap(mentions: MentionOption[]) {
  const map = new Map<string, MentionOption>();
  for (const mention of mentions) {
    if (mention.kind === "agent") {
      const agentId = mention.agentId ?? mention.id.replace(/^agent:/, "");
      map.set(`agent:${agentId}`, mention);
    }
    if (mention.kind === "project" && mention.projectId) {
      map.set(`project:${mention.projectId}`, mention);
    }
    if (mention.kind === "issue" && mention.issueId) {
      map.set(`issue:${mention.issueId}`, mention);
    }
    if (mention.kind === "automation" && mention.automationId) {
      map.set(`automation:${mention.automationId}`, mention);
    }
  }
  return map;
}

export function resolveMentionChip(
  parsed: ParsedMentionChip,
  options: ReadonlyMap<string, MentionOption>,
  engine: RichEditor,
): ParsedMentionChip {
  switch (parsed.kind) {
    case "agent":
      return { ...parsed, icon: options.get(`agent:${parsed.agentId}`)?.agentIcon ?? parsed.icon ?? null };
    case "project": {
      const option = options.get(`project:${parsed.projectId}`);
      return {
        ...parsed,
        color: option?.projectColor ?? parsed.color ?? null,
        icon: option?.projectIcon ?? parsed.icon ?? null,
      };
    }
    case "issue": {
      const option = options.get(`issue:${parsed.issueId}`);
      const status = option?.issueStatus ?? parsed.status ?? null;
      return engine === "legacy"
        ? { ...parsed, status }
        : { ...parsed, ref: option?.name ?? parsed.ref ?? null, status };
    }
    case "automation": {
      const option = options.get(`automation:${parsed.automationId}`);
      return { ...parsed, title: option?.automationTitle ?? option?.name ?? parsed.title ?? null };
    }
    default:
      return parsed;
  }
}

/* ---- Mention detection helpers ---- */

export function detectMention(container: HTMLElement, engine: RichEditor): MentionState | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;

  const range = sel.getRangeAt(0);
  const textNode = range.startContainer;
  if (textNode.nodeType !== Node.TEXT_NODE) return null;
  if (!container.contains(textNode)) return null;

  const text = textNode.textContent ?? "";
  const offset = range.startOffset;

  // Walk backwards from cursor to find a mention trigger.
  let atPos = -1;
  let trigger: MentionState["trigger"] | null = null;
  for (let i = offset - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === "@" || ch === "$") {
      if (i === 0 || /\s/.test(text[i - 1])) {
        atPos = i;
        trigger = ch;
      }
      break;
    }
    if (/\s/.test(ch)) break;
  }

  if (atPos === -1 || !trigger) return null;

  const query = text.slice(atPos + 1, offset);

  if (engine === "milkdown" && /[\n\r()[\]{}]/.test(query)) return null;

  // Legacy positions at the trigger relative to its container. Milkdown follows the caret.
  const anchor = engine === "legacy" ? document.createRange() : range.cloneRange();
  if (engine === "legacy") {
    anchor.setStart(textNode, atPos);
    anchor.setEnd(textNode, atPos + 1);
  }
  const rect = anchor.getBoundingClientRect();
  const origin = engine === "legacy" ? container.getBoundingClientRect() : null;
  return {
    trigger,
    query,
    top: origin ? rect.bottom - origin.top : rect.bottom + 4,
    left: origin ? rect.left - origin.left : rect.left,
    viewportTop: rect.top,
    viewportBottom: rect.bottom,
    viewportLeft: rect.left,
    textNode: textNode as Text,
    atPos,
    endPos: offset,
  };
}

function isSameMentionRange(a: MentionState | null, b: MentionState | null) {
  return Boolean(
    a
    && b
    && a.trigger === b.trigger
    && a.query === b.query
    && a.textNode === b.textNode
    && a.atPos === b.atPos
    && a.endPos === b.endPos,
  );
}

function getMentionPanelPosition(anchor: HTMLElement) {
  const rect = anchor.getBoundingClientRect();
  return getMentionPanelPositionForViewport(
    {
      viewportTop: rect.top,
      viewportBottom: rect.bottom,
      viewportLeft: rect.left,
      viewportRight: rect.right,
    },
    window.innerWidth,
    window.innerHeight,
  );
}

function getMentionMenuPosition(state: MentionState, size: MarkdownEditorProps["mentionMenuSize"] = "default") {
  return getMentionMenuPositionForViewport(
    state,
    window.innerWidth,
    window.innerHeight,
    size === "compact" ? { width: 320, maxHeight: 180 } : undefined,
  );
}

export function useMentionState() {
  // Keep a ref in sync so selection changes are visible between renders.
  const [mentionState, setMentionState] = useState<MentionState | null>(null);
  const mentionStateRef = useRef<MentionState | null>(null);
  return { mentionState, mentionStateRef, setMentionState };
}

export function useMentionControls(
  engine: RichEditor,
  containerRef: RefObject<HTMLElement | null>,
  { mentionState, mentionStateRef, setMentionState }: ReturnType<typeof useMentionState>,
  optionCount: number,
  {
    readOnly,
    mentions,
    mentionMenuAnchorRef,
    mentionMenuPlacement,
    mentionMenuSize,
    onMentionQueryChange,
  }: Pick<MarkdownEditorProps, "readOnly" | "mentions" | "mentionMenuAnchorRef" | "mentionMenuPlacement" | "mentionMenuSize" | "onMentionQueryChange">,
) {
  const active = engine === "legacy"
    ? !readOnly && mentionState !== null && mentions && mentions.length > 0
    : mentionState;
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionIndexRef = useRef(0);
  const setActiveMentionIndex = useCallback((next: number | ((current: number) => number)) => {
    setMentionIndex((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      mentionIndexRef.current = resolved;
      return resolved;
    });
  }, []);

  const resetIndex = useCallback(() => {
    if (mentionIndexRef.current !== 0) {
      mentionIndexRef.current = 0;
      setMentionIndex(0);
    }
  }, []);

  // Mention detection: listen for selection changes and input events
  const checkMention = useCallback(() => {
    let next: MentionState | null = null;
    if (mentions?.length) {
      const container = engine === "legacy"
        ? containerRef.current
        : containerRef.current?.querySelector('[contenteditable="true"]');
      if (container instanceof HTMLElement) next = detectMention(container, engine);
    }
    const previous = mentionStateRef.current;
    mentionStateRef.current = next;
    setMentionState(next);
    if (!next) resetIndex();
    else if (!isSameMentionRange(previous, next)) setActiveMentionIndex(0);
  }, [containerRef, engine, mentions, mentionStateRef, resetIndex, setActiveMentionIndex, setMentionState]);

  useEffect(() => {
    onMentionQueryChange?.(mentionState?.trigger === "@" ? mentionState.query : null);
  }, [mentionState?.query, mentionState?.trigger, onMentionQueryChange]);
  const mentionMenuPosition = useMemo(
    () => {
      if (!mentionState) return null;
      if (mentionMenuPlacement === "container") {
        const anchor = mentionMenuAnchorRef?.current ?? containerRef.current;
        if (anchor) return getMentionPanelPosition(anchor);
      }
      return getMentionMenuPosition(mentionState, mentionMenuSize);
    },
    [containerRef, mentionMenuAnchorRef, mentionMenuPlacement, mentionMenuSize, mentionState],
  );

  useEffect(() => {
    if (!active || optionCount === 0) resetIndex();
    else if (mentionIndexRef.current >= optionCount) setActiveMentionIndex(optionCount - 1);
  }, [active, optionCount, resetIndex, setActiveMentionIndex]);

  return { mentionActive: active, checkMention, mentionMenuPosition, mentionIndex, mentionIndexRef, setActiveMentionIndex };
}

function getAllSubstringIndexes(value: string, search: string): number[] {
  const indexes: number[] = [];
  let idx = value.indexOf(search);
  while (idx !== -1) {
    indexes.push(idx);
    idx = value.indexOf(search, idx + search.length);
  }
  return indexes;
}

function countSubstringOccurrences(value: string, search: string): number {
  return getAllSubstringIndexes(value, search).length;
}

function commonSuffixLength(a: string, b: string, maxLength: number): number {
  const limit = Math.min(a.length, b.length, maxLength);
  let length = 0;
  while (length < limit && a[a.length - 1 - length] === b[b.length - 1 - length]) {
    length += 1;
  }
  return length;
}

function commonPrefixLength(a: string, b: string, maxLength: number): number {
  const limit = Math.min(a.length, b.length, maxLength);
  let length = 0;
  while (length < limit && a[length] === b[length]) {
    length += 1;
  }
  return length;
}

function getVisibleMentionOrdinal(editable: HTMLElement | null, state: MentionState, search: string): number | null {
  if (!editable || !editable.contains(state.textNode)) return null;
  const range = document.createRange();
  range.setStart(editable, 0);
  range.setEnd(state.textNode, state.atPos);
  return countSubstringOccurrences(range.toString(), search);
}

export function findActiveMentionIndex(markdown: string, state: MentionState, editable: HTMLElement | null): number {
  const search = `${state.trigger}${state.query}`;
  const indexes = getAllSubstringIndexes(markdown, search);
  if (indexes.length === 0) return -1;
  if (indexes.length === 1) return indexes[0]!;

  const ordinal = getVisibleMentionOrdinal(editable, state, search);
  const ordinalIndex = typeof ordinal === "number" ? indexes[ordinal] ?? null : null;
  const nodeText = state.textNode.textContent ?? "";
  const beforeText = nodeText.slice(0, state.atPos);
  const afterText = nodeText.slice(state.endPos);
  const contextScores = indexes.map((idx) => ({
    idx,
    score: commonSuffixLength(markdown.slice(0, idx), beforeText, 80)
      + commonPrefixLength(markdown.slice(idx + search.length), afterText, 80),
  }));
  const bestScore = Math.max(...contextScores.map((candidate) => candidate.score));
  const bestIndexes = contextScores
    .filter((candidate) => candidate.score === bestScore)
    .map((candidate) => candidate.idx);

  if (ordinalIndex !== null && bestIndexes.includes(ordinalIndex)) return ordinalIndex;
  if (bestScore > 0) return bestIndexes[0]!;
  return ordinalIndex ?? indexes[indexes.length - 1]!;
}

/** Replace the active trigger query range with the selected mention token. */
export function replaceMentionAt(markdown: string, index: number, state: MentionState, replacement: string) {
  if (!replacement || index === -1) return markdown;
  const search = `${state.trigger}${state.query}`;
  const replacementEnd = index + search.length;
  const replaceLength = replacement.endsWith(" ") && markdown[replacementEnd] === " "
    ? search.length + 1
    : search.length;
  return markdown.slice(0, index) + replacement + markdown.slice(index + replaceLength);
}
