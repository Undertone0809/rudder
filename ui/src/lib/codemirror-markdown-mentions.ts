import type { EditorView } from "@codemirror/view";
import type { MentionOption } from "../components/MarkdownEditor";
import { buildMarkdownLink } from "./markdown-live-preview";
import { mentionTokenDetails } from "./markdown-mention-token";

export interface CodeMirrorMentionState {
  trigger: "@" | "$";
  query: string;
  from: number;
  to: number;
  viewportTop: number;
  viewportBottom: number;
  viewportLeft: number;
}

export function markdownMentionCompletion(
  option: MentionOption,
  intent?: "reference" | "wake",
) {
  const token = mentionTokenDetails(option, intent);
  return token ? `${buildMarkdownLink(token.label, token.href)} ` : "";
}

export function mentionStateAtSelection(
  view: EditorView,
): CodeMirrorMentionState | null {
  const selection = view.state.selection.main;
  if (!selection.empty) return null;
  const line = view.state.doc.lineAt(selection.head);
  const before = view.state.sliceDoc(line.from, selection.head);
  const match = before.match(/(?:^|[\s([{>])([@$])([^\s@$]*)$/u);
  const trigger = match?.[1];
  if (trigger !== "@" && trigger !== "$") return null;
  const query = match?.[2] ?? "";
  const from = selection.head - query.length - 1;
  const coords = view.coordsAtPos(from)
    ?? view.contentDOM.getBoundingClientRect();
  return {
    trigger,
    query,
    from,
    to: selection.head,
    viewportTop: coords.top,
    viewportBottom: coords.bottom,
    viewportLeft: coords.left,
  };
}

export function sameMentionState(
  left: CodeMirrorMentionState | null,
  right: CodeMirrorMentionState | null,
) {
  return left === right || Boolean(
    left
    && right
    && left.trigger === right.trigger
    && left.query === right.query
    && left.from === right.from
    && left.to === right.to
    && left.viewportTop === right.viewportTop
    && left.viewportBottom === right.viewportBottom
    && left.viewportLeft === right.viewportLeft
  );
}

export function focusAdjacentEditorControl(
  editor: HTMLElement,
  backwards: boolean,
) {
  const scope = editor.closest('[role="dialog"]') ?? editor.ownerDocument;
  const candidates = Array.from(scope.querySelectorAll<HTMLElement>([
    "button:not([disabled])",
    "a[href]",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(","))).filter((candidate) => (
    !candidate.hidden
    && candidate.getAttribute("aria-hidden") !== "true"
    && !candidate.classList.contains("hidden")
  ));
  const currentIndex = candidates.indexOf(editor);
  if (currentIndex < 0) return;
  const editorRoot = editor.closest('[data-editor-engine="codemirror-live-preview"]');
  const direction = backwards ? -1 : 1;
  for (
    let index = currentIndex + direction;
    index >= 0 && index < candidates.length;
    index += direction
  ) {
    const candidate = candidates[index]!;
    if (editorRoot?.contains(candidate)) continue;
    candidate.focus();
    break;
  }
}
