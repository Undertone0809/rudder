#!/usr/bin/env node
// Exercise the exact pre-publication tarballs with npm's ordinary platform resolver.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const dir = path.resolve(process.argv[2]);
const sourceVersion = process.argv[3];
assert.ok(sourceVersion, "provide the version declared in the qualified source");
const archives = new Map((await readFile(path.join(dir, "manifest.tsv"), "utf8")).trim().split(/\r?\n/).map((row) => {
  const [name, version, filename] = row.split("\t");
  return [name, { name, version, filename }];
}));
const cli = archives.get("@rudderhq/cli");
assert.ok(cli, "missing packed CLI");
const native = [...archives.values()].filter(({ name }) => name.startsWith("@rudderhq/cli-native-"));
assert.equal(native.length, 6);
for (const artifact of native) {
  const { stdout } = await exec("tar", ["-xOf", path.join(dir, artifact.filename), "package/package.json"]);
  artifact.manifest = JSON.parse(stdout);
  assert.equal(artifact.manifest.name, artifact.name);
  assert.equal(artifact.manifest.version, cli.version);
}
const expected = `@rudderhq/cli-native-${process.platform}-${process.arch}`;
const downloads = [];
const token = "isolated-install-credential";
const page = { total: 0, items: [], hasMore: false, nextCursor: null };
const requests = [];
const server = createServer((request, response) => {
  const route = decodeURIComponent(request.url.slice(1));
  const payload = native.find(({ filename }) => route === filename);
  if (payload) {
    downloads.push(payload.name);
    if (payload.name !== expected) {
      response.writeHead(404).end();
      return;
    }
    createReadStream(path.join(dir, payload.filename)).pipe(response);
    return;
  }
  const artifact = native.find(({ name }) => name === route);
  if (artifact) {
    const { name, version, filename } = artifact;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      name,
      "dist-tags": { latest: version },
      versions: { [version]: { ...artifact.manifest, dist: { tarball: `${origin}/${filename}` } } },
    }));
    return;
  }
  if (route === "api/orgs/org-1/members/directory?type=all&limit=50") {
    requests.push(request.headers.authorization);
    response.writeHead(requests.length === 1 ? 200 : 403, { "Content-Type": "application/json" });
    response.end(JSON.stringify(requests.length === 1 ? page : { error: "Fixture denied" }));
    return;
  }
  response.writeHead(404).end();
});

const root = await mkdtemp(path.join(os.tmpdir(), "rudder-native-cli-install-"));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  await writeFile(path.join(root, "package.json"), JSON.stringify({ private: true }));
  const npmrc = path.join(root, ".npmrc");
  await writeFile(npmrc, `@rudderhq:registry=${origin}/\n`);
  const options = { cwd: root, env: { ...process.env, npm_config_cache: path.join(root, "cache"), npm_config_userconfig: npmrc, RUDDER_HOME: path.join(root, "home") }, timeout: 120_000 };
  await exec("npm", ["install", "--no-audit", "--no-fund", "--prefer-online", path.join(dir, cli.filename)], options);
  assert.deepEqual([...new Set(downloads)], [expected], "npm fetched a non-host payload");
  const cliRoot = path.join(root, "node_modules/@rudderhq/cli");
  const installedManifest = JSON.parse(await readFile(path.join(cliRoot, "package.json"), "utf8"));
  const ordinaryCli = path.resolve(cliRoot, installedManifest.bin.rudder);
  assert.equal((await exec(process.execPath, [ordinaryCli, "--version"], options)).stdout.trim(), cli.version);
  const resolveInstalled = createRequire(path.join(cliRoot, "package.json"));
  const binary = resolveInstalled.resolve(`${expected}/executable`);
  const context = path.join(root, "context.json");
  await writeFile(context, JSON.stringify({ currentProfile: "existing", profiles: { existing: { apiBase: origin, orgId: "org-1", apiKeyEnvVarName: "RUDDER_SMOKE_KEY" } } }));
  const nativeOptions = { cwd: root, env: { RUDDER_HOME: root, RUDDER_SMOKE_KEY: token }, timeout: 10_000 };
  assert.equal((await exec(binary, ["--version"], nativeOptions)).stdout.trim(), `rudder-cli ${sourceVersion}`);
  const initialized = exec(binary, ["mcp-server"], nativeOptions);
  initialized.child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "installed-cli-smoke", version: "1" },
  } }) + "\n");
  assert.equal(JSON.parse((await initialized).stdout).result.serverInfo.version, sourceVersion);
  const args = ["org", "members", "--context", context, "--json"];
  assert.deepEqual(JSON.parse((await exec(binary, args, nativeOptions)).stdout), page);
  await assert.rejects(exec(binary, args, nativeOptions), (error) => error.code === 1 && /403|Fixture denied/u.test(error.stderr));
  assert.deepEqual(requests, [`Bearer ${token}`, `Bearer ${token}`]);
  console.log(`Installed ${cli.name}@${cli.version} and ${expected} with npm. Native --version and MCP initialize both reported ${sourceVersion}. The native command read the existing profile, returned the directory, and propagated the refusal.`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
