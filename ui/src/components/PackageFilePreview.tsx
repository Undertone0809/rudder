import { getPortableFileDataUrl, getPortableFileText, isPortableImageFile } from "@/lib/portable-files";
import { cn } from "@/lib/utils";
import type { OrganizationPortabilityFileEntry } from "@rudderhq/shared";
import { Package } from "lucide-react";
import type { ReactNode } from "react";
import { EmptyState } from "./EmptyState";
import { InspectableImage } from "./InspectableImage";
import { MarkdownBody } from "./MarkdownBody";
import { FRONTMATTER_FIELD_LABELS, parseFrontmatter, type FrontmatterData } from "./PackageFileTree";

function FrontmatterCard({
  data,
  readOnly,
  onSkillClick,
}: {
  data: FrontmatterData;
  readOnly: boolean;
  onSkillClick?: (skill: string) => void;
}) {
  return (
    <div className="rounded-md border border-border bg-accent/20 px-4 py-3 mb-4">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        {Object.entries(data).map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground whitespace-nowrap py-0.5">
              {FRONTMATTER_FIELD_LABELS[key] ?? key}
            </dt>
            <dd className="py-0.5">
              {Array.isArray(value) ? (
                <div className="flex flex-wrap gap-1.5">
                  {value.map((item) => readOnly ? (
                    <span
                      key={item}
                      className="inline-flex items-center rounded-md border border-border bg-background px-2 py-0.5 text-xs"
                    >
                      {item}
                    </span>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      className={cn(
                        "inline-flex items-center rounded-md border border-border bg-background px-2 py-0.5 text-xs",
                        key === "skills" && onSkillClick && "cursor-pointer hover:bg-accent/50 hover:border-foreground/30 transition-colors",
                      )}
                      onClick={() => key === "skills" && onSkillClick?.(item)}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              ) : (
                <span>{value}</span>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function PackageFilePreview({
  direction,
  header,
  selectedFile,
  content,
  allFiles,
  onSkillClick,
}: {
  direction: "import" | "export";
  header?: ReactNode;
  selectedFile: string | null;
  content: OrganizationPortabilityFileEntry | null;
  allFiles: Record<string, OrganizationPortabilityFileEntry>;
  onSkillClick?: (skill: string) => void;
}) {
  if (!selectedFile || content === null) {
    return (
      <EmptyState icon={Package} message="Select a file to preview its contents." />
    );
  }

  const textContent = getPortableFileText(content);
  const isMarkdown = selectedFile.endsWith(".md") && textContent !== null;
  const parsed = isMarkdown && textContent ? parseFrontmatter(textContent) : null;
  const imageSrc = isPortableImageFile(selectedFile, content) ? getPortableFileDataUrl(selectedFile, content) : null;

  // Resolve relative image paths within the selected package.
  const resolveImageSrc = isMarkdown
    ? (src: string) => {
        // Skip absolute URLs and data URIs
        if (/^(?:https?:|data:)/i.test(src)) return null;
        // Resolve relative to the directory of the current markdown file
        const dir = selectedFile.includes("/") ? selectedFile.slice(0, selectedFile.lastIndexOf("/") + 1) : "";
        const resolved = dir + src;
        const entry = allFiles[resolved] ?? allFiles[src];
        if (!entry) return null;
        return getPortableFileDataUrl(resolved in allFiles ? resolved : src, entry);
      }
    : undefined;

  return (
    <div className="min-w-0">
      <div className="border-b border-border px-5 py-3">
        {header ?? <div className="truncate font-mono text-sm">{selectedFile}</div>}
      </div>
      <div className="min-h-[560px] px-5 py-5">
        {parsed ? (
          <>
            <FrontmatterCard data={parsed.data} readOnly={direction === "import"} onSkillClick={onSkillClick} />
            {parsed.body.trim() && <MarkdownBody resolveImageSrc={resolveImageSrc}>{parsed.body}</MarkdownBody>}
          </>
        ) : isMarkdown ? (
          <MarkdownBody resolveImageSrc={resolveImageSrc}>{textContent ?? ""}</MarkdownBody>
        ) : imageSrc ? (
          <div className="flex min-h-[520px] items-center justify-center rounded-lg border border-border bg-accent/10 p-6">
            <InspectableImage
              src={imageSrc}
              alt={selectedFile}
              name={selectedFile}
              className="max-h-[480px] max-w-full object-contain"
              previewTestId={`organization-${direction}-image-preview-dialog`}
              previewTitleFallback={direction === "import" ? "Import image preview" : "Export image preview"}
              triggerClassName="max-h-[480px]"
              wrapperClassName="max-h-[480px]"
            />
          </div>
        ) : textContent !== null ? (
          <pre className="overflow-x-auto whitespace-pre-wrap break-words border-0 bg-transparent p-0 font-mono text-sm text-foreground">
            <code>{textContent}</code>
          </pre>
        ) : (
          <div className="rounded-lg border border-border bg-accent/10 px-4 py-3 text-sm text-muted-foreground">
            Binary asset preview is not available for this file type.
          </div>
        )}
      </div>
    </div>
  );
}
