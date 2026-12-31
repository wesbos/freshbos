/**
 * Exports a read-only FreshBooks snapshot to <BOSBOOKS_DATA_DIR>/freshbooks/raw/<id> (the
 * advanced/offline import path; the in-app import is Settings → Import from FreshBooks). See
 * docs/importing-from-freshbooks.md.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { getConfig } from "./lib/config";
import { createChecksum, FreshBooksClient } from "./lib/freshbooks-client";
import { FreshBooksApiError, FRESHBOOKS_USERS_ME_PATH } from "../server/freshbooks/client";
import { allFreshBooksEndpoints, buildReportRequests } from "../shared/freshbooks-endpoints";
import { creditNoteLinesMissing, sourceId as recordSourceId } from "../importers/context";
import { missingClientIdsFromRecords } from "../importers/records";
import type { EndpointDefinition, SnapshotManifest, SnapshotManifestEntry } from "../shared/types";

const argValue = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(`--${name}=`.length);
const reportStart = argValue("start");
const reportEnd = argValue("end");
const reportCurrencies = (argValue("currency") ?? "")
  .split(",")
  .map((c) => c.trim().toUpperCase())
  .filter(Boolean);
const reportBasisArg = argValue("basis");
const reportBases: boolean[] =
  reportBasisArg === "cash" ? [true] : reportBasisArg === "accrual" ? [false] : [false, true];
const selected = process.argv
  .slice(2)
  .filter((arg) => arg.startsWith("--only="))
  .flatMap((arg) =>
    arg
      .slice("--only=".length)
      .split(",")
      .map((item) => item.trim()),
  );

const config = await getConfig();
const accessToken = config.freshBooksAccessToken;
if (!accessToken) {
  console.error(
    "Missing FreshBooks access token. Run `pnpm run freshbooks:auth-url`, then `pnpm run freshbooks:token --code=...` first.",
  );
  process.exit(1);
}

// The same object, not a copy: the client reads the ids that are filled in below.
const client = new FreshBooksClient(Object.assign(config, { freshBooksAccessToken: accessToken }));
// The account id, business id and UUID are discovered from /users/me; set
// FRESHBOOKS_BUSINESS_ID to choose a business when the login has several.
const businessIdentity = await discoverBusinessIdentity();
config.freshBooksBusinessId ??= businessIdentity.businessId;
config.freshBooksBusinessUuid ??= businessIdentity.businessUuid;
config.freshBooksAccountId ??= businessIdentity.accountId;
if (!config.freshBooksAccountId) {
  console.error("Could not determine the FreshBooks account id. Set FRESHBOOKS_ACCOUNT_ID.");
  process.exit(1);
}
const exportId = new Date().toISOString().replaceAll(/[:.]/g, "-");
const exportDir = path.join(config.importDir, "raw", exportId);
await mkdir(exportDir, { recursive: true });

const endpoints = allFreshBooksEndpoints.filter((endpoint) => {
  if (!endpoint.exportable) return false;
  if (selected.length === 0) return true;
  return selected.includes(endpoint.id);
});

const manifest: SnapshotManifest = {
  id: exportId,
  createdAt: new Date().toISOString(),
  accountId: config.freshBooksAccountId,
  businessId: config.freshBooksBusinessId,
  entries: [],
};
const exportedRecords = new Map<string, unknown[]>();

for (const endpoint of endpoints) {
  manifest.entries.push(await exportEndpoint(endpoint));
}

await exportMissingDeletedClients();

await writeFile(path.join(exportDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`FreshBooks snapshot written to ${exportDir}`);

async function exportEndpoint(endpoint: EndpointDefinition): Promise<SnapshotManifestEntry> {
  const endpointDir = path.join(exportDir, endpoint.id.replaceAll(/[:/]/g, "_"));
  await mkdir(endpointDir, { recursive: true });

  if (endpoint.id === "serviceRates")
    return exportDependentEndpoint(endpoint, "services", "service/{id}/rate");
  if (endpoint.id === "invoicePaymentOptions")
    return exportDependentEndpoint(endpoint, "invoices", "invoice/{id}/payment_options");
  if (endpoint.id.startsWith("report:")) return exportReportEndpoint(endpoint, endpointDir);

  const files: string[] = [];
  const allRecords: unknown[] = [];
  let page = 1;
  let totalPages = 1;
  let total = 0;

  try {
    do {
      const pageData = await fetchEndpointPage(endpoint, page);
      totalPages = pageData.pages || 1;
      total = pageData.total;
      allRecords.push(...pageData.data);

      const filename = `page-${String(page).padStart(4, "0")}.json`;
      const filePath = path.join(endpointDir, filename);
      await writeFile(filePath, `${JSON.stringify(pageData.raw, null, 2)}\n`);
      files.push(path.relative(exportDir, filePath));

      page += 1;
    } while (endpoint.supportsPagination && page <= totalPages);

    if (endpoint.id === "creditNotes") checkCreditNoteLines(allRecords);

    const recordsPath = path.join(endpointDir, "records.json");
    await writeFile(recordsPath, `${JSON.stringify(allRecords, null, 2)}\n`);
    files.push(path.relative(exportDir, recordsPath));
    exportedRecords.set(endpoint.id, allRecords);

    console.log(`${endpoint.id}: exported ${allRecords.length} records`);

    return {
      endpointId: endpoint.id,
      label: endpoint.label,
      path: endpoint.path,
      exportedAt: new Date().toISOString(),
      pages: totalPages,
      total,
      records: allRecords.length,
      files,
      checksum: createChecksum(allRecords),
      status: "ok",
    };
  } catch (error) {
    if (!process.argv.includes("--strict")) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`${endpoint.id}: skipped (${message.split("\n")[0]})`);

      return {
        endpointId: endpoint.id,
        label: endpoint.label,
        path: endpoint.path,
        exportedAt: new Date().toISOString(),
        pages: 0,
        total: 0,
        records: 0,
        files,
        checksum: createChecksum([]),
        status: "skipped",
        error: message,
      };
    }

    throw error;
  }
}

/**
 * Warns about credits whose tax the import cannot verify (creditNoteLinesMissing). With --strict,
 * fails instead.
 */
function checkCreditNoteLines(records: unknown[]): void {
  const ids: string[] = [];
  for (const raw of records) {
    if (isRecord(raw) && creditNoteLinesMissing(raw)) ids.push(recordSourceId(raw));
  }
  if (ids.length === 0) return;
  const problem = `creditNotes: a line amount or tax rate is missing or invalid on ${ids.length} of ${records.length} credits (ids: ${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ", …" : ""}).`;
  if (process.argv.includes("--strict")) throw new Error(problem);
  console.warn(
    `${problem} The import cannot verify the tax on these credits. One with a total is imported with a warning, and its sales and tax may be wrong. A refresh keeps an earlier usable split. Export again to retry.`,
  );
}

function exportedReportScope(): {
  periods: Array<{ startDate: string; endDate: string }>;
  currencies: string[];
} {
  const years = new Set<string>();
  const currencies = new Set<string>(reportCurrencies);
  const scan = (endpointId: string, dateKey: string) => {
    for (const raw of exportedRecords.get(endpointId) ?? []) {
      if (!isRecord(raw)) continue;
      const d = typeof raw[dateKey] === "string" ? raw[dateKey] : "";
      const y = d.slice(0, 4);
      if (/^\d{4}$/.test(y)) years.add(y);
      if (reportCurrencies.length === 0) {
        const amt = isRecord(raw.amount) ? raw.amount : null;
        const c =
          (typeof raw.currency_code === "string" && raw.currency_code) ||
          (amt && typeof amt.code === "string" && amt.code) ||
          "";
        if (c) currencies.add(c.toUpperCase());
      }
    }
  };
  scan("invoices", "create_date");
  scan("payments", "date");
  scan("expenses", "date");
  scan("bills", "issue_date");
  scan("creditNotes", "create_date");
  scan("otherIncomes", "date");

  const periods =
    reportStart && reportEnd
      ? [{ startDate: reportStart, endDate: reportEnd }]
      : [...years].sort().map((y) => ({ startDate: `${y}-01-01`, endDate: `${y}-12-31` }));
  return { periods, currencies: [...currencies].sort() };
}

async function exportReportEndpoint(
  endpoint: EndpointDefinition,
  endpointDir: string,
): Promise<SnapshotManifestEntry> {
  const { periods, currencies } = exportedReportScope();
  const specs = buildReportRequests(endpoint.id, periods, currencies, reportBases);
  const files: string[] = [];
  const allRecords: unknown[] = [];

  try {
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]!;
      const pageData = await client.fetchPage(endpoint, 1, 100, {}, spec.query);
      const tagged = pageData.data.map((item) =>
        isRecord(item) ? { ...item, id: spec.id, _query: spec.query } : item,
      );
      allRecords.push(...tagged);
      const filename = `page-${String(i + 1).padStart(4, "0")}.json`;
      const filePath = path.join(endpointDir, filename);
      await writeFile(filePath, `${JSON.stringify(pageData.raw, null, 2)}\n`);
      files.push(path.relative(exportDir, filePath));
    }

    const recordsPath = path.join(endpointDir, "records.json");
    await writeFile(recordsPath, `${JSON.stringify(allRecords, null, 2)}\n`);
    files.push(path.relative(exportDir, recordsPath));
    exportedRecords.set(endpoint.id, allRecords);

    console.log(`${endpoint.id}: exported ${allRecords.length} report run(s)`);

    return {
      endpointId: endpoint.id,
      label: endpoint.label,
      path: endpoint.path,
      exportedAt: new Date().toISOString(),
      pages: specs.length,
      total: allRecords.length,
      records: allRecords.length,
      files,
      checksum: createChecksum(allRecords),
      status: "ok",
    };
  } catch (error) {
    if (!process.argv.includes("--strict")) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`${endpoint.id}: skipped (${message.split("\n")[0]})`);
      return {
        endpointId: endpoint.id,
        label: endpoint.label,
        path: endpoint.path,
        exportedAt: new Date().toISOString(),
        pages: 0,
        total: 0,
        records: 0,
        files,
        checksum: createChecksum([]),
        status: "skipped",
        error: message,
      };
    }
    throw error;
  }
}

async function exportDependentEndpoint(
  endpoint: EndpointDefinition,
  parentEndpointId: string,
  pathTemplate: string,
): Promise<SnapshotManifestEntry> {
  const endpointDir = path.join(exportDir, endpoint.id.replaceAll(/[:/]/g, "_"));
  await mkdir(endpointDir, { recursive: true });
  const parents = exportedRecords.get(parentEndpointId) ?? [];
  const files: string[] = [];
  const allRecords: unknown[] = [];
  const errors: string[] = [];

  try {
    for (const parent of parents.filter(isRecord)) {
      const id = sourceId(parent);
      const pathForParent = `/${pathTemplate.replace("{id}", encodeURIComponent(id))}`;
      const filename = `${parentEndpointId}-${id}.json`;
      const filePath = path.join(endpointDir, filename);
      try {
        const raw = await client.requestJson({ endpoint, path: pathForParent });
        await writeFile(filePath, `${JSON.stringify(raw, null, 2)}\n`);
        files.push(path.relative(exportDir, filePath));
        allRecords.push({ parentEndpointId, parentSourceId: id, response: raw });
      } catch (error) {
        if (error instanceof FreshBooksApiError && error.status === 404) {
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${parentEndpointId}:${id}: ${message}`);
        allRecords.push({ parentEndpointId, parentSourceId: id, error: message });
      }
    }

    const recordsPath = path.join(endpointDir, "records.json");
    await writeFile(recordsPath, `${JSON.stringify(allRecords, null, 2)}\n`);
    files.push(path.relative(exportDir, recordsPath));
    exportedRecords.set(endpoint.id, allRecords);

    console.log(`${endpoint.id}: exported ${allRecords.length} dependent records`);

    return {
      endpointId: endpoint.id,
      label: endpoint.label,
      path: endpoint.path,
      exportedAt: new Date().toISOString(),
      pages: 1,
      total: allRecords.length,
      records: allRecords.length,
      files,
      checksum: createChecksum(allRecords),
      status: errors.length === 0 ? "ok" : "failed",
      error: errors.length ? errors.join("\n") : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`${endpoint.id}: skipped (${message.split("\n")[0]})`);
    return {
      endpointId: endpoint.id,
      label: endpoint.label,
      path: endpoint.path,
      exportedAt: new Date().toISOString(),
      pages: 0,
      total: 0,
      records: 0,
      files,
      checksum: createChecksum([]),
      status: "skipped",
      error: message,
    };
  }
}

async function discoverBusinessIdentity(): Promise<{
  businessId?: string;
  businessUuid?: string;
  accountId?: string;
}> {
  try {
    const raw = await client.requestJson({
      path: FRESHBOOKS_USERS_ME_PATH,
      endpoint: { base: "auth" },
    });
    const memberships = (
      deepFindArray(raw, "business_memberships") ??
      deepFindArray(raw, "businessMemberships") ??
      []
    ).filter(isRecord);
    const businesses = memberships.map((m) => (isRecord(m.business) ? m.business : m));
    const wanted = config.freshBooksBusinessId;
    const business = wanted
      ? businesses.find((b) => String(b.id ?? b.business_id ?? b.businessid) === wanted)
      : businesses.length === 1
        ? businesses[0]
        : undefined;
    if (!business) {
      if (businesses.length > 1) {
        const list = businesses
          .map((b) => `${String(b.id)} (${String(b.name ?? "unnamed")})`)
          .join(", ");
        console.error(
          `This FreshBooks login has several businesses: ${list}. Set FRESHBOOKS_BUSINESS_ID to pick one.`,
        );
        process.exit(1);
      }
      return {};
    }
    const id = business.id ?? business.business_id ?? business.businessid;
    const uuid = business.business_uuid ?? business.uuid;
    const accountId = business.account_id;
    if (id) console.log(`Discovered FreshBooks business id ${String(id)}`);
    if (accountId) console.log(`Discovered FreshBooks account id ${String(accountId)}`);
    return {
      businessId: id ? String(id) : undefined,
      businessUuid: uuid ? String(uuid) : undefined,
      accountId: accountId ? String(accountId) : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Could not discover business id: ${message.split("\n")[0]}`);
  }

  return {};
}

async function fetchEndpointPage(
  endpoint: EndpointDefinition,
  page: number,
  search: Record<string, string | number> = {},
) {
  try {
    return await client.fetchPage(endpoint, page, 100, search);
  } catch (error) {
    if ((endpoint.includes?.length ?? 0) === 0) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `${endpoint.id}: retrying page ${page} without includes after ${message.split("\n")[0]}`,
    );
    return client.fetchPageWithoutIncludes(endpoint, page, 100, search);
  }
}

async function exportMissingDeletedClients(): Promise<void> {
  const clientsEntry = manifest.entries.find(
    (entry) => entry.endpointId === "clients" && entry.status === "ok",
  );
  const clientsEndpoint = endpoints.find((endpoint) => endpoint.id === "clients");
  if (!clientsEntry || !clientsEndpoint) return;

  const missing = missingClientIdsFromRecords(exportedRecords);
  if (missing.size === 0) return;

  const remaining = new Set(missing);
  const endpointDir = path.join(exportDir, "clients");
  const matched: unknown[] = [];
  const addedFiles: string[] = [];
  let page = 1;
  let totalPages = 1;

  try {
    do {
      const pageData = await fetchEndpointPage(clientsEndpoint, page, { vis_state: 1 });
      totalPages = pageData.pages || 1;
      const filename = `deleted-page-${String(page).padStart(4, "0")}.json`;
      const filePath = path.join(endpointDir, filename);
      await writeFile(filePath, `${JSON.stringify(pageData.raw, null, 2)}\n`);
      addedFiles.push(path.relative(exportDir, filePath));

      for (const raw of pageData.data) {
        if (!isRecord(raw)) continue;
        const id = recordSourceId(raw);
        if (!remaining.has(id)) continue;
        matched.push(raw);
        remaining.delete(id);
      }

      page += 1;
    } while (clientsEndpoint.supportsPagination && page <= totalPages && remaining.size > 0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`clients: could not fetch deleted clients (${message.split("\n")[0]})`);
  }

  if (matched.length === 0) return;

  const combined = [...(exportedRecords.get("clients") ?? []), ...matched];
  const recordsPath = path.join(endpointDir, "records.json");
  await writeFile(recordsPath, `${JSON.stringify(combined, null, 2)}\n`);
  exportedRecords.set("clients", combined);
  clientsEntry.records = combined.length;
  clientsEntry.total = combined.length;
  clientsEntry.pages += addedFiles.length;
  clientsEntry.files = [...clientsEntry.files, ...addedFiles];
  clientsEntry.checksum = createChecksum(combined);
  console.log(`clients: exported ${matched.length} deleted client(s) referenced by live records`);
}

function deepFindArray(value: unknown, key: string): unknown[] | undefined {
  if (!isRecord(value)) return undefined;
  const direct = value[key];
  if (Array.isArray(direct)) return direct;

  for (const child of Object.values(value)) {
    if (isRecord(child)) {
      const found = deepFindArray(child, key);
      if (found) return found;
    }
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sourceId(raw: Record<string, unknown>): string {
  return String(
    raw.id ??
      raw.userid ??
      raw.invoiceid ??
      raw.estimateid ??
      raw.expenseid ??
      raw.logid ??
      raw.itemid ??
      raw.taxid ??
      raw.projectid ??
      raw.serviceid ??
      raw.callbackid ??
      raw.billid ??
      raw.bill_paymentid ??
      raw.vendorid ??
      raw.creditid,
  );
}
