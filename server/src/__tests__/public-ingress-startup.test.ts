import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RudderAppHandle } from "../app.js";
import { bindPrivateNodeListener, preparePublicIngressStartup, resolvePublicIngressBindHost } from "../bootstrap/public-ingress-startup.js";
import type { Config } from "../config.js";
import { createHttpServerShutdown } from "../runtime/http-server-shutdown.js";
import { RuntimeSupervisor, supervisedStart } from "../runtime/runtime-supervisor.js";

const { lookup } = vi.hoisted(() => ({
  lookup: vi.fn<(hostname: string) => Promise<{ address: string; family: number }>>(),
}));
vi.mock("node:dns/promises", () => ({ lookup }));
const config = (overrides: Partial<Config> = {}) => ({
  host: "127.0.0.1", deploymentMode: "local_trusted", deploymentExposure: "private", allowedHostnames: [], rustPublicIngressMode: "required",
  heartbeatSchedulerEnabled: true, heartbeatSchedulerIntervalMs: 30_000,
  storageProvider: "local_disk", storageLocalDiskBaseDir: "/tmp/rudder-test-storage", ...overrides,
}) as Config;
beforeEach(() => {
  lookup.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("explicit public ingress startup", () => {
  it("keeps the assigned socket open through startup and releases it after startup fails", async () => {
    const server = createHttpServer((_request, response) => response.writeHead(503, { Connection: "close" }).end());
    const supervisor = new RuntimeSupervisor();
    supervisor.own("private-node-listener-startup", createHttpServerShutdown(server));
    let privatePort: number | undefined;

    await expect(supervisedStart(supervisor, async () => {
      privatePort = await bindPrivateNodeListener(server, 54437, 54437);
      expect(Math.abs(privatePort - 54437)).toBeGreaterThan(1);
      expect(server.address()).toMatchObject({ address: "127.0.0.1", port: privatePort });
      const response = await fetch(`http://127.0.0.1:${privatePort}/api/health`);
      expect(response.status).toBe(503);
      expect(response.headers.get("connection")).toBe("close");
      throw new Error("app startup failed");
    })).rejects.toThrow("app startup failed");

    expect(server.listening).toBe(false);
    await expect(fetch(`http://127.0.0.1:${privatePort}/api/health`)).rejects.toThrow();
  });

  it("keeps the ordinary listener and app options when off", async () => {
    const ingress = await preparePublicIngressStartup(config({ host: "0.0.0.0", rustPublicIngressMode: "off" }), 3100, 43101);
    expect(ingress).toMatchObject({ nodeListenHost: "0.0.0.0", nodeListenPort: 3100, publicApiUrl: "http://localhost:3100", appOptions: {} });
    const ready = vi.fn();
    const reject = vi.fn();
    await ingress.onListening({} as RudderAppHandle, reject, ready)();
    expect(ready).toHaveBeenCalledOnce();
    expect(reject).not.toHaveBeenCalled();
  });

  it("passes scheduler settings only when starting a native execution host", async () => {
    vi.mocked(selectAvailablePort).mockResolvedValue(3101);
    const settings = config({
      heartbeatSchedulerEnabled: false, heartbeatSchedulerIntervalMs: 15_000,
    });
    const identityOnly = await preparePublicIngressStartup(settings, 3100);
    expect(identityOnly.appOptions.rustPublicIngress?.identityAuth).toBeDefined();
    expect(identityOnly.appOptions.rustPublicIngress?.scheduler).toBeUndefined();

    const withExecutionHost = await preparePublicIngressStartup(settings, 3100, undefined, undefined, undefined, {
      instanceId: "launcher-test", instanceRoot: "/tmp/rudder-test/instance", workspaceHome: "/tmp/rudder-test/workspaces",
      operatorHome: "/tmp/rudder-test", executableSearchPath: "", friendlyWorkspaceHome: false,
      deploymentMode: "local_trusted", deploymentExposure: "private", authRequirement: "optional",
      trustedOrigins: ["http://127.0.0.1:3100"],
    });
    expect(withExecutionHost.appOptions.rustPublicIngress?.scheduler).toEqual({ enabled: false, intervalMs: 15_000 });
  });

  it("passes the configured Issue asset provider to Rust public ingress", async () => {
    const localIngress = await preparePublicIngressStartup(config(), 3100, 43101);
    expect(localIngress.appOptions.rustPublicIngress?.issueAssetStorage).toEqual({
      provider: "local_disk",
      localDiskBaseDir: "/tmp/rudder-test-storage",
    });

    const s3Ingress = await preparePublicIngressStartup(config({
      storageProvider: "s3",
      storageS3Bucket: "rudder-test",
      storageS3Region: "us-east-2",
      storageS3Endpoint: "https://objects.example.test",
      storageS3Prefix: "rudder-assets",
      storageS3ForcePathStyle: true,
    }), 3100, 43101);
    expect(s3Ingress.appOptions.rustPublicIngress?.issueAssetStorage).toEqual({
      provider: "s3",
      bucket: "rudder-test",
      region: "us-east-2",
      endpoint: "https://objects.example.test",
      prefix: "rudder-assets",
      forcePathStyle: true,
    });
  });

  it("does not enable local implicit identity when Desktop explicitly disables native ingress", async () => {
    const ingress = await preparePublicIngressStartup(
      config({ rustPublicIngressMode: "off" }),
      3100, 43101,
      undefined,
      "desktop",
    );
    expect(ingress).toMatchObject({
      nodeListenHost: "127.0.0.1",
      nodeListenPort: 3100,
      appOptions: {},
    });
  });

  it("checks the local implicit bind and Desktop account before resource acquisition", async () => {
    await expect(resolvePublicIngressBindHost(config({ host: "0.0.0.0" }), false)).rejects.toThrow("loopback listener");
    await expect(resolvePublicIngressBindHost(config({ host: "board.example.test" }), false)).rejects.toThrow("loopback listener");
    expect(lookup).not.toHaveBeenCalled();
    await expect(resolvePublicIngressBindHost(config(), false, "desktop")).rejects.toThrow("Desktop account authentication");
    vi.stubEnv("RUDDER_DESKTOP_SMOKE_LOCAL_IMPLICIT_AUTH", "1");
    await expect(resolvePublicIngressBindHost(config(), false, "desktop")).resolves.toBe("127.0.0.1");
    await expect(resolvePublicIngressBindHost(config({ host: "::1" }), false)).resolves.toBe("::1");
    await expect(resolvePublicIngressBindHost(config({ host: "0.0.0.0", deploymentMode: "authenticated" }), false)).resolves.toBe("0.0.0.0");
  });

  it("pins an allowed hostname to its resolved address while preserving the public URL and Host gate", async () => {
    lookup.mockResolvedValueOnce({ address: "::1", family: 6 });
    const loopback = await preparePublicIngressStartup(config({ host: "localhost" }), 3100, 43101);
    expect(loopback.appOptions.rustPublicIngress).toMatchObject({ listenAddr: "[::1]:3100", nodeUpstream: "http://127.0.0.1:43101" });
    expect(loopback.publicApiUrl).toBe("http://localhost:3100");
    lookup.mockResolvedValueOnce({ address: "192.0.2.6", family: 4 });
    await expect(resolvePublicIngressBindHost(config({ host: "localhost" }), false)).rejects.toThrow("loopback listener");

    vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-test-server-secret");
    lookup.mockResolvedValueOnce({ address: "192.0.2.6", family: 4 });
    const host = "board.example.test";
    const authenticated = await preparePublicIngressStartup(config({ host, deploymentMode: "authenticated" }), 3100, 43101);
    expect(authenticated.publicApiUrl).toBe("http://board.example.test:3100");
    expect(authenticated.appOptions.rustPublicIngress).toMatchObject({
      listenAddr: "192.0.2.6:3100",
      identityAuth: { localImplicitEnabled: false },
      privateHostGate: { enabled: true, bindHost: host },
    });
  });

  it("separates private ports and authorization keys while preserving an explicit actor signer", async () => {
    const ingress = await preparePublicIngressStartup(config({ rustFoundationActorEnvelopeKey: "existing-actor-signer", rustPublicIngressTrustedProxies: "192.0.2.1,::1" }), 3100, 43101, undefined, "cli");
    expect(ingress.nodeListenHost).toBe("127.0.0.1");
    expect(ingress.nodeListenPort).toBe(43101);
    expect(ingress.appOptions.rustPublicIngress).toMatchObject({ listenAddr: "127.0.0.1:3100", nodeUpstream: "http://127.0.0.1:43101" });
    expect(ingress.appOptions.rustFoundationActorEnvelopeKey).toBe("existing-actor-signer");
    expect(ingress.appOptions.rustPublicIngressAuthKey).toMatch(/^[a-f0-9]{64}$/);
    expect(ingress.appOptions.rustPublicIngress?.authorizationKey).toBe(ingress.appOptions.rustPublicIngressAuthKey);
    expect(ingress.appOptions.rustPublicIngressAuthKey).not.toBe(ingress.appOptions.rustFoundationActorEnvelopeKey);
    expect(ingress.appOptions.rustPublicIngress?.trustedProxies).toBe("192.0.2.1,::1");
    expect(ingress.appOptions.rustPublicIngress?.sessionAuth).toBeUndefined();
    expect(ingress.appOptions.rustPublicIngress?.localAccountLifecycle).toBeUndefined();
    expect(ingress.appOptions.rustPublicIngress?.identityAuth).toMatchObject({
      localImplicitEnabled: true,
      assertionKey: expect.any(String),
    });
  });

  it("transports the constructed issuer without selecting a different policy", async () => {
    const descriptor = Object.freeze({ issuer: "local_account" as const, secret: " raw-issuer-secret ", secureCookie: true });
    const ingress = await preparePublicIngressStartup(config(), 3100, 43101, undefined, undefined, undefined, undefined, descriptor);
    expect(ingress.appOptions.rustPublicIngress?.browserSessionAuth).toBe(descriptor);
    const disabled = await preparePublicIngressStartup(config({ rustPublicIngressMode: "off" }), 3100, 43101, undefined, undefined, undefined, undefined, descriptor);
    expect(disabled.appOptions).toEqual({});
  });

  it("uses the constructed issuer for both Rust resolvers and rejects conflicting local handoffs", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "changed-after-issuer-construction");
    const descriptor = Object.freeze({ issuer: "better_auth" as const, secret: "original-issuer-secret", secureCookie: true,
      sessionCookieName: "__Secure-better-auth.session_token", dontRememberCookieName: "__Secure-better-auth.dont_remember",
      expiresIn: 604800, updateAge: 86400, disableSessionRefresh: false,
      trustedOrigins: Object.freeze(["https://rudder.example.test"]), disableSignUp: true, rateLimitEnabled: false });
    const ingress = await preparePublicIngressStartup(config({ deploymentMode: "authenticated" }), 3100, 43101, undefined, undefined, undefined, undefined, descriptor);
    expect(ingress.appOptions.rustPublicIngress?.sessionAuth).toMatchObject({
      kind: descriptor.issuer, secret: descriptor.secret, secureCookie: true,
    });
    await expect(preparePublicIngressStartup(config(), 3100, 43101, { sessionSecret: "different" }, undefined, undefined, undefined, descriptor))
      .rejects.toThrow("issuer settings disagree");
  });

  it("rejects a private upstream that uses the public port", async () => {
    await expect(preparePublicIngressStartup(config(), 65535, 65535)).rejects.toThrow("distinct ports");
  });

  it("requires the effective Better Auth session secret in authenticated native mode", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", undefined);
    vi.stubEnv("RUDDER_AGENT_JWT_SECRET", undefined);
    vi.stubEnv("RUDDER_PUBLIC_URL", undefined);
    await expect(preparePublicIngressStartup(config({ deploymentMode: "authenticated" }), 3100, 43101))
      .rejects.toThrow("configured Better Auth session secret");

    vi.stubEnv("BETTER_AUTH_SECRET", "exact-better-auth-secret");
    const ingress = await preparePublicIngressStartup(config({ deploymentMode: "authenticated" }), 3100, 43101);
    expect(ingress.appOptions.rustPublicIngress?.privateHostGate).toMatchObject({
      enabled: true,
      allowedHostnames: [],
      bindHost: "127.0.0.1",
    });
    expect(ingress.appOptions.rustPublicIngress?.sessionAuth).toMatchObject({
      kind: "better_auth",
      secret: "exact-better-auth-secret",
      secureCookie: false,
    });
    expect(ingress.appOptions.rustPublicIngress?.identityAuth?.localImplicitEnabled).toBe(false);
    expect(ingress.appOptions.rustPublicIngress?.sessionAuth?.websocketCookieFallback).toBeUndefined();
    expect(ingress.appOptions.rustPublicIngress?.localAccountLifecycle).toBeUndefined();
  });

  it("keeps the native private-host gate disabled for authenticated public exposure", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "exact-better-auth-secret");
    const ingress = await preparePublicIngressStartup(
      config({ deploymentMode: "authenticated", deploymentExposure: "public", allowedHostnames: ["board.example.test"] }),
      3100, 43101,
    );
    expect(ingress.appOptions.rustPublicIngress?.privateHostGate).toMatchObject({
      enabled: false,
      allowedHostnames: ["board.example.test"],
      bindHost: "127.0.0.1",
    });
  });

  it("requires Desktop's separate session secret and passes the exact local-cookie mode", async () => {
    await expect(preparePublicIngressStartup(config(), 3100, 43101, undefined, "desktop"))
      .rejects.toThrow("Desktop account authentication");

    await expect(preparePublicIngressStartup(config(), 3100, 43101, { sessionSecret: "   " }))
      .rejects.toThrow("Desktop account session secret");

    const ingress = await preparePublicIngressStartup(config(), 3100, 43101, {
      sessionSecret: "desktop-session-secret",
      secureCookie: true,
    }, "desktop");
    expect(ingress.appOptions.rustPublicIngress?.sessionAuth).toMatchObject({
      kind: "local_account",
      secret: "desktop-session-secret",
      secureCookie: true,
      websocketCookieFallback: "session",
    });
    expect(ingress.appOptions.rustPublicIngress?.identityAuth?.localImplicitEnabled).toBe(false);
    expect(ingress.nodeListenHost).toBe("127.0.0.1");

    vi.stubEnv("RUDDER_DESKTOP_SMOKE_LOCAL_IMPLICIT_AUTH", "1");
    const smokeIngress = await preparePublicIngressStartup(config(), 3100, 43101, undefined, "desktop");
    expect(smokeIngress.appOptions.rustPublicIngress?.identityAuth?.localImplicitEnabled).toBe(true);
  });

  it("waits for public readiness before reporting the listener and rejects missing identity", async () => {
    const ingress = await preparePublicIngressStartup(config(), 3100, 43101);
    let release!: () => void;
    const readiness = new Promise<void>((resolve) => { release = resolve; });
    const ready = vi.fn();
    const reject = vi.fn();
    const app = { publicIngressBaseUrl: "http://127.0.0.1:3100", waitForPublicIngressReady: () => readiness } as RudderAppHandle;
    const pending = ingress.onListening(app, reject, ready)();
    expect(ready).not.toHaveBeenCalled();
    release();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
    await ingress.onListening({} as RudderAppHandle, reject, ready)();
    expect(reject).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("listener identity") }));
    expect(ready).toHaveBeenCalledOnce();
  });

  it("propagates readiness failure without reporting an alternate listener", async () => {
    const ingress = await preparePublicIngressStartup(config({ host: "::1" }), 3100, 43101);
    expect(ingress.publicApiUrl).toBe("http://[::1]:3100");
    const failure = new Error("upstream unavailable");
    const ready = vi.fn();
    const reject = vi.fn();
    await ingress.onListening({ publicIngressBaseUrl: "http://[::1]:3100", waitForPublicIngressReady: () => Promise.reject(failure) } as RudderAppHandle, reject, ready)();
    expect(reject).toHaveBeenCalledWith(failure);
    expect(ready).not.toHaveBeenCalled();
  });
});

describe("bounded listener port selection", () => {
  it("skips an occupied port on loopback without enumerating interfaces", async () => {
    const { selectAvailablePort: selectRealPort } = await vi.importActual<typeof import("../bootstrap/port-selection.js")>(
      "../bootstrap/port-selection.js",
    );
    const networkInterfaces = vi.spyOn(os, "networkInterfaces");
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(0, "127.0.0.1", resolve);
    });
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Expected an occupied TCP port");

    try {
      const selected = await selectRealPort(address.port, "127.0.0.1");
      expect(selected).not.toBe(address.port);
      expect(selected).toBeGreaterThan(0);
      expect(networkInterfaces).not.toHaveBeenCalled();
    } finally {
      networkInterfaces.mockRestore();
      await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("propagates an unavailable listener address instead of searching unrelated interfaces", async () => {
    const { selectAvailablePort: selectRealPort } = await vi.importActual<typeof import("../bootstrap/port-selection.js")>(
      "../bootstrap/port-selection.js",
    );
    await expect(selectRealPort(0, "192.0.2.123")).rejects.toMatchObject({ code: "EADDRNOTAVAIL" });
  });
});
