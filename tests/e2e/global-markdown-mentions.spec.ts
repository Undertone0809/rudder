import { expect, test } from "@playwright/test";

async function selectOrganization(page: import("@playwright/test").Page, orgId: string) {
  await page.goto("/");
  await page.evaluate((selectedOrgId) => {
    window.localStorage.setItem("rudder.selectedOrganizationId", selectedOrgId);
  }, orgId);
}

test("Library markdown editor can mention global Rudder entities", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = Date.now();
  const orgRes = await page.request.post("/api/orgs", {
    data: { name: `Global-Markdown-Mentions-${suffix}` },
  });
  expect(orgRes.ok()).toBe(true);
  const organization = await orgRes.json() as {
    id: string;
    issuePrefix: string;
    urlKey?: string | null;
  };
  const organizationRouteKey = organization.urlKey ?? organization.issuePrefix;

  const agentRes = await page.request.post(`/api/orgs/${organization.id}/agents`, {
    data: {
      name: `MentionAgent${suffix}`,
      role: "engineer",
      agentRuntimeType: "process",
      agentRuntimeConfig: {
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
    },
  });
  expect(agentRes.ok()).toBe(true);
  const agent = await agentRes.json() as { id: string; name: string };

  const issueRes = await page.request.post(`/api/orgs/${organization.id}/issues`, {
    data: {
      title: `MentionIssue${suffix}`,
      description: "Mention target issue.",
      status: "todo",
      priority: "medium",
      assigneeUserId: "local-board",
    },
  });
  expect(issueRes.ok()).toBe(true);
  const issue = await issueRes.json() as { id: string; title: string };

  const chatRes = await page.request.post(`/api/orgs/${organization.id}/chats`, {
    data: {
      title: `MentionChat${suffix}`,
      initialMessage: { body: "Editor setup." },
      summary: "Mention target chat.",
    },
  });
  expect(chatRes.ok()).toBe(true);
  const chat = await chatRes.json() as { id: string; title: string };

  const skillRes = await page.request.post(`/api/orgs/${organization.id}/skills`, {
    data: {
      name: `Mention Skill ${suffix}`,
      slug: `mention-skill-${suffix}`,
      markdown: "---\nname: Mention Skill\ndescription: Mention target skill.\n---\n\n# Mention Skill\n",
    },
  });
  expect(skillRes.ok()).toBe(true);
  const skill = await skillRes.json() as { id: string; slug: string };

  const workspaceDocPath = "docs/global-mention-reference.md";
  const workspaceDocRes = await page.request.post(`/api/orgs/${organization.id}/workspace/file`, {
    data: {
      filePath: workspaceDocPath,
      content: "# Global mention reference\n",
    },
  });
  expect(workspaceDocRes.ok()).toBe(true);
  const workspaceDoc = await workspaceDocRes.json() as { libraryEntryId: string; markdownLink: string };
  expect(workspaceDoc.libraryEntryId).toBeTruthy();
  expect(workspaceDoc.markdownLink).toContain("library-entry://");

  const commentRes = await page.request.post(`/api/issues/${issue.id}/comments`, {
    data: {
      body: `Strong Library reference: ${workspaceDoc.markdownLink}`,
    },
  });
  expect(commentRes.ok()).toBe(true);

  const editorDocPath = "docs/global-mention-editor.md";
  const editorDocRes = await page.request.post(`/api/orgs/${organization.id}/workspace/file`, {
    data: {
      filePath: editorDocPath,
      content: [
        `[${agent.name}](agent://${agent.id})`,
        "",
        `[${skill.slug}](skill://org/${skill.id}?ref=${skill.slug})`,
        "",
      ].join("\n"),
    },
  });
  expect(editorDocRes.ok()).toBe(true);

  await selectOrganization(page, organization.id);
  await page.goto(`/${organizationRouteKey}/library?entry=${encodeURIComponent(workspaceDoc.libraryEntryId)}&path=docs%2Fstale-reference.md`);
  await expect(page).toHaveURL(new RegExp(`/${organizationRouteKey}/library\\?path=${encodeURIComponent(workspaceDocPath)}$`));
  await expect(page.locator("#main-content")).toContainText("global-mention-reference.md");

  const renameRes = await page.request.patch(`/api/orgs/${organization.id}/workspace/entry?path=${encodeURIComponent(workspaceDocPath)}`, {
    data: {
      name: "global-mention-reference-renamed.md",
    },
  });
  expect(renameRes.ok()).toBe(true);
  const renamedWorkspaceDocPath = "docs/global-mention-reference-renamed.md";
  await page.goto(`/${organizationRouteKey}/library?entry=${encodeURIComponent(workspaceDoc.libraryEntryId)}&path=${encodeURIComponent(workspaceDocPath)}`);
  await expect(page).toHaveURL(new RegExp(`/${organizationRouteKey}/library\\?path=${encodeURIComponent(renamedWorkspaceDocPath)}$`));
  await expect(page.locator("#main-content")).toContainText("global-mention-reference-renamed.md");

  await page.goto(`/${organizationRouteKey}/issues/${issue.id}`);
  const strongLibraryCommentLink = page.locator(
    `a[href*="entry=${workspaceDoc.libraryEntryId}"]`,
    { hasText: "global-mention-reference-renamed.md" },
  ).first();
  await expect(strongLibraryCommentLink).toBeVisible({ timeout: 15_000 });
  await strongLibraryCommentLink.click();
  await expect(page).toHaveURL(new RegExp(`/${organizationRouteKey}/library\\?path=${encodeURIComponent(renamedWorkspaceDocPath)}$`));

  await page.goto(`/${organizationRouteKey}/library?path=${encodeURIComponent(editorDocPath)}`);

  const livePreviewEditor = page
    .getByTestId("org-workspaces-markdown-editor")
    .locator('[data-editor-engine="codemirror-live-preview"]');
  const editor = livePreviewEditor.locator(".cm-content");
  await expect(editor).toBeVisible({ timeout: 15_000 });

  const agentToken = livePreviewEditor
    .locator(`a[href="/${organizationRouteKey}/agents/${agent.id}"]`)
    .filter({ hasText: agent.name })
    .first();
  await expect(agentToken).toBeVisible();
  await agentToken.click();
  await expect(page).toHaveURL(new RegExp(`/${organizationRouteKey}/agents/${agent.id}$`));

  await page.goBack({ waitUntil: "commit", timeout: 15_000 });
  await expect(page).toHaveURL(
    new RegExp(`/${organizationRouteKey}/library\\?path=${encodeURIComponent(editorDocPath)}$`),
  );
  const skillToken = livePreviewEditor
    .locator(`a[href*="skill=${skill.id}"]`)
    .filter({ hasText: skill.slug })
    .first();
  await expect(skillToken).toBeVisible();
  await skillToken.click();
  await expect(page).toHaveURL(
    new RegExp(`/${organizationRouteKey}/library\\?skill=${skill.id}&skillFile=SKILL\\.md$`),
  );

  await page.goBack({ waitUntil: "commit", timeout: 15_000 });
  await expect(page).toHaveURL(
    new RegExp(`/${organizationRouteKey}/library\\?path=${encodeURIComponent(editorDocPath)}$`),
  );
  await expect(editor).toBeVisible({ timeout: 15_000 });
  await editor.focus();

  async function expectMention(
    trigger: "@" | "$",
    query: string,
    optionTestId: string,
    visibleText: string,
  ) {
    await editor.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await page.keyboard.type(`${trigger}${query}`);
    const option = page.getByTestId(optionTestId);
    await expect(option).toContainText(visibleText, { timeout: 15_000 });
    await option.dispatchEvent("mousedown", { button: 0 });
    await expect(option).toHaveCount(0);
  }

  await expectMention("@", "MentionAgent", `markdown-mention-option-agent:${agent.id}`, agent.name);
  await expectMention("@", "MentionIssue", `markdown-mention-option-issue:${issue.id}`, issue.title);
  await expectMention("@", "MentionChat", `markdown-mention-option-chat:${chat.id}`, chat.title);
  await expectMention(
    "@",
    "global-mention-reference",
    `markdown-mention-option-library-file:${renamedWorkspaceDocPath}`,
    "global-mention-reference-renamed.md",
  );
  await expectMention("$", skill.slug, `markdown-mention-option-skill:org:${skill.id}`, skill.slug);
  await expect(livePreviewEditor.locator('[data-skill-token="true"]').filter({
    hasText: skill.slug,
  })).toBeVisible();
});
