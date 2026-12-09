import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const helpers = [
  "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
  "node_modules/node-pty/prebuilds/darwin-x64/spawn-helper",
  "node_modules/node-pty/build/Release/spawn-helper",
];

for (const helper of helpers) {
  try {
    await chmod(join(packageRoot, helper), 0o755);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
