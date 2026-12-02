import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FOUNDATION_TARGETS } from "../../server/scripts/stage-native.mjs";
import { stageCliPackages } from "./stage-native-packages.mjs";

test("the CLI depends on six platform-matched native executables", async () => {
  const cli = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  const nativePackages = [];
  for (const { platform, arch, extension } of Object.values(FOUNDATION_TARGETS)) {
    const slug = `cli-native-${platform}-${arch}`;
    const manifest = JSON.parse(await readFile(new URL(`../../packages/${slug}/package.json`, import.meta.url)));
    nativePackages.push(manifest.name);
    assert.equal(manifest.name, `@rudderhq/${slug}`);
    assert.deepEqual(manifest.os, [platform]);
    assert.deepEqual(manifest.cpu, [arch]);
    assert.equal(manifest.version, cli.version);
    assert.deepEqual(manifest.libc, platform === "linux" ? ["glibc"] : undefined);
    assert.equal(manifest.exports["./executable"], `./${manifest.bin["rudder-cli"]}`);
    assert.equal(manifest.bin["rudder-cli"], `dist/rudder-cli${extension}`);
  }
  const dependencies = Object.keys(cli.optionalDependencies).filter((name) => name.startsWith("@rudderhq/cli-native-"));
  assert.deepEqual(dependencies.sort(), nativePackages.sort());
});

test("packaging rejects missing or incorrectly targeted binaries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rudder-cli-native-package-"));
  try {
    const input = path.join(root, "input");
    const output = path.join(root, "output");
    await assert.rejects(stageCliPackages(input, output), { code: "ENOENT" });
    const first = Object.keys(FOUNDATION_TARGETS)[0];
    const directory = path.join(input, first);
    await mkdir(directory, { recursive: true });
    await copyFile(new URL(import.meta.url), path.join(directory, "rudder-cli"));
    await assert.rejects(stageCliPackages(input, output), /Unrecognized .* executable format/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
