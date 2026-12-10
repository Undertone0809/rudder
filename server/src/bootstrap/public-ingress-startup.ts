import { randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import type { Server } from "node:http";
import { isIP } from "node:net";
import { localAgentJwtAuthSettings } from "../agent-auth-jwt.js";
import type { RudderAppHandle } from "../app.js";
import { betterAuthSessionCookieSettings } from "../auth/better-auth.js";
import type { Config } from "../config.js";
import type { LocalRuntimeOwnerKind } from "../local-runtime.js";
import type {
  RustBrowserSessionAuth,
  RustLocalAccountLifecycleOptions,
  RustNativeChatHost,
} from "../services/rust-public-ingress-config.js";
import type { RudderAppOptions } from "./types.js";

const PRIVATE_NODE_HOST = "127.0.0.1";

export async function bindPrivateNodeListener(server: Server, publicPort: number, requestedPort: number): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const listening = once(server, "listening");
    server.listen(0, PRIVATE_NODE_HOST);
    await listening;

    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Private Node listener did not bind a TCP port");
    // Leave neighboring public ports available when managed instances start together.
    if (Math.abs(address.port - publicPort) > 1 && Math.abs(address.port - requestedPort) > 1) {
      return address.port;
    }
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  throw new Error("Could not allocate a private loopback port away from the public listener");
}

export async function resolvePublicIngressBindHost(
  config: Config,
  localAccountAuth: boolean,
  runtimeOwnerKind?: LocalRuntimeOwnerKind | null,
): Promise<string> {
  if (config.rustPublicIngressMode !== "required") return config.host;
  const localImplicitAuth = process.env.RUDDER_DESKTOP_SMOKE_LOCAL_IMPLICIT_AUTH?.trim() === "1";
  if (config.deploymentMode === "local_trusted" && runtimeOwnerKind === "desktop" && !localAccountAuth && !localImplicitAuth) {
    throw new Error("Desktop local-trusted runtime requires Desktop account authentication");
  }
  const isLoopbackHost = (host: string) => host === "127.0.0.1" || host === "::1";
  if (config.deploymentMode === "local_trusted" && config.host.toLowerCase() !== "localhost" && !isLoopbackHost(config.host)) {
    throw new Error("Rust public ingress requires a loopback listener for local-trusted mode");
  }
  // Bind the resolved address once so the port check and Rust select the same
  // socket. Keep the configured host for URLs and private Host authorization.
  const bindHost = isIP(config.host) ? config.host : (await lookup(config.host)).address;
  if (config.deploymentMode === "local_trusted" && !isLoopbackHost(bindHost)) {
    throw new Error("Rust public ingress requires a loopback listener for local-trusted mode");
  }
  return bindHost;
}

export async function preparePublicIngressStartup(
  config: Config,
  publicPort: number,
  privateNodePort: number,
  localAccountAuth?: { sessionSecret: string; secureCookie?: boolean },
  runtimeOwnerKind?: LocalRuntimeOwnerKind | RustBrowserSessionAuth | null,
  localAccountLifecycle?: RustLocalAccountLifecycleOptions,
  nativeChatHost?: RustNativeChatHost,
  browserSessionAuth?: RustBrowserSessionAuth,
  publicBindHost?: string,
) {
  // Older native-auth callers passed the constructed browser issuer in the
  // fourth slot before runtime ownership was added. Accept that shape while
  // keeping the current explicit argument order for managed Desktop startup.
  const effectiveRuntimeOwnerKind = typeof runtimeOwnerKind === "string" ? runtimeOwnerKind : undefined;
  const effectiveBrowserSessionAuth = browserSessionAuth
    ?? (runtimeOwnerKind && typeof runtimeOwnerKind === "object" ? runtimeOwnerKind : undefined);
  if (localAccountAuth && effectiveBrowserSessionAuth) {
    if (effectiveBrowserSessionAuth.issuer !== "local_account"
      || effectiveBrowserSessionAuth.secret !== localAccountAuth.sessionSecret
      || effectiveBrowserSessionAuth.secureCookie !== (localAccountAuth.secureCookie ?? false)) {
      throw new Error("issuer settings disagree");
    }
  }
  const bindHost = publicBindHost
    ?? await resolvePublicIngressBindHost(config, Boolean(localAccountAuth), effectiveRuntimeOwnerKind);
  const enabled = config.rustPublicIngressMode === "required";
  const nodeListenHost = enabled ? PRIVATE_NODE_HOST : config.host;
  const nodeListenPort = enabled ? privateNodePort : publicPort;
  if (enabled && nodeListenPort === publicPort) throw new Error("Public ingress and private Node listener must use distinct ports");
  const apiHost = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
  const publicApiUrl = `http://${apiHost.includes(":") ? `[${apiHost}]` : apiHost}:${publicPort}`;
  const appOptions: Pick<RudderAppOptions, "rustFoundationActorEnvelopeKey" | "rustPublicIngressAuthKey" | "rustPublicIngress"> = {};
  if (enabled) {
    const authorizationKey = randomBytes(32).toString("hex");
    const identityAssertionKey = randomBytes(32).toString("hex");
    const agentJwt = localAgentJwtAuthSettings();
    const sessionAuth = localAccountAuth
      ? {
          kind: "local_account" as const,
          // index.ts passes required auth to the private WebSocket resolver whenever
          // localAccountAuth is configured, including local_trusted deployments.
          websocketCookieFallback: "session" as const,
          secret: localAccountAuth.sessionSecret,
          secureCookie: localAccountAuth.secureCookie ?? false,
          assertionKey: identityAssertionKey,
        }
      : config.deploymentMode === "authenticated"
        ? (() => {
            const settings = effectiveBrowserSessionAuth?.issuer === "better_auth"
              ? effectiveBrowserSessionAuth
              : betterAuthSessionCookieSettings(config);
            if (!settings.secret?.trim()) {
              throw new Error("Rust public ingress requires the configured Better Auth session secret");
            }
            return {
              kind: "better_auth" as const,
              secret: settings.secret,
              secureCookie: settings.secureCookie,
              assertionKey: identityAssertionKey,
            };
          })()
        : undefined;
    if (localAccountAuth && !localAccountAuth.sessionSecret.trim()) {
      throw new Error("Rust public ingress requires the Desktop account session secret");
    }
    appOptions.rustFoundationActorEnvelopeKey = config.rustFoundationActorEnvelopeKey ?? randomBytes(32).toString("hex");
    appOptions.rustPublicIngressAuthKey = authorizationKey;
    appOptions.rustPublicIngress = {
      listenAddr: `${bindHost.includes(":") ? `[${bindHost}]` : bindHost}:${publicPort}`,
      nodeUpstream: `http://${PRIVATE_NODE_HOST}:${nodeListenPort}`,
      authorizationKey,
      ...(effectiveRuntimeOwnerKind ? { runtimeReadinessId: randomUUID() } : {}),
      deploymentMode: config.deploymentMode,
      publicApiUrl,
      ...(config.authPublicBaseUrl ? { authPublicBaseUrl: config.authPublicBaseUrl } : {}),
      privateHostGate: {
        enabled: config.deploymentMode === "authenticated" && config.deploymentExposure === "private",
        allowedHostnames: config.allowedHostnames,
        bindHost: config.host,
      },
      trustedProxies: config.rustPublicIngressTrustedProxies,
      identityAuth: {
        assertionKey: identityAssertionKey,
        agentJwtSecret: agentJwt.secret,
        agentJwtIssuer: agentJwt.issuer,
        agentJwtAudience: agentJwt.audience,
        localImplicitEnabled: config.deploymentMode === "local_trusted"
          && !localAccountAuth
          && (effectiveRuntimeOwnerKind !== "desktop"
            || process.env.RUDDER_DESKTOP_SMOKE_LOCAL_IMPLICIT_AUTH?.trim() === "1"),
      },
      ...(sessionAuth ? { sessionAuth } : {}),
      ...(localAccountLifecycle ? { localAccountLifecycle } : {}),
      ...(nativeChatHost ? {
        nativeChatHost,
        scheduler: { enabled: config.heartbeatSchedulerEnabled, intervalMs: config.heartbeatSchedulerIntervalMs },
      } : {}),
      ...(effectiveBrowserSessionAuth ? { browserSessionAuth: effectiveBrowserSessionAuth } : {}),
      issueAssetStorage: config.storageProvider === "local_disk"
        ? {
            provider: "local_disk" as const,
            localDiskBaseDir: config.storageLocalDiskBaseDir,
          }
        : {
            provider: "s3" as const,
            bucket: config.storageS3Bucket,
            region: config.storageS3Region,
            ...(config.storageS3Endpoint ? { endpoint: config.storageS3Endpoint } : {}),
            prefix: config.storageS3Prefix,
            forcePathStyle: config.storageS3ForcePathStyle,
          },
    };
  }
  return {
    nodeListenHost, nodeListenPort, publicApiUrl, appOptions,
    onListening(app: RudderAppHandle, reject: (error: unknown) => void, ready: () => void) {
      return async () => {
        try {
          if (enabled) {
            if (!app.waitForPublicIngressReady || !app.publicIngressBaseUrl) {
              throw new Error("Explicit Rust public ingress did not provide its listener identity");
            }
            await app.waitForPublicIngressReady();
          }
          ready();
        } catch (error) { reject(error); }
      };
    },
  };
}
