import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startManagedLocalServer } from "../index.js";
import { resolveLocalRuntimePaths } from "../local-runtime.js";
import { serverVersion } from "../version.js";

describe("local runtime version takeover", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { ownerKind: "cli", nativeRequired: false, firstSend: false, version: "0.0.0-active-run", expected: "already running version 0.0.0-active-run", capabilityPath: null },
    { ownerKind: "cli", nativeRequired: true, firstSend: false, version: serverVersion, expected: null, capabilityPath: "/healthz" },
    { ownerKind: "desktop", nativeRequired: true, firstSend: false, version: serverVersion, expected: "does not provide Rust Native Chat", capabilityPath: "/api/native-chat/capabilities" },
    { ownerKind: "desktop", nativeRequired: true, firstSend: true, version: serverVersion, expected: null, capabilityPath: "/api/native-chat/capabilities" },
  ] as const)("uses the $ownerKind attach contract with firstSend=$firstSend and version=$version", async ({ ownerKind, nativeRequired, firstSend, version, expected, capabilityPath }) => {
    const previousIngressMode = process.env.RUDDER_RUST_PUBLIC_INGRESS_MODE;
    process.env.RUDDER_RUST_PUBLIC_INGRESS_MODE = nativeRequired ? "required" : "off";
    const previousHome = process.env.RUDDER_HOME;
    const previousInstanceId = process.env.RUDDER_INSTANCE_ID;
    const previousLocalEnv = process.env.RUDDER_LOCAL_ENV;
    const home = await mkdtemp(path.join(tmpdir(), "rudder-runtime-version-guard."));
    const oldVersion = version;
    const runtimeOwnerKind = ownerKind === "cli" ? "desktop" : "cli";
    const requests: Array<string | undefined> = [];
    const healthServer = createServer((request, response) => {
      requests.push(request.url);
      response.setHeader("content-type", "application/json");
      if (request.url === "/healthz") {
        response.end(JSON.stringify({ schema: "rudder.native.server.health.v1", component: "server-foundation", status: "ok" }));
        return;
      }
      if (request.url === "/api/native-chat/capabilities") {
        response.end(JSON.stringify({ executionAuthority: "native_rust", firstSend }));
        return;
      }
      response.end(JSON.stringify({
        status: "ok",
        version: oldVersion,
        instanceId: "default",
        localEnv: "prod_local",
        runtimeOwnerKind,
        activeRunCount: 1,
      }));
    });

    process.env.RUDDER_HOME = home;
    process.env.RUDDER_INSTANCE_ID = "default";
    process.env.RUDDER_LOCAL_ENV = "prod_local";
    await new Promise<void>((resolve, reject) => {
      healthServer.once("error", reject);
      healthServer.listen(0, "127.0.0.1", resolve);
    });
    const address = healthServer.address();
    if (!address || typeof address === "string") throw new Error("Test health server did not expose a TCP address.");
    const apiUrl = `http://127.0.0.1:${address.port}`;
    const paths = resolveLocalRuntimePaths("default");
    await mkdir(paths.runtimeDir, { recursive: true });
    await writeFile(paths.descriptorPath, `${JSON.stringify({
      instanceId: "default",
      localEnv: "prod_local",
      pid: process.pid,
      listenPort: address.port,
      apiUrl,
      version: oldVersion,
      ownerKind: runtimeOwnerKind,
      startedAt: new Date().toISOString(),
      activeRunCount: 1,
    })}\n`, "utf8");
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    try {
      const attach = startManagedLocalServer({ ownerKind, takeoverOnVersionMismatch: false });
      if (expected) {
        await expect(attach).rejects.toThrow(expected);
      } else {
        await expect(attach).resolves.toMatchObject({ apiUrl, runtime: { mode: "attached", ownerKind: runtimeOwnerKind } });
      }
      const capabilityRequests = requests.filter((url) => url !== "/api/health");
      expect(capabilityRequests).toEqual(capabilityPath ? [capabilityPath] : []);
      expect(killSpy.mock.calls.some(([, signal]) => signal === "SIGTERM")).toBe(false);
    } finally {
      await new Promise<void>((resolve) => healthServer.close(() => resolve()));
      await rm(home, { recursive: true, force: true });
      if (previousIngressMode === undefined) delete process.env.RUDDER_RUST_PUBLIC_INGRESS_MODE;
      else process.env.RUDDER_RUST_PUBLIC_INGRESS_MODE = previousIngressMode;
      if (previousHome === undefined) delete process.env.RUDDER_HOME;
      else process.env.RUDDER_HOME = previousHome;
      if (previousInstanceId === undefined) delete process.env.RUDDER_INSTANCE_ID;
      else process.env.RUDDER_INSTANCE_ID = previousInstanceId;
      if (previousLocalEnv === undefined) delete process.env.RUDDER_LOCAL_ENV;
      else process.env.RUDDER_LOCAL_ENV = previousLocalEnv;
    }
  });
});
