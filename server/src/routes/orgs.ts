import type { Db } from "@rudderhq/db";
import {
  copyOrganizationWorkspaceEntrySchema,
  createLibraryDocumentSchema,
  createOrganizationResourceSchema,
  createOrganizationSchema,
  createOrganizationWorkspaceDirectorySchema,
  createOrganizationWorkspaceFileSchema,
  createOrganizationWorkspaceWebPreviewSessionSchema,
  createWorkspaceBackupSchema,
  moveOrganizationWorkspaceEntrySchema,
  organizationIntelligenceProfilePurposeSchema,
  organizationPortabilityExportSchema,
  organizationPortabilityImportSchema,
  organizationPortabilityPreviewSchema,
  renameOrganizationWorkspaceEntrySchema,
  restoreLibraryDocumentRevisionSchema,
  restoreWorkspaceBackupSchema,
  updateLibraryDocumentSchema,
  updateOrganizationResourceSchema,
  updateOrganizationWorkspaceFileSchema,
  upsertOrganizationIntelligenceProfileSchema,
} from "@rudderhq/shared";
import { Router, type NextFunction, type Request, type Response } from "express";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { forbidden, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import {
  accessService,
  agentService,
  budgetService,
  documentService,
  logActivity,
  organizationExportJobService,
  organizationIntelligenceProfileService,
  organizationIntelligenceRuntimeChainService,
  organizationPortabilityService,
  organizationService,
  organizationSkillService,
  resourceCatalogService,
  secretService,
  workspaceBackupService,
} from "../services/index.js";
import { libraryEntryService } from "../services/library-entries.js";
import { sendOrganizationCatalogRead } from "../services/organization-catalog-read-bridge.js";
import { forwardRustOrganizationResourceMutation } from "../services/organization-resource-rust-authority.js";
import { organizationWorkspaceBrowserService } from "../services/organization-workspace-browser.js";
import { RustFoundationBridgeError, type RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { sendWorkspaceBackupRead } from "../services/workspace-backup-read-bridge.js";
import type { WorkspaceWebPreviewRuntime } from "../services/workspace-web-preview.js";
import type { StorageService } from "../storage/types.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import {
  assertOrganizationBrandingCreateAllowed,
  handoffRequiredOrganizationBranding,
  registerOrganizationRustFoundationRoutes,
  type OrganizationRouteOptions,
} from "./organization-rust-foundation-routes.js";
export type { RustFoundationProbeReceipt } from "./organization-rust-foundation-routes.js";

const EMBEDDED_IMAGE_DATA_URL_RE = /data:image\/[a-z0-9.+-]+(?:;[a-z0-9.+_-]+(?:=[a-z0-9.+_-]+)?)*,/i;
const EMBEDDED_IMAGE_DATA_URL_ERROR =
  "Embedded image data URLs are not allowed in Library files. Upload images as attachments or assets and reference their content URL instead.";
const ORGANIZATION_IMPORT_AUDIT_IDEMPOTENCY_NAMESPACE = "rudder:organization-import-audit:v1:";

function organizationImportAuditIdempotencyKey(
  req: Request,
  actor: ReturnType<typeof getActorInfo>,
  lane: "public-import" | "safe-import",
) {
  const requestKey = req.header("x-rudder-idempotency-key")?.trim();
  if (!requestKey) return undefined;

  const scope = JSON.stringify([lane, actor.actorType, actor.actorId, requestKey]);
  const digest = createHash("sha256").update(scope).digest("hex");
  return `${ORGANIZATION_IMPORT_AUDIT_IDEMPOTENCY_NAMESPACE}${digest}`;
}

function assertNoEmbeddedImageDataUrls(content: string) {
  if (EMBEDDED_IMAGE_DATA_URL_RE.test(content)) {
    throw unprocessable(EMBEDDED_IMAGE_DATA_URL_ERROR);
  }
}

function requestBrowserOrigin(req: Request) {
  const origin = req.header("origin")?.trim();
  if (origin) return origin;
  const referer = req.header("referer")?.trim();
  if (!referer) return "";
  try {
    return new URL(referer).origin;
  } catch {
    return "";
  }
}

type WorkspaceContentRange = { start: number; end: number };

function parseWorkspaceContentRange(value: string | undefined, byteSize: number): WorkspaceContentRange | "invalid" | null {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || byteSize <= 0) return "invalid";
  const [, startValue = "", endValue = ""] = match;
  if (!startValue && !endValue) return "invalid";

  if (!startValue) {
    const suffixLength = Number(endValue);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return "invalid";
    return {
      start: Math.max(0, byteSize - suffixLength),
      end: byteSize - 1,
    };
  }

  const start = Number(startValue);
  if (!Number.isSafeInteger(start) || start < 0 || start >= byteSize) return "invalid";
  const requestedEnd = endValue ? Number(endValue) : byteSize - 1;
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return "invalid";
  return {
    start,
    end: Math.min(requestedEnd, byteSize - 1),
  };
}

function isInlineWorkspaceContentType(contentType: string) {
  const normalized = contentType.toLowerCase();
  return normalized.startsWith("image/")
    || normalized.startsWith("video/")
    || normalized.startsWith("audio/")
    || normalized === "application/pdf";
}

export function organizationRoutes(
  db: Db,
  storage?: StorageService,
  workspacePreview?: WorkspaceWebPreviewRuntime,
  rustFoundationBridge?: RustFoundationBridge,
  options: OrganizationRouteOptions & { nativeResourceRoutes?: boolean } = {},
) {
  const router = Router();
  const svc = organizationService(db);
  const agents = agentService(db);
  const portability = organizationPortabilityService(db, storage, {
    organizationBrandingMode: rustFoundationBridge?.organizationBrandingMode,
    rustFoundationBridge,
  });
  const organizationSkills = organizationSkillService(db);
  const intelligenceProfiles = organizationIntelligenceProfileService(db);
  const access = accessService(db);
  const budgets = budgetService(db);
  const documents = documentService(db);
  const libraryEntries = libraryEntryService(db);
  const workspaceBrowser = organizationWorkspaceBrowserService(db);
  const workspaceBackups = workspaceBackupService(db);
  const exportJobs = organizationExportJobService();
  const secrets = secretService(db);
  const strictSecretsMode = process.env.RUDDER_SECRETS_STRICT_MODE === "true";
  const runtimeChain = organizationIntelligenceRuntimeChainService(db, { strictSecretsMode });

  function boardOrgId(req: Request) {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    assertBoard(req);
    return orgId;
  }

  function readableOrgId(req: Request) {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    if (req.actor.type !== "agent") assertBoard(req);
    return orgId;
  }

  // Preserve standalone legacy behavior; configured native public ingress owns
  // these paths directly and must never fall back through this router.
  if (!options.nativeResourceRoutes) {
    const resources = resourceCatalogService(db);

    router.get("/:orgId/resources", async (req, res) => {
      const orgId = readableOrgId(req);
      await sendOrganizationCatalogRead(res, rustFoundationBridge, req.actor, orgId, { operation: "resources" }, db);
    });

    router.get("/:orgId/intelligence-profiles", async (req, res) => {
      const orgId = boardOrgId(req);
      await sendOrganizationCatalogRead(res, rustFoundationBridge, req.actor, orgId, { operation: "intelligence-profiles" }, db);
    });

    router.post("/:orgId/resources", validate(createOrganizationResourceSchema), async (req, res) => {
      const orgId = boardOrgId(req);
      const resource = await resources.createOrganizationResource(orgId, req.body);
      await logActivity(db, {
        orgId,
        ...getActorInfo(req),
        action: "organization.resource.created",
        entityType: "organization_resource",
        entityId: resource.id,
        details: {
          name: resource.name,
          kind: resource.kind,
          locator: resource.locator,
        },
      });
      res.status(201).json(resource);
    });

    function resourceMutation(operation: "update" | "delete") {
      return async (req: Request, res: Response) => {
        const orgId = boardOrgId(req);
        const resourceId = req.params.resourceId as string;
        const rustResponse = await forwardRustOrganizationResourceMutation(
          db, rustFoundationBridge, req, orgId, resourceId, operation, operation === "update" ? req.body : {},
        );
        if (rustResponse) {
          res.status(rustResponse.status).type(rustResponse.contentType).send(rustResponse.body);
          return;
        }
        const resource = operation === "update"
          ? await resources.updateOrganizationResource(orgId, resourceId, req.body)
          : await resources.removeOrganizationResource(orgId, resourceId);
        if (!resource) {
          res.status(404).json({ error: "Resource not found" });
          return;
        }
        await logActivity(db, {
          orgId,
          ...getActorInfo(req),
          action: operation === "update" ? "organization.resource.updated" : "organization.resource.deleted",
          entityType: "organization_resource",
          entityId: resource.id,
          details: operation === "update" ? req.body : { name: resource.name },
        });
        res.json(resource);
      };
    }

    router.patch("/:orgId/resources/:resourceId", validate(updateOrganizationResourceSchema), resourceMutation("update"));
    router.delete("/:orgId/resources/:resourceId", resourceMutation("delete"));
  }

  async function assertCanManagePortability(req: Request, orgId: string, capability: "imports" | "exports") {
    assertCompanyAccess(req, orgId);
    if (req.actor.type === "board") return;
    if (!req.actor.agentId) throw forbidden("Agent authentication required");

    const actorAgent = await agents.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.orgId !== orgId) {
      throw forbidden("Agent key cannot access another organization");
    }
    if (actorAgent.role !== "ceo") {
      throw forbidden(`Only CEO agents can manage organization ${capability}`);
    }
  }

  async function assertCanWriteWorkspaceFile(req: Request, orgId: string) {
    assertCompanyAccess(req, orgId);
    if (req.actor.type === "board") return;
    if (!req.actor.agentId) throw forbidden("Agent authentication required");

    const actorAgent = await agents.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.orgId !== orgId) {
      throw forbidden("Agent key cannot access another organization");
    }
  }

  function isAgentProjectLibraryPath(parts: string[], safePath: string, mode: "directory" | "file") {
    return mode === "directory"
      ? safePath === "projects" || (parts[0] === "projects" && parts.length >= 2)
      : parts[0] === "projects" && parts.length >= 3;
  }

  function isAgentArtifactsFallbackPath(parts: string[], mode: "directory" | "file") {
    const dateSegment = parts[1] ?? "";
    const hasDateSegment = /^\d{4}-\d{2}-\d{2}$/.test(dateSegment);
    return mode === "directory"
      ? parts[0] === "artifacts" && hasDateSegment && parts.length >= 3
      : parts[0] === "artifacts" && hasDateSegment && parts.length >= 4;
  }

  function assertAgentLibraryProjectPath(req: Request, requestedPath: string, mode: "directory" | "file") {
    if (req.actor.type !== "agent") return;
    const rawPath = requestedPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    const rawParts = rawPath.split("/");
    const hasUnsafeSegment = rawParts.some((part) => part === "." || part === "..");
    const normalizedPath = path.posix.normalize(rawPath);
    const safePath = normalizedPath === "." ? "" : normalizedPath;
    const parts = safePath.split("/").filter(Boolean);
    const allowed = isAgentProjectLibraryPath(parts, safePath, mode) || isAgentArtifactsFallbackPath(parts, mode);
    if (hasUnsafeSegment || !allowed) {
      throw forbidden(
        "Agent Library file access is limited to `library:projects/<project-key>/...` or `library:artifacts/YYYY-MM-DD/<conversation-title>/...`",
      );
    }
  }

  router.get("/", async (req, res) => {
    assertBoard(req);
    const result = await svc.list();
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
      res.json(result);
      return;
    }
    const allowed = new Set(req.actor.orgIds ?? []);
    res.json(result.filter((organization) => allowed.has(organization.id)));
  });

  router.get("/stats", async (req, res) => {
    assertBoard(req);
    const allowed = req.actor.source === "local_implicit" || req.actor.isInstanceAdmin
      ? null
      : new Set(req.actor.orgIds ?? []);
    const stats = await svc.stats();
    if (!allowed) {
      res.json(stats);
      return;
    }
    const filtered = Object.fromEntries(Object.entries(stats).filter(([orgId]) => allowed.has(orgId)));
    res.json(filtered);
  });

  // Common malformed path when orgId is empty in "/api/orgs/{orgId}/issues".
  router.get("/issues", (_req, res) => {
    res.status(400).json({
      error: "Missing orgId in path. Use /api/orgs/{orgId}/issues.",
    });
  });

  router.get("/:orgId", async (req, res) => {
    const orgId = readableOrgId(req);
    const organization = await svc.getById(orgId);
    if (!organization) {
      res.status(404).json({ error: "Organization not found" });
      return;
    }
    res.json(organization);
  });

  router.get("/:orgId/library/documents", async (req, res) => {
    const orgId = readableOrgId(req);
    const result = await documents.listLibraryDocuments(orgId);
    res.json(result);
  });

  function logDocument(
    orgId: string,
    actor: ReturnType<typeof getActorInfo>,
    document: { id: string; title: string | null; latestRevisionNumber: number },
    action: string,
    restoredRevisionId?: string,
  ) {
    return logActivity(db, {
      orgId,
      ...actor,
      action,
      entityType: "document",
      entityId: document.id,
      details: {
        title: document.title,
        revisionNumber: document.latestRevisionNumber,
        ...(restoredRevisionId === undefined ? {} : { restoredRevisionId }),
      },
    });
  }

  router.post("/:orgId/library/documents", validate(createLibraryDocumentSchema), async (req, res) => {
    const orgId = boardOrgId(req);
    const actor = getActorInfo(req);
    const document = await documents.createLibraryDocument({
      orgId,
      title: req.body.title ?? null,
      format: req.body.format,
      body: req.body.body ?? "",
      changeSummary: req.body.changeSummary ?? null,
      createdByAgentId: actor.agentId ?? null,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    });
    await logDocument(orgId, actor, document, "library.document.created");
    res.status(201).json(document);
  });

  function readDocument(view: "document" | "revisions") {
    return async (req: Request, res: Response) => {
      const orgId = readableOrgId(req);
      const documentId = req.params.documentId as string;
      const document = await documents.getLibraryDocumentById(orgId, documentId);
      if (!document) {
        res.status(404).json({ error: "Library document not found" });
        return;
      }
      res.json(view === "document" ? document : await documents.listLibraryDocumentRevisions(orgId, documentId));
    };
  }

  router.get("/:orgId/library/documents/:documentId", readDocument("document"));

  router.get("/:orgId/library/entries/:entryId", async (req, res) => {
    const orgId = readableOrgId(req);
    const entry = await libraryEntries.getById(orgId, req.params.entryId as string);
    if (!entry) {
      res.status(404).json({ error: "Library entry not found" });
      return;
    }
    res.json(entry);
  });

  router.patch("/:orgId/library/documents/:documentId", validate(updateLibraryDocumentSchema), async (req, res) => {
    const orgId = boardOrgId(req);
    const documentId = req.params.documentId as string;
    const actor = getActorInfo(req);
    const document = await documents.updateLibraryDocument({
      orgId,
      documentId,
      title: req.body.title ?? null,
      format: req.body.format,
      body: req.body.body,
      changeSummary: req.body.changeSummary ?? null,
      baseRevisionId: req.body.baseRevisionId ?? null,
      createdByAgentId: actor.agentId ?? null,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    });
    if (!document) {
      res.status(404).json({ error: "Library document not found" });
      return;
    }
    await logDocument(orgId, actor, document, "library.document.updated");
    res.json(document);
  });

  router.get("/:orgId/library/documents/:documentId/revisions", readDocument("revisions"));

  router.post(
    "/:orgId/library/documents/:documentId/revisions/:revisionId/restore",
    validate(restoreLibraryDocumentRevisionSchema),
    async (req, res) => {
      const orgId = boardOrgId(req);
      const documentId = req.params.documentId as string;
      const revisionId = req.params.revisionId as string;
      const actor = getActorInfo(req);
      const document = await documents.restoreLibraryDocumentRevision({
        orgId,
        documentId,
        revisionId,
        changeSummary: req.body.changeSummary ?? null,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      });
      if (!document) {
        res.status(404).json({ error: "Library document revision not found" });
        return;
      }
      await logDocument(orgId, actor, document, "library.document.restored", revisionId);
      res.json(document);
    },
  );

  router.put(
    "/:orgId/intelligence-profiles/:purpose",
    validate(upsertOrganizationIntelligenceProfileSchema),
    async (req, res) => {
      const orgId = boardOrgId(req);
      const purpose = organizationIntelligenceProfilePurposeSchema.safeParse(req.params.purpose);
      if (!purpose.success) {
        res.status(404).json({ error: "Unknown intelligence profile purpose" });
        return;
      }

      const input = { ...req.body };
      if (input.status === "configured") {
        await runtimeChain.assertUsable(
          orgId,
          input.agentRuntimeType,
          input.agentRuntimeConfig ?? {},
        );
        input.lastVerifiedAt = new Date();
        input.lastError = null;
      }
      const profile = await intelligenceProfiles.upsert(orgId, purpose.data, input);
      await logActivity(db, {
        orgId,
        ...getActorInfo(req),
        action: "organization.intelligence_profile.updated",
        entityType: "organization_intelligence_profile",
        entityId: profile.id,
        details: {
          purpose: profile.purpose,
          agentRuntimeType: profile.agentRuntimeType,
          status: profile.status,
        },
      });
      res.json(profile);
    },
  );

  function workspacePath(req: Request) {
    return typeof req.query.path === "string" ? req.query.path : "";
  }

  async function listUntilDisconnect(req: Request, res: Response, list: (signal: AbortSignal) => Promise<unknown>) {
    const controller = new AbortController();
    const abortOnDisconnect = () => controller.abort();
    req.once("aborted", abortOnDisconnect);
    res.once("close", abortOnDisconnect);
    try {
      res.json(await list(controller.signal));
    } finally {
      req.off("aborted", abortOnDisconnect);
      res.off("close", abortOnDisconnect);
    }
  }

  router.get("/:orgId/workspace/files", async (req, res) => {
    const orgId = readableOrgId(req);
    const directoryPath = workspacePath(req);
    assertAgentLibraryProjectPath(req, directoryPath, "directory");
    await listUntilDisconnect(req, res, (signal) => workspaceBrowser.listFiles(orgId, directoryPath, signal));
  });

  router.get("/:orgId/workspace/file", async (req, res) => {
    const orgId = readableOrgId(req);
    const filePath = workspacePath(req);
    assertAgentLibraryProjectPath(req, filePath, "file");
    const result = await workspaceBrowser.readFile(orgId, filePath);
    res.json(result);
  });

  const sendWorkspaceFileContent = async (req: Request, res: Response, next: NextFunction) => {
    const orgId = readableOrgId(req);
    const filePath = workspacePath(req);
    assertAgentLibraryProjectPath(req, filePath, "file");
    const workspaceFile = await workspaceBrowser.resolveContentFile(orgId, filePath);
    if (!isInlineWorkspaceContentType(workspaceFile.contentType)) {
      res.status(415).json({ error: "Workspace file is not an inline preview" });
      return;
    }

    const range = parseWorkspaceContentRange(req.header("range"), workspaceFile.byteSize);
    res.setHeader("Content-Type", workspaceFile.contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (workspaceFile.contentType === "image/svg+xml") {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    }
    const safeFilename = workspaceFile.originalFilename.replace(/["\r\n]/g, "");
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename}"`);

    if (range === "invalid") {
      res.status(416);
      res.setHeader("Content-Range", `bytes */${workspaceFile.byteSize}`);
      res.setHeader("Content-Length", "0");
      res.end();
      return;
    }

    const start = range?.start ?? 0;
    const end = range?.end ?? Math.max(0, workspaceFile.byteSize - 1);
    const contentLength = workspaceFile.byteSize === 0 ? 0 : end - start + 1;
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${workspaceFile.byteSize}`);
    }
    res.setHeader("Content-Length", String(contentLength));
    if (req.method === "HEAD" || contentLength === 0) {
      res.end();
      return;
    }

    const stream = createReadStream(workspaceFile.resolvedPath, { start, end });
    stream.once("error", next);
    stream.pipe(res);
  };

  router.route("/:orgId/workspace/file/content")
    .get(sendWorkspaceFileContent)
    .head(sendWorkspaceFileContent);

  if (workspacePreview) {
    router.post(
      "/:orgId/workspace/web-preview-sessions",
      validate(createOrganizationWorkspaceWebPreviewSessionSchema),
      async (req, res) => {
        const orgId = boardOrgId(req);
        const session = await workspacePreview.createSession({
          orgId,
          entryPath: req.body.entryPath,
          networkMode: req.body.networkMode,
          htmlContent: req.body.htmlContent,
          parentOrigin: requestBrowserOrigin(req),
        });
        res.status(201).json(session);
      },
    );
  }

  router.get("/:orgId/workspace/mention-files", async (req, res) => {
    const orgId = boardOrgId(req);
    const query = typeof req.query.q === "string" ? req.query.q : "";
    const rawLimit = typeof req.query.limit === "string" ? Number.parseInt(req.query.limit, 10) : null;
    await listUntilDisconnect(req, res, async (signal) => ({
      entries: await workspaceBrowser.listMentionableFiles(orgId, {
        query,
        limit: Number.isFinite(rawLimit) ? rawLimit : null,
        signal,
      }),
    }));
  });

  function logWorkspaceChange(req: Request, orgId: string, action: string, details: Record<string, unknown>) {
    return logActivity(db, {
      orgId,
      ...getActorInfo(req),
      action,
      entityType: "organization",
      entityId: orgId,
      details,
    });
  }

  router.post("/:orgId/workspace/file", validate(createOrganizationWorkspaceFileSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    await assertCanWriteWorkspaceFile(req, orgId);
    assertAgentLibraryProjectPath(req, req.body.filePath, "file");
    const content = req.body.content ?? "";
    assertNoEmbeddedImageDataUrls(content);
    const result = await workspaceBrowser.createFile(orgId, req.body.filePath, content);
    await logWorkspaceChange(req, orgId, "organization.workspace_file.created", {
      path: result.filePath,
    });
    res.status(201).json(result);
  });

  router.post("/:orgId/workspace/directory", validate(createOrganizationWorkspaceDirectorySchema), async (req, res) => {
    const orgId = boardOrgId(req);
    const result = await workspaceBrowser.createDirectory(orgId, req.body.directoryPath);
    await logWorkspaceChange(req, orgId, "organization.workspace_directory.created", {
      path: result.path,
    });
    res.status(201).json(result);
  });

  router.patch("/:orgId/workspace/file", validate(updateOrganizationWorkspaceFileSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    await assertCanWriteWorkspaceFile(req, orgId);
    const filePath = workspacePath(req);
    assertAgentLibraryProjectPath(req, filePath, "file");
    assertNoEmbeddedImageDataUrls(req.body.content);
    const result = await workspaceBrowser.writeFile(
      orgId,
      filePath,
      req.body.content,
      req.body.expectedContent,
    );
    await organizationSkills.syncWorkspaceFileChange(orgId, result.filePath, req.body.content);
    await logWorkspaceChange(req, orgId, "organization.workspace_file.updated", {
      path: result.filePath,
    });
    res.json(result);
  });

  function changeWorkspaceEntry(operation: "rename" | "move" | "copy") {
    return async (req: Request, res: Response) => {
      const orgId = boardOrgId(req);
      const path = workspacePath(req);
      const { destinationDirectoryPath } = req.body;
      const result = operation === "rename"
        ? await workspaceBrowser.renameEntry(orgId, path, req.body.name)
        : operation === "move"
          ? await workspaceBrowser.moveEntry(orgId, path, destinationDirectoryPath)
          : await workspaceBrowser.copyEntry(orgId, path, destinationDirectoryPath);
      const action = operation === "rename" ? "organization.workspace_entry.renamed"
        : operation === "move" ? "organization.workspace_entry.moved" : "organization.workspace_entry.copied";
      await logWorkspaceChange(req, orgId, action, {
        previousPath: result.previousPath,
        path: result.path,
        ...(operation === "rename" ? {} : {
          destinationDirectoryPath: operation === "copy" ? destinationDirectoryPath ?? null : destinationDirectoryPath,
        }),
        isDirectory: result.isDirectory,
      });
      if (operation === "copy") res.status(201);
      res.json(result);
    };
  }

  router.patch("/:orgId/workspace/entry", validate(renameOrganizationWorkspaceEntrySchema), changeWorkspaceEntry("rename"));
  router.patch("/:orgId/workspace/entry/move", validate(moveOrganizationWorkspaceEntrySchema), changeWorkspaceEntry("move"));
  router.post("/:orgId/workspace/entry/copy", validate(copyOrganizationWorkspaceEntrySchema), changeWorkspaceEntry("copy"));

  router.delete("/:orgId/workspace/entry", async (req, res) => {
    const orgId = boardOrgId(req);
    const entryPath = workspacePath(req);
    const result = await workspaceBrowser.deleteEntry(orgId, entryPath);
    await logWorkspaceChange(req, orgId, "organization.workspace_entry.deleted", {
      path: result.path,
      isDirectory: result.isDirectory,
    });
    res.json(result);
  });

  router.delete("/:orgId/workspace/legacy-heartbeat-instructions", async (req, res) => {
    const orgId = boardOrgId(req);
    const result = await workspaceBrowser.deleteLegacyHeartbeatInstructions(orgId);
    await logWorkspaceChange(req, orgId, "organization.legacy_heartbeat_instructions.deleted", {
      deletedPaths: result.deleted.map((entry) => entry.path),
      deletedCount: result.deleted.length,
    });
    res.json(result);
  });

  if (rustFoundationBridge?.publicIngressEnabled !== true) router.get("/:orgId/workspace/backups", async (req, res) => {
    const orgId = boardOrgId(req);
    if (!rustFoundationBridge) {
      throw new RustFoundationBridgeError("request_failed", "Rust workspace backup list bridge is unavailable");
    }
    const response = await rustFoundationBridge.workspaceBackupList(req, orgId);
    if (response.status === 404) {
      let reason: unknown;
      try {
        reason = JSON.parse(response.body.toString("utf8")).reason;
      } catch {
        reason = undefined;
      }
      if (reason === "organization_not_found") {
        res.status(404).json({ error: "Organization not found" });
        return;
      }
    }
    if (response.status >= 500) {
      res.status(response.status).json({ error: "Internal server error" });
      return;
    }
    res.status(response.status).type(response.contentType).send(response.body);
  });

  router.post("/:orgId/workspace/backups", validate(createWorkspaceBackupSchema), async (req, res) => {
    const orgId = boardOrgId(req);
    const result = await workspaceBackups.create({
      orgId,
      triggerSource: req.body.triggerSource,
      createdByUserId: req.actor.type === "board" ? req.actor.userId ?? null : null,
    });
    await logActivity(db, {
      orgId,
      ...getActorInfo(req),
      action: result.status === "succeeded" ? "organization.workspace_backup.created" : "organization.workspace_backup.failed",
      entityType: "workspace_backup",
      entityId: result.id,
      details: {
        status: result.status,
        fileCount: result.fileCount,
        byteSize: result.byteSize,
        warnings: result.warnings,
        error: result.error,
        expiresAt: result.expiresAt,
      },
    });
    if (result.status === "failed") {
      res.status(500).json({ error: result.error ?? "Workspace backup failed", backup: result });
      return;
    }
    res.status(201).json(result);
  });

  if (rustFoundationBridge?.publicIngressEnabled !== true) {
    const readBackup = (operation: "files" | "file" | "download") => async (req: Request, res: Response) => {
      const orgId = boardOrgId(req);
      await sendWorkspaceBackupRead(req, res, rustFoundationBridge, orgId, {
        operation,
        backupId: req.params.backupId as string,
        path: operation === "download" ? "" : workspacePath(req),
      });
    };
    router.get("/:orgId/workspace/backups/:backupId/files", readBackup("files"));
    router.get("/:orgId/workspace/backups/:backupId/file", readBackup("file"));
    router.get("/:orgId/workspace/backups/:backupId/download", readBackup("download"));
  }

  router.post("/:orgId/workspace/backups/:backupId/restore", validate(restoreWorkspaceBackupSchema), async (req, res) => {
    const orgId = boardOrgId(req);
    const backupId = req.params.backupId as string;
    const result = await workspaceBackups.restore(orgId, backupId, {
      createdByUserId: req.actor.type === "board" ? req.actor.userId ?? null : null,
    });
    await logActivity(db, {
      orgId,
      ...getActorInfo(req),
      action: "organization.workspace_backup.restored",
      entityType: "workspace_backup",
      entityId: result.restoredBackup.id,
      details: {
        preRestoreBackupId: result.preRestoreBackup.id,
        fileCount: result.restoredBackup.fileCount,
        byteSize: result.restoredBackup.byteSize,
      },
    });
    res.json(result);
  });

  router.delete("/:orgId/workspace/backups/:backupId", async (req, res) => {
    const orgId = boardOrgId(req);
    const backupId = req.params.backupId as string;
    const result = await workspaceBackups.remove(orgId, backupId);
    await logActivity(db, {
      orgId,
      ...getActorInfo(req),
      action: "organization.workspace_backup.deleted",
      entityType: "workspace_backup",
      entityId: result.id,
      details: {
        fileCount: result.fileCount,
        byteSize: result.byteSize,
      },
    });
    res.json(result);
  });

  router.post("/:orgId/export", validate(organizationPortabilityExportSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const result = await portability.exportBundle(orgId, req.body);
    res.json(result);
  });

  function assertBoardImport(req: Request) {
    assertBoard(req);
    if (req.body.target.mode === "existing_organization") {
      assertCompanyAccess(req, req.body.target.orgId);
    }
  }

  async function safeImportOptions(req: Request) {
    const orgId = req.params.orgId as string;
    await assertCanManagePortability(req, orgId, "imports");
    if (req.body.target.mode === "existing_organization" && req.body.target.orgId !== orgId) {
      throw forbidden("Safe import route can only target the route organization");
    }
    if (req.body.collisionStrategy === "replace") {
      throw forbidden("Safe import route does not allow replace collision strategy");
    }
    return { mode: "agent_safe" as const, sourceOrganizationId: orgId };
  }

  async function applyImport(
    req: Request,
    res: Response,
    safeOptions?: Awaited<ReturnType<typeof safeImportOptions>>,
  ) {
    const actor = getActorInfo(req);
    const result = await portability.importBundle(
      req.body,
      req.actor.type === "board" ? req.actor.userId : null,
      safeOptions,
      req,
    );
    const orgId = result.organization.id;
    await handoffRequiredOrganizationBranding(db, rustFoundationBridge, orgId);
    await logActivity(db, {
      orgId,
      ...actor,
      action: "organization.imported",
      entityType: "organization",
      entityId: orgId,
      idempotencyKey: organizationImportAuditIdempotencyKey(req, actor, safeOptions ? "safe-import" : "public-import"),
      details: {
        include: req.body.include ?? null,
        agentCount: result.agents.length,
        warningCount: result.warnings.length,
        organizationAction: result.organization.action,
        ...(safeOptions ? { importMode: "agent_safe" } : {}),
      },
    });
    res.json(result);
  }

  router.post("/import/preview", validate(organizationPortabilityPreviewSchema), async (req, res) => {
    assertBoardImport(req);
    res.json(await portability.previewImport(req.body));
  });

  router.post("/import", validate(organizationPortabilityImportSchema), async (req, res) => {
    assertBoardImport(req);
    await applyImport(req, res);
  });

  router.post("/:orgId/exports/preview", validate(organizationPortabilityExportSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    await assertCanManagePortability(req, orgId, "exports");
    const preview = await portability.previewExport(orgId, req.body);
    res.json(preview);
  });

  router.post("/:orgId/exports/jobs", validate(organizationPortabilityExportSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    await assertCanManagePortability(req, orgId, "exports");
    const job = exportJobs.create(orgId, ({ signal, onProgress }) =>
      portability.exportBundle(orgId, req.body, { signal, onProgress })
    );
    res.status(202).json({ job });
  });

  function exportJob(operation: "get" | "cancel" | "result") {
    return async (req: Request, res: Response) => {
      const orgId = req.params.orgId as string;
      const jobId = req.params.jobId as string;
      await assertCanManagePortability(req, orgId, "exports");
      const job = exportJobs.get(jobId);
      if (!job || job.orgId !== orgId) {
        res.status(404).json({ error: "Export job not found" });
        return;
      }
      if (operation !== "result") {
        res.json(operation === "cancel" ? exportJobs.cancel(jobId) : job);
        return;
      }
      if (job.status !== "succeeded") {
        res.status(409).json({ error: "Export job is not ready" });
        return;
      }
      const result = exportJobs.getResult(jobId);
      if (!result) {
        res.status(404).json({ error: "Export result expired" });
        return;
      }
      res.json(result);
    };
  }

  router.get("/:orgId/exports/jobs/:jobId", exportJob("get"));
  router.delete("/:orgId/exports/jobs/:jobId", exportJob("cancel"));
  router.get("/:orgId/exports/jobs/:jobId/result", exportJob("result"));

  router.post("/:orgId/exports", validate(organizationPortabilityExportSchema), async (req, res) => {
    const orgId = req.params.orgId as string;
    await assertCanManagePortability(req, orgId, "exports");
    const result = await portability.exportBundle(orgId, req.body);
    res.json(result);
  });

  router.post("/:orgId/imports/preview", validate(organizationPortabilityPreviewSchema), async (req, res) => {
    const importOptions = await safeImportOptions(req);
    res.json(await portability.previewImport(req.body, importOptions));
  });

  router.post("/:orgId/imports/apply", validate(organizationPortabilityImportSchema), async (req, res) => {
    await applyImport(req, res, await safeImportOptions(req));
  });

  if (!options.nativeOrganizationWrites) {
    router.post("/", validate(createOrganizationSchema), async (req, res) => {
      assertBoard(req);
      if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin)) {
        throw forbidden("Instance admin required");
      }
      assertOrganizationBrandingCreateAllowed(rustFoundationBridge, req.body.brandColor);
      const organization = await svc.create({ ...req.body, analytics: { creationPath: "manual", isUserInitiated: true } });
      await handoffRequiredOrganizationBranding(db, rustFoundationBridge, organization.id);
      await access.ensureMembership(organization.id, "user", req.actor.userId ?? "local-board", "owner", "active");
      await logActivity(db, {
        orgId: organization.id,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "organization.created",
        entityType: "organization",
        entityId: organization.id,
        details: { name: organization.name },
      });
      if (organization.budgetMonthlyCents > 0) {
        await budgets.upsertPolicy(
          organization.id,
          {
            scopeType: "organization",
            scopeId: organization.id,
            amount: organization.budgetMonthlyCents,
            windowKind: "calendar_month_utc",
          },
          req.actor.userId ?? "board",
        );
      }
      res.status(201).json(organization);
    });

    router.post("/:orgId/archive", async (req, res) => {
      assertBoard(req);
      const orgId = req.params.orgId as string;
      assertCompanyAccess(req, orgId);
      const organization = await svc.archive(orgId);
      if (!organization) {
        res.status(404).json({ error: "Organization not found" });
        return;
      }
      await logActivity(db, {
        orgId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "organization.archived",
        entityType: "organization",
        entityId: orgId,
      });
      res.json(organization);
    });

    router.delete("/:orgId", async (req, res) => {
      assertBoard(req);
      const orgId = req.params.orgId as string;
      assertCompanyAccess(req, orgId);
      const organization = await svc.remove(orgId);
      if (!organization) {
        res.status(404).json({ error: "Organization not found" });
        return;
      }
      res.json({ ok: true });
    });
  }

  registerOrganizationRustFoundationRoutes(router, db, rustFoundationBridge, options);
  return router;
}
