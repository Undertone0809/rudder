// These are evidence-harness contracts, not real package/time acceptance.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createImpactPlan, requiresFoundationReuse } from "./ci-impact-plan.mjs";
import { TARGETS, artifactPin, artifactProducers, disablePublishing, packageOutcome, summarizeJobs, validateArtifacts, validatePlan, validateRun, validateSource, verifyCopiedBytes } from "./desktop-foundation-reuse-acceptance.mjs";

const sha = (c) => c.repeat(40);
const context = { repository: "Undertone0809/rudder", headRepository: "Undertone0809/rudder", pr: 123, headSha: sha("a"), sourceSha: sha("b"), treeSha: sha("c"), baseSha: sha("d"), runId: 1234, attempt: 1 };
const workflow = { id: 7, path: ".github/workflows/ci.yml", name: "Test" };
function fixture() {
  const run = { id: 1234, run_attempt: 1, workflow_id: 7, path: workflow.path, name: "Test", repository: { id: 1, full_name: context.repository }, head_repository: { id: 1, full_name: context.repository }, event: "pull_request", head_sha: context.headSha, head_branch: "codex/foundation-reuse", pull_requests: [{ number: 123, head: { sha: context.headSha }, base: { sha: context.baseSha } }], status: "completed", conclusion: "success" };
  const body = { profile: "pr_affected", qualification: "full", event: "pull_request", sourceSha: context.sourceSha, sourceTreeSha: context.treeSha, comparisonSha: context.baseSha, requiredFamilies: ["architecture", "docs", "verify", "native", "desktop"], fullQualification: true };
  const plan = { ...body, planDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
  const artifacts = [`ci-impact-plan-${run.id}`, ...TARGETS.map((target) => `server-foundation-${target}`)].map((name, index) => ({ id: index + 1, name, expired: false, created_at: "2026-11-10T10:10:00Z", expires_at: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString(), size_in_bytes: 1000, digest: `sha256:${"a".repeat(64)}`, workflow_run: { id: run.id, repository_id: 1, head_repository_id: 1, head_sha: run.head_sha, head_branch: run.head_branch } }));
  const jobs = ["Plan qualification profile", ...TARGETS.map((target) => `Server foundation artifact ${target} (${["aarch64-unknown-linux-gnu", "aarch64-pc-windows-msvc"].includes(target) ? "cross-compile" : "native-build"})`)].map((name) => ({ name, run_id: run.id, run_attempt: 1, status: "completed", conclusion: "success", started_at: "2026-11-10T10:00:00Z", completed_at: "2026-11-10T10:10:00Z" }));
  return { run, plan, artifacts, jobs };
}
function redigest(plan) {
  const { planDigest, ...body } = plan;
  return { ...body, planDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
}

test("accepts exact PR head metadata bound to the actual synthetic merge/tree plan", () => {
  const { run, plan, artifacts, jobs } = fixture();
  validateRun(run, workflow, context);
  validatePlan(plan, context);
  assert.equal(validateArtifacts(artifacts, run, artifactProducers(jobs, run)).length, 7);
});
for (const field of ["sourceSha", "sourceTreeSha", "comparisonSha"]) {
  test(`rejects a recomputed but wrong ${field} impact plan`, () => {
    const { plan } = fixture();
    assert.throws(() => validatePlan(redigest({ ...plan, [field]: sha("e") }), context));
  });
}
test("rejects plan tampering, affected qualification, wrong event/profile and missing required families", () => {
  const { plan } = fixture();
  assert.throws(() => validatePlan({ ...plan, sourceSha: sha("e") }, context));
  for (const patch of [{ qualification: "affected" }, { fullQualification: false }, { event: "push" }, { profile: "main_attest" }, { requiredFamilies: ["native"] }]) {
    assert.throws(() => validatePlan(redigest({ ...plan, ...patch }), context));
  }
});
test("rejects different repository, workflow, event, head, PR and base metadata", () => {
  const { run } = fixture();
  for (const patch of [{ repository: { id: 2, full_name: "attacker/rudder" } }, { head_repository: { id: 2, full_name: "attacker/rudder" } }, { workflow_id: 8 }, { name: "Release" }, { path: ".github/workflows/release.yml" }, { event: "workflow_run" }, { head_sha: sha("e") }, { pull_requests: [] }, { pull_requests: [{ number: 123, head: { sha: context.headSha }, base: { sha: sha("e") } }] }]) {
    assert.throws(() => validateRun({ ...run, ...patch }, workflow, context));
  }
});
test("rejects fork, malformed SHA, invalid attempt and invalid PR context", () => {
  for (const patch of [{ headRepository: "attacker/rudder" }, { sourceSha: "main" }, { attempt: 0 }, { pr: 0 }]) assert.throws(() => validateSource({ ...context, ...patch }));
  const { run } = fixture();
  assert.throws(() => validateRun({ ...run, run_attempt: 0 }, workflow, context));
  validateRun({ ...run, run_attempt: 2 }, workflow, { ...context, attempt: 2 });
});
test("binds producers to the running caller, including partial reruns", () => {
  const { run } = fixture();
  validateRun({ ...run, status: "in_progress", conclusion: null }, workflow, context);
  assert.throws(() => validateRun({ ...run, id: 1235 }, workflow, context), /current Test run/);
  assert.throws(() => validateRun({ ...run, run_attempt: 2 }, workflow, context), /current Test attempt/);
});
test("requires every one of the six target artifacts", () => {
  const { run, artifacts, jobs } = fixture();
  const producers = artifactProducers(jobs, run);
  for (let i = 1; i < artifacts.length; i += 1) assert.throws(() => validateArtifacts(artifacts.filter((_, index) => index !== i), run, producers));
});
test("rejects duplicate, expired, near-expiry, wrong-run and malformed artifacts", () => {
  const { run, artifacts, jobs } = fixture();
  const producers = artifactProducers(jobs, run);
  assert.throws(() => validateArtifacts([...artifacts, artifacts[1]], run, producers));
  for (const patch of [{ expired: true }, { expires_at: new Date(Date.now() + 60_000).toISOString() }, { expires_at: "unknown" }, { id: -1 }, { size_in_bytes: 0 }, { size_in_bytes: 300 * 1024 * 1024 }, { digest: null }, { workflow_run: { ...artifacts[1].workflow_run, id: 999 } }, { workflow_run: { ...artifacts[1].workflow_run, head_repository_id: 2 } }, { workflow_run: { ...artifacts[1].workflow_run, head_sha: sha("e") } }]) {
    assert.throws(() => validateArtifacts(artifacts.map((artifact, i) => i === 1 ? { ...artifact, ...patch } : artifact), run, producers));
  }
});
test("requires the current plan and every completed producer before packaging", () => {
  const { run, jobs } = fixture();
  for (const patch of [{ status: "in_progress" }, { conclusion: "failure" }, { conclusion: "skipped" }, { conclusion: "cancelled" }]) {
    assert.throws(() => artifactProducers([{ ...jobs[0], ...patch }, ...jobs.slice(1)], run));
  }
  assert.throws(() => artifactProducers(jobs.slice(1), run), /Rerun all jobs/);
  assert.throws(() => artifactProducers([...jobs, jobs[0]], run));
});
test("reruns cannot use a previous attempt's artifacts or change the pinned input set", () => {
  const { run, jobs, artifacts } = fixture();
  const rerun = { ...run, run_attempt: 2 };
  assert.throws(() => artifactProducers(jobs, rerun));
  const rerunJobs = jobs.map((job) => ({ ...job, run_attempt: 2, started_at: "2026-11-10T10:20:00Z", completed_at: "2026-11-10T10:30:00Z" }));
  assert.throws(() => validateArtifacts(artifacts, rerun, artifactProducers(rerunJobs, rerun)), /not created during producer attempt 2/);
  const validated = validateArtifacts(artifacts, run, artifactProducers(jobs, run));
  const pin = artifactPin(run, validated);
  for (const replacement of [{ id: 88 }, { digest: `sha256:${"b".repeat(64)}` }]) {
    const changed = [{ ...validated[0], ...replacement }, ...validated.slice(1)];
    assert.notDeepEqual(artifactPin(run, changed), pin);
  }
  assert.notDeepEqual(artifactPin(rerun, validated), pin);
});
test("records the package from this attempt, including prefixed timeout jobs", () => {
  const { run, jobs } = fixture();
  const name = "macOS x64 package acceptance (25 minute ceiling)";
  const job = { ...jobs[0], name };
  const called = { ...job, name: "Foundation reuse / " + name, conclusion: "timed_out" };
  assert.equal(packageOutcome([...jobs, job], run).conclusion, "success");
  assert.equal(packageOutcome([...jobs, called], run).conclusion, "timed_out");
  for (const missingOrAmbiguous of [[], [job, called], [{ ...job, run_attempt: 2 }], [{ ...job, run_id: 0 }], [{ ...job, status: "in_progress" }]]) {
    assert.throws(() => packageOutcome(missingOrAmbiguous, run));
  }
});
test("explicit publish guard changes only the unique macOS argument vector", () => {
  const line = 'const args = [electronBuilderCliPath, "--mac", "dir"];';
  const before = `// preserved\n${line}\nawait run(process.execPath, args);\n`;
  assert.equal(disablePublishing(before), before.replace('"dir"]', '"dir", "--publish", "never"]'));
  assert.throws(() => disablePublishing("unexpected source"));
  assert.throws(() => disablePublishing(`${line}\n${line}`));
});
test("byte proof rejects either copied payload mismatch", () => {
  const bytes = Buffer.from("real bytes are supplied at CI runtime");
  assert.match(verifyCopiedBytes(bytes, bytes, bytes), /^[a-f0-9]{64}$/);
  assert.throws(() => verifyCopiedBytes(bytes, Buffer.from("stale"), bytes));
  assert.throws(() => verifyCopiedBytes(bytes, bytes, Buffer.from("stale")));
});
test("terminal evidence keeps actual timeout/skipped results and timings but no API token or unrelated fields", () => {
  const result = summarizeJobs([{ name: "macOS x64", status: "completed", conclusion: "timed_out", token: "secret", started_at: "2026-10-05T00:00:00Z", completed_at: "2026-10-05T00:25:00Z", steps: [{ name: "Build", status: "completed", conclusion: "cancelled", started_at: "2026-10-05T00:10:00Z", completed_at: "2026-10-05T00:25:00Z" }, { name: "Smoke", conclusion: "skipped" }] }]);
  assert.equal(result[0].seconds, 1500);
  assert.equal(result[0].conclusion, "timed_out");
  assert.equal(result[0].phases[0].seconds, 900);
  assert.equal(result[0].phases[1].conclusion, "skipped");
  assert(!JSON.stringify(result).includes("secret"));
});

const workflowText = readFileSync(new URL("../.github/workflows/desktop-foundation-reuse-acceptance.yml", import.meta.url), "utf8");
function jobSection(id, source = workflowText) { return source.split(`  ${id}:\n`)[1]?.split(/^  [a-z][a-z0-9_-]*:\n/m)[0] ?? ""; }
const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
test("workflow is caller-only, read-only, no secrets/OIDC/environment, with checkout credentials disabled", () => {
  assert.match(workflowText, /on:\n  workflow_call:/);
  assert.doesNotMatch(workflowText, /workflow_dispatch:|workflow_run:|pull_request_target:|\bwrite\b|secrets\.|id-token:|environment:|npm publish|gh (?:release|run rerun|workflow run)/);
  assert.match(workflowText, /permissions:\n  contents: read\n  actions: read/);
  assert.equal((workflowText.match(/uses: actions\/checkout@/g) ?? []).length, 2);
  assert.equal((workflowText.match(/persist-credentials: false/g) ?? []).length, 2);
  assert.doesNotMatch(workflowText, /uses: actions\/cache@/);
});
test("the caller waits for the matrix and includes package acceptance in its required summary", () => {
  const caller = jobSection("foundation-reuse", ci);
  assert.match(caller, /needs: \[plan, server-foundation-artifacts\]/);
  assert.match(caller, /needs\.plan\.outputs\.run_foundation_reuse == 'true'/);
  assert.match(caller, /needs\.server-foundation-artifacts\.result == 'success'/);
  assert.match(caller, /uses: \.\/\.github\/workflows\/desktop-foundation-reuse-acceptance.yml/);
  assert.doesNotMatch(caller, /secrets:|write|id-token:|environment:/);
  assert.match(jobSection("plan", ci), /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(jobSection("qualification-summary", ci), /- foundation-reuse\n/);
  assert.match(jobSection("package"), /runs-on: macos-15-intel\n    timeout-minutes: 25/);
  assert.match(jobSection("terminal"), /needs: package\n    if: always\(\)/);
  assert.match(jobSection("terminal"), /FOUNDATION_PIN: \$\{\{ needs\.package\.outputs\.pin \}\}/);
});

test("only packaging PRs select foundation reuse and all require full qualification", () => {
  for (const file of [".github/workflows/release.yml", ".github/workflows/desktop-foundation-reuse-acceptance.yml", "desktop/package.json",
    ...["archive", "archive.test", "build", "dist", "stage-native", "stage-native.test"].map((name) => "desktop/scripts/" + name + ".mjs"),
    "scripts/desktop-foundation-reuse-acceptance.mjs", "scripts/desktop-foundation-reuse-acceptance.test.mjs"]) {
    const plan = createImpactPlan({ event: "pull_request", files: [file, "README.md"] });
    assert.equal(requiresFoundationReuse(plan), true, file);
    assert.equal(plan.fullQualification, true, file);
  }
  assert.equal(requiresFoundationReuse(createImpactPlan({ event: "pull_request", files: ["native/Cargo.toml"] })), false);
  for (const event of ["merge_group", "push", "workflow_dispatch"]) {
    assert.equal(requiresFoundationReuse(createImpactPlan({ event, files: ["desktop/package.json"] })), false);
  }
});
test("archive and release repairs use the targeted Cargo cache", () => {
  const lane = jobSection("package");
  assert.match(lane, /RUDDER_NATIVE_TARGET: x86_64-apple-darwin/);
  assert.match(lane, /key: rudder-server-foundation-\$\{\{ runner\.os \}\}-x86_64-apple-darwin-release-/);
  assert.match(lane, /stage-native\.test\.mjs desktop\/scripts\/archive\.test\.mjs/);
});
test("workflow keeps every canonical macOS x64 release gate in order", () => {
  const lane = jobSection("package");
  const gates = [
    'node server/scripts/stage-native.mjs --artifact-dir "$RUDDER_SERVER_FOUNDATION_ARTIFACT_DIR"',
    "pnpm install --frozen-lockfile", "node scripts/lint-imports.mjs", "node desktop/scripts/prepare-postgres-runtime.mjs",
    "release-compatibility-runtime.ts", "pnpm exec playwright install chromium", "acceptance.mjs prepare",
    'node scripts/release-package-map.mjs set-version "$RELEASE_VERSION"',
    "pnpm desktop:dist", "acceptance.mjs inspect", "node desktop/scripts/app-builder-smoke.mjs --packaged",
    '"$staged_runtime/bin/initdb"', '"$staged_runtime/bin/pg_ctl" --pgdata="$smoke_data" --options="-h 127.0.0.1 -p 55432" --wait start',
    '"$staged_runtime/bin/pg_ctl" --pgdata="$smoke_data" --mode=fast --wait stop',
    "node scripts/collect-desktop-release-assets.mjs", "acceptance.mjs assets",
  ];
  let previous = -1;
  for (const gate of gates) {
    const found = lane.indexOf(gate);
    assert(found > previous, `Missing/out-of-order gate: ${gate}`);
    previous = found;
  }
  assert.match(lane, /mv "\$source_runtime" "\$hidden_source_runtime"/);
  assert.match(lane, /trap restore_runtime EXIT/);
  const lintStep = lane.split("      - name: Lint scoped imports with locked TypeScript\n")[1]?.split("      - name:")[0] ?? "";
  assert.match(lintStep, /export GIT_INDEX_FILE="\$lint_root\/index"/);
  assert.match(lintStep, /git read-tree --empty/);
  assert.match(lintStep, /git add --/);
  for (const file of ["desktop/scripts/stage-native.mjs", "desktop/scripts/stage-native.test.mjs", "scripts/desktop-foundation-reuse-acceptance.mjs", "scripts/desktop-foundation-reuse-acceptance.test.mjs"]) assert(lintStep.includes(file));
  assert.match(lintStep, /test "\$\(git ls-files \| wc -l \| tr -d '\[:space:\]'\)" = 4/);
  assert.match(lintStep, /node scripts\/lint-imports\.mjs\n/);
  assert.doesNotMatch(lintStep, /--changed|--fix|--skip-dirty/);
  assert.doesNotMatch(lane, /continue-on-error:|RUDDER_.*(?:SKIP|TIMEOUT)/);
});
test("qualification and release prepare verified writable recovery backups before historical migrations", () => {
  const releaseText = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  for (const lane of [jobSection("package"), jobSection("desktop-candidate", releaseText)]) {
    const historical = lane.indexOf("release-compatibility-runtime.ts");
    for (const prerequisite of ["node desktop/scripts/prepare-postgres-runtime.mjs", '"$pg_dump_binary" --version', 'install -d -m 700 "$backup_dir"', 'mktemp "$backup_dir/.preflight.XXXXXX"', "RUDDER_NATIVE_MIGRATIONS_PG_DUMP=%s", "RUDDER_DB_BACKUP_DIR=%s"]) {
      const found = lane.indexOf(prerequisite);
      assert(found >= 0 && found < historical, `Missing backup prerequisite before upgrade: ${prerequisite}`);
    }
  }
});
test("workflow downloads the validated artifact IDs and uploads only explicit bounded JSON evidence", () => {
  assert.match(workflowText, /artifact-ids: \$\{\{ steps\.qualify\.outputs\.artifact_ids \}\}/);
  assert.match(workflowText, /RUDDER_SERVER_FOUNDATION_ARTIFACT_DIR: \$\{\{ github\.workspace \}\}\/dist\/server-foundation-artifacts/);
  for (const block of workflowText.split("uses: actions/upload-artifact@v7").slice(1)) {
    const upload = block.split(/^(?:      - |  [a-z]+:\n)/m)[0];
    assert.doesNotMatch(upload, /path:.*(?:\.zip|dist\/|\*|~\/)/);
    assert.match(upload, /retention-days: 7/);
    assert.match(upload, /\.json/);
  }
  assert.match(jobSection("plan", ci), /node --test .*scripts\/desktop-foundation-reuse-acceptance\.test\.mjs/);
  assert.match(jobSection("package"), /pnpm exec vitest run desktop\/scripts\/stage-native\.test\.mjs/);
});
