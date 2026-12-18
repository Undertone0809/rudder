import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRustFoundationBinaryPath } from "../../services/rust-public-ingress-config.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const bridgeModule = new URL("../../services/rust-foundation-bridge.js", import.meta.url).href;

export function foundationTestBinary() {
  const explicit = process.env.RUDDER_SERVER_FOUNDATION_PATH?.trim();
  const target = process.env.CARGO_TARGET_DIR;
  const name = process.platform === "win32" ? "rudder-server-foundation.exe" : "rudder-server-foundation";
  const candidates = explicit
    ? [path.resolve(repo, explicit)]
    : ["debug", "release"].map((profile) => path.resolve(repo, target ?? "native/target", profile, name));
  for (const candidate of candidates) {
    const binary = resolveRustFoundationBinaryPath(candidate, bridgeModule);
    if (binary) return binary;
  }
  // An explicitly selected build must never fall through to a different staged binary.
  if (!explicit && target === undefined) {
    const staged = resolveRustFoundationBinaryPath(undefined, bridgeModule);
    if (staged) return staged;
  }
  throw new Error(`No executable Rust foundation found. Checked ${candidates.join(", ")}`);
}
