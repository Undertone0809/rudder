import type { Db } from "@rudderhq/db";
import { authRequirementForDeploymentMode } from "@rudderhq/shared";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeSessionAssertionMiddleware } from "../auth/native-session-assertion.js";
import { accountSessionRequired } from "../middleware/account-session-required.js";
import { actorMiddleware } from "../middleware/auth.js";
import {
  errorHandler,
  httpLogger,
  markBrowserHttpRequestBodySensitive,
} from "../middleware/index.js";
import { logger } from "../middleware/logger.js";
import { privateHostnameGuard, resolvePrivateHostnameAllowSet } from "../middleware/private-hostname-guard.js";
import { createChatBackgroundRuntime } from "../routes/chat-background-runtime.js";
import { llmRoutes } from "../routes/llms.js";
import { publicIngressAuthRoutes } from "../routes/public-ingress-auth.js";
import {
  configuredOrganizationBrandingOrgIds,
  handoffOrganizationBrandingAuthorityInTransaction,
} from "../services/organization-branding-fence.js";
import {
  configuredProjectGoalMutationProjectIds,
  handoffProjectGoalMutationAuthorityInTransaction,
} from "../services/project-goal-mutation-fence.js";
import { rudderPluginService } from "../services/rudder-plugins.js";
import { createRustFoundationBridge } from "../services/rust-foundation-bridge.js";
import { workspaceWebPreviewRuntime } from "../services/workspace-web-preview.js";
import { applyUiBranding } from "../ui-branding.js";
import { registerApiRoutes } from "./register-api-routes.js";
import type { RudderAppOptions } from "./types.js";

export interface HttpAppHandle {
  app: express.Express;
  close(): Promise<void>;
  readonly publicIngressBaseUrl?: string | null;
  waitForPublicIngressReady?(): Promise<void>;
  settleAutomationChatTerminal?: import("../services/automation-chat-terminal-bridge.js").SettleAutomationChatTerminal;
}

export function resolveViteHmrPort(serverPort: number): number {
  if (serverPort <= 55_535) {
    return serverPort + 10_000;
  }
  return Math.max(1_024, serverPort - 10_000);
}

const nativeEmailAuthPaths = new Set([
  "/api/auth/sign-up/email",
  "/api/auth/sign-in/email",
  "/api/auth/sign-out",
]);

function isNativeEmailAuthRequest(method: string, requestTarget: string): boolean {
  if (method.toUpperCase() !== "POST") return false;

  let pathname: string;
  try {
    // Better Call resolves the original request URL with WHATWG URL semantics,
    // so query strings and dot segments are handled before route matching.
    pathname = new URL(requestTarget, "http://rudder-private.invalid").pathname;
  } catch {
    return false;
  }

  // Native ingress accepts up to four rounds of percent-encoded path aliases.
  // Apply the same bounded decoding before comparing the fixed route set.
  for (let pass = 0; pass < 4; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    if (decoded === pathname) break;
    pathname = decoded;
  }

  if (pathname.endsWith("/")) pathname = pathname.slice(0, -1);
  const asciiLowerPath = pathname.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
  return nativeEmailAuthPaths.has(asciiLowerPath);
}

export async function createHttpApp(
  db: Db,
  opts: RudderAppOptions,
): Promise<HttpAppHandle> {
  if (opts.rustPublicIngress && (opts.rustPublicIngress.authorizationKey !== opts.rustPublicIngressAuthKey
    || !opts.rustFoundationActorEnvelopeKey)) {
    throw new Error("Rust public ingress requires matching private authorization and explicit actor signing keys");
  }
  // Build the adapter before acquiring app resources so invalid or reused
  // keys fail startup without leaving a child process behind.
  const ingressAuthorization = opts.rustPublicIngressAuthKey
    ? publicIngressAuthRoutes({
      internalIngressAuthKey: opts.rustPublicIngressAuthKey,
      actorEnvelopeKey: opts.rustFoundationActorEnvelopeKey ?? "",
      db,
    })
    : null;
  const app = express();
  const previewOrigin = opts.workspacePreviewOrigin ?? `http://preview.localhost:${opts.serverPort}`;
  const workspacePreview = workspaceWebPreviewRuntime(db, {
    previewOrigin,
    requireLoopbackParent: !opts.workspacePreviewOrigin,
  });
  const chatBackgroundRuntime = createChatBackgroundRuntime();
  const rustFoundationBridge = createRustFoundationBridge({
    databaseUrl: opts.databaseUrl ?? "",
    mode: opts.rustFoundationMode,
    organizationBrandingMode: opts.rustOrganizationBrandingMode,
    projectGoalSetMode: opts.rustProjectGoalSetMode,
    binaryPath: opts.rustFoundationBinaryPath,
    actorEnvelopeKey: opts.rustFoundationActorEnvelopeKey,
    publicIngress: opts.rustPublicIngress,
  });
  let closeVite: (() => Promise<void>) | null = null;
  let closeInFlight: Promise<void> | null = null;
  const close = () => {
    if (closeInFlight) return closeInFlight;
    closeInFlight = Promise.resolve().then(async () => {
      const disposeVite = closeVite;
      closeVite = null;
      const results = await Promise.allSettled([
        Promise.resolve().then(() => chatBackgroundRuntime.close()),
        Promise.resolve().then(() => disposeVite?.()),
        Promise.resolve().then(() => rustFoundationBridge.close()),
      ]);
      const failures = results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => result.reason);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "HTTP app cleanup failed");
    });
    return closeInFlight;
  };
  const rollbackStartup = async (startupError: unknown): Promise<never> => {
    try {
      await close();
    } catch (cleanupError) {
      logger.error({ err: cleanupError, startupError }, "HTTP app startup rollback failed");
    }
    throw startupError;
  };
  if (rustFoundationBridge.requiresStartup) {
    try {
      await rustFoundationBridge.start(opts.reconcileStartupWorkspaceServices);
    } catch (error) {
      return rollbackStartup(error);
    }
  }
  const privateHostnameGateEnabled =
    opts.deploymentMode === "authenticated" && opts.deploymentExposure === "private";
  const privateHostnameAllowSet = resolvePrivateHostnameAllowSet({
    allowedHostnames: opts.allowedHostnames,
    bindHost: opts.bindHost,
  });

  // Preview capabilities are bearer secrets, so this Host-only branch runs
  // before the ordinary request logger and never mounts Rudder API/UI routes.
  app.use(async (req, res, next) => {
    if (await workspacePreview.handlePreviewHostRequest(req, res)) return;
    next();
  });
  app.use("/workspace-preview", (_req, res) => {
    res.status(404).type("text/plain").send("Not found");
  });

  // Validate and consume the private Rust session proof before body parsing.
  // This anchors proof freshness at Node ingress while retaining streaming
  // request bodies and the existing Express JSON limit.
  const nativeIdentityAssertionKey =
    opts.rustPublicIngress?.identityAuth?.assertionKey
      ?? opts.rustPublicIngress?.sessionAuth?.assertionKey;
  if (nativeIdentityAssertionKey) {
    app.use(nativeSessionAssertionMiddleware({
      key: nativeIdentityAssertionKey,
    }));
  }

  app.use(express.json({
    // Organization import/export payloads can inline full portable packages.
    limit: "10mb",
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody: Buffer }).rawBody = buf;
    },
  }));
  app.use(markBrowserHttpRequestBodySensitive);
  app.use(httpLogger);
  app.use(
    privateHostnameGuard({
      enabled: privateHostnameGateEnabled,
      allowedHostnames: opts.allowedHostnames,
      bindHost: opts.bindHost,
    }),
  );
  if (opts.rustPublicIngress) {
    // These POST routes are owned by the public Rust listener. Direct access
    // to Node's private loopback port must not retain a Better Auth writer or
    // even resolve its session before the wildcard handler is reached.
    app.use((req, res, next) => {
      if (isNativeEmailAuthRequest(req.method, req.originalUrl)) {
        res.status(404).json({ error: "API route not found" });
        return;
      }
      next();
    });
  }
  // When the managed Rust public listener is enabled, Node never grants its
  // local-trusted implicit Board actor to direct/private requests. The only
  // implicit identity is an explicit proof issued by Rust after loopback
  // listener and peer checks.
  const authRequirement = opts.rustPublicIngress
    ? "required"
    : opts.authRequirement ?? authRequirementForDeploymentMode(opts.deploymentMode);
  app.use(
    actorMiddleware(db, {
      deploymentMode: opts.deploymentMode,
      authRequirement,
      resolveSession: opts.resolveSession,
    }),
  );
  app.use(accountSessionRequired(authRequirement));
  if (ingressAuthorization) app.use("/api", ingressAuthorization);
  app.get("/api/auth/get-session", (req, res) => {
    if (req.actor.type !== "board" || !req.actor.userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    res.json({
      session: {
        id: `rudder:${req.actor.source}:${req.actor.userId}`,
        userId: req.actor.userId,
      },
      user: {
        id: req.actor.userId,
        email: null,
        name: req.actor.source === "local_implicit" ? "Local Board" : null,
      },
    });
  });
  if (opts.betterAuthHandler) {
    app.all("/api/auth/*authPath", opts.betterAuthHandler);
  }
  app.use(llmRoutes(db));
  try {
    await rudderPluginService(db, {
      deploymentMode: opts.deploymentMode,
      allowlists: opts.mcpDeploymentAllowlists ?? {
        httpOrigins: [],
        stdioCommands: [],
        stdioWorkingDirectories: [],
        stdioEnvironmentNames: [],
      },
      hostEnv: opts.mcpHostEnv ?? process.env,
    }).syncAllLocalApps();
    app.use(
      "/api",
      registerApiRoutes(
        db,
        opts,
        workspacePreview,
        chatBackgroundRuntime,
        rustFoundationBridge,
      ),
    );
  } catch (error) {
    return rollbackStartup(error);
  }
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API route not found" });
  });
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  if (opts.uiMode === "static") {
    try {
      const candidates = [
        path.resolve(__dirname, "../../ui-dist"),
        path.resolve(__dirname, "../../../ui/dist"),
      ];
      const uiDist = candidates.find((candidate) => fs.existsSync(path.join(candidate, "index.html")));
      if (uiDist) {
        const indexHtml = applyUiBranding(fs.readFileSync(path.join(uiDist, "index.html"), "utf-8"));
        app.use(express.static(uiDist));
        app.get(/.*/, (_req, res) => {
          res.status(200).set("Content-Type", "text/html").end(indexHtml);
        });
      } else {
        console.warn("[rudder] UI dist not found; running in API-only mode");
      }
    } catch (error) {
      return rollbackStartup(error);
    }
  }

  if (opts.uiMode === "vite-dev") {
    try {
      const uiRoot = path.resolve(__dirname, "../../../ui");
      const hmrPort = resolveViteHmrPort(opts.serverPort);
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        root: uiRoot,
        appType: "custom",
        server: {
          middlewareMode: true,
          hmr: {
            host: opts.bindHost,
            port: hmrPort,
            clientPort: hmrPort,
          },
          allowedHosts: privateHostnameGateEnabled ? Array.from(privateHostnameAllowSet) : undefined,
        },
      });
      closeVite = () => vite.close();

      app.use(vite.middlewares);
      app.get(/.*/, async (req, res, next) => {
        try {
          const templatePath = path.resolve(uiRoot, "index.html");
          const template = fs.readFileSync(templatePath, "utf-8");
          const html = applyUiBranding(await vite.transformIndexHtml(req.originalUrl, template));
          res.status(200).set({ "Content-Type": "text/html" }).end(html);
        } catch (err) {
          next(err);
        }
      });
    } catch (error) {
      return rollbackStartup(error);
    }
  }

  try {
    app.use(errorHandler);
    const organizationBrandingOrgIds = configuredOrganizationBrandingOrgIds();
    if (rustFoundationBridge.requiresStartup) {
      // Only explicitly selected organizations are handed off at startup.
      // With no allowlist, each organization is handed off on its first Rust
      // write through the authenticated route.
      await db.transaction(async (tx) => {
        if (rustFoundationBridge.organizationBrandingMode === "required" && organizationBrandingOrgIds.length > 0) {
          await handoffOrganizationBrandingAuthorityInTransaction(tx, organizationBrandingOrgIds);
        }
        if (rustFoundationBridge.projectGoalSetMode === "required") {
          await handoffProjectGoalMutationAuthorityInTransaction(
            tx,
            configuredProjectGoalMutationProjectIds(),
          );
        }
      });
    }
    return {
      app, close,
      settleAutomationChatTerminal: rustFoundationBridge.settleAutomationChatTerminal,
      get publicIngressBaseUrl() { return rustFoundationBridge.publicIngressBaseUrl ?? null; },
      waitForPublicIngressReady: () => rustFoundationBridge.waitForPublicIngressReady?.()
        ?? Promise.reject(new Error("Rust public ingress readiness is unavailable")),
    };
  } catch (error) {
    return rollbackStartup(error);
  }
}
