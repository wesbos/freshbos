import { mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { build } from "vite-plus";

const rootDir = path.resolve(import.meta.dirname, "..");
const outDir = path.join(rootDir, "dist");
mkdirSync(outDir, { recursive: true });

const pkg = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf-8"));

await build({
  root: rootDir,
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  define: {
    __BOSBOOKS_CLI_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    ssr: path.join(rootDir, "src", "cli", "index.ts"),
    outDir,
    emptyOutDir: false,
    target: "node24",
    minify: true,
    sourcemap: false,
    rolldownOptions: {
      external: [/^node:/, "commander"],
      output: {
        format: "esm",
        entryFileNames: "cli.mjs",
      },
    },
  },
});

const outFile = path.join(outDir, "cli.mjs");
const bytes = statSync(outFile).size;
const kib = bytes / 1024;
const MAX_CLI_BUNDLE_KIB = 300;
console.log(`Built BosBooks CLI bundle: dist/cli.mjs (${kib.toFixed(1)} KiB)`);
if (kib > MAX_CLI_BUNDLE_KIB) {
  console.error(
    `CLI bundle exceeded budget: ${kib.toFixed(1)} KiB > ${MAX_CLI_BUNDLE_KIB} KiB. Check for accidental server imports.`,
  );
  process.exit(1);
}
