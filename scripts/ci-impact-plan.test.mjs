import assert from "node:assert/strict";
import test from "node:test";
import { createImpactPlan } from "./ci-impact-plan.mjs";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);

test("keeps UI-only pull requests affected and out of heavy native jobs", () => {
  const plan = createImpactPlan({
    event: "pull_request",
    baseSha: shaA,
    headSha: shaB,
    headTreeSha: "c".repeat(40),
    files: ["ui/src/pages/IssueDetail.tsx", "tests/e2e/issue-detail.spec.ts"],
  });

  assert.equal(plan.profile, "pr_affected");
  assert.equal(plan.qualification, "affected");
  assert.equal(plan.fullQualification, false);
  assert.deepEqual(plan.requiredFamilies, ["architecture", "affected"]);
  assert.deepEqual(plan.changedAreas, ["e2e", "ui"]);
  assert.equal(plan.comparisonSha, shaA);
  assert.equal(plan.sourceTreeSha, "c".repeat(40));
});

test("runs docs checks for docs-only pull requests without escalating", () => {
  const plan = createImpactPlan({
    event: "pull_request",
    files: ["docs/releases.mdx", "doc/engineering/DEVELOPING.md"],
  });

  assert.equal(plan.fullQualification, false);
  assert.deepEqual(plan.requiredFamilies, ["architecture", "docs"]);
  assert.deepEqual(plan.changedAreas, ["docs"]);
});

test("keeps the documented analytics change in docs qualification", () => {
  const plan = createImpactPlan({
    event: "pull_request",
    files: [
      "docs/ga.js",
      "docs/vercel.production.redirects.json",
      "scripts/docs-analytics.test.mjs",
      "scripts/docs-content-map.mjs",
    ],
  });

  assert.equal(plan.qualification, "affected");
  assert.deepEqual(plan.requiredFamilies, ["architecture", "docs"]);
  assert.deepEqual(plan.changedAreas, ["docs"]);
});

test("keeps docs tooling scoped without hiding native, database, or unknown scripts", () => {
  const docsTools = [
    "scripts/docs-content-map.test.mjs",
    "scripts/docs-content-map.yml",
    "scripts/postprocess-docs-export.mjs",
    "scripts/postprocess-docs-export.test.mjs",
  ];
  assert.deepEqual(createImpactPlan({ event: "pull_request", files: docsTools }).requiredFamilies, [
    "architecture", "docs",
  ]);
  const docsAndUi = createImpactPlan({
    event: "pull_request",
    files: [...docsTools, "ui/src/pages/IssueDetail.tsx"],
  });
  assert.deepEqual(docsAndUi.requiredFamilies, ["architecture", "affected", "docs"]);

  for (const path of [
    "native/crates/server-foundation/src/lib.rs",
    "packages/db/src/schema/issues.ts",
    "scripts/docs-content-map-helper.mjs",
  ]) {
    const plan = createImpactPlan({ event: "pull_request", files: [...docsTools, path] });
    assert.equal(plan.fullQualification, true, path);
    assert.deepEqual(plan.requiredFamilies, ["architecture", "docs", "verify", "native", "desktop"]);
  }
});

test("keeps the exact authority inventory policy scripts in affected qualification", () => {
  const plan = createImpactPlan({
    event: "pull_request",
    files: [
      "scripts/rust-backend-authority-inventory.mjs",
      "scripts/rust-backend-authority-inventory.test.mjs",
    ],
  });

  assert.equal(plan.fullQualification, false);
  assert.equal(plan.qualification, "affected");
  assert.deepEqual(plan.changedAreas, ["authority-policy"]);
  assert.deepEqual(plan.requiredFamilies, ["architecture", "affected"]);
  assert.deepEqual(plan.affectedScopes, ["authority-policy"]);
});

test("keeps policy inventory docs and escalates adjacent or mixed high-risk paths", () => {
  const policyAndInventory = createImpactPlan({
    event: "pull_request",
    files: [
      "scripts/rust-backend-authority-inventory.mjs",
      "scripts/rust-backend-authority-inventory.test.mjs",
      "doc/plans/2026-10-16-rudder-rust-backend-authority-inventory.json",
    ],
  });
  assert.equal(policyAndInventory.fullQualification, false);
  assert.deepEqual(policyAndInventory.changedAreas, ["authority-policy", "docs"]);
  assert.deepEqual(policyAndInventory.requiredFamilies, ["architecture", "affected", "docs"]);

  for (const files of [
    ["scripts/rust-backend-authority-inventory.mjs", "scripts/other-helper.mjs"],
    ["scripts/rust-backend-authority-inventory.mjs", "native/crates/server-foundation/src/lib.rs"],
    ["scripts/ci-impact-plan.mjs"],
    ["scripts/ci-impact-plan.test.mjs"],
  ]) {
    const plan = createImpactPlan({ event: "pull_request", files });
    assert.equal(plan.fullQualification, true, files.join(", "));
    assert.deepEqual(plan.requiredFamilies, ["architecture", "docs", "verify", "native", "desktop"]);
  }

  for (const event of ["merge_group", "workflow_dispatch", "push"]) {
    const plan = createImpactPlan({
      event,
      files: ["scripts/rust-backend-authority-inventory.mjs"],
    });
    assert.equal(plan.fullQualification, true, event);
  }
});

test("fails closed for shared, database, lockfile, native, desktop, and workflow changes", () => {
  for (const file of [
    "packages/shared/src/api.ts",
    "packages/db/src/schema/issues.ts",
    "pnpm-lock.yaml",
    "native/src/lib.rs",
    "desktop/src/main.ts",
    ".github/workflows/ci.yml",
  ]) {
    const plan = createImpactPlan({ event: "pull_request", files: [file] });
    assert.equal(plan.fullQualification, true, file);
    assert.deepEqual(plan.requiredFamilies, ["architecture", "docs", "verify", "native", "desktop"], file);
    assert.notEqual(plan.escalationReasons.length, 0, file);
  }
});

test("uses the lifecycle profile for merge queue, exact-source, and main runs", () => {
  for (const [event, profile] of [
    ["merge_group", "merge_full"],
    ["workflow_dispatch", "exact_source"],
    ["push", "main_attest"],
  ]) {
    const plan = createImpactPlan({ event, files: ["ui/src/App.tsx"] });
    assert.equal(plan.profile, profile);
    assert.equal(plan.qualification, "full");
    assert.equal(plan.fullQualification, true);
  }
});

test("qualifies native child transport and its process tests on every native platform", () => {
  for (const file of [
    "server/src/services/workspace-files-native.ts",
    "server/src/__tests__/workspace-files-native.test.ts",
  ]) {
    const plan = createImpactPlan({ event: "pull_request", files: [file] });
    assert.equal(plan.fullQualification, true, file);
    assert.deepEqual(plan.changedAreas, ["server"], file);
    assert.deepEqual(plan.requiredFamilies, ["architecture", "docs", "verify", "native", "desktop"], file);
    assert.ok(plan.escalationReasons.includes("native workspace child process boundary changed"), file);
  }
  const ordinaryServer = createImpactPlan({
    event: "pull_request",
    files: ["server/src/services/calendar.ts"],
  });
  assert.equal(ordinaryServer.fullQualification, false);
  assert.deepEqual(ordinaryServer.requiredFamilies, ["architecture", "affected"]);
});

test("unknown events and unbounded file scopes use full qualification", () => {
  const unknownEvent = createImpactPlan({ event: "repository_dispatch", files: [] });
  const emptyPullRequest = createImpactPlan({ event: "pull_request", files: [] });

  assert.equal(unknownEvent.fullQualification, true);
  assert.equal(emptyPullRequest.fullQualification, true);
  assert.match(emptyPullRequest.escalationReasons[0], /empty/);
});

test("normalizes duplicate paths and produces a stable but content-sensitive digest", () => {
  const first = createImpactPlan({ event: "pull_request", files: ["./ui/src/App.tsx", "ui/src/App.tsx"] });
  const second = createImpactPlan({ event: "pull_request", files: ["ui/src/App.tsx"] });
  const changed = createImpactPlan({ event: "pull_request", files: ["ui/src/Other.tsx"] });

  assert.equal(first.planDigest, second.planDigest);
  assert.notEqual(first.planDigest, changed.planDigest);
  assert.match(first.planDigest, /^[a-f0-9]{64}$/);
});
