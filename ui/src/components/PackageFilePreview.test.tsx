// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { PackageFilePreview } from "./PackageFilePreview";
import { buildFileTree, togglePackageDirectory } from "./PackageFileTree";

vi.mock("./MarkdownBody", () => ({
  MarkdownBody: ({ resolveImageSrc }: { resolveImageSrc: (path: string) => string | null }) => (
    <div data-relative={resolveImageSrc("logo.png")} data-external={resolveImageSrc("https://example.test/a.png")} />
  ),
}));

describe("organization package preview", () => {
  it("keeps nested files in tree order and leaves sibling selections intact", () => {
    const tree = buildFileTree({ "a/x.md": "", "a/nested/y.md": "", "other/b.md": "" });
    const partial = new Set(["other/b.md", "a/nested/y.md"]);
    const all = togglePackageDirectory(partial, tree, "a");
    expect([...all]).toEqual(["other/b.md", "a/nested/y.md", "a/x.md"]);
    expect([...togglePackageDirectory(all, tree, "a")]).toEqual(["other/b.md"]);
    expect([...togglePackageDirectory(all, tree, "missing")]).toEqual([...all]);
    expect([...partial]).toEqual(["other/b.md", "a/nested/y.md"]);
  });

  it("links skills only on export and gives package-relative images priority on both pages", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const onSkillClick = vi.fn();
    const file = "---\nskills:\n  - writer\n---\nbody";
    const files = {
      "agents/agent.md": file,
      "agents/logo.png": { encoding: "base64" as const, data: "AA==" },
      "logo.png": { encoding: "base64" as const, data: "AQ==" },
    };
    try {
      for (const direction of ["import", "export"] as const) {
        act(() => root.render(
          <PackageFilePreview
            direction={direction}
            content={file}
            selectedFile="agents/agent.md"
            allFiles={files}
            onSkillClick={onSkillClick}
          />,
        ));
        expect(host.querySelector("[data-relative]")?.getAttribute("data-relative")).toBe("data:image/png;base64,AA==");
        expect(host.querySelector("[data-external]")).toBeNull();
        expect(host.textContent).toContain("writer");
        const button = host.querySelector("button");
        if (direction === "import") expect(button).toBeNull();
        else button?.click();
      }
      expect(onSkillClick).toHaveBeenCalledExactlyOnceWith("writer");
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
