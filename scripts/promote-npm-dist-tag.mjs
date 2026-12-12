#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
let version = "";
let distTag = "latest";
let dryRun = false;
let onlyIfNoStable = false;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--version") {
    version = args[++index] ?? "";
  } else if (arg === "--tag") {
    distTag = args[++index] ?? "";
  } else if (arg === "--dry-run") {
    dryRun = true;
  } else if (arg === "--only-if-no-stable") {
    onlyIfNoStable = true;
  } else if (arg === "--help" || arg === "-h") {
    usage(0);
  } else {
    console.error(`Unexpected argument: ${arg}`);
    usage(1);
  }
}

if (!version || !distTag) {
  usage(1);
}

if (!/^[a-z][a-z0-9._-]*$/i.test(distTag)) {
  console.error(`Invalid npm dist-tag: ${distTag}`);
  process.exit(1);
}

const stableVersion = /^(\d+\.\d+\.\d+)(?:-canary\.\d+)?$/.exec(version)?.[1];
if (!stableVersion) throw new Error(`Expected a published stable or canary version, got ${version}`);

if (onlyIfNoStable && hasPublishedStableVersion("@rudderhq/cli")) {
  console.log("A stable @rudderhq/cli version already exists; leaving npm latest unchanged.");
  process.exit(0);
}

const packages = packagesAtReleaseTag(version, stableVersion);
const observed = new Map();
for (const packageName of packages) {
  const published = execFileSync("npm", ["--prefer-online", "view", `${packageName}@${version}`, "version"], {
    encoding: "utf8",
  }).trim();
  if (published !== version) throw new Error(`Expected ${packageName}@${version}, got ${published}`);
  observed.set(packageName, npmDistTags(packageName));
}

let failed = false;
for (const [packageName, beforeTags] of observed) {
  if (beforeTags[distTag] === version) {
    console.log(`ok\t${packageName}\t${distTag}=${version}`);
    continue;
  }

  if (dryRun) {
    console.log(`[dry-run]\tnpm dist-tag add ${packageName}@${version} ${distTag}`);
    continue;
  } else {
    execFileSync("npm", ["dist-tag", "add", `${packageName}@${version}`, distTag], {
      stdio: "inherit",
    });
  }

  const { ok, tags: afterTags } = await waitForDistTag(packageName, distTag, version);
  console.log(`${ok ? "ok" : "bad"}\t${packageName}\t${distTag}=${afterTags[distTag] ?? "<missing>"}`);
  if (!ok) {
    failed = true;
  }
}

process.exit(failed ? 1 : 0);

function packagesAtReleaseTag(version, stableVersion) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const git = (args, options = {}) => execFileSync("git", ["-C", root, ...args], options);
  const tag = version === stableVersion ? `v${version}` : `canary/v${version}`;
  const commit = git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], { encoding: "utf8" }).trim();
  const archive = git(["archive", commit, "--", "scripts/release-package-map.mjs", ":(glob)**/package.json"]);
  const snapshot = mkdtempSync(path.join(tmpdir(), "rudder-dist-tag-"));
  try {
    execFileSync("tar", ["-xf", "-", "-C", snapshot], { input: archive });
    const rows = execFileSync(process.execPath, [path.join(snapshot, "scripts/release-package-map.mjs"), "list"], {
      encoding: "utf8",
    }).trim();
    if (!rows) throw new Error(`No public packages at ${tag}`);
    return rows.split(/\r?\n/).map((row) => {
      const [, name, sourceVersion] = row.split("\t");
      if (!name || sourceVersion !== stableVersion) throw new Error(`Unexpected package or source version at ${tag}: ${row}`);
      return name;
    });
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

function usage(code) {
  console.error(`Usage: node scripts/promote-npm-dist-tag.mjs --version <version> [--tag latest] [--dry-run] [--only-if-no-stable]`);
  process.exit(code);
}

function npmDistTags(packageName) {
  return JSON.parse(
    execFileSync("npm", ["--prefer-online", "view", packageName, "dist-tags", "--json"], {
      encoding: "utf8",
    }),
  );
}

function hasPublishedStableVersion(packageName) {
  const versions = JSON.parse(
    execFileSync("npm", ["--prefer-online", "view", packageName, "versions", "--json"], {
      encoding: "utf8",
    }),
  );
  return versions.some((candidate) => /^\d+\.\d+\.\d+$/.test(candidate));
}

async function waitForDistTag(packageName, tag, expectedVersion) {
  const attempts = Number.parseInt(process.env.NPM_DIST_TAG_VERIFY_ATTEMPTS ?? "12", 10);
  const delaySeconds = Number.parseInt(process.env.NPM_DIST_TAG_VERIFY_DELAY_SECONDS ?? "5", 10);
  let tags = {};

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    tags = npmDistTags(packageName);
    if (tags[tag] === expectedVersion) {
      return { ok: true, tags };
    }

    if (attempt < attempts) {
      await sleep(delaySeconds * 1000);
    }
  }

  return { ok: false, tags };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
