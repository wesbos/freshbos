/**
 * Peak memory of every report and the dashboard on a large database (`pnpm run seed:scale`), against
 * the Durable Object's 128 MB. Each one runs in its own Node process whose heap is capped at
 * `--heap` MB (default 128): one that needs more crashes and fails the run. It also prints the
 * memory each one still holds when it finishes (its result and the request's caches).
 *
 *   pnpm run bench:memory                      # .scale-db, every report for 1 and 5 years
 *   pnpm run bench:memory -- --businesses 2    # two busy businesses sharing one 128 MB isolate
 *   pnpm run bench:memory -- --dir /tmp/fb-scale --only general-ledger --heap 96
 *
 * Node-only (better-sqlite3 opens a copy of the Durable Object's SQLite file); see CONTRIBUTING.md,
 * "Performance at scale".
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

/** Live heap a report may still hold when it finishes (MB), besides the process's own baseline. */
const LIVE_BUDGET_MB = 64;

const REPORTS = [
  "dashboard",
  "profit-loss",
  "balance-sheet",
  "trial-balance",
  "account-balances",
  "general-ledger",
  "journal-entry",
  "cash-flow",
  "credit-balance",
  "revenue-by-client",
  "tax-summary",
  "invoice-details",
  "payments-collected",
  "accounts-aging",
];

async function child(files: string[], type: string, years: number, method: string) {
  const Database = (await import("better-sqlite3")).default;
  const { createWorkerSqliteDatabase } = await import("../db/client");
  const { fakeDurableObjectStorage } = await import("../db/test-durable-object-storage");
  const { runReport } = await import("../server/repositories/reports");
  const { summarizeDashboard } = await import("../server/repositories/resources");
  const { enableBooksCache, withRequestCache } =
    await import("../server/repositories/request-cache");
  const dbs = files.map((file) => {
    const { db } = createWorkerSqliteDatabase(
      fakeDurableObjectStorage(new Database(file, { readonly: true })),
    );
    enableBooksCache(db);
    return db;
  });
  const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});
  const heap = () => {
    gc();
    gc();
    return process.memoryUsage().heapUsed / 1e6;
  };
  const base = heap();
  const today = new Date().toISOString().slice(0, 10);
  const start = `${Number(today.slice(0, 4)) - years}${today.slice(4)}`;
  let live = 0;
  let peakRss = process.memoryUsage().rss / 1e6;
  const started = performance.now();
  // Run across all open businesses in the same isolate so their books caches coexist (#290).
  const results = dbs.map((db) =>
    withRequestCache(db, () => {
      const out =
        type === "dashboard"
          ? summarizeDashboard(db)
          : runReport(db, type, { start, end: today, method });
      const rss = process.memoryUsage().rss / 1e6;
      if (rss > peakRss) peakRss = rss;
      return out;
    }),
  );
  live = Math.max(0, heap() - base);
  const finalRss = process.memoryUsage().rss / 1e6;
  if (finalRss > peakRss) peakRss = finalRss;
  const ms = performance.now() - started;
  process.stdout.write(
    JSON.stringify({
      businesses: results.length,
      live: Math.round(live),
      rss: Math.round(peakRss),
      ms: Math.round(ms),
    }),
  );
}

function main() {
  const dir = resolve(flag("dir", ".scale-db"));
  const heapMb = Number(flag("heap", "128"));
  const businesses = Math.max(1, Math.floor(Number(flag("businesses", "1"))));
  const only = flag("only", "");
  const doDir = join(dir, "v3", "do", "freshbos-FreshbosDatabaseDO");
  const source = existsSync(doDir)
    ? readdirSync(doDir).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")
    : undefined;
  if (!source) {
    console.error(`No database under ${dir}: run pnpm run seed:scale first.`);
    process.exit(1);
  }
  // Separate copies per business, so the running dev server's file is never touched and each
  // business gets its own SQLite connection and books cache inside the shared isolate.
  const tmp = mkdtempSync(join(tmpdir(), "freshbos-memory-"));
  const files: string[] = [];
  for (let i = 0; i < businesses; i += 1) {
    const file = join(tmp, `db-${i + 1}.sqlite`);
    copyFileSync(join(doDir, source), file);
    files.push(file);
  }
  console.log(
    `Heap capped at ${heapMb} MB per report (${businesses} business${businesses === 1 ? "" : "es"} in one isolate); live budget ${LIVE_BUDGET_MB} MB\n`,
  );
  console.log(
    `${"report".padEnd(36)} ${"live MB".padStart(8)} ${"rss MB".padStart(8)} ${"ms".padStart(7)}`,
  );
  let failures = 0;
  let maxLive = 0;
  let maxRss = 0;
  try {
    for (const type of REPORTS) {
      if (only && !type.includes(only)) continue;
      for (const years of type === "dashboard" ? [1] : [1, 5])
        for (const method of ["accrual", "cash"]) {
          if (
            method === "cash" &&
            !["profit-loss", "balance-sheet", "trial-balance"].includes(type)
          )
            continue;
          const label = type === "dashboard" ? type : `${type} ${years}y ${method}`;
          const run = spawnSync(
            process.execPath,
            [
              ...process.execArgv,
              process.argv[1],
              "--child",
              files.join(","),
              type,
              String(years),
              method,
            ],
            {
              env: {
                ...process.env,
                NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=${heapMb} --expose-gc`,
              },
              encoding: "utf-8",
              maxBuffer: 1024 * 1024,
            },
          );
          let result: { live: number; rss: number; ms: number } | null = null;
          try {
            result = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "");
          } catch {
            result = null;
          }
          if (!result || run.status !== 0) {
            failures += 1;
            console.log(`${label.padEnd(36)} ✗ out of memory or failed (${run.status})`);
            continue;
          }
          if (result.live > maxLive) maxLive = result.live;
          if (result.rss > maxRss) maxRss = result.rss;
          const over = result.live > LIVE_BUDGET_MB;
          if (over) failures += 1;
          console.log(
            `${label.padEnd(36)} ${String(result.live).padStart(8)} ${String(result.rss).padStart(8)} ${String(result.ms).padStart(7)}${over ? "  ✗ over budget" : ""}`,
          );
        }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(
    `\nPeak live heap: ${maxLive} MB · Peak RSS: ${maxRss} MB\n${failures ? `✗ ${failures} failed` : "✓ all within budget"}`,
  );
  process.exitCode = failures ? 1 : 0;
}

const childAt = args.indexOf("--child");
if (childAt >= 0) {
  const [filesCsv, type, years, method] = args.slice(childAt + 1);
  child(filesCsv.split(",").filter(Boolean), type, Number(years), method).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  main();
}
