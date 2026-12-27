import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";
import { readLivePostmasterPidFile } from "../packages/db/src/embedded-postgres-recovery.js";
import { resolveOfficialPostgresBinaries } from "../packages/db/src/local-postgres-provider.js";
import { resolvePostgresRuntimeDirectory } from "../packages/db/src/postgres-owner.js";

const execFile = promisify(execFileCallback);

// A fixture may put PGDATA directly under its temporary directory or in a
// nested data/ directory. Never follow symlinks out of this project's root.
async function stopClusters(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.some((entry) => entry.name === "postmaster.pid" && entry.isFile())) {
    const pidFile = path.join(dir, "postmaster.pid");
    const live = readLivePostmasterPidFile(pidFile, { expectedDataDir: dir });
    if (!live) throw new Error(`Cannot verify test PostgreSQL ownership at ${dir}`);
    // Fast shutdown closes the cluster's own connections and waits for exit.
    const { pgCtl } = resolveOfficialPostgresBinaries(resolvePostgresRuntimeDirectory());
    await execFile(pgCtl, ["-D", dir, "-m", "fast", "-w", "-t", "10", "stop"]);
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await stopClusters(path.join(dir, entry.name));
  }
}

export default async function globalSetup(project: Pick<TestProject, "config">): Promise<() => Promise<void>> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "rvpg-")));
  // Only this project's workers inherit these values. Parallel invocations,
  // standalone servers and the Vitest coordinator keep their own temp paths.
  project.config.env = { ...project.config.env, TMPDIR: root, TMP: root, TEMP: root };
  return async () => {
    await stopClusters(root);
    await rm(root, { recursive: true, force: true });
  };
}
