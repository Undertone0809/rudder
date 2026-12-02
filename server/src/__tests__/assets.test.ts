import express, { type Request } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "../attachment-types.js";
import { nativeSessionAssertionMiddleware, signNativeSessionAssertion } from "../auth/native-session-assertion.js";
import { errorHandler } from "../middleware/error-handler.js";
import { assetRoutes } from "../routes/assets.js";
import { hashBearerToken } from "../services/board-auth.js";
import type { RustAssetContentRead } from "../services/rust-foundation-bridge.js";
import type { StorageService } from "../storage/types.js";

const { createAssetMock, getAssetByIdMock, logActivityMock } = vi.hoisted(() => ({
  createAssetMock: vi.fn(),
  getAssetByIdMock: vi.fn(),
  logActivityMock: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  assetService: vi.fn(() => ({
    create: createAssetMock,
    getById: getAssetByIdMock,
  })),
  organizationIntelligenceProfileService: () => ({
    list: vi.fn(),
    getByPurpose: vi.fn(),
    upsert: vi.fn(),
    ensureDefaultsFromRuntime: vi.fn(),
  }),
  organizationIntelligenceRuntimeChainService: () => ({ assertUsable: vi.fn() }),
  logActivity: logActivityMock,
}));

function createAsset() {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "asset-1",
    orgId: "organization-1",
    provider: "local",
    objectKey: "assets/abc",
    contentType: "image/png",
    byteSize: 40,
    sha256: "sha256-sample",
    originalFilename: "logo.png",
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: now,
    updatedAt: now,
  };
}

function createStorageService(contentType = "image/png"): StorageService {
  const putFile: StorageService["putFile"] = vi.fn(async (input: {
    orgId: string;
    namespace: string;
    originalFilename: string | null;
    contentType: string;
    body: Buffer;
  }) => {
    return {
      provider: "local_disk" as const,
      objectKey: `${input.namespace}/${input.originalFilename ?? "upload"}`,
      contentType: contentType || input.contentType,
      byteSize: input.body.length,
      sha256: "sha256-sample",
      originalFilename: input.originalFilename,
    };
  });

  return {
    provider: "local_disk" as const,
    putFile,
    getObject: vi.fn(),
    headObject: vi.fn(),
    deleteObject: vi.fn(),
  };
}

function createApp(
  storage: StorageService,
  assetContentRead?: RustAssetContentRead,
  actor: Request["actor"] = { type: "board", source: "local_implicit", userId: "local-board", sessionId: "local-implicit" },
) {
  const app = express();
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", assetRoutes({} as any, storage, { assetContentRead }));
  app.use(errorHandler);
  return app;
}

describe("POST /api/orgs/:orgId/assets/images", () => {
  afterEach(() => {
    createAssetMock.mockReset();
    getAssetByIdMock.mockReset();
    logActivityMock.mockReset();
  });

  it("accepts PNG image uploads and returns an asset path", async () => {
    const png = createStorageService("image/png");
    const app = createApp(png);

    createAssetMock.mockResolvedValue(createAsset());

    const res = await request(app)
      .post("/api/orgs/organization-1/assets/images")
      .field("namespace", "goals")
      .attach("file", Buffer.from("png"), "logo.png");

    expect(res.status).toBe(201);
    expect(res.body.contentPath).toBe("/api/assets/asset-1/content");
    expect(createAssetMock).toHaveBeenCalledTimes(1);
    expect(png.putFile).toHaveBeenCalledWith({
      orgId: "organization-1",
      namespace: "assets/goals",
      originalFilename: "logo.png",
      contentType: "image/png",
      body: expect.any(Buffer),
    });
  });

  it("allows supported non-image attachments outside the organization logo flow", async () => {
    const text = createStorageService("text/plain");
    const app = createApp(text);

    createAssetMock.mockResolvedValue({
      ...createAsset(),
      contentType: "text/plain",
      originalFilename: "note.txt",
    });

    const res = await request(app)
      .post("/api/orgs/organization-1/assets/images")
      .field("namespace", "issues/drafts")
      .attach("file", Buffer.from("hello"), { filename: "note.txt", contentType: "text/plain" });

    expect(res.status).toBe(201);
    expect(text.putFile).toHaveBeenCalledWith({
      orgId: "organization-1",
      namespace: "assets/issues/drafts",
      originalFilename: "note.txt",
      contentType: "text/plain",
      body: expect.any(Buffer),
    });
  });
});

describe("POST /api/orgs/:orgId/logo", () => {
  afterEach(() => {
    createAssetMock.mockReset();
    getAssetByIdMock.mockReset();
    logActivityMock.mockReset();
  });

  it("accepts PNG logo uploads and returns an asset path", async () => {
    const png = createStorageService("image/png");
    const app = createApp(png);

    createAssetMock.mockResolvedValue(createAsset());

    const res = await request(app)
      .post("/api/orgs/organization-1/logo")
      .attach("file", Buffer.from("png"), "logo.png");

    expect(res.status).toBe(201);
    expect(res.body.contentPath).toBe("/api/assets/asset-1/content");
    expect(createAssetMock).toHaveBeenCalledTimes(1);
    expect(png.putFile).toHaveBeenCalledWith({
      orgId: "organization-1",
      namespace: "assets/orgs",
      originalFilename: "logo.png",
      contentType: "image/png",
      body: expect.any(Buffer),
    });
  });

  it("sanitizes SVG logo uploads before storing them", async () => {
    const svg = createStorageService("image/svg+xml");
    const app = createApp(svg);

    createAssetMock.mockResolvedValue({
      ...createAsset(),
      contentType: "image/svg+xml",
      originalFilename: "logo.svg",
    });

    const res = await request(app)
      .post("/api/orgs/organization-1/logo")
      .attach(
        "file",
        Buffer.from(
          "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'><script>alert(1)</script><a href='https://evil.example/'><circle cx='12' cy='12' r='10'/></a></svg>",
        ),
        "logo.svg",
      );

    expect(res.status).toBe(201);
    expect(svg.putFile).toHaveBeenCalledTimes(1);
    const stored = (svg.putFile as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(stored.contentType).toBe("image/svg+xml");
    expect(stored.originalFilename).toBe("logo.svg");
    const body = stored.body.toString("utf8");
    expect(body).toContain("<svg");
    expect(body).toContain("<circle");
    expect(body).not.toContain("<script");
    expect(body).not.toContain("onload=");
    expect(body).not.toContain("https://evil.example/");
  });

  it("allows logo uploads within the general attachment limit", async () => {
    const png = createStorageService("image/png");
    const app = createApp(png);
    createAssetMock.mockResolvedValue(createAsset());

    const file = Buffer.alloc(150 * 1024, "a");
    const res = await request(app)
      .post("/api/orgs/organization-1/logo")
      .attach("file", file, "within-limit.png");

    expect(res.status).toBe(201);
  });

  it("rejects logo files larger than the general attachment limit", async () => {
    const app = createApp(createStorageService());
    createAssetMock.mockResolvedValue(createAsset());

    const file = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, "a");
    const res = await request(app)
      .post("/api/orgs/organization-1/logo")
      .attach("file", file, "too-large.png");

    expect(res.status).toBe(422);
    expect(res.body.error).toBe(`Image exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
  });

  it("rejects unsupported image types", async () => {
    const app = createApp(createStorageService("text/plain"));
    createAssetMock.mockResolvedValue(createAsset());

    const res = await request(app)
      .post("/api/orgs/organization-1/logo")
      .attach("file", Buffer.from("not an image"), "note.txt");

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Unsupported image type: text/plain");
    expect(createAssetMock).not.toHaveBeenCalled();
  });

  it("rejects SVG image uploads that cannot be sanitized", async () => {
    const app = createApp(createStorageService("image/svg+xml"));
    createAssetMock.mockResolvedValue(createAsset());

    const res = await request(app)
      .post("/api/orgs/organization-1/logo")
      .attach("file", Buffer.from("not actually svg"), "logo.svg");

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("SVG could not be sanitized");
    expect(createAssetMock).not.toHaveBeenCalled();
  });
});

describe("GET and HEAD /api/assets/:assetId/content", () => {
  it("streams Rust bytes and headers on GET and preserves the same headers without a body on HEAD", async () => {
    const storage = createStorageService();
    const body = "repeatable-image-body";
    const read = vi.fn<RustAssetContentRead>().mockImplementation(async () => new Response(body, { headers: {
      "content-type": "image/png",
      "content-length": String(Buffer.byteLength(body)),
      "content-disposition": 'attachment; filename="logo.png"',
      "cache-control": "private, max-age=60",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
    } }));
    const app = createApp(storage, read);
    const first = await request(app).get("/api/assets/asset-1/content?download=1");
    const head = await request(app).head("/api/assets/asset-1/content?download=1");

    expect(first.status).toBe(200);
    expect(first.body).toEqual(Buffer.from(body));
    expect(head.status).toBe(200);
    expect(head.text).toBeUndefined();
    expect(head.headers).toMatchObject({
      "content-type": "image/png",
      "content-length": String(Buffer.byteLength(body)),
      "content-disposition": 'attachment; filename="logo.png"',
      "cache-control": "private, max-age=60",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
    });
    expect(read).toHaveBeenCalledTimes(2);
    for (const [, input, signal] of read.mock.calls) {
      expect(input).toEqual({ assetId: "asset-1", download: true, credential: { kind: "localImplicit" } });
      expect(signal.aborted).toBe(true);
    }
    expect(storage.getObject).not.toHaveBeenCalled();
    expect(getAssetByIdMock).not.toHaveBeenCalled();
  });

  it("sends a credential proof whose size is independent of the board's memberships", async () => {
    const storage = createStorageService();
    const token = "fixture-board-key";
    const read = vi.fn<RustAssetContentRead>().mockImplementation(async () => new Response("contents"));
    const actor: Request["actor"] = { type: "board", source: "board_key", userId: "user-1", keyId: "key-1" };
    for (const orgIds of [[], Array.from({ length: 32_000 }, () => "00112233-4455-6677-8899-aabbccddeeff")]) {
      const app = createApp(storage, read, { ...actor, orgIds });
      expect((await request(app).get("/api/assets/asset-1/content").set("Authorization", `Bearer ${token}`)).status)
        .toBe(200);
    }
    const proof = { assetId: "asset-1", download: false, credential: { kind: "bearerKey", tokenHash: hashBearerToken(token) } };
    expect(read.mock.calls.map(([, input]) => input)).toEqual([proof, proof]);
    expect(JSON.stringify(proof)).not.toContain(token);
    expect(Buffer.byteLength(JSON.stringify(proof))).toBeLessThan(180);
  });

  it("returns a Rust 404 with only error headers and uses no storage fallback", async () => {
    const storage = createStorageService();
    const read = vi.fn<RustAssetContentRead>().mockResolvedValue(Response.json({ error: "Asset not found" }, {
      status: 404, headers: { "content-disposition": "inline" },
    }));
    const res = await request(createApp(storage, read)).get("/api/assets/missing/content");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Asset not found" });
    expect(res.headers["content-disposition"]).toBeUndefined();
    expect(storage.getObject).not.toHaveBeenCalled();
  });

  it("fails closed when a private Foundation cannot serve the content command", async () => {
    const storage = createStorageService();
    const read = vi.fn<RustAssetContentRead>().mockRejectedValue(new Error("private bridge offline"));
    const res = await request(createApp(storage, read)).get("/api/assets/asset-1/content");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "Rust asset content is unavailable" });
    expect(storage.getObject).not.toHaveBeenCalled();
  });
});

describe("native Asset private-hop negative fence", () => {
  it("rejects all three legacy handlers before storage, reads, writes, or audit", async () => {
    const storage = createStorageService();
    const app = express();
    const key = "asset-negative-fence-test-key";
    app.use(nativeSessionAssertionMiddleware({ key }));
    app.use("/api", assetRoutes({} as any, storage));
    createAssetMock.mockClear();
    getAssetByIdMock.mockClear();
    logActivityMock.mockClear();
    for (const [method, target] of [
      ["POST", "/api/orgs/organization-1/assets/images"],
      ["POST", "/api/orgs/organization-1/logo"],
      ["GET", "/api/assets/asset-1/content"],
      ["HEAD", "/API/ASSETS/asset-1/CONTENT/"],
    ] as const) {
      const proof = signNativeSessionAssertion({ key, method, target, identity: { kind: "local_implicit" } });
      const result = await request(app)[method.toLowerCase() as "post" | "get" | "head"](target)
        .set("x-rudder-native-session-proof", proof);
      expect(result.status).toBe(404);
    }
    expect(createAssetMock).not.toHaveBeenCalled();
    expect(getAssetByIdMock).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
    expect(storage.putFile).not.toHaveBeenCalled();
    expect(storage.getObject).not.toHaveBeenCalled();
  });
});
