#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = path.resolve(import.meta.dirname, "..");
const distEntry = path.join(rootDir, "dist", "cli.mjs");
const srcCliDir = path.join(rootDir, "src", "cli");
const srcSharedDir = path.join(rootDir, "src", "shared");

function newestMtimeMs(dir) {
  let latest = 0;
  if (!existsSync(dir)) return 0;
  try {
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith(".test.ts")) continue;
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        const sub = newestMtimeMs(full);
        if (sub > latest) latest = sub;
      } else if (st.mtimeMs > latest) {
        latest = st.mtimeMs;
      }
    }
  } catch {
    return 0;
  }
  return latest;
}

function isDistFresh() {
  if (!existsSync(distEntry)) return false;
  if (!existsSync(srcCliDir)) return true;
  try {
    const distMtime = statSync(distEntry).mtimeMs;
    const pkgMtime = statSync(path.join(rootDir, "package.json")).mtimeMs;
    if (pkgMtime > distMtime) return false;
    if (newestMtimeMs(srcCliDir) > distMtime) return false;
    if (newestMtimeMs(srcSharedDir) > distMtime) return false;
    return true;
  } catch {
    return true;
  }
}

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf-8")).version;
  } catch {
    return null;
  }
}

// Fast path: import the prebuilt single-file CLI bundle directly in this Node process (~60 ms).
if (isDistFresh()) {
  const mod = await import(pathToFileURL(distEntry).href);
  const pkgVersion = readPackageVersion();
  if (pkgVersion && mod.CLI_VERSION && mod.CLI_VERSION !== pkgVersion) {
    process.stderr.write(
      `Warning: dist/cli.mjs (${mod.CLI_VERSION}) is older than package.json (${pkgVersion}); run "pnpm run build:cli".\n`,
    );
  }
  await mod.main(process.argv.slice(2));
} else {
  const entryTs = path.join(rootDir, "src", "cli", "index.ts");
  const vpxScript = path.join(rootDir, "node_modules", "vite-plus", "bin", "vpx");

  if (!existsSync(vpxScript)) {
    if (existsSync(distEntry)) {
      // Production-only install with a stale bundle: warn, run without calling process.exit so large stdout flushes (R3-03).
      process.stderr.write(
        'Warning: dist/cli.mjs is older than local source files and vite-plus is not installed; run "pnpm run build:cli".\n',
      );
      const mod = await import(pathToFileURL(distEntry).href);
      await mod.main(process.argv.slice(2));
    } else {
      console.error(
        'BosBooks CLI bundle not found at dist/cli.mjs and local vite-plus is missing. Run "pnpm install && pnpm run build:cli".',
      );
      process.exitCode = 1;
    }
  } else {
    const child = spawn(process.execPath, [vpxScript, entryTs, ...process.argv.slice(2)], {
      stdio: "inherit",
      cwd: process.cwd(),
      env: process.env,
    });

    const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const sig of signals) {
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
        process.removeAllListeners(signal);
        process.kill(process.pid, signal);
      } else {
        process.exit(code ?? 1);
      }
    });
  }
}
