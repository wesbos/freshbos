import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { CREDIT_LINES_MISSING, CREDIT_TOTAL_MISSING } from "./context";
import { importDomainRecord } from "./index";
import { importRecordBatch, recordSourceExport } from "./records";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function ctx() {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  return {
    sqlite,
    importedAt: "2026-01-01T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
}

const credit = {
  creditid: 7,
  id: 7,
  clientid: 3,
  credit_number: "0000007",
  credit_type: "Overpayment",
  amount: { amount: "40.95", code: "USD" },
  paid: { amount: "40.95", code: "USD" },
  create_date: "2024-03-10",
};
const payment = {
  paymentid: 11,
  id: 11,
  invoiceid: 5,
  clientid: 3,
  overpaymentid: 7,
  amount: { amount: "300.00", code: "USD" },
  date: "2024-03-10",
  type: "Check",
};

function linked() {
  const row = sqlite!
    .prepare("SELECT credit_type AS type, raw_json AS raw FROM credit_notes WHERE source_id = '7'")
    .get() as { type: string; raw: string };
  const raw = JSON.parse(row.raw);
  return [row.type, raw.overpayment_invoice_source_id ?? null, raw.overpayment_source ?? null];
}

describe("importing FreshBooks overpayment credits", () => {
  it("maps the Overpayment credit type onto the app's overpayment credit, linked to the invoice (credit first)", () => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", credit);
    expect(linked()).toEqual(["overpayment", null, "freshbooks"]);
    importDomainRecord(c, "payments", payment);
    expect(linked()).toEqual(["overpayment", "5", "freshbooks"]);
  });

  it("links it when the payment was imported first", () => {
    const c = ctx();
    importDomainRecord(c, "payments", payment);
    importDomainRecord(c, "creditNotes", credit);
    expect(linked()).toEqual(["overpayment", "5", "freshbooks"]);
  });

  it("leaves other credit types alone", () => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", { ...credit, credit_type: "Goodwill" });
    importDomainRecord(c, "payments", payment);
    const row = sqlite!
      .prepare("SELECT credit_type AS type, raw_json AS raw FROM credit_notes")
      .get() as { type: string; raw: string };
    expect(row.type).toBe("Goodwill");
    expect(JSON.parse(row.raw).overpayment_invoice_source_id).toBeUndefined();
  });
});

describe("importing a credit's remaining amount", () => {
  // Intl reports no decimals for HUF and IQD; invoices keep 2 and 3 (src/shared/currencies.ts).
  it.each([
    ["HUF", "1000.40", "0.10", "1000.30"],
    ["IQD", "1000.400", "0.100", "1000.300"],
  ])("keeps the decimals invoices keep in %s", (code, amount, paid, remaining) => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", {
      ...credit,
      credit_type: "Goodwill",
      amount: { amount, code },
      paid: { amount: paid, code },
    });
    expect(
      sqlite!.prepare("SELECT remaining_amount AS r FROM credit_notes WHERE source_id = '7'").get(),
    ).toEqual({ r: remaining });
  });

  it("keeps the full amount remaining when paid is null or omitted", () => {
    const c = ctx();
    const { paid: _omitted, ...withoutPaid } = credit;
    importDomainRecord(c, "creditNotes", {
      ...withoutPaid,
      creditid: 8,
      id: 8,
      credit_type: "Goodwill",
      amount: { amount: "250.00", code: "USD" },
      paid: null,
    });
    importDomainRecord(c, "creditNotes", {
      ...withoutPaid,
      creditid: 9,
      id: 9,
      credit_type: "Goodwill",
      amount: { amount: "1000", code: "JPY" },
    });
    importDomainRecord(c, "creditNotes", {
      ...withoutPaid,
      creditid: 10,
      id: 10,
      credit_type: "Goodwill",
      amount: { amount: "50.250", code: "KWD" },
      paid: null,
    });
    expect(
      sqlite!
        .prepare(
          "SELECT source_id AS id, remaining_amount AS r FROM credit_notes ORDER BY CAST(source_id AS INTEGER)",
        )
        .all(),
    ).toEqual([
      { id: "8", r: "250.00" },
      { id: "9", r: "1000" },
      { id: "10", r: "50.250" },
    ]);
  });
});

/**
 * Only a goodwill credit's lines say how much of it is tax. One whose lines can't be used
 * (creditNoteLinesMissing) is still imported, as importCreditNote always has, from whatever
 * details it can read, and reported in `unverifiedCreditTax`. It fails instead when it has no
 * total, or when a refresh would replace a verified split: lines imported earlier that were usable.
 */
describe("importing a goodwill credit's lines", () => {
  const usd = (amount: string) => ({ amount, code: "USD" });
  const goodwill = { ...credit, credit_type: "goodwill", amount: usd("105.00"), paid: usd("0.00") };
  const TAXED = { amount: usd("100.00"), taxName1: "GST", taxAmount1: "5" };
  const UNTAXED = { amount: usd("105.00") };
  const SPLIT = [{ amount: "100.00", tax: "5.00" }];
  /** What importCreditNote stores for a credit without lines: its total, and no tax. */
  const TOTAL_ONLY = [{ amount: "105.00", tax: null }];
  const UNVERIFIED = "unverified";

  /** Imports one export's credits: the counts, the ids not imported and the ids with unverified tax. */
  function importCredits(
    c: ReturnType<typeof ctx>,
    exportId: string,
    records: unknown[],
    mode: "merge" | "refresh" = "merge",
  ) {
    recordSourceExport(c.sqlite, { id: exportId, createdAt: c.importedAt });
    const result = importRecordBatch(c, { exportId, mode }, "creditNotes", records);
    return {
      imported: result.imported,
      skipped: result.skipped,
      locked: result.locked ?? [],
      failed: (result.failed ?? []).map((f) => f.id),
      messages: (result.failed ?? []).map((f) => f.message),
      unverified: result.unverifiedCreditTax ?? [],
    };
  }
  /** The credit's stored lines: the amount and the tax worked out from its rate. */
  const stored = (id: number) =>
    sqlite!
      .prepare(
        `SELECT amount, tax_amount_1 AS tax FROM credit_note_lines
          WHERE credit_note_source_id = ? ORDER BY id`,
      )
      .all(String(id)) as Array<{ amount: string; tax: string | null }>;
  const creditIds = () =>
    (
      sqlite!
        .prepare("SELECT source_id AS id FROM credit_notes ORDER BY CAST(source_id AS INTEGER)")
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
  /** The FreshBooks record kept for a credit (source_records), or null. */
  const sourceRecord = (id: number) => {
    const row = sqlite!
      .prepare(
        "SELECT raw_json AS raw FROM source_records WHERE endpoint_id = 'creditNotes' AND source_id = ?",
      )
      .get(String(id)) as { raw: string } | undefined;
    return row ? JSON.parse(row.raw) : null;
  };

  // The lines of a 105.00 credit, and the first line's tax once imported.
  const cases: Array<[string, unknown, string]> = [
    ["a taxed line", [TAXED], "5.00"],
    ["an untaxed line with no tax fields", [UNTAXED], "0.00"],
    ["a named tax at a zero rate", [{ ...UNTAXED, taxName1: "GST", taxAmount1: "0" }], "0.00"],
    ["a rate without a tax name", [{ ...TAXED, taxName1: "" }], "5.00"],
    ["a taxed line and a zero line", [TAXED, { ...UNTAXED, amount: usd("0.00") }], "5.00"],
    [
      "a quantity and unit cost in place of an amount",
      [{ ...TAXED, amount: undefined, qty: "2", unit_cost: usd("50.00") }],
      "5.00",
    ],
    ["no lines field", undefined, UNVERIFIED],
    ["null lines", null, UNVERIFIED],
    ["an empty list", [], UNVERIFIED],
    ["a null line", [null], UNVERIFIED],
    ["a non-numeric amount", [{ ...TAXED, amount: usd("not-an-amount") }], UNVERIFIED],
    [
      "no amount and a non-numeric unit cost",
      [{ ...TAXED, amount: undefined, unit_cost: usd("not-an-amount") }],
      UNVERIFIED,
    ],
    ["a named tax at a non-numeric rate", [{ ...TAXED, taxAmount1: "unknown" }], UNVERIFIED],
    ["a named tax without a rate", [{ ...TAXED, taxAmount1: undefined }], UNVERIFIED],
    ["a named second tax without a rate", [{ ...TAXED, taxName2: "PST" }], UNVERIFIED],
    ["an unnamed second tax at a non-numeric rate", [{ ...TAXED, taxAmount2: "?" }], UNVERIFIED],
  ];

  it("imports every new credit that has a total, and reports the ones whose lines are missing or invalid", () => {
    // One batch: credit 100 has the first case's lines, 101 the second's, and so on.
    const records = cases.map(([, lines], i) => ({
      ...goodwill,
      id: 100 + i,
      creditid: 100 + i,
      lines,
    }));
    const result = importCredits(ctx(), "x", records);
    const outcome = cases.map(([label], i) => [
      label,
      result.unverified.includes(String(100 + i)) ? UNVERIFIED : stored(100 + i)[0]?.tax,
    ]);
    expect(outcome).toEqual(cases.map(([label, , expected]) => [label, expected]));
    // A warning, not a failure: all of them are imported, with their FreshBooks records.
    expect(result).toMatchObject({ imported: cases.length, failed: [] });
    expect(creditIds()).toEqual(cases.map((_, i) => String(100 + i)));
    cases.forEach(([, lines], i) => {
      expect(sourceRecord(100 + i)).toEqual(JSON.parse(JSON.stringify(records[i])));
      // Without any line, the total is stored and no tax is made up.
      if (!Array.isArray(lines) || !lines.some(Boolean))
        expect(stored(100 + i)).toEqual(TOTAL_ONLY);
    });
  });

  it("an older export has no lines: every credit imports, and only the goodwill credit's tax is unverified", () => {
    const c = ctx();
    // `goodwill` (credit 7) has no lines, like every credit in an export made before they were asked for.
    const overpayment = { ...credit, id: 8, creditid: 8 };
    const deleted = { ...goodwill, id: 9, creditid: 9, vis_state: 1 };
    expect(importCredits(c, "older", [goodwill, overpayment, deleted])).toMatchObject({
      imported: 3,
      failed: [],
      unverified: ["7"],
    });
    expect(creditIds()).toEqual(["7", "8", "9"]);
    expect(stored(7)).toEqual(TOTAL_ONLY);

    // A merge leaves what was imported alone, as it does for every record.
    expect(importCredits(c, "newer", [{ ...goodwill, lines: [TAXED] }])).toMatchObject({
      imported: 0,
      skipped: 1,
      failed: [],
      unverified: [],
    });
    expect(stored(7)).toEqual(TOTAL_ONLY);
  });

  it("a refresh accepts usable lines, and without them replaces anything but a verified split", () => {
    const c = ctx();
    expect(importCredits(c, "first", [goodwill]).unverified).toEqual(["7"]);

    // Still without lines, now partly applied: no verified split is at stake, so it is refreshed.
    const applied = { ...goodwill, paid: usd("40.00") };
    expect(importCredits(c, "again", [applied], "refresh")).toMatchObject({
      imported: 1,
      failed: [],
      unverified: ["7"],
    });
    const row = sqlite!
      .prepare(
        `SELECT paid_amount AS paid, remaining_amount AS remaining, raw_json AS raw
           FROM credit_notes WHERE source_id = '7'`,
      )
      .get() as { paid: string; remaining: string; raw: string };
    expect([Number(row.paid), Number(row.remaining)]).toEqual([40, 65]);
    expect(JSON.parse(row.raw).paid).toEqual(usd("40.00"));
    expect(sourceRecord(7)).toEqual(applied);
    expect(stored(7)).toEqual(TOTAL_ONLY);

    // The lines arrive: the correction is taken, with no warning.
    const withLines = { ...goodwill, lines: [TAXED] };
    expect(importCredits(c, "lines", [withLines], "refresh")).toMatchObject({
      imported: 1,
      failed: [],
      unverified: [],
    });
    expect(stored(7)).toEqual(SPLIT);

    // A refresh from an export without usable lines never replaces the split.
    const incomplete: unknown[] = [undefined, [], [{ ...TAXED, taxAmount1: "unknown" }]];
    incomplete.forEach((lines, i) => {
      const result = importCredits(c, `incomplete-${i}`, [{ ...goodwill, lines }], "refresh");
      expect(result).toMatchObject({ imported: 0, failed: ["7"], unverified: [] });
      expect(result.messages).toEqual([CREDIT_LINES_MISSING]);
      expect(stored(7)).toEqual(SPLIT);
      expect(sourceRecord(7)).toEqual(withLines);
    });

    // Another valid correction is taken too.
    expect(
      importCredits(c, "corrected", [{ ...goodwill, lines: [UNTAXED] }], "refresh"),
    ).toMatchObject({ imported: 1, failed: [], unverified: [] });
    expect(stored(7)).toEqual([{ amount: "105.00", tax: "0.00" }]);
  });

  it("does not import a new credit that has neither usable lines nor a total", () => {
    const { amount: _omitted, ...withoutTotal } = goodwill;
    const result = importCredits(ctx(), "x", [
      { ...withoutTotal, id: 20, creditid: 20 },
      { ...goodwill, id: 21, creditid: 21, amount: null },
      { ...goodwill, id: 22, creditid: 22, amount: usd("not-an-amount"), lines: [] },
      // Controls: a total without lines, and money on account, which needs no lines.
      { ...goodwill, id: 23, creditid: 23 },
      { ...credit, id: 24, creditid: 24 },
    ]);
    expect(result).toMatchObject({
      imported: 2,
      failed: ["20", "21", "22"],
      messages: [CREDIT_TOTAL_MISSING, CREDIT_TOTAL_MISSING, CREDIT_TOTAL_MISSING],
      unverified: ["23"],
    });
    expect(creditIds()).toEqual(["23", "24"]);
    expect(sourceRecord(20)).toBeNull();
  });

  it("reports unverified tax only for a credit that was written", () => {
    const c = ctx();
    // A record that cannot be saved fails the batch, so each is imported on its own.
    const unsavable = { ...goodwill, id: 30, creditid: 30, lines: [TAXED], extra: BigInt(1) };
    expect(importCredits(c, "x", [goodwill, unsavable])).toMatchObject({
      imported: 1,
      failed: ["30"],
      unverified: ["7"],
    });
    expect(creditIds()).toEqual(["7"]);

    // A credit dated on or before the lock date is not imported, so it is not reported either.
    const settings = JSON.stringify({ accounting: { financialLockDate: "2024-12-31" } });
    if (!sqlite!.prepare("UPDATE business_settings SET raw_json = ?").run(settings).changes)
      sqlite!.prepare("INSERT INTO business_settings (raw_json) VALUES (?)").run(settings);
    expect(importCredits(c, "y", [{ ...goodwill, id: 31, creditid: 31 }])).toMatchObject({
      imported: 0,
      locked: ["31"],
      failed: [],
      unverified: [],
    });
    expect(creditIds()).toEqual(["7"]);
  });
});
