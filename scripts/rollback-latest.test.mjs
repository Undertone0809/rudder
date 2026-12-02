import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("rollback uses the tagged package map and checks every version before updating tags", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "rudder-rollback-map-"));
  const scripts = path.join(root, "scripts");
  const trace = path.join(root, "npm-log");
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  try {
    mkdirSync(scripts);
    for (const file of ["rollback-latest.sh", "release-package-map.mjs"]) {
      copyFileSync(new URL(file, import.meta.url), path.join(scripts, file));
    }
    git("init", "-q");
    git("config", "user.name", "Rollback fixture");
    git("config", "user.email", "fixture@example.invalid");
    const manifest = (dir, name, version) => {
      mkdirSync(path.join(root, dir), { recursive: true });
      writeFileSync(path.join(root, dir, "package.json"), JSON.stringify({ name, version }));
    };
    const tag = (version) => {
      git("add", "cli", "scripts", "packages");
      git("commit", "-qm", version);
      git("tag", `v${version}`);
    };
    manifest("cli", "@fixture/cli", "1.2.3");
    manifest("packages/shared", "@fixture/shared", "1.2.3");
    tag("1.2.3");
    manifest("cli", "@fixture/cli", "1.3.0");
    manifest("packages/shared", "@fixture/shared", "1.3.0");
    manifest("packages/native", "@fixture/native", "1.3.0");
    tag("1.3.0");
    writeFileSync(path.join(root, "npm"), `#!/bin/sh
printf '%s\\n' "$*" >> "$TRACE"
case "$1" in
  whoami) echo fixture ;;
  view) test "$2" != "$MISSING" || exit 1; printf '%s\\n' "\${2##*@}" ;;
  dist-tag) exit 0 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const rollback = (version, missing = "", ...extra) => {
      writeFileSync(trace, "");
      const result = spawnSync("bash", [path.join(scripts, "rollback-latest.sh"), version, ...extra], {
        env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, TRACE: trace, MISSING: missing },
        encoding: "utf8",
      });
      return { ...result, actions: readFileSync(trace, "utf8").trim().split("\n") };
    };
    const old = rollback("1.2.3", "", "--dry-run");
    assert.equal(old.status, 0, old.stderr);
    assert.deepEqual(old.actions, ["view @fixture/cli@1.2.3 version", "view @fixture/shared@1.2.3 version"]);
    const bad = rollback("1.3.0", "@fixture/shared@1.3.0");
    assert.notEqual(bad.status, 0);
    assert.equal(bad.actions.filter((action) => action.startsWith("dist-tag")).length, 0);
    const good = rollback("1.3.0");
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(good.actions.map((s) => s.split(" ")[0]), ["whoami", "view", "view", "view", "dist-tag", "dist-tag", "dist-tag"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
