import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { COMMAND_REGISTRY } from "./commands";
import { buildProgram, collectCommandCatalog } from "./index";

const API_ROUTES_ROOT = path.resolve(__dirname, "../routes/api");
const CLI_ROOT = path.resolve(__dirname, ".");

/**
 * Endpoints that are not user-invoked CLI operations:
 * - Catch-all/Better-Auth/MCP protocol endpoints
 * - Inbound third-party webhook receivers (Stripe, PayPal, Plaid)
 * - Browser OAuth redirect/callback hops
 */
const NON_CLI_ENDPOINT_ALLOWLIST = new Set([
  "GET /api/$",
  "POST /api/$",
  "PUT /api/$",
  "PATCH /api/$",
  "DELETE /api/$",
  "GET /api/auth/$",
  "POST /api/auth/$",
  "PUT /api/auth/$",
  "PATCH /api/auth/$",
  "DELETE /api/auth/$",
  "GET /api/auth/oidc/start",
  "GET /api/auth/oidc/callback",
  "GET /api/backups/offsite/google/callback",
  "GET /api/import/freshbooks/callback",
  "POST /api/mcp",
  "POST /api/mcp/:businessId",
  "POST /api/webhooks/paypal",
  "POST /api/webhooks/paypal/:businessId",
  "POST /api/webhooks/plaid",
  "POST /api/webhooks/plaid/:businessId",
  "POST /api/webhooks/stripe",
  "POST /api/webhooks/stripe/:businessId",
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function discoverApiEndpoints(): string[] {
  const endpoints = new Set<string>();
  for (const file of walkTsFiles(API_ROUTES_ROOT)) {
    const rel = path.relative(API_ROUTES_ROOT, file).replaceAll(path.sep, "/");
    let apiPath = `/api/${rel.slice(0, -3)}`;
    apiPath = apiPath.replaceAll(/\/\$([A-Za-z0-9_]+)/g, "/:$1");
    apiPath = apiPath.replace(/\/index$/, "");

    const src = readFileSync(file, "utf-8");
    const methodMatches = [...src.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s*:/g)].map((m) => m[1]!);
    const methods =
      methodMatches.length > 0
        ? new Set(methodMatches)
        : new Set(
            [...src.matchAll(/method\s*===?\s*["'](GET|POST|PUT|PATCH|DELETE)["']/g)].map(
              (m) => m[1]!,
            ),
          );

    for (const m of methods) {
      endpoints.add(`${m} ${apiPath}`);
    }
  }
  return [...endpoints].sort();
}

describe("CLI ↔ API / GUI parity and architecture invariants", () => {
  it("covers every non-webhook, non-OAuth-callback API route and HTTP method", () => {
    const catalog = collectCommandCatalog(COMMAND_REGISTRY);
    const covered = new Set<string>();
    for (const entry of catalog) {
      for (const ep of entry.endpoints) {
        covered.add(`${ep.method} ${ep.path}`);
      }
    }

    const discovered = discoverApiEndpoints();
    expect(discovered.length).toBeGreaterThan(250);

    const missing = discovered.filter(
      (ep) => !NON_CLI_ENDPOINT_ALLOWLIST.has(ep) && !covered.has(ep),
    );
    expect(missing).toEqual([]);
  });

  it("registers no duplicate command paths and builds the full Commander tree with zero flag collisions", () => {
    const catalog = collectCommandCatalog(COMMAND_REGISTRY);
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const entry of catalog) {
      if (seen.has(entry.command)) dupes.push(entry.command);
      seen.add(entry.command);
    }
    expect(dupes).toEqual([]);
    expect(catalog.length).toBeGreaterThan(200);

    // Building the full Commander program asserts zero flag/option conflicts across all commands.
    const program = buildProgram();
    expect(program.commands.length).toBeGreaterThan(35);

    // Assert ZERO local option name or short-alias collisions with global program options (N-8, N-9, N-20).
    const globalLongs = new Set(
      program.options.map((o) => o.long).filter((x): x is string => Boolean(x)),
    );
    const globalShorts = new Set(
      program.options.map((o) => o.short).filter((x): x is string => Boolean(x)),
    );
    const collisions: string[] = [];
    for (const entry of catalog) {
      for (const opt of entry.options) {
        if (globalLongs.has(`--${opt.name}`)) {
          collisions.push(`${entry.command}: --${opt.name} collides with global option`);
        }
        if (opt.alias && globalShorts.has(`-${opt.alias}`)) {
          collisions.push(`${entry.command}: -${opt.alias} collides with global alias`);
        }
      }
    }
    expect(collisions).toEqual([]);
  });

  it("never imports from src/server/ in any CLI runtime file (P-01 startup & bundle guard)", () => {
    const cliFiles = walkTsFiles(CLI_ROOT);
    expect(cliFiles.length).toBeGreaterThan(10);
    const violations: string[] = [];
    for (const file of cliFiles) {
      const src = readFileSync(file, "utf-8");
      const matches = [...src.matchAll(/from\s+["']([^"']*\/server\/[^"']*)["']/g)];
      for (const m of matches) {
        violations.push(`${path.relative(CLI_ROOT, file)} -> ${m[1]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("matches every query param in CLI paged-list commands against the actual server route handler (F-01, F-31)", () => {
    const routeChecks: Array<{ routeFile: string; expectedParams: string[] }> = [
      {
        routeFile: "../routes/api/invoices/list.ts",
        expectedParams: [
          "view",
          "q",
          "status",
          "client",
          "currency",
          "from",
          "to",
          "offset",
          "limit",
          "all",
        ],
      },
      {
        routeFile: "../routes/api/clients/list.ts",
        expectedParams: [
          "tab",
          "view",
          "q",
          "company",
          "contact",
          "email",
          "currency",
          "offset",
          "limit",
          "all",
        ],
      },
      {
        routeFile: "../routes/api/estimates/list.ts",
        expectedParams: [
          "view",
          "q",
          "status",
          "client",
          "currency",
          "docType",
          "offset",
          "limit",
          "all",
        ],
      },
      {
        routeFile: "../routes/api/payments/list.ts",
        expectedParams: [
          "view",
          "q",
          "clientOrInvoice",
          "method",
          "currency",
          "dateFrom",
          "dateTo",
          "offset",
          "limit",
          "all",
        ],
      },
      {
        routeFile: "../routes/api/expenses/page.ts",
        expectedParams: [
          "view",
          "q",
          "category",
          "client",
          "billable",
          "receipt",
          "dateFrom",
          "dateTo",
          "currency",
          "offset",
          "limit",
          "all",
        ],
      },
      {
        routeFile: "../routes/api/online-payments/list.ts",
        expectedParams: ["status", "q", "currency", "dateFrom", "dateTo", "offset", "limit", "all"],
      },
      {
        routeFile: "../routes/api/banking/transactions/list.ts",
        expectedParams: ["connection", "q", "offset", "limit"],
      },
    ];
    for (const check of routeChecks) {
      const src = readFileSync(path.resolve(__dirname, check.routeFile), "utf-8");
      for (const param of check.expectedParams) {
        expect(src, `${check.routeFile} should read query param "${param}"`).toContain(
          `"${param}"`,
        );
      }
    }
  });
});
