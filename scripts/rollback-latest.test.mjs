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
    for (const file of ["rollback-latest.sh", "release-package-map.mjs", "promote-npm-dist-tag.mjs"]) {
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
    git("tag", "canary/v1.3.0-canary.2");
    writeFileSync(path.join(root, "npm"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2).filter(arg => arg !== "--prefer-online");
fs.appendFileSync(process.env.TRACE, args.join(" ") + "\\n");
if (args[0] === "whoami") console.log("fixture");
else if (args[0] === "view" && args[2] === "version") {
  if (process.env.MISSING === args[1]) process.exit(1);
  console.log(args[1].split("@").pop());
} else if (args[0] === "view" && args[2] === "versions") {
  console.log(JSON.stringify(process.env.STABLE ? ["1.2.3"] : ["1.3.0-canary.2"]));
} else if (args[0] === "view" && args[2] === "dist-tags") {
  const updates = fs.existsSync(process.env.TAGS) ? JSON.parse(fs.readFileSync(process.env.TAGS, "utf8")) : {};
  console.log(JSON.stringify(updates[args[1]] || {}));
} else if (args[0] === "dist-tag" && args[1] === "add") {
  const split = args[2].lastIndexOf("@");
  const pkg = args[2].slice(0, split);
  const updates = fs.existsSync(process.env.TAGS) ? JSON.parse(fs.readFileSync(process.env.TAGS, "utf8")) : {};
  updates[pkg] = { [args[3]]: args[2].slice(split + 1) };
  fs.writeFileSync(process.env.TAGS, JSON.stringify(updates));
} else process.exit(3);
`, { mode: 0o755 });
    const workflow = readFileSync(new URL("../.github/workflows/npm-dist-tag.yml", import.meta.url), "utf8");
    assert.match(workflow, /actions\/checkout@v6\s+with:\s+fetch-depth: 0/);
    const workflowCommand = workflow.slice(workflow.indexOf("        run: |") + "        run: |".length).trim();
    const runEntry = (args, env = {}) => {
      writeFileSync(trace, "");
      rmSync(path.join(root, "tags"), { force: true });
      const result = spawnSync("bash", args, {
        cwd: root,
        env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, TRACE: trace,
          TAGS: path.join(root, "tags"), ...env },
        encoding: "utf8",
      });
      const actions = readFileSync(trace, "utf8").trim().split("\n");
      return { ...result, versionReads: actions.filter((line) => line.endsWith(" version")),
        writes: actions.filter((line) => line.startsWith("dist-tag add")), actions };
    };
    const old = runEntry([path.join(scripts, "rollback-latest.sh"), "1.2.3", "--dry-run"]);
    assert.equal(old.status, 0, old.stderr);
    assert.deepEqual(old.versionReads, ["view @fixture/cli@1.2.3 version", "view @fixture/shared@1.2.3 version"]);
    const manual = (version, dryRun, extra = {}) => runEntry(["-c", workflowCommand], {
      VERSION: version, DIST_TAG: "latest", DRY_RUN: String(dryRun), ...extra,
    });
    const oldManual = manual("1.2.3", true);
    assert.equal(oldManual.status, 0, oldManual.stderr);
    assert.deepEqual(oldManual.versionReads, old.versionReads);
    assert.deepEqual(oldManual.writes, []);
    for (const kind of ["local", "workflow"]) {
      const bad = kind === "local" ? runEntry([path.join(scripts, "rollback-latest.sh"), "1.3.0"], { MISSING: "@fixture/shared@1.3.0" })
        : manual("1.3.0", false, { MISSING: "@fixture/shared@1.3.0" });
      assert.notEqual(bad.status, 0, kind);
      assert.equal(bad.versionReads.length, 3);
      assert.deepEqual(bad.writes, []);
    }
    const canary = manual("1.3.0-canary.2", false, { DIST_TAG: "preview" });
    assert.equal(canary.status, 0, canary.stderr);
    assert.equal(canary.versionReads.length, 3);
    assert.equal(canary.writes.length, 3);
    assert.ok(canary.writes.every((line) => line.endsWith("@1.3.0-canary.2 preview")));
    assert.ok(canary.actions.indexOf(canary.versionReads.at(-1)) < canary.actions.indexOf(canary.writes[0]));
    const bootstrap = runEntry(["-c", 'node scripts/promote-npm-dist-tag.mjs --version 1.3.0-canary.2 --only-if-no-stable'], { STABLE: "1" });
    assert.equal(bootstrap.status, 0, bootstrap.stderr);
    assert.deepEqual(bootstrap.writes, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
