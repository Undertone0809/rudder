import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const localOnly = /^(?:(?:\.agents|\.doc|doc|evidence|releases\/pending)(?:\/|$)|(?:agents|claude|design-qa)\.md$)/i;

test("public checkout excludes local project material", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  assert.deepEqual(tracked.split("\0").filter(file => localOnly.test(file)), []);
});

test("local rules do not exclude published guides or product fixtures", () => {
  for (const file of ["doc/a.md", "AGENTS.md", ".agents/skills/example", "evidence/x.json", "releases/pending/a"]) {
    assert.ok(localOnly.test(file), file);
  }
  for (const file of ["docs/guide.mdx", "tests/fixtures/AGENTS.md", "server/resources/bundled-skills/example/SKILL.md"]) {
    assert.ok(!localOnly.test(file), file);
  }
});
