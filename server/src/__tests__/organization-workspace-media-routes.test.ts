import express, { type Request } from "express";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { organizationRoutes } from "../routes/orgs.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { signedWorkspaceFilePreviewRequest, type WorkspaceFilePreviewRead } from "../services/workspace-file-preview-bridge.js";

const mockWorkspaceBrowser = vi.hoisted(() => ({
  listMentionableFiles: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => ({ canUser: vi.fn(), ensureMembership: vi.fn() }),
  agentService: () => ({ getById: vi.fn() }),
  budgetService: () => ({ upsertPolicy: vi.fn() }),
  documentService: () => ({
    listLibraryDocuments: vi.fn(),
    createLibraryDocument: vi.fn(),
    getLibraryDocumentById: vi.fn(),
    updateLibraryDocument: vi.fn(),
    deleteLibraryDocument: vi.fn(),
  }),
  logActivity: vi.fn(),
  organizationExportJobService: () => ({
    create: vi.fn(),
    get: vi.fn(),
    getResult: vi.fn(),
    cancel: vi.fn(),
  }),
  organizationIntelligenceProfileService: () => ({
    list: vi.fn(),
    getByPurpose: vi.fn(),
    upsert: vi.fn(),
    ensureDefaultsFromRuntime: vi.fn(),
  }),
  organizationIntelligenceRuntimeChainService: () => ({ assertUsable: vi.fn() }),
  organizationMemberService: () => ({ list: vi.fn(), countActiveVisible: vi.fn() }),
  organizationPortabilityService: () => ({
    exportBundle: vi.fn(),
    previewExport: vi.fn(),
    previewImport: vi.fn(),
    importBundle: vi.fn(),
  }),
  organizationService: () => ({
    list: vi.fn(),
    stats: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    archive: vi.fn(),
    remove: vi.fn(),
  }),
  organizationSkillService: () => ({ syncWorkspaceFileChange: vi.fn() }),
  resourceCatalogService: () => ({
    listOrganizationResources: vi.fn(),
    createOrganizationResource: vi.fn(),
    updateOrganizationResource: vi.fn(),
    deleteOrganizationResource: vi.fn(),
  }),
  secretService: () => ({
    normalizeAdapterConfigForPersistence: vi.fn(async (_orgId, config) => ({ config: config ?? {} })),
  }),
  workspaceBackupService: () => ({
    list: vi.fn(),
    create: vi.fn(),
    listFiles: vi.fn(),
    readFile: vi.fn(),
    getDownload: vi.fn(),
    restore: vi.fn(),
    remove: vi.fn(),
  }),
}));

vi.mock("../services/organization-workspace-browser.js", () => ({
  organizationWorkspaceBrowserService: () => mockWorkspaceBrowser,
}));

const activeServers = new Set<Server>();
const readPreview = vi.fn<WorkspaceFilePreviewRead>();
const contentPath = "/api/orgs/organization-1/workspace/file/content";
const board = {
  type: "board", source: "session", userId: "user-1", sessionId: "session-1", orgIds: ["organization-1"],
} as const;

async function createApp(actor: Request["actor"] = { ...board, orgIds: [...board.orgIds] }) {
  const app = express();
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  const bridge = { workspaceFilePreview: readPreview } as RustFoundationBridge;
  app.use("/api/orgs", organizationRoutes({} as any, undefined, undefined, bridge));
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  activeServers.add(server);
  await once(server, "listening");
  return server;
}

async function binaryParser(response: NodeJS.ReadableStream, callback: (error: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = [];
  response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  response.on("end", () => callback(null, Buffer.concat(chunks)));
  response.on("error", callback);
}

describe("organization workspace media content transport", () => {
  beforeEach(() => {
    readPreview.mockReset();
    mockWorkspaceBrowser.listMentionableFiles.mockReset();
  });

  afterEach(async () => {
    await Promise.all([...activeServers].map((server) => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })));
    activeServers.clear();
  });

  it("forwards the GET range and only preview response headers", async () => {
    readPreview.mockResolvedValue(new Response("2345", { status: 206, headers: {
      "accept-ranges": "bytes", "cache-control": "private, max-age=60",
      "content-disposition": "inline; filename=sample.mp4", "content-range": "bytes 2-5/16",
      "content-type": "video/mp4", "content-length": "4", "x-content-type-options": "nosniff",
      "x-internal-only": "not public",
    } }));
    const actor = { ...board, orgIds: [...board.orgIds], source: "board_key" as const, keyId: "key-1" };
    const app = await createApp(actor);
    const response = await request(app).get(`${contentPath}?path=media%2Fsample.mp4`)
      .set("Authorization", "Bearer board-fixture").set("Range", "bytes=2-5").buffer(true).parse(binaryParser);
    expect(readPreview).toHaveBeenCalledWith(actor, "organization-1", "GET", {
      path: "media/sample.mp4", range: "bytes=2-5",
      credential: { kind: "bearerKey", tokenHash: createHash("sha256").update("board-fixture").digest("hex") },
    }, expect.any(AbortSignal));
    expect(response.status).toBe(206);
    expect(response.body).toEqual(Buffer.from("2345"));
    expect(response.headers).toMatchObject({
      "accept-ranges": "bytes", "cache-control": "private, max-age=60",
      "content-disposition": "inline; filename=sample.mp4", "content-range": "bytes 2-5/16",
      "content-type": "video/mp4", "content-length": "4", "x-content-type-options": "nosniff",
    });
    expect(response.headers).not.toHaveProperty("x-internal-only");
  });

  it.each([
    ["HEAD", 200, { "content-length": "16" }],
    ["GET", 416, { "content-length": "0", "content-range": "bytes */16" }],
    ["GET", 200, { "content-length": "0" }],
  ] as const)("relays a bodyless %s %i", async (method, status, headers) => {
    readPreview.mockResolvedValue(new Response(null, { status, headers }));
    const app = await createApp();
    const client = request(app);
    const response = await (method === "HEAD" ? client.head(contentPath) : client.get(contentPath))
      .set("Range", "bytes=99-");
    expect(readPreview).toHaveBeenCalledWith(expect.any(Object), "organization-1", method, {
      path: "", range: "bytes=99-", credential: { kind: "session" },
    }, expect.any(AbortSignal));
    expect(response.status).toBe(status);
    expect(response.headers).toMatchObject(headers);
    expect(response.text ?? "").toBe("");
  });

  it("forwards the authenticated Agent context and treats an ambiguous path as empty", async () => {
    readPreview.mockResolvedValue(Response.json({ error: "Forbidden" }, { status: 403 }));
    const actor = {
      type: "agent", source: "agent_jwt", agentId: "agent-1", orgId: "organization-2",
      adapterType: "codex_local", credentialExpiresAt: 2_000_000_000, runId: "run-1",
    } as const;
    const app = await createApp(actor);
    const response = await request(app).get(`${contentPath}?path=one&path=two`);
    expect(readPreview).toHaveBeenCalledWith(actor, "organization-1", "GET", {
      path: "", runId: "run-1",
      credential: { kind: "agentJwt", orgId: "organization-2", adapterType: "codex_local", expiresAt: 2_000_000_000 },
    }, expect.any(AbortSignal));
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "Forbidden" });
  });

  it("keeps an unavailable preview scoped and rejects unauthenticated requests", async () => {
    readPreview.mockRejectedValue(new Error("missing Rust capability"));
    const app = await createApp({ type: "board", source: "local_implicit", userId: "local-board", sessionId: "local-implicit" });
    const stale = await request(app).get(contentPath);
    expect(stale.status).toBe(503);
    expect(stale.body).toEqual({ error: "Rust workspace file preview is unavailable" });
    expect(readPreview).toHaveBeenCalledWith(expect.any(Object), "organization-1", "GET", {
      path: "", credential: { kind: "localImplicit" },
    }, expect.any(AbortSignal));
    readPreview.mockClear();
    const unauthenticated = await createApp({ type: "none", source: "none" });
    expect((await request(unauthenticated).get(contentPath)).status).toBe(401);
    expect(readPreview).not.toHaveBeenCalled();
  });

  it("aborts the preview stream when the public client disconnects", async () => {
    let aborted!: () => void;
    const abortObserved = new Promise<void>((resolve) => { aborted = resolve; });
    readPreview.mockImplementation(async (_actor, _orgId, _method, _input, signal) => {
      signal!.addEventListener("abort", aborted, { once: true });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from("preview begins")); },
      }), { headers: { "content-type": "video/mp4" } });
    });
    const app = await createApp();
    const address = app.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const client = httpRequest({
      hostname: "127.0.0.1", port: address.port, path: contentPath, method: "GET",
    }, (response) => response.once("data", () => client.destroy()));
    client.on("error", () => undefined);
    client.end();
    await abortObserved;
  });

  it("binds the real HEAD method and decoded preview bytes to the signed envelope", () => {
    const actor = { ...board, orgIds: [...board.orgIds] };
    const input = { path: "media/雪.mp4", range: "bytes=2-5", credential: { kind: "session" as const } };
    const signed = signedWorkspaceFilePreviewRequest(actor, "org/test", "HEAD", input, "synthetic-fixture-signing-secret");
    const encoded = signed.headers["x-rudder-workspace-preview"];
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    const bytes = Buffer.from(encoded, "base64url");
    expect(JSON.parse(bytes.toString("utf8"))).toEqual(input);
    expect(signed.method).toBe("HEAD");
    expect(signed).not.toHaveProperty("body");
    expect(JSON.parse(signed.headers["x-rudder-actor-envelope"])).toMatchObject({
      organizationId: "org/test", method: "HEAD", path: "/internal/orgs/org%2Ftest/workspace-file-content",
      action: "organization.workspace.file_preview", requestId: signed.headers["x-rudder-request-id"],
      bodySha256: createHash("sha256").update(bytes).digest("hex"),
    });
  });

  it("propagates an HTTP disconnect to mention-file listing", async () => {
    let resolveAbort!: () => void;
    const abortObserved = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });
    mockWorkspaceBrowser.listMentionableFiles.mockImplementation((_orgId, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        resolveAbort();
        reject(new Error("client disconnected"));
      }, { once: true });
    }));

    const app = await createApp();
    const address = app.address();
    expect(address && typeof address !== "string").toBe(true);
    if (!address || typeof address === "string") return;

    const client = httpRequest({
      hostname: "127.0.0.1",
      port: address.port,
      path: "/api/orgs/organization-1/workspace/mention-files",
      method: "GET",
    }, (response) => response.resume());
    client.on("error", () => undefined);
    client.end();
    setTimeout(() => client.destroy(), 25);

    await abortObserved;
    expect(mockWorkspaceBrowser.listMentionableFiles).toHaveBeenCalledWith(
      "organization-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

});
