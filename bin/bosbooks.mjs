#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(import.meta.dirname, "..");
const entryTs = path.join(rootDir, "src", "cli", "index.ts");
const vpxBin = path.join(
  rootDir,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "vpx.cmd" : "vpx",
);

const args = process.argv.slice(2);
const runner = existsSync(vpxBin) ? vpxBin : "vpx";
const res = spawnSync(runner, [entryTs, ...args], {
  stdio: "inherit",
  cwd: process.cwd(),
  env: process.env,
});

if (res.error) {
  console.error(`Failed to launch BosBooks CLI via ${runner}: ${res.error.message}`);
  process.exit(1);
}

process.exit(res.status ?? 1);
