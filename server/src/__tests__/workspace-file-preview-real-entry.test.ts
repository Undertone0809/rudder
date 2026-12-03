import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ensureOrganizationWorkspaceLayout } from "../home-paths.js";
import { organizationRoutes } from "../routes/orgs.js";
import { database, identities, publicServer } from "./visibility-read-fixture.js";

function loopback(target: Server | string) {
  if (typeof target === "string") return target;
  const address = target.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  return `http://127.0.0.1:${address.port}`;
}

it.each(["off", "required"] as const)("streams Library previews through the %s public entry", async (ingress) => {
  const scratch = await mkdtemp(join(tmpdir(), "rudder-workspace-preview-"));
  let fixture: Awaited<ReturnType<typeof database>> | undefined;
  let server: Awaited<ReturnType<typeof publicServer>> | undefined;
  vi.stubEnv("RUDDER_HOME", join(scratch, "home"));
  vi.stubEnv("RUDDER_INSTANCE_ID", "workspace-preview");
  vi.stubEnv("RUDDER_ORGANIZATION_WORKSPACE_HOME", join(scratch, "workspaces"));
  try {
    fixture = await database();
    const { db } = fixture;
    const { orgId, foreign, agentToken, boardToken } = await identities(db);
    const { root } = await ensureOrganizationWorkspaceLayout(orgId);
    const project = join(root, "projects", "weekly-report");
    await mkdir(project, { recursive: true });
    const clip = "projects/weekly-report/clip.mp4";
    await writeFile(join(root, clip), Buffer.from("0123456789"));
    await writeFile(join(project, "empty.mp3"), Buffer.alloc(0));
    await writeFile(join(project, "notes.txt"), "No inline preview");
    await writeFile(join(root, "skills", "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');

    server = await publicServer(fixture, ingress, (app, bridge) => {
      app.use("/api/orgs", organizationRoutes(db, undefined, undefined, bridge));
    });
    const origin = loopback(server.target);
    const preview = (file: string, token: string, options: { range?: string; method?: "HEAD"; org?: string } = {}) => {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (options.range !== undefined) headers.range = options.range;
      const url = new URL(`/api/orgs/${options.org ?? orgId}/workspace/file/content`, origin);
      url.searchParams.set("path", file);
      return fetch(url, { method: options.method, headers });
    };

    const clipResponse = await preview(clip, agentToken, { range: "bytes=2-5" });
    expect(clipResponse.status).toBe(206);
    expect(clipResponse.headers.get("content-type")).toBe("video/mp4");
    expect(clipResponse.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(clipResponse.headers.get("accept-ranges")).toBe("bytes");
    expect(await clipResponse.text()).toBe("2345");

    const head = await preview(clip, boardToken, { method: "HEAD", range: "bytes=-4" });
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe("bytes 6-9/10");
    expect(head.headers.get("content-length")).toBe("4");
    expect(await head.text()).toBe("");

    const beyondEnd = await preview(clip, boardToken, { range: "bytes=10-" });
    expect(beyondEnd.status).toBe(416);
    expect(beyondEnd.headers.get("content-range")).toBe("bytes */10");
    expect(await beyondEnd.text()).toBe("");
    const empty = await preview("projects/weekly-report/empty.mp3", agentToken);
    expect(empty.status).toBe(200);
    expect(empty.headers.get("content-length")).toBe("0");
    expect(await empty.text()).toBe("");

    const icon = await preview("skills/icon.svg", boardToken);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-security-policy")).toContain("sandbox");
    expect(icon.headers.get("x-content-type-options")).toBe("nosniff");
    expect(icon.headers.get("content-disposition")).toBe('inline; filename="icon.svg"');
    expect(await icon.text()).toContain("<svg");

    const forbidden = await preview("skills/icon.svg", agentToken);
    expect(forbidden.status).toBe(403);
    await forbidden.text();
    const foreignResponse = await preview(clip, boardToken, { org: foreign });
    expect(foreignResponse.status).toBe(403);
    await foreignResponse.text();
    const unsupported = await preview("projects/weekly-report/notes.txt", boardToken);
    expect(unsupported.status).toBe(415);
    await unsupported.text();
    const duplicate = await fetch(`${origin}/api/orgs/${orgId}/workspace/file/content?path=a&path=b`, {
      headers: { authorization: `Bearer ${boardToken}` },
    });
    expect(duplicate.status).toBe(404);
    await duplicate.text();

    if (process.platform !== "win32") {
      await symlink(join(root, "skills", "icon.svg"), join(project, "skill-alias.svg"));
      const alias = await preview("projects/weekly-report/skill-alias.svg", agentToken);
      expect(alias.status).toBe(422);
      await alias.text();
    }
  } finally {
    try { await server?.close(); } finally {
      try { await fixture?.close(); } finally {
        vi.unstubAllEnvs();
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }
}, 60_000);
