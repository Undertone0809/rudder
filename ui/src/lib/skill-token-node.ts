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
import { applySkillTokenDecoration, parseSkillReference } from "./skill-reference";

export interface SerializedSkillTokenNode extends SerializedTextNode {
  href: string;
  type: "skill-token";
  version: 1;
}

export class SkillTokenNode extends HrefTokenNode {
  static getType(): string {
    return "skill-token";
  }

  static clone(node: SkillTokenNode): SkillTokenNode {
    return new SkillTokenNode(node.getTextContent(), node.__href, node.__key);
  }

  static importJSON(serializedNode: SerializedSkillTokenNode): SkillTokenNode {
    return new SkillTokenNode(serializedNode.text, serializedNode.href).updateFromJSON(serializedNode);
  }

  constructor(text: string, href: string, key?: NodeKey) {
    super(text, href, key);
  }

  protected decorate(element: HTMLElement): void {
    applySkillTokenDecoration(element, this.__href);
  }

  exportJSON(): SerializedSkillTokenNode {
    return this.exportTokenJSON("skill-token");
  }
}

export function $createSkillTokenNode(label: string, href: string) {
  return new SkillTokenNode(label, href).setMode("token").toggleUnmergeable();
}

export function $isSkillTokenNode(node: LexicalNode | null | undefined): node is SkillTokenNode {
  return node instanceof SkillTokenNode;
}

const skillTokenImportVisitor: MdastImportVisitor<any> = {
  priority: 100,
  testNode: "link",
  visitNode({ mdastNode, lexicalParent, actions }) {
    const label = getLinkLabel(mdastNode);
    const skillReference = parseSkillReference(mdastNode.url, label);
    if (!skillReference) {
      actions.nextVisitor();
      return;
    }

    const skillToken = $createSkillTokenNode(skillReference.label, skillReference.href);
    appendHrefToken(skillToken, lexicalParent, actions);
  },
};

const skillTokenExportVisitor = hrefTokenExportVisitor(100, $isSkillTokenNode);

export const skillTokenPlugin = realmPlugin({
  init(realm) {
    realm.pubIn({
      [addLexicalNode$]: SkillTokenNode,
      [addImportVisitor$]: skillTokenImportVisitor,
      [addExportVisitor$]: skillTokenExportVisitor,
    });
  },
});
