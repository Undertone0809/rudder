import {
  addExportVisitor$,
  addImportVisitor$,
  addLexicalNode$,
  realmPlugin,
  type MdastImportVisitor,
} from "@mdxeditor/editor";
import {
  type LexicalNode,
  type NodeKey,
  type SerializedTextNode,
} from "lexical";
import { HrefTokenNode, appendHrefToken, getLinkLabel, hrefTokenExportVisitor } from "./href-token-node";
import {
  applyMentionChipDecoration,
  parseMentionChipHref,
  stripMentionChipLabelPrefix,
} from "./mention-chips";

export interface SerializedMentionTokenNode extends SerializedTextNode {
  href: string;
  type: "mention-token";
  version: 1;
}

function normalizeMentionLabel(label: string) {
  return stripMentionChipLabelPrefix(label.trim());
}

function applyMentionTokenDecoration(element: HTMLElement, href: string) {
  const parsed = parseMentionChipHref(href);
  if (!parsed) return;
  applyMentionChipDecoration(element, parsed);
  element.dataset.mentionHref = href;
}

export class MentionTokenNode extends HrefTokenNode {
  static getType(): string {
    return "mention-token";
  }

  static clone(node: MentionTokenNode): MentionTokenNode {
    return new MentionTokenNode(node.getTextContent(), node.__href, node.__key);
  }

  static importJSON(serializedNode: SerializedMentionTokenNode): MentionTokenNode {
    return new MentionTokenNode(serializedNode.text, serializedNode.href).updateFromJSON(serializedNode);
  }

  constructor(text: string, href: string, key?: NodeKey) {
    super(normalizeMentionLabel(text), href, key);
  }

  protected decorate(element: HTMLElement): void {
    applyMentionTokenDecoration(element, this.__href);
  }

  exportJSON(): SerializedMentionTokenNode {
    return this.exportTokenJSON("mention-token");
  }
}

export function $createMentionTokenNode(label: string, href: string) {
  return new MentionTokenNode(label, href).setMode("token").toggleUnmergeable();
}

export function $isMentionTokenNode(node: LexicalNode | null | undefined): node is MentionTokenNode {
  return node instanceof MentionTokenNode;
}

const mentionTokenImportVisitor: MdastImportVisitor<any> = {
  priority: 110,
  testNode: "link",
  visitNode({ mdastNode, lexicalParent, actions }) {
    if (!parseMentionChipHref(mdastNode.url)) {
      actions.nextVisitor();
      return;
    }

    const label = normalizeMentionLabel(getLinkLabel(mdastNode));
    const mentionToken = $createMentionTokenNode(label, mdastNode.url);
    appendHrefToken(mentionToken, lexicalParent, actions);
  },
};

const mentionTokenExportVisitor = hrefTokenExportVisitor(110, $isMentionTokenNode);

export const mentionTokenPlugin = realmPlugin({
  init(realm) {
    realm.pubIn({
      [addLexicalNode$]: MentionTokenNode,
      [addImportVisitor$]: mentionTokenImportVisitor,
      [addExportVisitor$]: mentionTokenExportVisitor,
    });
  },
});
