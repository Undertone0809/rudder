import { spawnSync } from "node:child_process";
import { buildWindowsZipExtractCommand } from "../commands/start-windows.js";

export function extractRuntimePostgresArchiveNode(
  archivePath: string,
  extractDir: string,
  timeout?: number,
): void {
  const windows = process.platform === "win32";
  const { command, args } = windows
    ? buildWindowsZipExtractCommand(archivePath, extractDir)
    : { command: "tar", args: ["-xf", archivePath, "-C", extractDir] };
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: windows,
    ...(timeout === undefined ? {} : { timeout }),
  });
  if (result.status !== 0) {
    throw new Error(`failed to extract PostgreSQL archive: ${result.error?.message || result.stderr || result.stdout}`);
  }
}
