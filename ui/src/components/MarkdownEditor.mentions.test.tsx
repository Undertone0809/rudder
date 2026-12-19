// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { markdownMentionCompletion } from "../lib/codemirror-markdown-mentions";
import type { MentionOption } from "./MarkdownEditor";
import {
  detectMention,
  findActiveMentionIndex,
  mentionOptionMap,
  replaceMentionAt,
  resolveMentionChip,
} from "./MarkdownEditor.mentions";
import { MarkdownMentionOptions } from "./MarkdownMentionMenu";

vi.mock("./AgentIconPicker", () => ({ AgentIcon: () => <span>Agent</span> }));

describe("rich text reference selection", () => {
  it("anchors the legacy menu at the trigger and the Milkdown menu at the caret", () => {
    const root = document.createElement("div");
    root.textContent = "中文 @memo";
    document.body.append(root);
    const selection = window.getSelection()!;
    const bounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    try {
      root.getBoundingClientRect = () => new DOMRect(2, 3, 100, 30);
      Range.prototype.getBoundingClientRect = function () {
        return new DOMRect(this.startOffset * 8, 10, 8, 16);
      };
      selection.collapse(root.firstChild, 8);
      expect(detectMention(root, "legacy")).toMatchObject({ query: "memo", left: 22, top: 23 });
      expect(detectMention(root, "milkdown")).toMatchObject({ query: "memo", left: 64, top: 30 });
      root.textContent = "$doc[x]";
      selection.collapse(root.firstChild, 7);
      expect(detectMention(root, "legacy")?.query).toBe("doc[x]");
      expect(detectMention(root, "milkdown")).toBeNull();
      selection.selectAllChildren(root);
      expect(detectMention(root, "legacy")).toBeNull();
    } finally {
      selection.removeAllRanges();
      root.remove();
      if (bounds) Object.defineProperty(Range.prototype, "getBoundingClientRect", bounds);
      else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });

  it("uses visible occurrence order to break ties and only consumes one adjacent space", () => {
    const root = document.createElement("div");
    const textNode = document.createTextNode("@x");
    root.append("@x ", textNode);
    const state = {
      trigger: "@" as const, query: "x", textNode, atPos: 0, endPos: 2,
      top: 0, left: 0, viewportTop: 0, viewportBottom: 0, viewportLeft: 0,
    };
    const markdown = "@x @x  @x";
    const index = findActiveMentionIndex(markdown, state, root);
    expect(index).toBe(3);
    expect(replaceMentionAt(markdown, index, state, "token ")).toBe("@x token  @x");
    expect(replaceMentionAt(markdown, -1, state, "token ")).toBe(markdown);
    expect(replaceMentionAt(markdown, index, state, "")).toBe(markdown);
  });

  it("updates issue status in both engines but keeps the original legacy reference", () => {
    const issue = { kind: "issue" as const, issueId: "1", ref: "R-1", status: "open", commentId: null };
    const map = mentionOptionMap([
      { kind: "issue", id: "1", issueId: "1", name: "old" },
      { kind: "issue", id: "1", issueId: "1", name: "New title", issueStatus: "done" },
    ]);
    expect(resolveMentionChip(issue, map, "legacy")).toEqual({ ...issue, status: "done" });
    expect(resolveMentionChip(issue, map, "milkdown")).toEqual({ ...issue, status: "done", ref: "New title" });
  });
});

describe("reference menu variants", () => {
  const options: MentionOption[] = [
    { id: "p", kind: "plugin", name: "Plugin A", pluginCapabilityLabel: "Read" },
    { id: "a", kind: "automation", name: "Auto", automationTitle: "Schedule" },
    { id: "d", kind: "library_entry", name: "Entry" },
    { id: "s", kind: "skill", name: "Skill A" },
  ];

  it.each(["legacy", "milkdown", "codemirror"] as const)("preserves %s labels and selection semantics", (engine) => {
    const target = document.createElement("div");
    const props = engine === "codemirror" ? { engine, id: "menu" } : { engine };
    target.innerHTML = renderToStaticMarkup(
      <MarkdownMentionOptions
        {...props}
        options={options}
        placement="container"
        activeIndex={0}
        onActiveIndexChange={vi.fn()}
        onSelect={vi.fn()}
      />,
    );
    const plugin = target.querySelector("button")!;
    const source = engine === "codemirror";
    expect(plugin.getAttribute("role")).toBe(source ? "option" : "menuitem");
    expect(plugin.getAttribute("aria-selected")).toBe(source ? "true" : null);
    expect(plugin.id).toBe(source ? "menu-option-0" : engine === "legacy" ? "markdown-mention-option-p" : "");
    expect(target.textContent?.includes("Read")).toBe(engine === "legacy");
    expect(target.textContent?.includes("Schedule")).toBe(engine !== "legacy");
    expect(target.textContent?.includes("Library")).toBe(source);
    expect(target.querySelector('[data-testid="markdown-mention-option-s"]')?.getAttribute("aria-label"))
      .toBe(source ? "Skill A, Skill" : null);
  });

  it("escapes source labels and destinations and rejects incomplete skills", () => {
    const skill = { id: "s", kind: "skill" as const, name: "Skill", skillRefLabel: "a[b]" };
    expect(markdownMentionCompletion(skill)).toBe("");
    expect(markdownMentionCompletion({ ...skill, skillMarkdownTarget: "skill://a(b)" }))
      .toBe("[a\\[b\\]](skill://a\\(b\\)) ");
  });
});
