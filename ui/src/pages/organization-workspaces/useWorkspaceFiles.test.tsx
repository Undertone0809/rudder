// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "../../lib/queryKeys";
import { WORKSPACE_FLUSH_DRAFT_EVENT } from "./organizationWorkspaceCapabilities";
import { useWorkspaceFiles, useWorkspaceLocation } from "./useWorkspaceFiles";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  pushToast: vi.fn(),
  navigate: vi.fn(),
  createWorkspaceFile: vi.fn(),
  renameWorkspaceEntry: vi.fn(),
  moveWorkspaceEntry: vi.fn(),
  deleteWorkspaceEntry: vi.fn(),
}));
vi.mock("../../api/orgs", () => ({
  organizationsApi: { ...mocks, listWorkspaceFiles: async () => ({ entries: [], rootExists: true }) },
}));
vi.mock("../../api/organizationSkills", () => ({ organizationSkillsApi: { list: async () => [] } }));
vi.mock("../../api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("../../context/DialogContext", () => ({ useDialog: () => ({}) }));
vi.mock("../../context/ToastContext", () => ({ useToast: () => ({ pushToast: mocks.pushToast }) }));
vi.mock("../../context/I18nContext", () => ({ useI18n: () => ({ locale: "en" }) }));
vi.mock("../../hooks/useViewedOrganization", () => ({ useViewedOrganization: () => ({ viewedOrganizationId: "org" }) }));
vi.mock("@/lib/router", () => ({
  useSearchParams: () => [new URLSearchParams("path=docs/readme.md&keep=1"), mocks.navigate],
}));

const folder = { name: "docs", path: "docs", isDirectory: true };
const editor = {
  initialEntryPath: null,
  flushCurrentDraft: vi.fn(),
  rememberTarget: vi.fn(),
  openFile: vi.fn(),
  relocate: vi.fn(),
  remove: vi.fn(),
  clearSelection: vi.fn(),
};
const broadcast = vi.fn();
let root: Root;
let client: QueryClient;
let files: ReturnType<typeof useWorkspaceFiles>;

function mount(surface: "editor" | "sidebar") {
  function Probe() {
    const route = useWorkspaceLocation(surface);
    files = useWorkspaceFiles(route, route.requestedFilePath, surface === "editor" ? editor : undefined);
    return null;
  }
  act(() => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
}

beforeEach(() => {
  vi.clearAllMocks();
  root = createRoot(document.createElement("div"));
  client = new QueryClient();
  window.addEventListener(WORKSPACE_FLUSH_DRAFT_EVENT, broadcast);
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  window.removeEventListener(WORKSPACE_FLUSH_DRAFT_EVENT, broadcast);
});

it("keeps the create draft after an error and opens the cached file only after a successful retry", async () => {
  mount("editor");
  const detail = { filePath: "new.md", content: "" };
  mocks.createWorkspaceFile.mockRejectedValueOnce(new Error("Already exists")).mockResolvedValueOnce(detail);
  act(() => files.actions.startCreateRoot("file"));
  act(() => files.actions.dialogProps.onCreateDraftChange("new.md"));
  const submit = () => files.actions.dialogProps.onSubmitCreate({ ...files.actions.dialogProps.createTarget!, name: "new.md" });
  await act(async () => submit());
  expect(files.actions.dialogProps.createDraft).toBe("new.md");
  expect(mocks.pushToast).toHaveBeenCalledWith({ title: "Already exists", tone: "error" });
  expect(editor.openFile).not.toHaveBeenCalled();

  await act(async () => submit());
  expect(editor.flushCurrentDraft).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledTimes(2);
  expect(files.actions.dialogProps.createTarget).toBeNull();
  expect(client.getQueryData(queryKeys.organizations.workspaceFile("org", "new.md"))).toEqual(detail);
  expect(editor.openFile).toHaveBeenCalledWith("new.md", detail);
});

it.each(["sidebar", "editor"] as const)("remaps a nested selection and preserves unrelated query keys in the %s", async (surface) => {
  mount(surface);
  mocks.renameWorkspaceEntry.mockResolvedValueOnce({ previousPath: "docs", path: "notes" });
  await act(async () => files.actions.dialogProps.onSubmitRename({ entry: folder, name: "notes" }));
  expect(mocks.navigate).toHaveBeenCalledWith(new URLSearchParams("path=notes/readme.md&keep=1"), { replace: true });
  expect(files.activeEntryPath).toBe("notes/readme.md");
  expect(editor.relocate).toHaveBeenCalledTimes(surface === "editor" ? 1 : 0);
  expect(editor.flushCurrentDraft).not.toHaveBeenCalled();
});

it("rejects protected and recursive moves before flushing or mutating the selected draft", async () => {
  mount("editor");
  act(() => {
    files.actions.entryActions.onMoveEntry(folder, "skills");
    files.actions.entryActions.onMoveEntry(folder, "docs/archive");
  });
  expect(editor.flushCurrentDraft).not.toHaveBeenCalled();
  expect(mocks.moveWorkspaceEntry).not.toHaveBeenCalled();

  mocks.moveWorkspaceEntry.mockResolvedValueOnce({ previousPath: "docs", path: "archive/docs" });
  await act(async () => files.actions.entryActions.onMoveEntry(folder, "archive"));
  expect(editor.flushCurrentDraft).toHaveBeenCalledTimes(1);
  expect(editor.relocate).toHaveBeenCalledWith("docs", "archive/docs", "move");
  expect(files.activeEntryPath).toBe("archive/docs/readme.md");
});

it("does not clear a similarly prefixed sibling when deleting a directory", async () => {
  mount("editor");
  mocks.deleteWorkspaceEntry.mockResolvedValueOnce({ path: "doc" });
  await act(async () => files.actions.dialogProps.onSubmitDelete({ name: "doc", path: "doc", isDirectory: true }));
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(files.activeEntryPath).toBe("docs/readme.md");
  mocks.deleteWorkspaceEntry.mockResolvedValueOnce({ path: "docs" });
  await act(async () => files.actions.dialogProps.onSubmitDelete(folder));
  expect(mocks.navigate).toHaveBeenCalledWith(new URLSearchParams("keep=1"), { replace: true });
  expect(files.activeEntryPath).toBeNull();
  expect(editor.remove).toHaveBeenLastCalledWith("docs");
});

it.each(["sidebar", "editor"] as const)("flushes the correct draft and selects the last successful mixed import in the %s", async (surface) => {
  mount(surface);
  const file = (name: string) => Object.assign(new File(["text"], name), { text: async () => "text" });
  const detail = { filePath: "docs/one.md", content: "text" };
  mocks.createWorkspaceFile.mockResolvedValueOnce(detail).mockRejectedValueOnce(new Error("Already exists"));
  await act(async () => files.actions.entryActions.onImportFiles([file("one.md"), file("two.md")], "docs", 1));
  expect(broadcast).toHaveBeenCalledTimes(surface === "sidebar" ? 1 : 0);
  expect(editor.flushCurrentDraft).toHaveBeenCalledTimes(surface === "editor" ? 1 : 0);
  expect(files.activeEntryPath).toBe(detail.filePath);
  expect(mocks.pushToast).toHaveBeenCalledWith({
    title: "Imported 1 of 3 files",
    body: "docs/one.md. Failed: two.md: Already exists, 1 unsupported file",
    tone: "warn",
  });
  if (surface === "editor") expect(editor.openFile).toHaveBeenCalledWith(detail.filePath, detail);
  else expect(mocks.navigate).toHaveBeenCalledWith(new URLSearchParams("path=docs/one.md&keep=1"), { replace: true });
});
