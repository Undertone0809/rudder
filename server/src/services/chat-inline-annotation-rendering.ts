import { normalizeRenderedMarkdownSource } from "@rudderhq/shared";
import { JSDOM } from "jsdom";
import { micromark } from "micromark";
import { gfm } from "micromark-extension-gfm";

const SEMANTIC_LINE_BREAK_ELEMENTS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DIV",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "LI",
  "MAIN",
  "NAV",
  "P",
  "PRE",
  "SECTION",
  "TR",
]);

function uniqueMarker(source: string, used: ReadonlySet<string>) {
  for (let codePoint = 0xe000; codePoint <= 0xf8ff; codePoint += 1) {
    const marker = String.fromCodePoint(codePoint);
    if (!source.includes(marker) && !used.has(marker)) return marker;
  }
  throw new Error("Unable to allocate a Markdown selection boundary marker");
}

function semanticVisibleText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  const element = node.nodeType === 1 ? node as Element : null;
  if (element?.tagName === "BR") return "\n";
  const content = Array.from(node.childNodes)
    .map((child) => semanticVisibleText(child))
    .join("");
  if (element && SEMANTIC_LINE_BREAK_ELEMENTS.has(element.tagName) && content.length > 0) {
    return `${content}\n`;
  }
  return content;
}

export function renderedMarkdownSelectionText(
  source: string,
  start: number,
  end: number,
) {
  const startMarker = uniqueMarker(source, new Set());
  const endMarker = uniqueMarker(source, new Set([startMarker]));
  const markedSource = `${source.slice(0, start)}${startMarker}${source.slice(start, end)}${endMarker}${source.slice(end)}`;
  const renderedSource = normalizeRenderedMarkdownSource(markedSource);
  const html = micromark(renderedSource, { extensions: [gfm()] })
    .replace(/>[ \t]*\n[ \t]*</gu, "><");
  const dom = new JSDOM(`<body>${html}</body>`);
  const visibleText = semanticVisibleText(dom.window.document.body)
    .replace(/^\n+|\n+$/gu, "");
  const visibleStart = visibleText.indexOf(startMarker);
  const visibleEnd = visibleText.indexOf(endMarker, visibleStart + startMarker.length);
  if (
    visibleStart < 0
    || visibleEnd < 0
    || visibleText.indexOf(startMarker, visibleStart + startMarker.length) >= 0
    || visibleText.indexOf(endMarker, visibleEnd + endMarker.length) >= 0
  ) {
    return null;
  }
  return visibleText.slice(visibleStart + startMarker.length, visibleEnd);
}
