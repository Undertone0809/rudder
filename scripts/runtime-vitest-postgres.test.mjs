import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import setup from "./vitest-postgres-global-setup.ts";

test("parallel Vitest projects clean only their own fixtures and refuse unverifiable postmasters", async () => {
  const parent = tmpdir();
  const first = { config: { env: { MODE: "test" } } };
  const second = { config: {} };
  const closeFirst = await setup(first);
  const closeSecond = await setup(second);
  const a = first.config.env.TMPDIR;
  const b = second.config.env.TMPDIR;
  const db = join(b, "rudder-fixture", "data");
  const pidFile = join(db, "postmaster.pid");
  try {
    assert.equal(tmpdir(), parent);
    assert.equal(first.config.env.MODE, "test");
    assert.notEqual(a, b);
    await mkdir(db, { recursive: true });
    await writeFile(pidFile, `${process.pid}\n${db}\n`);
    await symlink(db, join(a, "other-run"), "junction");

    await closeFirst();
    assert.equal(existsSync(a), false);
    assert.equal(existsSync(pidFile), true);
    await assert.rejects(closeSecond(), /Cannot verify test PostgreSQL ownership/);
    assert.equal(existsSync(pidFile), true);
    await writeFile(pidFile, "");
    await assert.rejects(closeSecond(), /Cannot verify test PostgreSQL ownership/);
  } finally {
    await rm(pidFile, { force: true });
    if (existsSync(a)) await closeFirst();
    await closeSecond();
  }
});
