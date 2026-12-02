import { chmod, copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FOUNDATION_TARGETS, validateFoundationBinary } from "../../server/scripts/stage-native.mjs";

const repository = fileURLToPath(new URL("../../", import.meta.url));

export async function stageCliPackages(artifactDir, packagesDir = path.join(repository, "packages")) {
  for (const [target, { platform, arch, extension }] of Object.entries(FOUNDATION_TARGETS)) {
    const name = `rudder-cli${extension}`;
    const source = path.join(artifactDir, target, name);
    if (!(await lstat(source)).isFile()) throw new Error(`Expected a regular file at ${source}`);
    const binary = await readFile(source);
    validateFoundationBinary(binary, target);
    const dist = path.join(packagesDir, `cli-native-${platform}-${arch}`, "dist");
    await mkdir(dist, { recursive: true });
    const destination = path.join(dist, name);
    await writeFile(destination, binary);
    await chmod(destination, 0o755);
    for (const notice of ["LICENSE", "NOTICE", "LICENSES/MIT-PAPERCLIP"]) {
      await mkdir(path.dirname(path.join(dist, notice)), { recursive: true });
      await copyFile(path.join(repository, notice), path.join(dist, notice));
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifactDir = process.argv[2];
  if (!artifactDir) throw new Error("Provide the directory containing qualified per-target native artifacts");
  await stageCliPackages(artifactDir);
}
