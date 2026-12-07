import type { ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../middleware/logger.js";

export type RustFoundationChild = ChildProcessByStdio<Writable, Readable, Readable>;

export function relayFoundationWorkerWarnings(child: RustFoundationChild): void {
  const stderr = createInterface({ input: child.stderr });
  stderr.on("line", (line) => {
    if (!line.includes('"mcp_oauth_expiry_failed"')) return;
    try {
      const fields = JSON.parse(line)?.fields;
      if (fields?.event === "mcp_oauth_expiry_failed") {
        logger.warn("Managed MCP OAuth session cleanup failed");
      }
    } catch {
      // The child can also write unstructured diagnostics to stderr.
    }
  });
}

export function childHasExited(child: RustFoundationChild) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: RustFoundationChild, timeoutMs?: number) {
  if (childHasExited(child)) return Promise.resolve(true);
  return new Promise<boolean>((resolveExit) => {
    let settled = false;
    const timeout = new AbortController();
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      timeout.abort();
      child.off("exit", onExit);
      child.off("error", onError);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    const onError = () => finish(true);
    child.once("exit", onExit);
    child.once("error", onError);
    if (childHasExited(child)) {
      finish(true);
    } else if (timeoutMs !== undefined) {
      void delay(timeoutMs, false, { signal: timeout.signal }).then(finish, () => undefined);
    }
  });
}

export async function stopChild(child: RustFoundationChild, spawnFailed = false) {
  if (spawnFailed || childHasExited(child)) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // The process may have exited between the state check and the signal.
  }
  if (await waitForChildExit(child, 2_000)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // The process may have exited while the graceful-stop timeout elapsed.
  }
  await waitForChildExit(child);
}
