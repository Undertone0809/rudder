import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCargoFoundationExecutable } from "./stage-native.mjs";

const name = "rudder-product-analytics-collector";
const root = fileURLToPath(new URL("../../", import.meta.url));
const build = spawnSync("cargo", ["build", "--locked", "--manifest-path", path.join(root, "native", "Cargo.toml"), "--bin", name, "--message-format=json-render-diagnostics"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
  stdio: ["inherit", "pipe", "inherit"],
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

const child = spawn(resolveCargoFoundationExecutable(build.stdout, name), process.argv.slice(2), { stdio: "inherit" });
child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
const forwards = Object.fromEntries(["SIGINT", "SIGTERM"].map((signal) => [signal, () => child.kill(signal)]));
for (const [signal, forward] of Object.entries(forwards)) process.on(signal, forward);
child.once("close", (code, signal) => {
  for (const [name, forward] of Object.entries(forwards)) process.off(name, forward);
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : 143);
});
