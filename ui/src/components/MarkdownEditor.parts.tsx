import { useImagePreview } from "@/context/ImagePreviewContext";
import { getImagePreviewElementDetails, getImagePreviewName } from "@/lib/image-preview";
import { useState, type MouseEvent } from "react";
import { parseMentionChipHref } from "../lib/mention-chips";
import { parseSkillReference } from "../lib/skill-reference";
import {
  getImageContextMenuTarget,
  ImageContextMenu,
  type ImageContextMenuTarget,
} from "./ImageContextMenu";

function findCanonicalReferenceCandidates(markdown: string) {
  return Array.from(markdown.matchAll(/\[([^\]\n]+)\]\(([^)\n]+)\)/g));
}

export function hasUnrenderedCanonicalRudderReference(markdown: string, editable: HTMLElement) {
  let requiredMentionCount = 0;
  let requiredSkillCount = 0;

  for (const match of findCanonicalReferenceCandidates(markdown)) {
    const label = match[1] ?? "";
    const href = match[2] ?? "";
    if (parseMentionChipHref(href)) {
      requiredMentionCount += 1;
    } else if (parseSkillReference(href, label)) {
      requiredSkillCount += 1;
    }
  }

  if (requiredMentionCount === 0 && requiredSkillCount === 0) return false;

  const renderedMentionCount = editable.querySelectorAll("[data-mention-kind]").length;
  const renderedSkillCount = editable.querySelectorAll("[data-skill-token='true']").length;
  return requiredMentionCount > renderedMentionCount || requiredSkillCount > renderedSkillCount;
}

export function normalizeVisibleCopyText(value: string) {
  return value
    .replace(/\u200B/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function captureImage(event: MouseEvent<HTMLDivElement>) {
  const image = event.target instanceof HTMLElement ? event.target.closest("img") : null;
  if (!(image instanceof HTMLImageElement) || !image.src) return null;
  event.preventDefault();
  event.stopPropagation();
  return image;
}

export function useEditorImages() {
  const [target, setTarget] = useState<ImageContextMenuTarget | null>(null);
  const { openImagePreview } = useImagePreview();

  function preview({ alt, name, naturalSize, src }: Omit<ImageContextMenuTarget, "position">) {
    openImagePreview({
      alt,
      name,
      naturalSize,
      src,
      testId: "markdown-editor-image-preview-dialog",
      titleFallback: "Image preview",
    });
  }

  return {
    onDoubleClickCapture(event: MouseEvent<HTMLDivElement>) {
      const image = captureImage(event);
      if (image) preview({
        ...getImagePreviewElementDetails(image),
        name: getImagePreviewName(image.alt, image.currentSrc || image.src),
      });
    },
    onContextMenuCapture(event: MouseEvent<HTMLDivElement>) {
      const image = captureImage(event);
      if (image) setTarget(getImageContextMenuTarget(image, event.clientX, event.clientY));
    },
    menu: target ? (
      <ImageContextMenu
        name={target.name}
        onClose={() => setTarget(null)}
        onOpen={() => preview(target)}
        position={target.position}
        src={target.src}
      />
    ) : null,
  };
}
