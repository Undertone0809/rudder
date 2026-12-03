import type { Db } from "@rudderhq/db";
import {
  createMcpConnectionSchema,
  mcpConnectionAccessModeSchema,
  mcpConnectionScopeSchema,
  mcpGitHubPatSchema,
  mcpOAuthCallbackSchema,
  mcpOAuthStartSchema,
  updateMcpConnectionSchema,
} from "@rudderhq/shared";
import { Router, type Request } from "express";
import { z } from "zod";
import { forbidden, unprocessable } from "../errors.js";
import { markHttpRequestBodySensitive } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import {
  accessService,
  managedMcpBindingService,
  managedMcpConnectionService,
  managedMcpOAuthService,
} from "../services/index.js";
import type { ManagedMcpConnectionServiceOptions } from "../services/mcp/managed-connections.js";
import { managedMcpRuntimeService, type ManagedMcpRuntimeTool } from "../services/mcp/managed-runtime.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { managedMcpRuntimeRoutes } from "./managed-mcp-runtime.js";

const updateAccessModeSchema = z.object({
  accessMode: mcpConnectionAccessModeSchema,
}).strict();
const ensureOfficialProviderSchema = z.object({
  accessMode: mcpConnectionAccessModeSchema.optional(),
  pat: mcpGitHubPatSchema.optional(),
  scope: mcpConnectionScopeSchema,
  ownerAgentId: z.string().uuid().optional().nullable(),
}).strict();
const reconnectMcpConnectionSchema = z.object({
  pat: mcpGitHubPatSchema.optional(),
}).strict();
const reauthorizeAccessSchema = z.object({
  accessMode: z.enum(["read_only", "read_write"]),
}).strict();

export interface ManagedMcpConnectionRoutesOptions
  extends ManagedMcpConnectionServiceOptions {
  serverPort: number;
  authPublicBaseUrl?: string | null;
  rustFoundationBridge?: Pick<RustFoundationBridge, "listManagedMcpTools">;
}

export function managedMcpConnectionRoutes(
  db: Db,
  options: ManagedMcpConnectionRoutesOptions,
) {
  const router = Router();
  let svc!: ReturnType<typeof managedMcpConnectionService>;
  const oauth = managedMcpOAuthService(db, {
    deploymentMode: options.deploymentMode,
    serverPort: options.serverPort,
    authPublicBaseUrl: options.authPublicBaseUrl,
    allowlists: options.allowlists,
    dnsLookup: options.dnsLookup,
    refreshConnectionTools: (orgId, connectionId, actor) =>
      svc.refreshTools(orgId, connectionId, actor),
  });
  svc = managedMcpConnectionService(db, {
    ...options,
    createOAuthCredential: (orgId, connectionId) =>
      oauth.createCredential(orgId, connectionId),
  });
  const runtime = {
    ...managedMcpRuntimeService(db, {
      openClient: (orgId, connectionId, accessMode) =>
        svc.openRuntimeClient(orgId, connectionId, accessMode),
      requireUsableGrant: (orgId, connectionId, executor) =>
        oauth.requireUsableGrant(orgId, connectionId, executor),
    }),
    async listTools(actor: Request["actor"], bindingId: string) {
      const result = await options.rustFoundationBridge?.listManagedMcpTools?.(
        actor, bindingId, options.deploymentMode === "local_trusted",
      );
      if (result?.status === 403) throw forbidden("Managed MCP binding is unavailable");
      if (result?.status !== 200) throw new Error("Rust Managed MCP catalog is unavailable");
      const tools = JSON.parse(result.body.toString("utf8")) as ManagedMcpRuntimeTool[];
      return tools.sort((left, right) => left.name.localeCompare(right.name));
    },
  };
  const access = accessService(db);
  const bindings = managedMcpBindingService(db);
  router.use(managedMcpRuntimeRoutes(runtime));

  function assertCanRead(req: Request, orgId: string) {
    assertBoard(req);
    assertCompanyAccess(req, orgId);
  }

  async function assertCanManage(req: Request, orgId: string) {
    assertCanRead(req, orgId);
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    const userId = req.actor.userId;
    if (!userId) throw forbidden("Organization owner access required");
    const membership = await access.getMembership(orgId, "user", userId);
    if (
      !membership
      || membership.status !== "active"
      || membership.membershipRole !== "owner"
    ) {
      throw forbidden("Organization owner access required");
    }
  }

  function mutationActor(req: Request) {
    return {
      userId: req.actor.userId ?? "board",
      agentId: null,
    };
  }

  function oauthActor(req: Request) {
    return {
      userId: req.actor.userId ?? null,
      isInstanceAdmin: req.actor.isInstanceAdmin === true,
      localImplicit: req.actor.source === "local_implicit",
    };
  }

  router.use("/orgs/:orgId/mcp/connections", (req, _res, next) => {
    markHttpRequestBodySensitive(req);
    next();
  });
  router.use("/orgs/:orgId/mcp/providers/:provider/connect", (req, _res, next) => {
    markHttpRequestBodySensitive(req);
    next();
  });

  router.get("/orgs/:orgId/mcp/providers", (req, res) => {
    const orgId = req.params.orgId as string;
    assertCanRead(req, orgId);
    res.json(svc.catalog());
  });

  router.post(
    "/orgs/:orgId/mcp/providers/:provider/connect",
    validate(ensureOfficialProviderSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const provider = z.enum(["supabase", "linear", "notion", "github"])
        .parse(req.params.provider);
      await assertCanManage(req, orgId);
      if (provider === "github" && !req.body.pat) {
        throw unprocessable("GitHub connections require a personal access token");
      }
      const connection = await svc.ensureOfficial(
        orgId,
        provider,
        {
          scope: req.body.scope,
          ownerAgentId: req.body.ownerAgentId ?? null,
          accessMode: req.body.accessMode,
          ...(provider === "github" ? { pat: req.body.pat } : {}),
        },
        mutationActor(req),
      );
      if (provider === "github") {
        await svc.refreshTools(orgId, connection.id, mutationActor(req));
        res.json(await svc.get(orgId, connection.id));
        return;
      }
      res.json(connection);
    },
  );

  router.get("/orgs/:orgId/mcp/connections", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCanRead(req, orgId);
    res.json(await svc.list(orgId));
  });

  router.get("/orgs/:orgId/mcp/provider-status", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCanRead(req, orgId);
    res.json(await bindings.listProviderAvailability(orgId));
  });

  router.get("/orgs/:orgId/mcp/connections/:connectionId", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCanRead(req, orgId);
    res.json(await svc.get(orgId, req.params.connectionId as string));
  });

  router.get(
    "/mcp/oauth/callback",
    async (req, res) => {
      res.set({
        "Cache-Control": "no-store",
        Pragma: "no-cache",
        "Referrer-Policy": "no-referrer",
      });
      res.json(await oauth.callback(mcpOAuthCallbackSchema.parse({
        state: req.query.state,
        code: req.query.code,
        error: req.query.error,
        errorDescription: req.query.error_description,
        iss: req.query.iss,
      })));
    },
  );

  router.post(
    "/orgs/:orgId/mcp/connections",
    validate(createMcpConnectionSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      await assertCanManage(req, orgId);
      const created = await svc.create(orgId, req.body, mutationActor(req));
      res.status(201).json(created);
    },
  );

  router.patch(
    "/orgs/:orgId/mcp/connections/:connectionId",
    validate(updateMcpConnectionSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const connection = await svc.get(orgId, connectionId);
      if (connection.provider === "github") {
        throw unprocessable(
          "GitHub connections must be updated through provider-specific operations",
        );
      }
      const updated = await svc.update(orgId, connectionId, req.body, mutationActor(req));
      res.json(updated);
    },
  );

  router.patch(
    "/orgs/:orgId/mcp/connections/:connectionId/access-mode",
    validate(updateAccessModeSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const updated = await svc.update(
        orgId,
        connectionId,
        { accessMode: req.body.accessMode },
        mutationActor(req),
        { allowCuratedAccessMode: true },
      );
      if (
        updated.provider !== "custom"
        && updated.status === "active"
        && updated.enabled
      ) {
        await svc.refreshTools(orgId, connectionId, mutationActor(req));
      }
      res.json(updated);
    },
  );

  router.get(
    "/orgs/:orgId/mcp/connections/:connectionId/tools",
    async (req, res) => {
      const orgId = req.params.orgId as string;
      assertCanRead(req, orgId);
      res.json(await svc.listTools(orgId, req.params.connectionId as string));
    },
  );

  router.post(
    "/orgs/:orgId/mcp/connections/:connectionId/oauth/start",
    validate(mcpOAuthStartSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const connection = await svc.get(orgId, connectionId);
      if (connection.provider === "github") {
        throw unprocessable(
          "GitHub connections use personal access tokens and do not support managed OAuth",
        );
      }
      res.status(201).json(await oauth.start(
        orgId,
        connectionId,
        oauthActor(req),
      ));
    },
  );

  router.post(
    "/orgs/:orgId/mcp/connections/:connectionId/upgrade-account-access",
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const candidate = await svc.prepareSupabaseAccountUpgrade(
        orgId,
        connectionId,
        mutationActor(req),
      );
      res.status(201).json(await oauth.start(
        orgId,
        candidate.id,
        oauthActor(req),
      ));
    },
  );

  router.post(
    "/orgs/:orgId/mcp/connections/:connectionId/reauthorize-access",
    validate(reauthorizeAccessSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const connection = await svc.get(orgId, connectionId);
      if (connection.provider === "github") {
        throw unprocessable(
          "GitHub connections use personal access tokens and do not support managed OAuth",
        );
      }
      res.status(201).json(await oauth.start(
        orgId,
        connectionId,
        oauthActor(req),
        { requestedAccessMode: req.body.accessMode },
      ));
    },
  );

  router.get(
    "/orgs/:orgId/mcp/connections/:connectionId/oauth/grant",
    async (req, res) => {
      const orgId = req.params.orgId as string;
      assertCanRead(req, orgId);
      res.json(await oauth.getGrantSummary(
        orgId,
        req.params.connectionId as string,
      ));
    },
  );

  router.post(
    "/orgs/:orgId/mcp/connections/:connectionId/refresh-tools",
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const tools = await svc.refreshTools(orgId, connectionId, mutationActor(req));
      res.json(tools);
    },
  );

  router.post(
    "/orgs/:orgId/mcp/connections/:connectionId/reconnect",
    validate(reconnectMcpConnectionSchema),
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const connection = await svc.get(orgId, connectionId);
      if (connection.provider === "custom") {
        res.json(await svc.reconnect(orgId, connectionId, mutationActor(req)));
        return;
      }
      if (connection.provider === "github") {
        if (!req.body.pat) {
          throw unprocessable("GitHub reconnection requires a personal access token");
        }
        await svc.reconnect(
          orgId,
          connectionId,
          mutationActor(req),
          { githubPat: req.body.pat },
        );
        await svc.refreshTools(orgId, connectionId, mutationActor(req));
        res.json(await svc.get(orgId, connectionId));
        return;
      }
      res.status(201).json(await oauth.start(orgId, connectionId, oauthActor(req)));
    },
  );

  router.post(
    "/orgs/:orgId/mcp/connections/:connectionId/disconnect",
    async (req, res) => {
      const orgId = req.params.orgId as string;
      const connectionId = req.params.connectionId as string;
      await assertCanManage(req, orgId);
      const connection = await svc.get(orgId, connectionId);
      res.json(connection.provider === "custom" || connection.provider === "github"
        ? await svc.disconnect(orgId, connectionId, mutationActor(req))
        : await oauth.revoke(orgId, connectionId, oauthActor(req)));
    },
  );

  return router;
}
