import { win32 } from "node:path";

export function buildWindowsZipExtractCommand(
  zipPath: string,
  outputDir: string,
  systemRoot = process.env.SystemRoot ?? "C:\\Windows",
): { command: string; args: string[] } {
  return {
    command: win32.join(systemRoot, "System32", "tar.exe"),
    args: ["-xf", zipPath, "-C", outputDir],
  };
}

function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export { powershellQuote };
