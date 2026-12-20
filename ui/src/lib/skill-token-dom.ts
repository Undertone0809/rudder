import { findAdjacentAtomicInlineTokenElement, findAdjacentInlineElement } from "./inline-token-dom";
import { parseSkillReference } from "./skill-reference";

function getSkillReferenceLabelFromElement(node: Node | null | undefined): string | null {
  if (!(node instanceof HTMLElement)) return null;

  const linkCandidate = node instanceof HTMLAnchorElement
    ? node
    : node.closest("a");
  const parsed = linkCandidate
    ? parseSkillReference(linkCandidate.getAttribute("href") ?? "", linkCandidate.textContent ?? "")
    : null;
  if (parsed) return parsed.label;

  if (node.dataset.skillToken === "true") {
    const label = node.textContent?.trim() ?? "";
    return label.length > 0 ? label : null;
  }

  return null;
}

function isSkillReferenceElement(node: Node | null | undefined): node is HTMLElement {
  return getSkillReferenceLabelFromElement(node) !== null;
}

export function findAdjacentSkillTokenElement(
  selection: Selection | null,
  direction: "backward" | "forward",
): HTMLElement | null {
  const atomicToken = findAdjacentAtomicInlineTokenElement(selection, direction);
  if (atomicToken?.kind === "skill") return atomicToken.element;
  if (atomicToken) return null;

  // Legacy skill elements without a parseable href still support adjacency;
  // an atomic mention selected by the first pass must never become a skill.
  return findAdjacentInlineElement(selection, direction, (node) =>
    node && isSkillReferenceElement(node) ? node : null,
  );
}
