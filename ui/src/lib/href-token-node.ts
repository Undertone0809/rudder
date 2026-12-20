import type { LexicalVisitor, MdastImportVisitor } from "@mdxeditor/editor";
import {
  $createParagraphNode,
  $isElementNode,
  TextNode,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedTextNode,
} from "lexical";

type SerializedHrefToken = SerializedTextNode & { href: string };

export abstract class HrefTokenNode extends TextNode {
  __href: string;

  constructor(text: string, href: string, key?: NodeKey) {
    super(text, key);
    this.__href = href;
  }

  protected abstract decorate(element: HTMLElement): void;

  createDOM(config: EditorConfig): HTMLElement {
    const element = super.createDOM(config);
    this.decorate(element);
    return element;
  }

  updateDOM(prevNode: this, dom: HTMLElement, config: EditorConfig): boolean {
    const didUpdate = super.updateDOM(prevNode, dom, config);
    this.decorate(dom);
    return didUpdate;
  }

  protected exportTokenJSON<Type extends string>(type: Type): SerializedHrefToken & { type: Type; version: 1 } {
    return {
      ...super.exportJSON(),
      href: this.__href,
      type,
      version: 1,
    };
  }

  updateFromJSON(serializedNode: SerializedHrefToken): this {
    return super
      .updateFromJSON(serializedNode)
      .setHref(serializedNode.href)
      .setMode("token");
  }

  canInsertTextBefore(): boolean {
    return false;
  }

  canInsertTextAfter(): boolean {
    return false;
  }

  isTextEntity(): boolean {
    return true;
  }

  getHref(): string {
    return this.getLatest().__href;
  }

  setHref(href: string): this {
    const writable = this.getWritable();
    writable.__href = href;
    return writable;
  }
}

export function getLinkLabel(node: { children: Array<{ type: string; value?: string }> }) {
  return node.children
    .map((child) => (child.type === "text" ? child.value : ""))
    .join("")
    .trim();
}

type ImportContext = Parameters<MdastImportVisitor<any>["visitNode"]>[0];

export function appendHrefToken(token: HrefTokenNode, lexicalParent: ImportContext["lexicalParent"], actions: ImportContext["actions"]) {
  if ($isElementNode(lexicalParent)) {
    lexicalParent.append(token);
    return;
  }
  const paragraph = $createParagraphNode();
  paragraph.append(token);
  actions.addAndStepInto(paragraph);
}

export function hrefTokenExportVisitor(priority: number, testLexicalNode: (node: LexicalNode | null | undefined) => node is HrefTokenNode): LexicalVisitor {
  return {
    priority,
    testLexicalNode,
    visitLexicalNode({ lexicalNode, mdastParent, actions }) {
      const token = lexicalNode as HrefTokenNode;
      actions.appendToParent(mdastParent, {
        type: "link",
        title: null,
        url: token.getHref(),
        children: [
          {
            type: "text",
            value: token.getTextContent(),
          },
        ],
      });
    },
  };
}
