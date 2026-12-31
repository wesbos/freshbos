import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createFakeFreshBooks } from "../server/freshbooks/fake-freshbooks";
import type { FakeFreshBooksOptions } from "../server/freshbooks/fake-freshbooks";
import type { SnapshotManifest } from "../shared/types";

let dir: string;
const saved = { argv: process.argv, env: { ...process.env } };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-export-"));
  process.env.BOSBOOKS_DATA_DIR = path.join(dir, "data");
  process.env.FRESHBOOKS_ACCESS_TOKEN = "test-token";
  delete process.env.FRESHBOOKS_ACCOUNT_ID;
  delete process.env.FRESHBOOKS_BUSINESS_ID;
  delete process.env.FRESHBOOKS_BUSINESS_UUID;
  process.exitCode = undefined;
});

afterEach(() => {
  process.argv = saved.argv;
  process.env = { ...saved.env };
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function json(body: unknown, status = 200) {
  // No statusText: matches HTTP/2 responses from Node fetch against live FreshBooks.
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function runExport(
  fetchImpl: typeof fetch,
  args = ["--only=invoices,invoicePaymentOptions"],
): Promise<{
  manifest: SnapshotManifest;
  exportDir: string;
}> {
  vi.stubGlobal("fetch", fetchImpl);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  process.argv = ["node", "export-freshbooks.ts", ...args];
  vi.resetModules();
  await import("./export-freshbooks");
  const rawDir = path.join(process.env.BOSBOOKS_DATA_DIR!, "freshbooks", "raw");
  const exportId = readdirSync(rawDir).sort().at(-1)!;
  const exportDir = path.join(rawDir, exportId);
  const manifest = JSON.parse(
    readFileSync(path.join(exportDir, "manifest.json"), "utf-8"),
  ) as SnapshotManifest;
  return { manifest, exportDir };
}

function makeUsersMeResponse() {
  return json({
    response: {
      id: 501,
      business_memberships: [
        {
          role: "owner",
          business: {
            id: 77,
            name: "Acme Inc.",
            account_id: "AbC1",
            business_uuid: "uuid-77",
          },
        },
      ],
    },
  });
}

describe("export-freshbooks invoicePaymentOptions 404 handling", () => {
  it("treats HTTP 404 (even without 'Not Found' statusText) as an invoice with no payment options", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/api/v1/users/me") return makeUsersMeResponse();
      if (url.pathname === "/accounting/account/AbC1/invoices/invoices") {
        return json({
          response: {
            result: {
              invoices: [
                { id: 101, invoiceid: 101, invoice_number: "INV-101" },
                { id: 102, invoiceid: 102, invoice_number: "INV-102" },
              ],
              page: 1,
              pages: 1,
              per_page: 100,
              total: 2,
            },
          },
        });
      }
      if (url.pathname === "/payments/account/AbC1/invoice/101/payment_options") {
        return json({
          payment_options: { entity_id: "101", gateway_name: "stripe", has_credit_card: true },
        });
      }
      if (url.pathname === "/payments/account/AbC1/invoice/102/payment_options") {
        return json({ error: "Invoice has no payment options" }, 404);
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    };

    const { manifest, exportDir } = await runExport(fetchImpl);
    const entry = manifest.entries.find((e) => e.endpointId === "invoicePaymentOptions")!;
    expect(entry.status).toBe("ok");
    expect(entry.error).toBeUndefined();
    expect(entry.records).toBe(1);

    const records = JSON.parse(
      readFileSync(path.join(exportDir, "invoicePaymentOptions", "records.json"), "utf-8"),
    ) as Array<Record<string, unknown>>;
    expect(records).toHaveLength(1);
    expect(records[0]!.parentSourceId).toBe("101");
  });

  it("still marks invoicePaymentOptions failed on a non-404 error, even for an invoice whose id is 404", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/api/v1/users/me") return makeUsersMeResponse();
      if (url.pathname === "/accounting/account/AbC1/invoices/invoices") {
        return json({
          response: {
            result: {
              invoices: [{ id: 404, invoiceid: 404, invoice_number: "INV-404" }],
              page: 1,
              pages: 1,
              per_page: 100,
              total: 1,
            },
          },
        });
      }
      if (url.pathname === "/payments/account/AbC1/invoice/404/payment_options") {
        return json({ error: "Forbidden" }, 403);
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    };

    const { manifest } = await runExport(fetchImpl);
    const entry = manifest.entries.find((e) => e.endpointId === "invoicePaymentOptions")!;
    expect(entry.status).toBe("failed");
    expect(entry.error).toContain("403");
  });
});

/**
 * The import cannot verify the tax on a goodwill credit without usable lines
 * (creditNoteLinesMissing), so the export says which. The fake lists three records to a page. Its
 * one goodwill credit is 95001; its other three credits are money on account, which needs no lines.
 */
describe("export-freshbooks credits without usable lines", () => {
  type Fake = ReturnType<typeof createFakeFreshBooks>;
  const ADDED = 95101;

  function fake(options: FakeFreshBooksOptions = {}) {
    const fb = createFakeFreshBooks(options);
    fb.state.accessTokens.add(process.env.FRESHBOOKS_ACCESS_TOKEN!);
    return fb;
  }
  /** Adds a copy of the goodwill credit, on the second page, that names a tax without a rate. */
  function addInvalidCredit(fb: Fake) {
    const goodwill = fb.state.data.creditNotes.find((c) => c.credit_type === "goodwill")!;
    (fb.state.data.creditNotes as unknown[]).push({
      ...goodwill,
      id: ADDED,
      creditid: ADDED,
      lines: [{ ...goodwill.lines[0], taxName1: "GST", taxAmount1: undefined }],
    });
    return fb;
  }
  async function exportCredits(fb: Fake, ...flags: string[]) {
    const { manifest, exportDir } = await runExport(fb.fetch, ["--only=creditNotes", ...flags]);
    const records = JSON.parse(
      readFileSync(path.join(exportDir, "creditNotes", "records.json"), "utf-8"),
    ) as Array<{ id: number }>;
    return {
      entry: manifest.entries.find((e) => e.endpointId === "creditNotes")!,
      ids: records.map((record) => record.id),
      // Not the retry without includes, which warns once a page.
      warnings: vi
        .mocked(console.warn)
        .mock.calls.map((call) => String(call[0]))
        .filter((text) => text.includes("cannot verify the tax")),
    };
  }

  it("warns with the id of an invalid credit on a later page, and keeps every record", async () => {
    const { entry, ids, warnings } = await exportCredits(addInvalidCredit(fake()));
    // Still "ok": the import reads the entry, and flags only the credit named here.
    expect(entry).toMatchObject({ status: "ok", pages: 2, records: 5 });
    expect(ids).toContain(ADDED);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "on 1 of 5 credits (ids: 95101). The import cannot verify the tax on these credits",
    );
    expect(warnings[0]).not.toContain("skip");
  });

  it("fails with the id under --strict", async () => {
    await expect(exportCredits(addInvalidCredit(fake()), "--strict")).rejects.toThrow(
      "on 1 of 5 credits (ids: 95101)",
    );
  });

  it("warns about the goodwill credit only when the lines are refused (400)", async () => {
    const { entry, warnings } = await exportCredits(fake({ rejectIncludes: ["credit_notes"] }));
    expect(entry).toMatchObject({ status: "ok", records: 4 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("on 1 of 4 credits (ids: 95001)");
  });

  it("control: --strict passes without a warning when every credit has usable lines", async () => {
    const { entry, warnings } = await exportCredits(fake(), "--strict");
    expect(entry).toMatchObject({ status: "ok", records: 4 });
    expect(warnings).toEqual([]);
  });
});
