import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST_TARGETS = Object.freeze({
  "darwin/arm64": "aarch64-apple-darwin",
  "darwin/x64": "x86_64-apple-darwin",
  "linux/arm64": "aarch64-unknown-linux-gnu",
  "linux/x64": "x86_64-unknown-linux-gnu",
  "win32/arm64": "aarch64-pc-windows-msvc",
  "win32/x64": "x86_64-pc-windows-msvc",
});

export function restoreFoundationExecutableMode({
  resourcesDir = path.dirname(fileURLToPath(import.meta.url)),
  platform = process.platform,
  arch = process.arch,
  binaryName = "rudder-server-foundation",
} = {}) {
  if (platform === "win32") return { status: "not_required" };
  const target = HOST_TARGETS[`${platform}/${arch}`];
  if (!target) return { status: "unsupported" };

  const binaryPath = path.join(resourcesDir, "native", target, binaryName);
  let stat;
  try {
    stat = lstatSync(binaryPath);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "missing", target };
    throw error;
  }
  if (!stat.isFile()) throw new Error(`Server foundation payload is not a regular file: ${binaryPath}`);
  chmodSync(binaryPath, stat.mode | 0o111);
  return { status: "restored", target, path: binaryPath };
}

export function stageAnalyticsCollectorHostExecutable(resourcesDir = path.dirname(fileURLToPath(import.meta.url))) {
  const target = HOST_TARGETS[`${process.platform}/${process.arch}`];
  if (!target) return;
  const filename = `rudder-product-analytics-collector${process.platform === "win32" ? ".exe" : ""}`;
  const source = path.join(resourcesDir, "native", target, filename);
  const stat = lstatSync(source, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`Analytics collector payload is not a regular file: ${source}`);

  const bin = path.join(resourcesDir, "native", "bin");
  mkdirSync(bin, { recursive: true });
  const temporary = mkdtempSync(path.join(bin, ".collector-stage-"));
  try {
    const staged = path.join(temporary, filename);
    copyFileSync(source, staged);
    if (process.platform !== "win32") chmodSync(staged, 0o755);
    renameSync(staged, path.join(bin, filename));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  restoreFoundationExecutableMode();
  restoreFoundationExecutableMode({ binaryName: "migration-preflight" });
  restoreFoundationExecutableMode({ binaryName: "migration-apply" });
  restoreFoundationExecutableMode({ binaryName: "rudder-process-host" });
  restoreFoundationExecutableMode({ binaryName: "rudder-postgres-owner" });
  restoreFoundationExecutableMode({ binaryName: "rudder-native" });
  restoreFoundationExecutableMode({ binaryName: "rudder-product-analytics-collector" });
  stageAnalyticsCollectorHostExecutable();
}
