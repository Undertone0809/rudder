import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("Library uses the detached Side Panel header layout", async ({ page }) => {
  const suffix = Date.now();
  const orgRes = await page.request.post("/api/orgs", {
    data: { name: `Library-Header-Layout-${suffix}` },
  });
  expect(orgRes.ok()).toBe(true);
  const organization = await orgRes.json() as { id: string; issuePrefix: string };
  const filePath = `projects/header-layout-${suffix}/current.md`;
  const fileRes = await page.request.post(`/api/orgs/${organization.id}/workspace/file`, {
    data: {
      filePath,
      content: "# Detached Library header\n\nThe tabs and document use separate workspace cards.\n",
    },
  });
  expect(fileRes.ok()).toBe(true);

  await page.goto("/");
  await page.evaluate((orgId) => {
    window.localStorage.setItem("rudder.selectedOrganizationId", orgId);
  }, organization.id);
  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(filePath)}`);

  const editor = page.getByTestId("org-workspaces-editor-card");
  const headerCard = page.getByTestId("org-workspaces-editor-tabs");
  const contentCard = editor.locator(".workspace-tab-content-card");
  const activeTab = headerCard.locator(".workspace-tab-pill [role='tab']").filter({ hasText: "current.md" });
  await expect(headerCard).toBeVisible();
  await expect(contentCard).toBeVisible();
  await expect(activeTab).toHaveAttribute("aria-selected", "true");

  const layout = await editor.evaluate((element) => {
    const header = element.querySelector<HTMLElement>(".workspace-tab-header-card");
    const content = element.querySelector<HTMLElement>(".workspace-tab-content-card");
    const tab = element.querySelector<HTMLElement>(".workspace-tab-pill");
    if (!header || !content || !tab) return null;
    const headerBox = header.getBoundingClientRect();
    const contentBox = content.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    return {
      gap: contentBox.top - headerBox.bottom,
      headerRadius: getComputedStyle(header).borderTopLeftRadius,
      contentRadius: getComputedStyle(content).borderTopLeftRadius,
      tabHeight: tabBox.height,
    };
  });
  expect(layout).not.toBeNull();
  expect(layout!.gap).toBeGreaterThanOrEqual(5);
  expect(layout!.gap).toBeLessThanOrEqual(7);
  expect(layout!.headerRadius).toBe(layout!.contentRadius);
  expect(layout!.tabHeight).toBe(28);

  await page.screenshot({ path: "/tmp/rudder-library-side-panel-header-layout.png", fullPage: false });
});

test("Library command-f searches the current editor tab content", async ({ page }) => {
  const suffix = Date.now();
  const orgRes = await page.request.post("/api/orgs", {
    data: { name: `Find-Shortcut-${suffix}` },
  });
  expect(orgRes.ok()).toBe(true);
  const organization = await orgRes.json() as { id: string; issuePrefix: string };

  const filePath = `projects/find-shortcut-${suffix}/current.md`;
  const needle = `FindLibraryNeedle${suffix}`;
  const fileRes = await page.request.post(`/api/orgs/${organization.id}/workspace/file`, {
    data: {
      filePath,
      content: `# Searchable Library doc\n\nThis active Library tab contains ${needle} for keyword search.\n`,
    },
  });
  expect(fileRes.ok()).toBe(true);

  await page.goto("/");
  await page.evaluate((orgId) => {
    window.localStorage.setItem("rudder.selectedOrganizationId", orgId);
  }, organization.id);

  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(filePath)}`);
  await expect(page.getByTestId("org-workspaces-editor-tabs")).toContainText("current.md", { timeout: 15_000 });
  await expect(page.getByText(needle)).toBeVisible();

  // With the tab focused, the Library shortcut searches the current document.
  const activeTab = page.getByTestId("org-workspaces-editor-tabs").getByRole("tab", { selected: true });
  await activeTab.focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+F" : "Control+F");

  const findUi = page.getByRole("search", { name: "Find in Library" });
  await expect(findUi).toBeVisible();

  const input = findUi.getByRole("textbox", { name: "Find in Library" });
  await input.fill(needle);

  await expect(findUi).toContainText("1 of 1");
  await expect.poll(async () => page.evaluate(() => {
    const highlights = (CSS as unknown as {
      highlights?: { get: (name: string) => { size?: number } | undefined };
    }).highlights;
    return highlights?.get("rudder-issue-find-highlight")?.size ?? 0;
  })).toBe(1);
  await expect.poll(async () => page.evaluate(() => {
    const highlights = (CSS as unknown as {
      highlights?: { get: (name: string) => { size?: number } | undefined };
    }).highlights;
    return highlights?.get("rudder-issue-find-highlight-active")?.size ?? 0;
  })).toBe(1);

  await input.press("Escape");
  await expect(findUi).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => {
    const highlights = (CSS as unknown as {
      highlights?: { get: (name: string) => { size?: number } | undefined };
    }).highlights;
    return highlights?.get("rudder-issue-find-highlight")?.size ?? 0;
  })).toBe(0);

  // CodeMirror handles the same shortcut inside the editor, including match navigation.
  const editor = page
    .getByTestId("org-workspaces-markdown-editor")
    .locator('[data-editor-engine="codemirror-live-preview"] .cm-content');
  await expect(editor).toBeVisible();
  await editor.click();
  await expect.poll(async () => page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && Boolean(active.closest("[data-testid='org-workspaces-markdown-editor']"));
  })).toBe(true);

  await page.keyboard.press("ControlOrMeta+f");
  const editorFind = page.getByTestId("org-workspaces-markdown-editor").getByRole("textbox", { name: "Find", exact: true });
  await expect(editorFind).toBeFocused();
  await editorFind.pressSequentially(needle);
  await expect(editor.locator(".cm-searchMatch")).toHaveText([needle]);
  await editorFind.press("Enter");
  await expect(editor.locator(".cm-searchMatch-selected")).toHaveText([needle]);
  await editorFind.press("Escape");
  await expect(editorFind).toHaveCount(0);
  await expect(editor.locator(".cm-searchMatch")).toHaveCount(0);
});

test("Library imports a dropped local text file into the target folder", async ({ page }) => {
  const suffix = Date.now();
  const orgRes = await page.request.post("/api/orgs", {
    data: { name: `Library-Drop-Import-${suffix}` },
  });
  expect(orgRes.ok()).toBe(true);
  const organization = await orgRes.json() as { id: string; issuePrefix: string };
  const directoryPath = `drop-target-${suffix}`;
  const directoryRes = await page.request.post(`/api/orgs/${organization.id}/workspace/directory`, {
    data: { directoryPath },
  });
  expect(directoryRes.ok()).toBe(true);

  await page.goto("/");
  await page.evaluate((orgId) => {
    window.localStorage.setItem("rudder.selectedOrganizationId", orgId);
  }, organization.id);

  await page.goto(`/${organization.issuePrefix}/library`);
  const filesCard = page.getByTestId("org-workspaces-files-card");
  await expect(filesCard).toBeVisible();
  const targetFolder = filesCard.getByRole("button", { name: directoryPath, exact: true });
  await expect(targetFolder).toBeVisible();

  const createResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && response.url().includes(`/api/orgs/${organization.id}/workspace/file`)
      && response.status() === 201,
    { timeout: 5_000 },
  );

  await targetFolder.dispatchEvent("dragover", {
    dataTransfer: await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["# Dropped README\n\nImported through drag and drop.\n"], "README.md", {
        type: "text/markdown",
      }));
      return transfer;
    }),
  });
  await targetFolder.dispatchEvent("drop", {
    dataTransfer: await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["# Dropped README\n\nImported through drag and drop.\n"], "README.md", {
        type: "text/markdown",
      }));
      return transfer;
    }),
  });

  await createResponse;
  await expect(filesCard).toContainText("README.md");
  const importedPath = `${directoryPath}/README.md`;

  const fileRes = await page.request.get(
    `/api/orgs/${organization.id}/workspace/file?path=${encodeURIComponent(importedPath)}`,
  );
  expect(fileRes.ok()).toBe(true);
  const file = await fileRes.json() as { filePath: string; content: string | null };
  expect(file.filePath).toBe(importedPath);
  expect(file.content).toContain("Imported through drag and drop.");

  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(importedPath)}`);
  await expect(page.getByTestId("org-workspaces-editor-tabs")).toContainText("README.md", { timeout: 15_000 });
  const heading = page.getByTestId("org-workspaces-markdown-editor")
    .locator('[data-markdown-source-heading-level="1"][data-markdown-preview-state="preview"]');
  await expect(heading).toBeVisible();
  await expect(heading).toHaveText("Dropped README");

  const rootCreateResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && response.url().includes(`/api/orgs/${organization.id}/workspace/file`)
      && response.status() === 201,
    { timeout: 5_000 },
  );

  await filesCard.dispatchEvent("drop", {
    dataTransfer: await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["# Root drop\n\nImported at the library root.\n"], "ROOT-DROP.md", {
        type: "text/markdown",
      }));
      return transfer;
    }),
  });

  await rootCreateResponse;
  await expect(filesCard).toContainText("ROOT-DROP.md");
  const rootFileRes = await page.request.get(
    `/api/orgs/${organization.id}/workspace/file?path=${encodeURIComponent("ROOT-DROP.md")}`,
  );
  expect(rootFileRes.ok()).toBe(true);
  const rootFile = await rootFileRes.json() as { filePath: string; content: string | null };
  expect(rootFile.filePath).toBe("ROOT-DROP.md");
  expect(rootFile.content).toContain("Imported at the library root.");

  await filesCard.dispatchEvent("drop", {
    dataTransfer: await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["%PDF-1.7"], "brief.pdf", {
        type: "application/pdf",
      }));
      return transfer;
    }),
  });
  await expect(page.getByText("Only text, Markdown, and code files can be imported.")).toBeVisible();

  const partialCreateResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && response.url().includes(`/api/orgs/${organization.id}/workspace/file`)
      && response.status() === 201,
    { timeout: 5_000 },
  );

  await targetFolder.dispatchEvent("drop", {
    dataTransfer: await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["# Duplicate README\n"], "README.md", {
        type: "text/markdown",
      }));
      transfer.items.add(new File(["# Imported changelog\n\nPartial success stays visible.\n"], "CHANGELOG.md", {
        type: "text/markdown",
      }));
      return transfer;
    }),
  });

  await partialCreateResponse;
  await expect(page.getByText("Imported 1 of 2 files")).toBeVisible();

  const partialPath = `${directoryPath}/CHANGELOG.md`;
  const partialFileRes = await page.request.get(
    `/api/orgs/${organization.id}/workspace/file?path=${encodeURIComponent(partialPath)}`,
  );
  expect(partialFileRes.ok()).toBe(true);
  const partialFile = await partialFileRes.json() as { filePath: string; content: string | null };
  expect(partialFile.filePath).toBe(partialPath);
  expect(partialFile.content).toContain("Partial success stays visible.");
});

test("Library markdown file links open as retained editor tabs", async ({ page }) => {
  const suffix = Date.now();
  const orgRes = await page.request.post("/api/orgs", {
    data: { name: `Library-Tabs-${suffix}` },
  });
  expect(orgRes.ok()).toBe(true);
  const organization = await orgRes.json() as { id: string; issuePrefix: string };

  const sourcePath = `projects/tab-proof-${suffix}/current.md`;
  const linkedPath = `projects/tab-proof-${suffix}/linked.md`;
  const fillerPaths = Array.from(
    { length: 10 },
    (_, index) => `projects/tab-proof-${suffix}/filler-${String(index + 1).padStart(2, "0")}.md`,
  );
  const files = [
    {
      filePath: sourcePath,
      content: `# Current\n\nOpen [Linked doc](library-file://file?p=${encodeURIComponent(linkedPath)}) from this document.\n`,
    },
    ...fillerPaths.map((filePath) => ({
      filePath,
      content: `# ${filePath}\n\nFiller retained tab.\n`,
    })),
    {
      filePath: linkedPath,
      content: "# Linked doc\n\nThis should open in a retained Library tab.\n",
    },
  ];

  for (const file of files) {
    const fileRes = await page.request.post(`/api/orgs/${organization.id}/workspace/file`, {
      data: file,
    });
    expect(fileRes.ok()).toBe(true);
  }

  await page.goto("/");
  await page.evaluate((orgId) => {
    window.localStorage.setItem("rudder.selectedOrganizationId", orgId);
  }, organization.id);

  await page.setViewportSize({ width: 960, height: 760 });
  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(sourcePath)}`);

  const tabStrip = page.getByTestId("org-workspaces-editor-tabs");
  const tabScroller = page.getByTestId("org-workspaces-editor-tab-scroller");
  await expect(tabStrip).toContainText("current.md", { timeout: 15_000 });
  await expect(tabStrip).not.toContainText("linked.md");

  for (const fillerPath of fillerPaths) {
    await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(fillerPath)}`);
    await expect(tabStrip.locator("[role='tab'][aria-selected='true']")).toContainText(fillerPath.split("/").at(-1)!);
  }

  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(sourcePath)}`);
  await expect(tabStrip.locator("[role='tab'][aria-selected='true']")).toContainText("current.md");

  const editor = page.getByTestId("org-workspaces-markdown-editor");
  await editor.getByRole("link", { name: "linked.md", exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("path") === linkedPath);
  await expect(editor).toContainText("This should open in a retained Library tab.");

  await expect(tabStrip).toContainText("current.md");
  await expect(tabStrip).toContainText("linked.md");
  await expect(tabStrip.locator("[role='tab'][aria-selected='true']")).toContainText("linked.md");
  await expect(async () => {
    const scrollerBox = await tabScroller.boundingBox();
    const linkedTabBox = await page.getByTestId(`org-workspaces-editor-tab-${linkedPath}`).boundingBox();
    expect(scrollerBox).not.toBeNull();
    expect(linkedTabBox).not.toBeNull();
    expect(linkedTabBox!.x).toBeGreaterThanOrEqual(scrollerBox!.x - 1);
    expect(linkedTabBox!.x + linkedTabBox!.width).toBeLessThanOrEqual(scrollerBox!.x + scrollerBox!.width + 1);
  }).toPass();

  await page.reload({ waitUntil: "networkidle" });
  await expect(tabStrip).toContainText("current.md");
  await expect(tabStrip).toContainText("linked.md");
  await expect(tabStrip.locator("[role='tab'][aria-selected='true']")).toContainText("linked.md");
});

test("Library legacy document links open without restoring retained editor tabs", async ({ page }) => {
  const suffix = Date.now();
  const orgRes = await page.request.post("/api/orgs", {
    data: { name: `Library-Legacy-Doc-${suffix}` },
  });
  expect(orgRes.ok()).toBe(true);
  const organization = await orgRes.json() as { id: string; issuePrefix: string };

  const retainedPath = `projects/legacy-doc-${suffix}/retained.md`;
  const fileRes = await page.request.post(`/api/orgs/${organization.id}/workspace/file`, {
    data: {
      filePath: retainedPath,
      content: "# Retained tab\n\nThis file should not reopen over a legacy document link.\n",
    },
  });
  expect(fileRes.ok()).toBe(true);

  const documentRes = await page.request.post(`/api/orgs/${organization.id}/library/documents`, {
    data: {
      title: "Legacy linked plan",
      format: "markdown",
      body: "# Legacy linked plan\n\nOpened from Chat or E-SCO without workspace tab restoration.",
    },
  });
  expect(documentRes.ok()).toBe(true);
  const document = await documentRes.json() as { id: string };

  await page.goto("/");
  await page.evaluate((orgId) => {
    window.localStorage.setItem("rudder.selectedOrganizationId", orgId);
  }, organization.id);

  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(retainedPath)}`);
  const tabStrip = page.getByTestId("org-workspaces-editor-tabs");
  await expect(tabStrip).toContainText("retained.md", { timeout: 15_000 });

  await page.goto(`/${organization.issuePrefix}/library?doc=${encodeURIComponent(document.id)}`);

  await expect(page).toHaveURL(new RegExp(`/${organization.issuePrefix}/library\\?doc=${document.id}$`));
  await expect(page.getByTestId("org-workspaces-legacy-document")).toContainText("Legacy linked plan");
  await expect(page.getByTestId("org-workspaces-legacy-document")).toContainText(
    "Opened from Chat or E-SCO without workspace tab restoration.",
  );
  await expect(page.getByTestId("org-workspaces-editor-tabs")).toHaveCount(0);
});

test("Library command-w closes the current editor tab instead of the Rudder page", async ({ page }) => {
  const suffix = Date.now();
  const orgRes = await page.request.post("/api/orgs", {
    data: { name: `Library-Close-Shortcut-${suffix}` },
  });
  expect(orgRes.ok()).toBe(true);
  const organization = await orgRes.json() as { id: string; issuePrefix: string };

  const firstPath = `projects/close-shortcut-${suffix}/first.md`;
  const secondPath = `projects/close-shortcut-${suffix}/second.md`;
  for (const file of [
    { filePath: firstPath, content: "# First\n" },
    { filePath: secondPath, content: "# Second\n" },
  ]) {
    const fileRes = await page.request.post(`/api/orgs/${organization.id}/workspace/file`, {
      data: file,
    });
    expect(fileRes.ok()).toBe(true);
  }

  await page.goto("/");
  await page.evaluate((orgId) => {
    window.localStorage.setItem("rudder.selectedOrganizationId", orgId);
  }, organization.id);

  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(firstPath)}`);
  const tabStrip = page.getByTestId("org-workspaces-editor-tabs");
  await expect(tabStrip).toContainText("first.md", { timeout: 15_000 });

  await page.goto(`/${organization.issuePrefix}/library?path=${encodeURIComponent(secondPath)}`);
  await expect(tabStrip).toContainText("first.md");
  await expect(tabStrip).toContainText("second.md");
  await expect(tabStrip.locator("[role='tab'][aria-selected='true']")).toContainText("second.md");

  await page.keyboard.press("ControlOrMeta+W");

  await expect(tabStrip).toContainText("first.md");
  await expect(tabStrip).not.toContainText("second.md");
  await expect(tabStrip.locator("[role='tab'][aria-selected='true']")).toContainText("first.md");
  expect(page.isClosed()).toBe(false);
});
