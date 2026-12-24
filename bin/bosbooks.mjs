#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = path.resolve(import.meta.dirname, "..");
const distEntry = path.join(rootDir, "dist", "cli.mjs");

// Fast path: import the prebuilt single-file CLI bundle directly in this Node process (no child process, <80 ms).
if (existsSync(distEntry)) {
  const mod = await import(pathToFileURL(distEntry).href);
  await mod.main(process.argv.slice(2));
} else {
  // Dev fallback when dist/cli.mjs hasn't been built yet: run the pinned local vite-plus vpx script via process.execPath.
  const entryTs = path.join(rootDir, "src", "cli", "index.ts");
  const vpxScript = path.join(rootDir, "node_modules", "vite-plus", "bin", "vpx");

  if (!existsSync(vpxScript)) {
    console.error(
      'BosBooks CLI bundle not found at dist/cli.mjs and local vite-plus is missing. Run "pnpm install && pnpm run build:cli".',
    );
    process.exit(1);
  }

  const child = spawn(process.execPath, [vpxScript, entryTs, ...process.argv.slice(2)], {
    stdio: "inherit",
    cwd: process.cwd(),
    env: process.env,
  });

  // Forward termination signals to the child so timeouts never leave writes orphaned (P-03).
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }

  child.on("error", (err) => {
    console.error(`Failed to launch BosBooks CLI: ${err.message}`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
}
