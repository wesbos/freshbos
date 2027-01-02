import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../db/client";
import { importRecordBatch, recordSourceExport } from "../importers/records";
import type { ImportContext } from "../importers/context";
import {
  compareFreshBooksReports,
  countsAsDifference,
  formatDetailedComparison,
  formatShareableComparison,
} from "./lib/compare-freshbooks-reports";

let dir: string;
const saved = { argv: process.argv, env: { ...process.env } };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-compare-"));
  process.env.DATABASE_URL = path.join(dir, "freshbos.sqlite");
  process.env.FRESHBOS_DATA_DIR = path.join(dir, "data");
  process.exitCode = undefined;
});

afterEach(() => {
  process.argv = saved.argv;
  process.env = { ...saved.env };
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function seedMatchingBooks(dbPath: string) {
  const { sqlite, db } = createDatabase(dbPath);
  const ctx: ImportContext = {
    sqlite,
    db,
    importedAt: "2026-01-15T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "CAD",
      timezone: "UTC",
    },
  };
  sqlite
    .prepare(
      `INSERT INTO business_settings (business_source_id, company_name, base_currency, raw_json)
       VALUES ('b-1', 'Initech Studio', 'CAD', '{"timezone":"UTC","expenseTaxRecoverable":true}')`,
    )
    .run();
  recordSourceExport(
    sqlite,
    { id: "exp-1", createdAt: "2026-01-15T00:00:00.000Z", accountId: "acct-1", businessId: "b-1" },
    { id: "exp-1", createdAt: "2026-01-15T00:00:00.000Z", entries: [] },
  );
  const opt = { exportId: "exp-1", mode: "merge" as const };
  importRecordBatch(ctx, opt, "clients", [
    { id: 10, userid: 10, organization: "Acme Corp", currency_code: "CAD", vis_state: 0 },
  ]);
  importRecordBatch(ctx, opt, "taxes", [
    { id: 1, taxid: 1, name: "HST", amount: "13", number: "12345RT", compound: false },
  ]);
  importRecordBatch(ctx, opt, "expenseCategories", [
    { id: 50, categoryid: 50, category: "Software", is_cogs: false, vis_state: 0 },
  ]);
  // One paid CAD invoice: $1,000.00 + $130.00 HST = $1,130.00
  importRecordBatch(ctx, opt, "invoices", [
    {
      id: 2001,
      invoiceid: 2001,
      invoice_number: "INV-9901",
      customerid: 10,
      organization: "Acme Corp",
      create_date: "2025-04-10",
      due_date: "2025-05-10",
      currency_code: "CAD",
      amount: { amount: "1130.00", code: "CAD" },
      paid: { amount: "1130.00", code: "CAD" },
      outstanding: { amount: "0.00", code: "CAD" },
      v3_status: "paid",
      vis_state: 0,
      lines: [
        {
          lineid: 1,
          name: "Design",
          description: "Web work",
          qty: "1",
          unit_cost: { amount: "1000.00", code: "CAD" },
          amount: { amount: "1000.00", code: "CAD" },
          taxName1: "HST",
          taxAmount1: "13",
        },
      ],
    },
  ]);
  importRecordBatch(ctx, opt, "payments", [
    {
      id: 3001,
      logid: 3001,
      invoiceid: 2001,
      clientid: 10,
      amount: { amount: "1130.00", code: "CAD" },
      date: "2025-04-15",
      type: "Bank Transfer",
      note: "Wire",
      vis_state: 0,
    },
  ]);
  // One expense: $113.00 total ($100.00 net + $13.00 recoverable HST)
  importRecordBatch(ctx, opt, "expenses", [
    {
      id: 4001,
      expenseid: 4001,
      categoryid: 50,
      vendor: "Cloud Co",
      date: "2025-04-20",
      amount: { amount: "113.00", code: "CAD" },
      taxName1: "HST",
      taxPercent1: "13",
      taxAmount1: { amount: "13.00", code: "CAD" },
      vis_state: 0,
    },
  ]);

  // Store matching FreshBooks reports for all 5 compared reports.
  importRecordBatch(ctx, opt, "report:taxsummary", [
    {
      id: "report:taxsummary:2025-01-01:2025-12-31:CAD:accrual",
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
      cash_based: false,
      total_invoiced: { amount: "1130.00", code: "CAD" },
      taxes: [
        {
          tax_name: "HST",
          taxable_amount_collected: { amount: "1000.00", code: "CAD" },
          tax_collected: { amount: "130.00", code: "CAD" },
          taxable_amount_paid: { amount: "100.00", code: "CAD" },
          tax_paid: { amount: "13.00", code: "CAD" },
          net_tax: { amount: "117.00", code: "CAD" },
          net_taxable_amount: { amount: "900.00", code: "CAD" },
        },
      ],
    },
  ]);
  importRecordBatch(ctx, opt, "report:profitloss_entity", [
    {
      id: "report:profitloss_entity:2025-01-01:2025-12-31:CAD:accrual",
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
      cash_based: false,
      income: [
        { description: "Sales", total: { amount: "1000.00", code: "CAD" }, children: [] },
        {
          description: "Cost of Goods Sold",
          total: { amount: "0.00", code: "CAD" },
          children: [],
        },
      ],
      expenses: [
        {
          description: "Software",
          total: { amount: "100.00", code: "CAD" },
          entry_type: "debit",
          children: [
            {
              description: "Expenses",
              total: { amount: "100.00", code: "CAD" },
              children: [],
            },
          ],
        },
      ],
      total_income: { description: "Gross Profit", total: { amount: "1000.00", code: "CAD" } },
      total_expenses: { description: "Total Expenses", total: { amount: "100.00", code: "CAD" } },
      net_profit: { description: "Net Profit (CAD)", total: { amount: "900.00", code: "CAD" } },
    },
  ]);
  importRecordBatch(ctx, opt, "report:trial_balance", [
    {
      id: "report:trial_balance:2025-01-01:2025-12-31:CAD:default",
      company_name: "Initech Studio",
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
      locale: "en",
      download_token: "tok-1",
      data: [
        {
          account_name: "Cash",
          account_number: "1000",
          account_sub_name: null,
          account_sub_number: null,
          account_type: "asset",
          categoryid: null,
          sub_accountid: null,
          debit: { amount: "1017.00", code: "CAD" },
          credit: { amount: "0.00", code: "CAD" },
        },
        {
          account_name: "Sales Taxes Payable",
          account_number: "2200",
          account_sub_name: "HST",
          account_sub_number: "2200-1",
          account_type: "liability",
          categoryid: null,
          sub_accountid: 11,
          debit: { amount: "0.00", code: "CAD" },
          credit: { amount: "117.00", code: "CAD" },
        },
        {
          account_name: "Sales",
          account_number: "4000",
          account_sub_name: null,
          account_sub_number: null,
          account_type: "income",
          categoryid: null,
          sub_accountid: null,
          debit: { amount: "0.00", code: "CAD" },
          credit: { amount: "1000.00", code: "CAD" },
        },
        {
          account_name: "Operating Expenses",
          account_number: "6000",
          account_sub_name: "Software",
          account_sub_number: "6000-1",
          account_type: "expense",
          categoryid: 50,
          sub_accountid: 12,
          debit: { amount: "100.00", code: "CAD" },
          credit: { amount: "0.00", code: "CAD" },
        },
      ],
    },
  ]);
  importRecordBatch(ctx, opt, "report:payments_collected", [
    {
      id: "report:payments_collected:2025-01-01:2025-12-31:CAD:default",
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_codes: ["CAD"],
      payments: [
        {
          date: "2025-04-15",
          client: "Acme Corp",
          clientid: 10,
          invoice_number: "INV-9901",
          invoiceid: 2001,
          method: "Bank Transfer",
          from_credit: false,
          amount: { amount: "1130.00", code: "CAD" },
        },
      ],
      totals: [{ amount: "1130.00", code: "CAD" }],
    },
  ]);
  importRecordBatch(ctx, opt, "report:invoice_details", [
    {
      id: "report:invoice_details:2025-01-01:2025-12-31:CAD:default",
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
      date_type: "issue",
      summary: {
        total: { amount: "1130.00", code: "CAD" },
        paid: { amount: "1130.00", code: "CAD" },
        outstanding: { amount: "0.00", code: "CAD" },
        surcharges: null,
      },
      clients: [
        {
          userid: 10,
          organization: "Acme Corp",
          fname: "Jane",
          lname: "Doe",
          email: "jane@example.com",
          summary: {
            total: { amount: "1130.00", code: "CAD" },
            paid: { amount: "1130.00", code: "CAD" },
            outstanding: { amount: "0.00", code: "CAD" },
            surcharges: null,
          },
          invoices: [
            {
              invoiceid: 2001,
              invoice_number: "INV-9901",
              create_date: "2025-04-10",
              due_date: "2025-05-10",
              date_paid: "2025-04-15",
              currency_code: "CAD",
              v3_status: "paid",
              subtotal: { amount: "1000.00", code: "CAD" },
              discount_total: { amount: "0.00", code: "CAD" },
              tax: { amount: "130.00", code: "CAD" },
              total: { amount: "1130.00", code: "CAD" },
              paid: { amount: "1130.00", code: "CAD" },
              outstanding: { amount: "0.00", code: "CAD" },
              surcharge_total: null,
              tax_summaries: [],
              lines: [],
            },
          ],
        },
      ],
    },
  ]);

  return { sqlite, db };
}

/** Changes a saved FreshBooks report, as if FreshBooks had answered differently. */
function changeReport(
  sqlite: ReturnType<typeof createDatabase>["sqlite"],
  type: string,
  change: (raw: Record<string, unknown>) => void,
) {
  const row = sqlite
    .prepare("SELECT raw_json FROM report_runs WHERE report_type = ?")
    .get(type) as { raw_json: string };
  const raw = JSON.parse(row.raw_json) as Record<string, unknown>;
  change(raw);
  sqlite
    .prepare("UPDATE report_runs SET raw_json = ? WHERE report_type = ?")
    .run(JSON.stringify(raw), type);
}

/** Adds categories and one expense for each amount, dated in the period of the saved reports. */
function addExpenses(
  { sqlite, db }: ReturnType<typeof seedMatchingBooks>,
  categories: Array<{ id: number; category: string; parentid?: number; is_cogs: boolean }>,
  amounts: Array<{ id: number; categoryid: number; amount: string }>,
) {
  const ctx: ImportContext = {
    sqlite,
    db,
    importedAt: "2026-01-15T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "CAD",
      timezone: "UTC",
    },
  };
  const opt = { exportId: "exp-1", mode: "merge" as const };
  importRecordBatch(
    ctx,
    opt,
    "expenseCategories",
    categories.map((c) => ({ ...c, categoryid: c.id, vis_state: 0 })),
  );
  importRecordBatch(
    ctx,
    opt,
    "expenses",
    amounts.map((e) => ({
      ...e,
      expenseid: e.id,
      vendor: "Example Co",
      date: "2025-05-01",
      amount: { amount: e.amount, code: "CAD" },
      vis_state: 0,
    })),
  );
}

/** A profit and loss line as FreshBooks sends it. */
function plLine(description: string, amount: string, children: unknown[] = []) {
  return { description, total: { amount, code: "CAD" }, children };
}

describe("compareFreshBooksReports", () => {
  it("finds zero differences on invented books that agree across all five reports in the required order", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    try {
      const result = compareFreshBooksReports(db, sqlite);
      expect(result.reports.map((r) => r.reportType)).toEqual([
        "tax-summary",
        "profit-loss",
        "trial-balance",
        "payments-collected",
        "invoice-details",
      ]);
      expect(result.differences).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("flags even a 1-cent difference as not_explained_yet (no within-a-cent allowance)", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    try {
      // Change FreshBooks' tax_collected by 1 cent ($130.01 instead of $130.00).
      const row = sqlite
        .prepare("SELECT raw_json FROM report_runs WHERE report_type = 'report:taxsummary'")
        .get() as { raw_json: string };
      const raw = JSON.parse(row.raw_json) as Record<string, unknown>;
      (raw.taxes as Array<Record<string, unknown>>)[0]!.tax_collected = {
        amount: "130.01",
        code: "CAD",
      };
      sqlite
        .prepare("UPDATE report_runs SET raw_json = ? WHERE report_type = 'report:taxsummary'")
        .run(JSON.stringify(raw));

      const result = compareFreshBooksReports(db, sqlite);
      const diff = result.differences.find(
        (d) =>
          d.reportType === "tax-summary" &&
          d.line.includes("HST") &&
          d.line.includes("Tax Collected"),
      );
      expect(diff).toBeDefined();
      expect(diff!.freshBooksAmount).toBe("130.01");
      expect(diff!.bosBooksAmount).toBe("130.00");
      expect(diff!.delta).toBe("-0.01");
      expect(diff!.category).toBe("not_explained_yet");
    } finally {
      sqlite.close();
    }
  });

  it("classifies an intentional difference (non-recoverable tax), an import bug (altered imported invoice), and unexplained differences across all reports", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    try {
      // 1) Intentional difference: mark HST as non-recoverable in BosBooks settings.
      // FreshBooks deducts $13.00 expense tax; BosBooks intentionally keeps it in expense cost.
      sqlite.prepare("UPDATE taxes SET recoverable = 0 WHERE name = 'HST'").run();

      const resIntentional = compareFreshBooksReports(db, sqlite);
      const taxPaidDiff = resIntentional.differences.find(
        (d) => d.reportType === "tax-summary" && d.line.includes("Tax Paid"),
      );
      expect(taxPaidDiff).toMatchObject({
        freshBooksAmount: "13.00",
        bosBooksAmount: "0.00",
        delta: "-13.00",
        category: "intentional_difference",
      });
      const plExpDiff = resIntentional.differences.find(
        (d) => d.reportType === "profit-loss" && d.line === "Total Expenses",
      );
      expect(plExpDiff).toMatchObject({
        freshBooksAmount: "100.00",
        bosBooksAmount: "113.00",
        delta: "+13.00",
        category: "intentional_difference",
      });

      // 2) Restore recoverable = 1 and plant an import bug: imported invoice amount doesn't match source_records.
      sqlite.prepare("UPDATE taxes SET recoverable = 1 WHERE name = 'HST'").run();
      sqlite.prepare("UPDATE invoices SET amount = '1125.00' WHERE source_id = '2001'").run();
      const resImport = compareFreshBooksReports(db, sqlite);
      const invDetailsDiff = resImport.differences.find(
        (d) => d.reportType === "invoice-details" && d.line === "Total Invoiced",
      );
      expect(invDetailsDiff).toMatchObject({
        freshBooksAmount: "1130.00",
        bosBooksAmount: "1125.00",
        delta: "-5.00",
        category: "import_bug",
      });

      // 3) Plant differences on Trial Balance and Payments Collected.
      sqlite.prepare("UPDATE payments SET amount = '1120.00' WHERE source_id = '3001'").run();
      const resMore = compareFreshBooksReports(db, sqlite);
      expect(resMore.differences.some((d) => d.reportType === "trial-balance")).toBe(true);
      expect(resMore.differences.some((d) => d.reportType === "payments-collected")).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("doesn't let one changed record explain a difference of another size", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      // A $1 expense that differs from FreshBooks' copy, beside $500 missing from BosBooks' report.
      sqlite.prepare("UPDATE expenses SET amount = '112.00' WHERE source_id = '4001'").run();
      changeReport(sqlite, "report:taxsummary", (r) => {
        r.total_invoiced = { amount: "1630.00", code: "CAD" };
      });
      const diffs = compareFreshBooksReports(db, sqlite).differences;
      const invoiced = diffs.find(
        (d) => d.reportType === "tax-summary" && d.line === "Total Invoiced",
      );
      expect(invoiced).toMatchObject({ delta: "-500.00", category: "not_explained_yet" });
      expect(invoiced!.reason).toContain("expense 4001");
      expect(diffs.map((d) => d.category)).not.toContain("import_bug");
    } finally {
      sqlite.close();
    }
  });

  it("doesn't count a payment made from a credit as missing cash", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      // FreshBooks has a $50 payment from a credit that isn't in BosBooks, beside a $10 cash error.
      sqlite
        .prepare(
          `INSERT INTO source_records (id, export_id, endpoint_id, source_id, raw_json, imported_at)
           SELECT 'credit-payment', export_id, endpoint_id, '3002', json_set(raw_json,
             '$.amount.amount', '50.00', '$.from_credit', json('true')), imported_at
           FROM source_records WHERE endpoint_id = 'payments' AND source_id = '3001'`,
        )
        .run();
      sqlite.prepare("UPDATE payments SET amount = '1120.00' WHERE source_id = '3001'").run();
      const total = compareFreshBooksReports(db, sqlite).differences.find(
        (d) => d.reportType === "payments-collected" && d.line === "Total Collected",
      );
      expect(total).toMatchObject({ delta: "-10.00", category: "import_bug" });
      expect(total!.reason).not.toContain("3002");
    } finally {
      sqlite.close();
    }
  });

  it("doesn't call a record someone edited in BosBooks after the import an import bug", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      sqlite
        .prepare(
          "UPDATE invoices SET amount = '1125.00', updated_at = '2026-02-01T10:00:00.000Z' WHERE source_id = '2001'",
        )
        .run();
      const diffs = compareFreshBooksReports(db, sqlite).differences;
      expect(
        diffs.find((d) => d.reportType === "invoice-details" && d.line === "Total Invoiced"),
      ).toMatchObject({
        delta: "-5.00",
        category: "not_explained_yet",
        reason: expect.stringContaining("invoice 2001 (edited in BosBooks since)"),
      });
      expect(diffs.map((d) => d.category)).not.toContain("import_bug");
    } finally {
      sqlite.close();
    }
  });

  it("doesn't blame the payments report for other income FreshBooks left out", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      sqlite
        .prepare(
          `INSERT INTO other_incomes (source_id, source_name, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('oi-1', 'Shop', 'CAD', '40.00', '2025-05-01', 0, '{}')`,
        )
        .run();
      const total = compareFreshBooksReports(db, sqlite).differences.find(
        (d) => d.line === "Total Collected",
      );
      expect(total).toMatchObject({ delta: "+40.00", category: "not_explained_yet" });
    } finally {
      sqlite.close();
    }
  });

  it("doesn't guess the dates, currency or basis FreshBooks left out", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      changeReport(sqlite, "report:taxsummary", (r) => delete r.cash_based);
      changeReport(sqlite, "report:profitloss_entity", (r) => delete r.currency_code);
      changeReport(sqlite, "report:trial_balance", (r) => delete r.end_date);
      changeReport(sqlite, "report:payments_collected", (r) => {
        r.currency_codes = ["CAD", "USD"];
      });
      sqlite.prepare("DELETE FROM report_runs WHERE report_type = 'report:invoice_details'").run();
      const result = compareFreshBooksReports(db, sqlite);
      expect(result.reports).toEqual([]);
      expect(result.notCompared.map((n) => [n.reportType, n.reason])).toEqual([
        ["tax-summary", "FreshBooks didn't say whether it is cash or accrual"],
        ["profit-loss", "FreshBooks didn't say which currency it is in"],
        ["trial-balance", "FreshBooks didn't say which dates it covers"],
        ["payments-collected", "FreshBooks didn't say which currency it is in"],
        ["invoice-details", "FreshBooks' report isn't saved in these books"],
      ]);
      expect(formatShareableComparison(result)).toContain("Nothing was compared.");
    } finally {
      sqlite.close();
    }
  });

  it("says when FreshBooks answered for other dates, another currency or another basis than asked", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      changeReport(sqlite, "report:taxsummary", (r) => {
        r._query = {
          start_date: "2024-01-01",
          end_date: "2024-12-31",
          currency_code: "USD",
          cash_based: "true",
        };
      });
      const result = compareFreshBooksReports(db, sqlite, { reportTypes: ["tax-summary"] });
      expect(result.reports[0]!.period).toEqual({ start: "2025-01-01", end: "2025-12-31" });
      expect(formatShareableComparison(result)).toContain(
        "FreshBooks was asked for 2024-01-01..2024-12-31, USD, cash and answered with 2025-01-01..2025-12-31, CAD, accrual",
      );
    } finally {
      sqlite.close();
    }
  });

  it("doesn't call a report it can't read a match", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      // Lists and totals under names this command doesn't know.
      changeReport(sqlite, "report:taxsummary", (r) => {
        r.tax_lines = r.taxes;
        delete r.taxes;
        delete r.total_invoiced;
      });
      // A figure in a form it can't read, beside ones it can.
      changeReport(sqlite, "report:profitloss_entity", (r) => {
        r.net_profit = { description: "Net Profit", values: [{ amount: "900.00" }] };
      });
      const result = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["tax-summary", "profit-loss"],
      });
      expect(result.notCompared).toMatchObject([
        { reportType: "tax-summary", reason: "none of its lines could be read" },
      ]);
      expect(result.differences).toEqual([]);
      expect(result.reports).toMatchObject([{ reportType: "profit-loss", linesUnread: 1 }]);
      expect(formatShareableComparison(result)).toContain("1 line(s) couldn't be read");
    } finally {
      sqlite.close();
    }
  });

  it("doesn't end in success when nothing was compared", async () => {
    const { sqlite } = seedMatchingBooks(process.env.DATABASE_URL!);
    sqlite.prepare("DELETE FROM report_runs").run();
    sqlite.close();
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      printed.push(String(line));
    });
    process.argv = ["node", "compare-freshbooks-reports.ts"];
    vi.resetModules();
    await import("./compare-freshbooks-reports");
    expect(process.exitCode).toBe(1);
    expect(printed.join("\n")).toContain("Nothing was compared.");
  });

  it("produces shareable output with no client names, invoice numbers, or real amounts", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    try {
      sqlite.prepare("UPDATE invoices SET amount = '1125.00' WHERE source_id = '2001'").run();
      sqlite.prepare("UPDATE payments SET amount = '1120.00' WHERE source_id = '3001'").run();
      const result = compareFreshBooksReports(db, sqlite);
      const shared = formatShareableComparison(result);

      expect(shared).toContain("invoice-details");
      expect(shared).toContain("payments-collected");
      expect(shared).toContain("-5.00 CAD");
      expect(shared).toContain("-10.00 CAD");
      // Must NOT leak names, invoice numbers, or real amounts.
      expect(shared).not.toContain("Acme Corp");
      expect(shared).not.toContain("Initech");
      expect(shared).not.toContain("INV-9901");
      expect(shared).not.toContain("1130.00");
      expect(shared).not.toContain("1125.00");
      expect(shared).not.toContain("1120.00");
    } finally {
      sqlite.close();
    }
  });

  it("doesn't share a real amount as the size of a difference when only one side has the line", async () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      // The payment is missing from BosBooks, so the difference is the payment itself.
      sqlite.prepare("DELETE FROM payments WHERE source_id = '3001'").run();
      const result = compareFreshBooksReports(db, sqlite);
      expect(result.differences.some((d) => d.delta === "-1130.00")).toBe(true);
      const shared = formatShareableComparison(result);
      expect(shared).toContain("diff: only in FreshBooks");
      expect(shared).not.toContain("1130.00");
    } finally {
      sqlite.close();
    }
    let printed = "";
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      printed += String(line);
    });
    process.argv = ["node", "compare-freshbooks-reports.ts", "--share", "--json"];
    vi.resetModules();
    await import("./compare-freshbooks-reports");
    expect(printed).toContain("only in FreshBooks");
    expect(printed).not.toContain("1130.00");
  });

  it("keeps taxes and clients apart when their names only look alike", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    try {
      // Two clients called Acme Corp, which FreshBooks lists apart.
      sqlite
        .prepare(
          `INSERT INTO clients (source_id, organization, currency_code, visibility_state, raw_json)
           VALUES ('11', 'Acme Corp', 'CAD', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
           VALUES ('2002', '11', 'INV-9902', 'sent', 'CAD', '50.00', '0.00', '50.00', '2025-06-10', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, raw_json)
           VALUES ('2002', 1, 'Work', '1', '50.00', '50.00', '{}')`,
        )
        .run();
      changeReport(sqlite, "report:invoice_details", (r) => {
        (r.clients as unknown[]).push({
          userid: 11,
          organization: "Acme Corp",
          summary: {
            total: cad("50.00"),
            paid: cad("0.00"),
            outstanding: cad("50.00"),
            surcharges: null,
          },
          invoices: [
            {
              invoiceid: 2002,
              invoice_number: "INV-9902",
              create_date: "2025-06-10",
              currency_code: "CAD",
              v3_status: "sent",
              subtotal: cad("50.00"),
              discount_total: cad("0.00"),
              tax: cad("0.00"),
              total: cad("50.00"),
              paid: cad("0.00"),
              outstanding: cad("50.00"),
              surcharge_total: null,
              tax_summaries: [],
              lines: [],
            },
          ],
        });
        const summary = r.summary as Record<string, unknown>;
        summary.total = cad("1180.00");
        summary.outstanding = cad("50.00");
      });
      expect(
        compareFreshBooksReports(db, sqlite, { reportTypes: ["invoice-details"] }).differences,
      ).toEqual([]);

      // A tax that differs only in the part in brackets is another tax.
      changeReport(sqlite, "report:taxsummary", (r) => {
        r.total_invoiced = cad("1180.00");
        (r.taxes as unknown[]).unshift({
          tax_name: "HST (NSB)",
          taxable_amount_collected: cad("20.00"),
          tax_collected: cad("3.00"),
          taxable_amount_paid: cad("0.00"),
          tax_paid: cad("0.00"),
          net_tax: cad("3.00"),
        });
      });
      expect(
        compareFreshBooksReports(db, sqlite, { reportTypes: ["tax-summary"] }).differences.map(
          (d) => [d.line, d.delta],
        ),
      ).toEqual([
        ["HST (NSB) / Taxable Collected (Sales)", "-20.00"],
        ["HST (NSB) / Tax Collected (Sales)", "-3.00"],
        ["HST (NSB) / Net Tax", "-3.00"],
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("leaves the database byte-for-byte identical when run through the CLI", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite } = seedMatchingBooks(dbPath);
    sqlite.close();

    const beforeBytes = readFileSync(dbPath);
    vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = ["node", "compare-freshbooks-reports.ts", "--share"];
    vi.resetModules();
    await import("./compare-freshbooks-reports");
    const afterBytes = readFileSync(dbPath);

    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("classifies a BosBooks report bug when records match FreshBooks directly but runReport disagrees, and handles JPY and KWD with zero rounding allowance", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    try {
      // Simulate a BosBooks bug: runReport returns $1,129.00 instead of $1,130.00 on invoice-details
      // while the imported invoice table itself matches FreshBooks ($1,130.00).
      const result = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["invoice-details"],
        runReportFn: (_db, type, params) => {
          return {
            type,
            title: "Invoice Details",
            currency: params.currency ?? "CAD",
            period: { start: params.start ?? "", end: params.end ?? "" },
            columns: [],
            rows: [
              {
                label: "Total Acme Corp",
                kind: "subtotal",
                cells: ["", "", "", "1 invoice", 1129, 1130, 0],
              },
            ],
            summaryCards: [
              { label: "Total Invoiced", value: 1129, isMoney: true },
              { label: "Total Paid", value: 1130, isMoney: true },
              { label: "Total Outstanding", value: 0, isMoney: true },
            ],
            generatedAt: "2026-01-15T00:00:00.000Z",
          };
        },
      });
      const totalDiff = result.differences.find((d) => d.line === "Total Invoiced");
      expect(totalDiff).toMatchObject({
        freshBooksAmount: "1130.00",
        bosBooksAmount: "1129.00",
        delta: "-1.00",
        category: "bosbooks_bug",
      });

      // Plant a 1-fils KWD tax summary difference (zero rounding allowance in 3-decimal currencies).
      sqlite
        .prepare(
          `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
           VALUES ('report:taxsummary:2025-01-01:2025-12-31:KWD:accrual', 'report:taxsummary', '2026-01-15',
             '{"start_date":"2025-01-01","end_date":"2025-12-31","currency_code":"KWD","cash_based":false}',
             '{"start_date":"2025-01-01","end_date":"2025-12-31","currency_code":"KWD","cash_based":false,"total_invoiced":{"amount":"0.001","code":"KWD"},"taxes":[]}')`,
        )
        .run();
      const kwdResult = compareFreshBooksReports(db, sqlite, { reportTypes: ["tax-summary"] });
      const kwdDiff = kwdResult.differences.find((d) => d.currency === "KWD");
      expect(kwdDiff).toMatchObject({
        freshBooksAmount: "0.001",
        bosBooksAmount: "0.000",
        delta: "-0.001",
        category: "not_explained_yet",
      });
    } finally {
      sqlite.close();
    }
  });

  it("compares FreshBooks trial balance data as accrual with sub-accounts rolled up, lists sub-accounts only when both sides have them, handles nulls, states the period-movement figure, and redacts --share output", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      // FreshBooks splits Cash into two sub-accounts (BosBooks has Cash without sub-accounts),
      // splits Operating Expenses into Software + Travel (BosBooks has Operating Expenses — Software),
      // and includes a row with null account_name / account_number / account_sub_name.
      changeReport(sqlite, "report:trial_balance", (r) => {
        r.data = [
          {
            account_name: "Cash",
            account_number: "1000",
            account_sub_name: "Petty Cash",
            account_sub_number: "1000-1",
            account_type: "asset",
            categoryid: null,
            sub_accountid: 1,
            debit: { amount: "17.00", code: "CAD" },
            credit: { amount: "0.00", code: "CAD" },
          },
          {
            account_name: "Cash",
            account_number: "1000",
            account_sub_name: "Operating Checking",
            account_sub_number: "1000-2",
            account_type: "asset",
            categoryid: null,
            sub_accountid: 2,
            debit: { amount: "1000.00", code: "CAD" },
            credit: { amount: "0.00", code: "CAD" },
          },
          {
            account_name: "Sales Taxes Payable",
            account_number: null,
            account_sub_name: null,
            account_sub_number: null,
            account_type: "liability",
            categoryid: null,
            sub_accountid: null,
            debit: { amount: "0.00", code: "CAD" },
            credit: { amount: "117.00", code: "CAD" },
          },
          {
            account_name: "Sales",
            account_number: "4000",
            account_sub_name: null,
            account_sub_number: null,
            account_type: "income",
            categoryid: null,
            sub_accountid: null,
            debit: { amount: "0.00", code: "CAD" },
            credit: { amount: "1000.00", code: "CAD" },
          },
          {
            account_name: "Operating Expenses",
            account_number: "6000",
            account_sub_name: "Software",
            account_sub_number: "6000-1",
            account_type: "expense",
            categoryid: 50,
            sub_accountid: 12,
            debit: { amount: "100.00", code: "CAD" },
            credit: { amount: "0.00", code: "CAD" },
          },
          {
            account_name: "Operating Expenses",
            account_number: "6000",
            account_sub_name: "Secret Retreat",
            account_sub_number: "6000-2",
            account_type: "expense",
            categoryid: 51,
            sub_accountid: 13,
            debit: { amount: "42.50", code: "CAD" },
            credit: { amount: "0.00", code: "CAD" },
          },
          {
            account_name: null,
            account_number: null,
            account_sub_name: null,
            account_sub_number: null,
            account_type: null,
            categoryid: null,
            sub_accountid: null,
            debit: { amount: "9.25", code: "CAD" },
            credit: { amount: "0.00", code: "CAD" },
          },
        ];
      });

      const result = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(result.reports).toHaveLength(1);
      const run = result.reports[0]!;
      expect(run.basis).toBe("accrual");
      // Output says which BosBooks figure it used (period movement from its trial balance reports).
      expect(run.note).toMatch(/2025-01-01\.\.2025-12-31/);
      expect(run.note).toMatch(/movement/i);

      // Cash sub-accounts rolled up to 1017.00 match BosBooks' Cash (no sub-accounts on BB -> no sub diffs).
      expect(result.differences.some((d) => d.line.includes("Cash"))).toBe(false);
      expect(result.differences.some((d) => d.line.includes("Petty Cash"))).toBe(false);

      // Operating Expenses has sub-accounts on BOTH sides: parent differs (-42.50),
      // Software sub-account matches, Secret Retreat sub-account is only in FreshBooks.
      expect(result.differences.map((d) => [d.line, d.delta])).toEqual([
        ["Operating Expenses / Debit", "-42.50"],
        ["Operating Expenses — Secret Retreat / Debit", "-42.50"],
        ["Unnamed account / Debit", "-9.25"],
      ]);

      // --share must not leak account names, sub-account names, or amounts where one side is zero.
      const shared = formatShareableComparison(result);
      expect(shared).toContain("2025-01-01..2025-12-31");
      expect(shared).toMatch(/movement/i);
      expect(shared).not.toContain("Operating Expenses");
      expect(shared).not.toContain("Secret Retreat");
      expect(shared).not.toContain("Unnamed account");
      // Parent Operating Expenses has 142.50 vs 100.00 (both non-zero -> delta -42.50 allowed).
      expect(shared).toContain("diff: -42.50 CAD");
      // Sub-account Secret Retreat and Unnamed account are 0 on BosBooks -> must say "only in FreshBooks", no 9.25!
      expect(shared).toContain("diff: only in FreshBooks");
      expect(shared).not.toContain("9.25");
    } finally {
      sqlite.close();
    }
  });

  it("compares only the totals when FreshBooks sends invoice_details without its clients (summary_only)", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      changeReport(sqlite, "report:invoice_details", (r) => {
        r.summary_only = true;
        r.clients = [];
      });
      const run = () => compareFreshBooksReports(db, sqlite, { reportTypes: ["invoice-details"] });
      const same = run();
      expect(same.differences).toEqual([]);
      expect(same.reports[0]?.linesCompared).toBe(3);
      expect(same.reports[0]?.note).toContain("FreshBooks sent only the totals");

      // The totals still count.
      changeReport(sqlite, "report:invoice_details", (r) => {
        const summary = r.summary as Record<string, unknown>;
        summary.total = { amount: "1131.00", code: "CAD" };
        summary.paid = { amount: "1129.00", code: "CAD" };
        summary.outstanding = { amount: "2.00", code: "CAD" };
      });
      expect(
        run()
          .differences.map((d) => d.line)
          .sort(),
      ).toEqual(["Total Invoiced", "Total Outstanding", "Total Paid"]);
    } finally {
      sqlite.close();
    }
  });

  it("still reports missing invoice_details clients and invoices unless summary_only is literally true", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      for (const flag of [undefined, false, "true", 1]) {
        changeReport(sqlite, "report:invoice_details", (r) => {
          if (flag === undefined) delete r.summary_only;
          else r.summary_only = flag;
          r.clients = [];
        });
        const result = compareFreshBooksReports(db, sqlite, { reportTypes: ["invoice-details"] });
        const lines = result.differences.map((d) => d.line);
        expect(lines.some((l) => l.endsWith(" / Total Invoiced"))).toBe(true);
        expect(lines.some((l) => l.endsWith(" / Total"))).toBe(true);
        expect(result.reports[0]?.note ?? "").not.toContain("FreshBooks sent only the totals");
      }
    } finally {
      sqlite.close();
    }
  });

  it("compares the clients FreshBooks did send in invoice_details even when summary_only is true", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      changeReport(sqlite, "report:invoice_details", (r) => {
        r.summary_only = true;
        const client = (r.clients as Record<string, unknown>[])[0]!;
        (client.summary as Record<string, unknown>).total = { amount: "1131.00", code: "CAD" };
      });
      const result = compareFreshBooksReports(db, sqlite, { reportTypes: ["invoice-details"] });
      expect(result.differences.map((d) => d.line)).toEqual(["Acme Corp / Total Invoiced"]);
      expect(result.reports[0]?.note ?? "").not.toContain("FreshBooks sent only the totals");
    } finally {
      sqlite.close();
    }
  });

  it("compares FreshBooks invoice_details summary, clients by userid, and invoices by invoiceid (including subtotal, discount, tax), and redacts --share output", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    try {
      // Rename client 10 and change invoice 2001's number in BosBooks: must still match by userid and invoiceid!
      sqlite
        .prepare("UPDATE clients SET organization = 'Acme Renamed Ltd' WHERE source_id = '10'")
        .run();
      sqlite
        .prepare("UPDATE invoices SET invoice_number = 'RENUM-2001' WHERE source_id = '2001'")
        .run();
      expect(
        compareFreshBooksReports(db, sqlite, { reportTypes: ["invoice-details"] }).differences,
      ).toEqual([]);

      // Add a second client with the SAME name ('Acme Renamed Ltd', userid 11) and a discounted taxed invoice (invoiceid 2002),
      // plus a FreshBooks-only invoice (invoiceid 2099) and a BosBooks-only invoice (invoiceid 2098).
      sqlite
        .prepare(
          `INSERT INTO clients (source_id, organization, currency_code, visibility_state, raw_json)
           VALUES ('11', 'Acme Renamed Ltd', 'CAD', 0, '{}')`,
        )
        .run();
      // Invoice 2002: subtotal $200, 10% discount (-$20), 13% HST ($23.40), total $203.40, paid $100, outstanding $103.40.
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, discount_value, discount_total, create_date, visibility_state, raw_json)
           VALUES ('2002', '11', 'INV-DISC', 'partial', 'CAD', '203.40', '100.00', '103.40', '10', '-20.00', '2025-06-10', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, tax_name_1, tax_rate_1, tax_amount_1, raw_json)
           VALUES ('2002', 1, 'Work', '2', '100.00', '200.00', 'HST', '13', '23.40', '{}')`,
        )
        .run();
      // BosBooks-only invoice 2098 under client 11 ($77.00).
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
           VALUES ('2098', '11', 'INV-BBONLY', 'sent', 'CAD', '77.00', '0.00', '77.00', '2025-07-01', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, raw_json)
           VALUES ('2098', 1, 'Extra', '1', '77.00', '77.00', '{}')`,
        )
        .run();

      // In FreshBooks report: client 11 has invoice 2002 with a $1 tax difference (24.40 vs 23.40),
      // plus FreshBooks-only invoice 2099 ($55.00).
      changeReport(sqlite, "report:invoice_details", (r) => {
        const summary = r.summary as Record<string, unknown>;
        summary.total = cad("1389.40");
        summary.paid = cad("1230.00");
        summary.outstanding = cad("159.40");
        (r.clients as unknown[]).push({
          userid: 11,
          organization: "Secret Client Name",
          summary: {
            total: cad("259.40"),
            paid: cad("100.00"),
            outstanding: cad("159.40"),
            surcharges: null,
          },
          invoices: [
            {
              invoiceid: 2002,
              invoice_number: "FB-INV-DISC",
              create_date: "2025-06-10",
              currency_code: "CAD",
              v3_status: "partial",
              subtotal: cad("200.00"),
              discount_total: cad("-20.00"),
              tax: cad("24.40"),
              total: cad("204.40"),
              paid: cad("100.00"),
              outstanding: cad("104.40"),
              surcharge_total: null,
              tax_summaries: [],
              lines: [],
            },
            {
              invoiceid: 2099,
              invoice_number: "FB-INV-ONLY",
              create_date: "2025-07-02",
              currency_code: "CAD",
              v3_status: "sent",
              subtotal: cad("55.00"),
              discount_total: cad("0.00"),
              tax: cad("0.00"),
              total: cad("55.00"),
              paid: cad("0.00"),
              outstanding: cad("55.00"),
              surcharge_total: null,
              tax_summaries: [],
              lines: [],
            },
          ],
        });
      });

      const result = compareFreshBooksReports(db, sqlite, { reportTypes: ["invoice-details"] });
      // Client 10 must have ZERO diffs (matched by userid, kept apart from client 11 despite same BosBooks name!).
      expect(result.differences.some((d) => d.line.includes("Acme Corp"))).toBe(false);
      // Invoice 2002: subtotal (200) and discount (-20) and paid (100) match; tax (-1.00), total (-1.00), outstanding (-1.00) differ!
      expect(
        result.differences
          .filter((d) => d.line.includes("FB-INV-DISC"))
          .map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Invoice #FB-INV-DISC / Total", "-1.00"],
        ["Invoice #FB-INV-DISC / Outstanding", "-1.00"],
        ["Invoice #FB-INV-DISC / Tax", "-1.00"],
      ]);
      // FreshBooks-only invoice 2099 and BosBooks-only invoice 2098 are both reported.
      expect(result.differences.some((d) => d.line === "Invoice #FB-INV-ONLY / Total")).toBe(true);
      expect(result.differences.some((d) => d.line === "Invoice #INV-BBONLY / Total")).toBe(true);

      // --share must not leak client names, invoice numbers, or real amounts for single-sided invoices.
      const shared = formatShareableComparison(result);
      expect(shared).not.toContain("Secret Client Name");
      expect(shared).not.toContain("Acme Renamed Ltd");
      expect(shared).not.toContain("FB-INV-DISC");
      expect(shared).not.toContain("FB-INV-ONLY");
      expect(shared).not.toContain("INV-BBONLY");
      expect(shared).not.toContain("55.00");
      expect(shared).not.toContain("77.00");
      expect(shared).toContain("diff: only in FreshBooks");
      expect(shared).toContain("diff: only in BosBooks");
      expect(shared).toContain("diff: -1.00 CAD");
    } finally {
      sqlite.close();
    }
  });

  it("matches payments_collected by clientid, invoiceid, creditid and credit_number, reports method-only differences with both methods, and redacts --share output", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    try {
      // 1) Rename client 10 and renumber invoice 2001 in BosBooks: must still match payment 3001 by clientid + invoiceid.
      sqlite
        .prepare("UPDATE clients SET organization = 'Acme Renamed Ltd' WHERE source_id = '10'")
        .run();
      sqlite
        .prepare("UPDATE invoices SET invoice_number = 'RENUM-9901' WHERE source_id = '2001'")
        .run();
      expect(
        compareFreshBooksReports(db, sqlite, { reportTypes: ["payments-collected"] }).differences,
      ).toEqual([]);

      // 2) Change ONLY the payment method on payment 3001 (Check in BosBooks vs Bank Transfer in FreshBooks).
      sqlite.prepare("UPDATE payments SET type = 'Check' WHERE source_id = '3001'").run();
      const methodRes = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["payments-collected"],
      });
      expect(methodRes.differences).toHaveLength(1);
      const methodDiff = methodRes.differences[0]!;
      expect(methodDiff.line).toContain("method differs");
      expect(methodDiff.line).toContain("Bank Transfer");
      expect(methodDiff.line).toContain("Check");
      expect(methodDiff.deltaMinor).toBe(0);

      const methodShared = formatShareableComparison(methodRes);
      expect(methodShared).toContain("method differs");
      expect(methodShared).toContain("Bank Transfer");
      expect(methodShared).toContain("Check");
      expect(methodShared).not.toContain("Acme");
      expect(methodShared).not.toContain("INV-9901");
      expect(methodShared).not.toContain("RENUM-9901");
      expect(methodShared).not.toContain("1130.00");

      // 3) Split payments on same day/client/invoice + prepayment credit matched by creditid + single-sided payments.
      sqlite.prepare("UPDATE payments SET type = 'Bank Transfer' WHERE source_id = '3001'").run();
      // Add a split payment on 2025-05-01 for invoice 2001: $60 Cash + $50 Wire in BosBooks
      // (FreshBooks has $60 Cash + $50 Check).
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('3010', '2001', '10', 'Cash', 'CAD', '60.00', '2025-05-01', 0, '{}'),
                  ('3011', '2001', '10', 'Wire', 'CAD', '50.00', '2025-05-01', 0, '{}')`,
        )
        .run();
      // Add a prepayment credit (creditid 55, credit_number CN-55 in BosBooks vs CR-55 in FreshBooks).
      sqlite
        .prepare(
          `INSERT INTO credit_notes (source_id, client_source_id, credit_number, credit_type, status, v3_status, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('55', '10', 'CN-55', 'prepayment', 'created', 'created', 'CAD', '200.00', '2025-05-02', 0, '{}')`,
        )
        .run();
      // Add a BosBooks-only payment ($33.00) on 2025-05-03.
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('3012', '2001', '10', 'Cash', 'CAD', '33.00', '2025-05-03', 0, '{}')`,
        )
        .run();

      changeReport(sqlite, "report:payments_collected", (r) => {
        r.totals = [cad("1485.00")];
        r.payments = [
          {
            date: "2025-04-15",
            client: "Acme Corp",
            clientid: 10,
            invoice_number: "INV-9901",
            invoiceid: 2001,
            method: "Bank Transfer",
            from_credit: false,
            amount: cad("1130.00"),
          },
          {
            date: "2025-05-01",
            client: "Acme Corp",
            clientid: 10,
            invoice_number: "INV-9901",
            invoiceid: 2001,
            method: "Cash",
            from_credit: false,
            amount: cad("60.00"),
          },
          {
            date: "2025-05-01",
            client: "Acme Corp",
            clientid: 10,
            invoice_number: "INV-9901",
            invoiceid: 2001,
            method: "Check",
            from_credit: false,
            amount: cad("50.00"),
          },
          {
            date: "2025-05-02",
            client: "Acme Corp",
            clientid: 10,
            creditid: 55,
            credit_number: "CR-55",
            method: "—",
            from_credit: false,
            amount: cad("200.00"),
          },
          {
            date: "2025-05-04",
            client: "Secret Client",
            clientid: 99,
            invoice_number: "SECRET-99",
            invoiceid: 9901,
            method: "PayPal",
            from_credit: false,
            amount: cad("45.00"),
          },
        ];
      });

      const res = compareFreshBooksReports(db, sqlite, { reportTypes: ["payments-collected"] });
      const lines = res.differences.map((d) => [d.line, d.delta]);
      // Cash $60 matched; Credit #55 matched by clientid + creditid despite different client name & credit_number!
      expect(lines.some(([l]) => l.includes("2025-05-02"))).toBe(false);
      // Split payment $50 matched with method differs (Check vs Wire).
      expect(
        res.differences.some(
          (d) =>
            d.line.includes("2025-05-01") &&
            d.line.includes("method differs") &&
            d.line.includes("Check") &&
            d.line.includes("Wire"),
        ),
      ).toBe(true);
      // Single-sided payments on 2025-05-03 (BB only) and 2025-05-04 (FB only) are caught.
      expect(res.differences.some((d) => d.line.includes("2025-05-03"))).toBe(true);
      expect(res.differences.some((d) => d.line.includes("2025-05-04"))).toBe(true);

      const shared = formatShareableComparison(res);
      expect(shared).not.toContain("Acme");
      expect(shared).not.toContain("Secret Client");
      expect(shared).not.toContain("SECRET-99");
      expect(shared).not.toContain("INV-9901");
      expect(shared).not.toContain("CR-55");
      expect(shared).not.toContain("CN-55");
      expect(shared).not.toContain("33.00");
      expect(shared).not.toContain("45.00");
      expect(shared).not.toContain("50.00");
      expect(shared).toContain("method differs");
      expect(shared).toContain("Check");
      expect(shared).toContain("Wire");
      expect(shared).toContain("diff: only in FreshBooks");
      expect(shared).toContain("diff: only in BosBooks");
    } finally {
      sqlite.close();
    }
  });

  it("handles JPY and KWD, real 'Discount' line items, credit_number fallback, deleted/restored invoices, and locked months without leaking in --share --json", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    try {
      // Lock the books through 2025-12-31 to ensure comparison stays strictly read-only.
      sqlite
        .prepare(
          `UPDATE business_settings SET raw_json = '{"timezone":"UTC","expenseTaxRecoverable":true,"settings":{"accounting":{"financialLockDate":"2025-12-31"}}}'`,
        )
        .run();

      // KWD client (organization null, individual fname/lname only) + KWD invoice with BOTH a line named "Discount" AND an invoice-level 10% discount.
      sqlite
        .prepare(
          `INSERT INTO clients (source_id, first_name, last_name, currency_code, visibility_state, raw_json)
           VALUES ('20', 'Pat', 'Lee', 'KWD', 0, '{}')`,
        )
        .run();
      // Lines: Service 100.000 + line literally named "Discount" -10.000 = 90.000; 10% invoice discount = -9.000; net = 81.000; 5% tax = 4.050; total = 85.050.
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, discount_value, discount_total, create_date, visibility_state, raw_json)
           VALUES ('3001', '20', 'KWD-1', 'paid', 'KWD', '85.050', '85.050', '0.000', '10', '-9.000', '2025-08-01', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, tax_name_1, tax_rate_1, tax_amount_1, raw_json)
           VALUES ('3001', 1, 'Service', '1', '100.000', '100.000', 'VAT', '5', '4.500', '{}'),
                  ('3001', 2, 'Discount', '1', '-10.000', '-10.000', 'VAT', '5', '-0.450', '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('4010', '3001', '20', 'Wire', 'KWD', '85.050', '2025-08-05', 0, '{}')`,
        )
        .run();
      // Prepayment credit matched by credit_number alone (FreshBooks omits creditid).
      sqlite
        .prepare(
          `INSERT INTO credit_notes (source_id, client_source_id, credit_number, credit_type, status, v3_status, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('88', '20', 'KWD-CR-88', 'prepayment', 'created', 'created', 'KWD', '12.345', '2025-08-06', 0, '{}')`,
        )
        .run();

      // JPY invoice & payment.
      sqlite
        .prepare(
          `INSERT INTO clients (source_id, organization, currency_code, visibility_state, raw_json)
           VALUES ('21', 'Tokyo Goods', 'JPY', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
           VALUES ('3002', '21', 'JPY-1', 'paid', 'JPY', '1100', '1100', '0', '2025-08-10', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, tax_name_1, tax_rate_1, tax_amount_1, raw_json)
           VALUES ('3002', 1, 'Item', '1', '1000', '1000', 'JCT', '10', '100', '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('4011', '3002', '21', 'Cash', 'JPY', '1100', '2025-08-11', 0, '{}')`,
        )
        .run();

      const kwd = (amount: string) => ({ amount, code: "KWD" });
      const jpy = (amount: string) => ({ amount, code: "JPY" });
      const insertRun = sqlite.prepare(
        `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
         VALUES (?, ?, '2026-01-15', '{}', ?)`,
      );
      insertRun.run(
        "report:invoice_details:2025-01-01:2025-12-31:KWD:default",
        "report:invoice_details",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "KWD",
          date_type: "issue",
          summary: {
            total: kwd("85.050"),
            paid: kwd("85.050"),
            outstanding: kwd("0.000"),
            surcharges: null,
          },
          clients: [
            {
              userid: 20,
              organization: null,
              fname: "Pat",
              lname: "Lee",
              summary: {
                total: kwd("85.050"),
                paid: kwd("85.050"),
                outstanding: kwd("0.000"),
                surcharges: null,
              },
              invoices: [
                {
                  invoiceid: 3001,
                  invoice_number: "KWD-1",
                  create_date: "2025-08-01",
                  currency_code: "KWD",
                  v3_status: "paid",
                  subtotal: kwd("90.000"),
                  discount_total: kwd("-9.000"),
                  tax: kwd("4.050"),
                  total: kwd("85.050"),
                  paid: kwd("85.050"),
                  outstanding: kwd("0.000"),
                  surcharge_total: null,
                  tax_summaries: [],
                  lines: [],
                },
              ],
            },
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2025-01-01:2025-12-31:KWD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_codes: ["KWD"],
          totals: [kwd("97.395")],
          payments: [
            {
              date: "2025-08-05",
              client: "Pat Lee",
              clientid: 20,
              invoiceid: 3001,
              invoice_number: "KWD-1",
              method: "Bank Transfer",
              from_credit: false,
              amount: kwd("85.050"),
            },
            {
              date: "2025-08-06",
              client: "Pat Lee",
              clientid: 20,
              creditid: null,
              credit_number: "KWD-CR-88",
              method: "—",
              from_credit: false,
              amount: kwd("12.345"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:invoice_details:2025-01-01:2025-12-31:JPY:default",
        "report:invoice_details",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "JPY",
          date_type: "issue",
          summary: {
            total: jpy("1100"),
            paid: jpy("1100"),
            outstanding: jpy("0"),
            surcharges: null,
          },
          clients: [
            {
              userid: 21,
              organization: "Tokyo Goods",
              summary: {
                total: jpy("1100"),
                paid: jpy("1100"),
                outstanding: jpy("0"),
                surcharges: null,
              },
              invoices: [
                {
                  invoiceid: 3002,
                  invoice_number: "JPY-1",
                  create_date: "2025-08-10",
                  currency_code: "JPY",
                  v3_status: "paid",
                  subtotal: jpy("1000"),
                  discount_total: jpy("0"),
                  tax: jpy("100"),
                  total: jpy("1100"),
                  paid: jpy("1100"),
                  outstanding: jpy("0"),
                  surcharge_total: null,
                  tax_summaries: [],
                  lines: [],
                },
              ],
            },
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2025-01-01:2025-12-31:JPY:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_codes: ["JPY"],
          totals: [jpy("1100")],
          payments: [
            {
              date: "2025-08-11",
              client: "Tokyo Goods",
              clientid: 21,
              invoiceid: 3002,
              invoice_number: "JPY-1",
              method: "Check",
              from_credit: false,
              amount: jpy("1100"),
            },
          ],
        }),
      );

      // KWD invoice matches exactly (line named "Discount" NOT confused with invoice discount);
      // KWD credit matches by credit_number alone; KWD & JPY payments report method differs only!
      const res1 = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["invoice-details", "payments-collected"],
      });
      expect(res1.differences.filter((d) => d.reportType === "invoice-details")).toEqual([]);
      expect(
        res1.differences
          .filter((d) => d.reportType === "payments-collected")
          .map((d) => [d.currency, d.delta, d.shareableLine]),
      ).toEqual([
        ["JPY", "0", expect.stringContaining("method differs: FreshBooks Check vs BosBooks Cash")],
        [
          "KWD",
          "0.000",
          expect.stringContaining("method differs: FreshBooks Bank Transfer vs BosBooks Wire"),
        ],
      ]);

      // Delete invoice 3002 in BosBooks -> flagged as only in FreshBooks; restore -> back to 0 invoice diffs.
      sqlite.prepare("UPDATE invoices SET visibility_state = 1 WHERE source_id = '3002'").run();
      const deletedRes = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["invoice-details"],
      });
      expect(deletedRes.differences.some((d) => d.currency === "JPY")).toBe(true);
      const deletedShared = formatShareableComparison(deletedRes);
      expect(deletedShared).toContain("only in FreshBooks");
      expect(deletedShared).not.toContain("Tokyo Goods");
      expect(deletedShared).not.toContain("JPY-1");
      expect(deletedShared).not.toContain("1100");
      expect(deletedShared).not.toContain("1000");

      sqlite.prepare("UPDATE invoices SET visibility_state = 0 WHERE source_id = '3002'").run();
      expect(
        compareFreshBooksReports(db, sqlite, { reportTypes: ["invoice-details"] }).differences,
      ).toEqual([]);
    } finally {
      sqlite.close();
    }

    // Verify CLI --share --json leaks no names, invoice numbers, or real amounts across currencies.
    let printed = "";
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      printed += String(line);
    });
    process.argv = [
      "node",
      "compare-freshbooks-reports.ts",
      "--report=payments-collected",
      "--share",
      "--json",
    ];
    vi.resetModules();
    await import("./compare-freshbooks-reports");
    const parsed = JSON.parse(printed) as { differences: Array<{ line: string; delta: string }> };
    expect(parsed.differences).toHaveLength(2);
    expect(printed).not.toContain("Pat Lee");
    expect(printed).not.toContain("Tokyo Goods");
    expect(printed).not.toContain("KWD-1");
    expect(printed).not.toContain("JPY-1");
    expect(printed).not.toContain("85.050");
    expect(printed).not.toContain("1100");
  });

  it("compares trial balance by period movement across prior years, partial ranges, and non-January fiscal years, suppresses only Retained Earnings closing rollover, and still catches real equity differences", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const row = (
      account_name: string,
      account_number: string | null,
      account_type: string | null,
      debit: string,
      credit: string,
      account_sub_name: string | null = null,
    ) => ({
      account_name,
      account_number,
      account_sub_name,
      account_sub_number: null,
      account_type,
      categoryid: null,
      sub_accountid: null,
      debit: cad(debit),
      credit: cad(credit),
    });
    const setTb = (start: string, end: string, data: unknown[]) => {
      sqlite.prepare("DELETE FROM report_runs WHERE report_type = 'report:trial_balance'").run();
      sqlite
        .prepare(
          `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
           VALUES (?, 'report:trial_balance', '2026-01-15', '{}', ?)`,
        )
        .run(
          `report:trial_balance:${start}:${end}:CAD:default`,
          JSON.stringify({
            start_date: start,
            end_date: end,
            currency_code: "CAD",
            data,
          }),
        );
    };
    const addInvoice = (
      id: string,
      num: string,
      date: string,
      net: string,
      tax: string,
      total: string,
      paid: string,
    ) => {
      const out = (Number(total) - Number(paid)).toFixed(2);
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
           VALUES (?, '10', ?, ?, 'CAD', ?, ?, ?, ?, 0, '{}')`,
        )
        .run(id, num, Number(out) === 0 ? "paid" : "sent", total, paid, out, date);
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, tax_name_1, tax_rate_1, tax_amount_1, raw_json)
           VALUES (?, 1, 'Work', '1', ?, ?, 'HST', '13', ?, '{}')`,
        )
        .run(id, net, net, tax);
    };
    const addPayment = (id: string, invId: string, date: string, amount: string) => {
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, visibility_state, raw_json)
           VALUES (?, ?, '10', 'Bank Transfer', 'CAD', ?, ?, 0, '{}')`,
        )
        .run(id, invId, amount, date);
    };
    const addExpense = (id: string, date: string, total: string, tax: string) => {
      sqlite
        .prepare(
          `INSERT INTO expenses (source_id, category_source_id, vendor, date, currency_code, amount, visibility_state, raw_json)
           VALUES (?, '50', 'Cloud Co', ?, 'CAD', ?, 0, '{}')`,
        )
        .run(id, date, total);
      sqlite
        .prepare(
          `INSERT INTO expense_taxes (expense_source_id, slot, tax_name, tax_percent, tax_amount)
           VALUES (?, 1, 'HST', '13', ?)`,
        )
        .run(id, tax);
    };

    try {
      // Seed prior-year 2024 activity: invoice $500 + $65 HST = $565 paid on 2024-06-15;
      // expense $113 ($100 + $13 HST) on 2024-06-20. Net 2024 profit = $400 (rolls into Retained Earnings in 2025).
      // Also a 2025 Q1 invoice $200 + $26 HST = $226 paid on 2025-02-10, and Q1 expense $56.50 ($50 + $6.50 HST) on 2025-02-15.
      // Existing seed has 2025 Q2: invoice $1000 + $130 HST = $1130 paid 2025-04-15, expense $113 ($100 + $13 HST) on 2025-04-20.
      addInvoice("1901", "INV-2024", "2024-06-10", "500.00", "65.00", "565.00", "565.00");
      addPayment("2901", "1901", "2024-06-15", "565.00");
      addExpense("3901", "2024-06-20", "113.00", "13.00");

      addInvoice("2002", "INV-2025-Q1", "2025-02-05", "200.00", "26.00", "226.00", "226.00");
      addPayment("3002", "2002", "2025-02-10", "226.00");
      addExpense("4002", "2025-02-15", "56.50", "6.50");

      // 1) Full calendar year 2025 (FY starts Jan 1): 2024's $400 profit rolls into Retained Earnings,
      // but FreshBooks' 2025 trial balance has ONLY 2025 movement and NO Retained Earnings line.
      // 2025 movement: Cash = (226 - 56.50) + (1130 - 113) = 169.50 + 1017.00 = 1186.50 Dr;
      // Sales Taxes Payable = (26 - 6.50) + (130 - 13) = 19.50 + 117.00 = 136.50 Cr;
      // Sales = 1200.00 Cr; Operating Expenses (Software) = 150.00 Dr.
      setTb("2025-01-01", "2025-12-31", [
        row("Cash", "1000", "asset", "1186.50", "0.00"),
        row("Sales Taxes Payable", "2200", "liability", "0.00", "136.50", "HST"),
        row("Sales", "4000", "income", "0.00", "1200.00"),
        row("Operating Expenses", "6000", "expense", "150.00", "0.00", "Software"),
      ]);
      const fullYear = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(fullYear.differences).toEqual([]);
      expect(fullYear.reports[0]!.note).toMatch(/2025-01-01\.\.2025-12-31/);
      expect(fullYear.reports[0]!.note).toMatch(/movement/i);

      // 2) Partial mid-year range (Q2 2025-04-01..2025-06-30): must subtract Q1 for BOTH balance-sheet AND income/expense accounts!
      setTb("2025-04-01", "2025-06-30", [
        row("Cash", "1000", "asset", "1017.00", "0.00"),
        row("Sales Taxes Payable", "2200", "liability", "0.00", "117.00", "HST"),
        row("Sales", "4000", "income", "0.00", "1000.00"),
        row("Operating Expenses", "6000", "expense", "100.00", "0.00", "Software"),
      ]);
      const q2 = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(q2.differences).toEqual([]);

      // 3) Non-January fiscal year (fiscal year ends March 31 -> FY starts April 1):
      // Calendar-year range 2025-01-01..2025-12-31 crosses the 2025-04-01 fiscal year boundary!
      sqlite.prepare("UPDATE business_settings SET fiscal_year_end = '03-31'").run();
      setTb("2025-01-01", "2025-12-31", [
        row("Cash", "1000", "asset", "1186.50", "0.00"),
        row("Sales Taxes Payable", "2200", "liability", "0.00", "136.50", "HST"),
        row("Sales", "4000", "income", "0.00", "1200.00"),
        row("Operating Expenses", "6000", "expense", "150.00", "0.00", "Software"),
      ]);
      const crossFy = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(crossFy.differences).toEqual([]);

      // Full non-January fiscal year 2025-04-01..2026-03-31: only Q2 2025 activity (FY2024 closed on 2025-03-31).
      setTb("2025-04-01", "2026-03-31", [
        row("Cash", "1000", "asset", "1017.00", "0.00"),
        row("Sales Taxes Payable", "2200", "liability", "0.00", "117.00", "HST"),
        row("Sales", "4000", "income", "0.00", "1000.00"),
        row("Operating Expenses", "6000", "expense", "100.00", "0.00", "Software"),
      ]);
      const nonJanFy = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(nonJanFy.differences).toEqual([]);

      // Multi-year range 2024-06-01..2025-12-31 crossing FY boundary 2025-04-01:
      // Cash = (565 - 113) + 1186.50 = 1638.50 Dr; Tax = (65 - 13) + 136.50 = 188.50 Cr;
      // Sales = 500 + 1200 = 1700.00 Cr; Expenses = 100 + 150 = 250.00 Dr.
      setTb("2024-06-01", "2025-12-31", [
        row("Cash", "1000", "asset", "1638.50", "0.00"),
        row("Sales Taxes Payable", "2200", "liability", "0.00", "188.50", "HST"),
        row("Sales", "4000", "income", "0.00", "1700.00"),
        row("Operating Expenses", "6000", "expense", "250.00", "0.00", "Software"),
      ]);
      const multiYear = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(multiYear.differences).toEqual([]);

      // 4) Real equity postings STILL show — including a manual posting directly to Retained Earnings (3900)
      // that exactly cancels prior-year closing profit ($400 in calendar FY2024 -> $400 Dr Retained Earnings in 2025)!
      sqlite.prepare("UPDATE business_settings SET fiscal_year_end = '12-31'").run();
      sqlite
        .prepare(
          `INSERT INTO journal_entry_accounts (source_id, account_number, name, account_name, account_type, currency_code, raw_json)
           VALUES ('acct-cash', '1000', 'Cash', 'Cash', 'asset', 'CAD', '{}'),
                  ('acct-re', '3900', 'Retained Earnings', 'Retained Earnings', 'equity', 'CAD', '{}'),
                  ('acct-oe', '3000', 'Owner''s Equity', 'Owner''s Equity', 'equity', 'CAD', '{}')`,
        )
        .run();
      // Distribution of $400 directly from Retained Earnings (3900) + $250 owner contribution to Owner's Equity (3000) in 2025.
      sqlite
        .prepare(
          `INSERT INTO journal_entry_details (source_id, entry_id, account_source_id, account_name, account_number, account_type, user_entered_date, debit_amount, credit_amount, currency_code, detail_type, raw_json)
           VALUES ('je-1', 'mje-1', 'acct-re', 'Retained Earnings', '3900', 'equity', '2025-07-01', '400.00', '0.00', 'CAD', 'manual', '{}'),
                  ('je-2', 'mje-1', 'acct-cash', 'Cash', '1000', 'asset', '2025-07-01', '0.00', '400.00', 'CAD', 'manual', '{}'),
                  ('je-3', 'mje-2', 'acct-cash', 'Cash', '1000', 'asset', '2025-07-02', '250.00', '0.00', 'CAD', 'manual', '{}'),
                  ('je-4', 'mje-2', 'acct-oe', 'Owner''s Equity', '3000', 'equity', '2025-07-02', '0.00', '250.00', 'CAD', 'manual', '{}')`,
        )
        .run();
      // FreshBooks report omits both manual equity entries (Cash stays 1186.50, no equity rows).
      setTb("2025-01-01", "2025-12-31", [
        row("Cash", "1000", "asset", "1186.50", "0.00"),
        row("Sales Taxes Payable", "2200", "liability", "0.00", "136.50", "HST"),
        row("Sales", "4000", "income", "0.00", "1200.00"),
        row("Operating Expenses", "6000", "expense", "150.00", "0.00", "Software"),
      ]);
      const realEquity = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(realEquity.differences.map((d) => [d.line, d.delta])).toEqual([
        ["Cash / Debit", "-150.00"],
        ["Owner's Equity (3000) / Credit", "+250.00"],
        ["Retained Earnings / Debit", "+400.00"],
      ]);
      // Redacted output must not leak equity account names or single-sided equity amounts.
      const sharedEquity = formatShareableComparison(realEquity);
      expect(sharedEquity).not.toContain("Owner's Equity");
      expect(sharedEquity).not.toContain("Retained Earnings");
      expect(sharedEquity).not.toContain("400.00");
      expect(sharedEquity).not.toContain("250.00");
      expect(sharedEquity).toContain("diff: only in BosBooks");

      // 5) Missing start_date on trial balance cannot compute period movement -> notCompared.
      sqlite.prepare("DELETE FROM report_runs WHERE report_type = 'report:trial_balance'").run();
      sqlite
        .prepare(
          `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
           VALUES ('report:trial_balance:undated', 'report:trial_balance', '2026-01-15', '{}',
             '{"end_date":"2025-12-31","currency_code":"CAD","data":[]}')`,
        )
        .run();
      const undated = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(undated.reports).toEqual([]);
      expect(undated.notCompared).toMatchObject([
        { reportType: "trial-balance", reason: "FreshBooks didn't say which dates it covers" },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("never treats FreshBooks' summary Total row in trial balance data as an account, while keeping real typed accounts", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    try {
      // Append FreshBooks' summary Total row (account_type: null) to the matching 2025 trial balance.
      changeReport(sqlite, "report:trial_balance", (r) => {
        (r.data as unknown[]).push({
          account_name: "Total",
          account_number: null,
          account_sub_name: null,
          account_sub_number: null,
          account_type: null,
          categoryid: null,
          sub_accountid: null,
          debit: cad("1117.00"),
          credit: cad("1117.00"),
        });
      });
      const res = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(res.reports).toHaveLength(1);
      expect(res.differences).toEqual([]);
      // 4 accounts × 2 sides + 2 sub-accounts (HST, Software) × 2 sides = 12 lines; Total is not counted as an account.
      expect(res.reports[0]!.linesCompared).toBe(12);

      // A real account with an account_type (even if named "Total") must NOT be skipped.
      changeReport(sqlite, "report:trial_balance", (r) => {
        (r.data as unknown[]).push({
          account_name: "Total",
          account_number: "6999",
          account_sub_name: null,
          account_sub_number: null,
          account_type: "expense",
          categoryid: null,
          sub_accountid: null,
          debit: cad("12.00"),
          credit: cad("0.00"),
        });
      });
      const withTypedTotal = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["trial-balance"],
      });
      expect(withTypedTotal.differences.map((d) => [d.line, d.delta])).toEqual([
        ["Total / Debit", "-12.00"],
      ]);

      // A trial balance with ONLY the zero Total row (and no BosBooks activity in that year) is compared as empty (0 diffs).
      sqlite.prepare("DELETE FROM report_runs WHERE report_type = 'report:trial_balance'").run();
      sqlite
        .prepare(
          `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
           VALUES ('report:trial_balance:2020-01-01:2020-12-31:CAD:default', 'report:trial_balance', '2026-01-15', '{}', ?)`,
        )
        .run(
          JSON.stringify({
            start_date: "2020-01-01",
            end_date: "2020-12-31",
            currency_code: "CAD",
            data: [
              {
                account_name: "Total",
                account_number: null,
                account_sub_name: null,
                account_sub_number: null,
                account_type: null,
                categoryid: null,
                sub_accountid: null,
                debit: cad("0.00"),
                credit: cad("0.00"),
              },
            ],
          }),
        );
      const emptyOnlyTotal = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["trial-balance"],
      });
      expect(emptyOnlyTotal.notCompared).toEqual([]);
      expect(emptyOnlyTotal.reports).toHaveLength(1);
      expect(emptyOnlyTotal.reports[0]!.linesCompared).toBe(2);
      expect(emptyOnlyTotal.differences).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("compares an empty FreshBooks trial balance (only Total at zero) against BosBooks movement, flagging BosBooks movement while still letting the missing-journal rule win", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const insertRun = sqlite.prepare(
      `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
       VALUES (?, ?, '2026-01-15', '{}', ?)`,
    );
    const totalOnly = (start: string, end: string, debit: unknown, credit: unknown) =>
      JSON.stringify({
        start_date: start,
        end_date: end,
        currency_code: "CAD",
        data: [
          {
            account_name: "Total",
            account_number: null,
            account_sub_name: null,
            account_sub_number: null,
            account_type: null,
            categoryid: null,
            sub_accountid: null,
            debit,
            credit,
          },
        ],
      });
    try {
      sqlite.prepare("DELETE FROM report_runs").run();
      // Add prior-year 2024 profit so 2025-01-01 has a Retained Earnings rollover but zero 2025-01-01 movement.
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
           VALUES ('1901', '10', 'INV-24', 'paid', 'CAD', '200.00', '200.00', '0.00', '2024-06-01', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, raw_json)
           VALUES ('1901', 1, 'Work', '1', '200.00', '200.00', '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('2901', '1901', '10', 'Bank Transfer', 'CAD', '200.00', '2024-06-02', 0, '{}')`,
        )
        .run();

      // 1) Quiet one-day report on fiscal-year boundary (2025-01-01) and mid-year (2025-05-01):
      //    only Total at zero, no payments collected, zero BosBooks movement -> compared and equal!
      insertRun.run(
        "report:trial_balance:2025-01-01:2025-01-01:CAD:default",
        "report:trial_balance",
        totalOnly("2025-01-01", "2025-01-01", cad("0.00"), cad("0.00")),
      );
      insertRun.run(
        "report:trial_balance:2025-05-01:2025-05-01:CAD:default",
        "report:trial_balance",
        totalOnly("2025-05-01", "2025-05-01", cad("0.00"), cad("0.00")),
      );

      // 2) Active one-day report (2025-04-10, when seed invoice INV-9901 was created) with only Total at zero
      //    and no payments that day -> BosBooks movement IS reported as differences!
      insertRun.run(
        "report:trial_balance:2025-04-10:2025-04-10:CAD:default",
        "report:trial_balance",
        totalOnly("2025-04-10", "2025-04-10", cad("0.00"), cad("0.00")),
      );

      // 3) One-day report (2025-04-15) with only Total at zero AND a Payments Collected payment that day ->
      //    missing-journal rule wins!
      insertRun.run(
        "report:trial_balance:2025-04-15:2025-04-15:CAD:default",
        "report:trial_balance",
        totalOnly("2025-04-15", "2025-04-15", cad("0.00"), cad("0.00")),
      );
      insertRun.run(
        "report:payments_collected:2025-04-15:2025-04-15:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2025-04-15",
          end_date: "2025-04-15",
          currency_codes: ["CAD"],
          payments: [
            {
              date: "2025-04-15",
              client: "Acme Corp",
              clientid: 10,
              invoice_number: "INV-9901",
              invoiceid: 2001,
              method: "Bank Transfer",
              from_credit: false,
              amount: cad("1130.00"),
            },
          ],
        }),
      );

      // 4) Non-zero Total with no account rows (2025-05-02) and unreadable Total (2025-05-03) -> still notCompared!
      insertRun.run(
        "report:trial_balance:2025-05-02:2025-05-02:CAD:default",
        "report:trial_balance",
        totalOnly("2025-05-02", "2025-05-02", cad("50.00"), cad("50.00")),
      );
      insertRun.run(
        "report:trial_balance:2025-05-03:2025-05-03:CAD:default",
        "report:trial_balance",
        totalOnly("2025-05-03", "2025-05-03", { bad: true }, { bad: true }),
      );

      const res = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(res.reports.map((r) => [r.period.start, r.differences.length])).toEqual([
        ["2025-01-01", 0],
        ["2025-04-10", 3],
        ["2025-05-01", 0],
      ]);
      expect(
        res.differences
          .filter((d) => d.period.start === "2025-04-10")
          .map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Accounts Receivable (1200) / Debit", "+1130.00"],
        ["Sales (4000) / Credit", "+1000.00"],
        ["Sales Taxes Payable (2200) / Credit", "+130.00"],
      ]);
      expect(res.notCompared).toEqual([
        {
          reportType: "trial-balance",
          period: { start: "2025-04-15", end: "2025-04-15" },
          currency: "CAD",
          basis: "accrual",
          reason: "FreshBooks' journal doesn't cover these dates",
        },
        {
          reportType: "trial-balance",
          period: { start: "2025-05-02", end: "2025-05-02" },
          currency: "CAD",
          basis: "accrual",
          reason: "none of its lines could be read",
        },
        {
          reportType: "trial-balance",
          period: { start: "2025-05-03", end: "2025-05-03" },
          currency: "CAD",
          basis: "accrual",
          reason: "none of its lines could be read",
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("marks trial balance periods without a cash line as not compared when Payments Collected has payments, while always comparing complete periods with non-English or custom cash accounts", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const insertRun = sqlite.prepare(
      `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
       VALUES (?, ?, '2026-01-15', '{}', ?)`,
    );
    try {
      // Remove default 2025 runs so we control every year cleanly.
      sqlite.prepare("DELETE FROM report_runs").run();

      // 1) Pre-journal year (2010): FreshBooks trial balance has ONLY the Total row at zero,
      // while Payments Collected for 2010 has a payment.
      insertRun.run(
        "report:trial_balance:2010-01-01:2010-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2010-01-01",
          end_date: "2010-12-31",
          currency_code: "CAD",
          data: [
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_sub_number: null,
              account_type: null,
              debit: cad("0.00"),
              credit: cad("0.00"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2010-01-01:2010-12-31:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2010-01-01",
          end_date: "2010-12-31",
          currency_codes: ["CAD"],
          totals: [cad("500.00")],
          payments: [
            {
              date: "2010-03-01",
              client: "Secret Old Client",
              clientid: 10,
              invoice_number: "OLD-1",
              invoiceid: 1001,
              method: "Check",
              from_credit: false,
              amount: cad("500.00"),
            },
          ],
        }),
      );

      // 2) Partial-journal year (2015): FreshBooks trial balance has Accounts Receivable, Sales,
      // and Bank Fees (expense — must NOT count as a cash line!), and NO cash line,
      // while Payments Collected for 2015 has a payment.
      insertRun.run(
        "report:trial_balance:2015-01-01:2015-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2015-01-01",
          end_date: "2015-12-31",
          currency_code: "CAD",
          data: [
            {
              account_name: "Accounts Receivable",
              account_number: "1200",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "asset",
              debit: cad("250.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Sales",
              account_number: "4000",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "income",
              debit: cad("0.00"),
              credit: cad("300.00"),
            },
            {
              account_name: "Bank Fees",
              account_number: "6100",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "expense",
              debit: cad("50.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_sub_number: null,
              account_type: null,
              debit: cad("300.00"),
              credit: cad("300.00"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2015-01-01:2015-12-31:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2015-01-01",
          end_date: "2015-12-31",
          currency_codes: ["CAD"],
          totals: [cad("300.00")],
          payments: [
            {
              date: "2015-06-15",
              client: "Secret Mid Client",
              clientid: 10,
              invoice_number: "MID-1",
              invoiceid: 1501,
              method: "Bank Transfer",
              from_credit: false,
              amount: cad("300.00"),
            },
          ],
        }),
      );

      // 3) Complete year (2025) where the cash account is NOT named "Cash" in English —
      // it is named "Trésorerie" with custom number "5120" and identified via FreshBooks ledgerAccounts account_sub_type: "cash".
      sqlite
        .prepare(
          `INSERT INTO source_records (id, export_id, endpoint_id, source_id, raw_json, imported_at)
           VALUES ('ledgerAccounts:uuid-tres', 'exp-1', 'ledgerAccounts', 'uuid-tres', ?, '2026-01-15')`,
        )
        .run(
          JSON.stringify({
            account_uuid: "uuid-tres",
            account_name: "Trésorerie",
            account_number: "5120",
            account_type: "asset",
            account_sub_type: "cash",
          }),
        );
      insertRun.run(
        "report:trial_balance:2025-01-01:2025-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "CAD",
          data: [
            {
              account_name: "Trésorerie",
              account_number: "5120",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "asset",
              debit: cad("1017.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Sales Taxes Payable",
              account_number: "2200",
              account_sub_name: "HST",
              account_sub_number: "2200-1",
              account_type: "liability",
              debit: cad("0.00"),
              credit: cad("117.00"),
            },
            {
              account_name: "Sales",
              account_number: "4000",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "income",
              debit: cad("0.00"),
              credit: cad("1000.00"),
            },
            {
              account_name: "Operating Expenses",
              account_number: "6000",
              account_sub_name: "Software",
              account_sub_number: "6000-1",
              account_type: "expense",
              debit: cad("100.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_sub_number: null,
              account_type: null,
              debit: cad("1117.00"),
              credit: cad("1117.00"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2025-01-01:2025-12-31:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_codes: ["CAD"],
          totals: [cad("1130.00")],
          payments: [
            {
              date: "2025-04-15",
              client: "Acme Corp",
              clientid: 10,
              invoice_number: "INV-9901",
              invoiceid: 2001,
              method: "Bank Transfer",
              from_credit: false,
              amount: cad("1130.00"),
            },
          ],
        }),
      );

      // 4) Complete year (2024) with localized account number 1000 ("Espèces") and no ledgerAccounts entry: must ALSO be compared.
      insertRun.run(
        "report:trial_balance:2024-01-01:2024-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2024-01-01",
          end_date: "2024-12-31",
          currency_code: "CAD",
          data: [
            {
              account_name: "Espèces",
              account_number: "1000",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "asset",
              debit: cad("50.00"),
              credit: cad("0.00"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2024-01-01:2024-12-31:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2024-01-01",
          end_date: "2024-12-31",
          currency_codes: ["CAD"],
          totals: [cad("50.00")],
          payments: [
            {
              date: "2024-05-01",
              client: "Acme Corp",
              clientid: 10,
              invoice_number: "INV-24",
              invoiceid: 2401,
              method: "Cash",
              from_credit: false,
              amount: cad("50.00"),
            },
          ],
        }),
      );

      // 5) Year (2023) whose only Payments Collected entry is from_credit: true (no cash movement) -> STILL compared.
      insertRun.run(
        "report:trial_balance:2023-01-01:2023-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2023-01-01",
          end_date: "2023-12-31",
          currency_code: "CAD",
          data: [
            {
              account_name: "Accounts Receivable",
              account_number: "1200",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "asset",
              debit: cad("10.00"),
              credit: cad("0.00"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2023-01-01:2023-12-31:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2023-01-01",
          end_date: "2023-12-31",
          currency_codes: ["CAD"],
          totals: [],
          payments: [
            {
              date: "2023-05-01",
              client: "Acme Corp",
              clientid: 10,
              invoice_number: "INV-23",
              invoiceid: 2301,
              method: "Credit",
              from_credit: true,
              amount: cad("10.00"),
            },
          ],
        }),
      );

      // Filtering to ONLY trial-balance must still consult saved payments_collected runs!
      const res = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(res.notCompared).toEqual([
        {
          reportType: "trial-balance",
          period: { start: "2010-01-01", end: "2010-12-31" },
          currency: "CAD",
          basis: "accrual",
          reason: "FreshBooks' journal doesn't cover these dates",
        },
        {
          reportType: "trial-balance",
          period: { start: "2015-01-01", end: "2015-12-31" },
          currency: "CAD",
          basis: "accrual",
          reason: "FreshBooks' journal doesn't cover these dates",
        },
      ]);
      expect(res.reports.map((r) => r.period.start)).toEqual([
        "2023-01-01",
        "2024-01-01",
        "2025-01-01",
      ]);

      // Shareable output shows the plain reason and dates with zero names, invoice numbers, or amounts.
      const shared = formatShareableComparison(res);
      expect(shared).toContain(
        "trial-balance (2010-01-01..2010-12-31, CAD, accrual): not compared, because FreshBooks' journal doesn't cover these dates",
      );
      expect(shared).toContain(
        "trial-balance (2015-01-01..2015-12-31, CAD, accrual): not compared, because FreshBooks' journal doesn't cover these dates",
      );
      expect(shared).not.toContain("Secret Old Client");
      expect(shared).not.toContain("Secret Mid Client");
      expect(shared).not.toContain("OLD-1");
      expect(shared).not.toContain("MID-1");
      expect(shared).not.toContain("500.00");
      expect(shared).not.toContain("300.00");
      expect(shared).not.toContain("Trésorerie");
      expect(shared).not.toContain("Espèces");
    } finally {
      sqlite.close();
    }

    // Also verify CLI --share --json carries the new notCompared lines without leaking names or amounts.
    let printed = "";
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      printed += String(line);
    });
    process.argv = [
      "node",
      "compare-freshbooks-reports.ts",
      "--report=trial-balance",
      "--share",
      "--json",
    ];
    vi.resetModules();
    await import("./compare-freshbooks-reports");
    const parsed = JSON.parse(printed) as {
      notCompared: Array<{ reportType: string; reason: string; period?: { start: string } }>;
    };
    expect(parsed.notCompared).toHaveLength(2);
    expect(parsed.notCompared[0]!.reason).toBe("FreshBooks' journal doesn't cover these dates");
    expect(printed).not.toContain("Secret Old Client");
    expect(printed).not.toContain("500.00");
    expect(printed).not.toContain("Trésorerie");
  });

  it("handles stress cases: non-1st fiscal year end, prior-year net loss, prior-year manual Retained Earnings, sign-flipping cash, KWD/JPY movement, bank-mapped asset vs card liability, cross-currency isolation, locked month, delete/restore, and repeated runs", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const kwd = (amount: string) => ({ amount, code: "KWD" });
    const jpy = (amount: string) => ({ amount, code: "JPY" });
    const row = (
      account_name: string,
      account_number: string | null,
      account_type: string | null,
      debit: { amount: string; code: string },
      credit: { amount: string; code: string },
      account_sub_name: string | null = null,
    ) => ({
      account_name,
      account_number,
      account_sub_name,
      account_sub_number: null,
      account_type,
      categoryid: null,
      sub_accountid: null,
      debit,
      credit,
    });
    const insertRun = sqlite.prepare(
      `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
       VALUES (?, ?, '2026-01-15', '{}', ?)`,
    );

    try {
      sqlite.prepare("DELETE FROM report_runs").run();
      // Lock through 2024-12-31 and use a non-1st-of-month fiscal year end (June 15 -> FY starts June 16).
      sqlite
        .prepare(
          `UPDATE business_settings
           SET fiscal_year_end = '06-15',
               raw_json = '{"timezone":"UTC","expenseTaxRecoverable":true,"settings":{"accounting":{"financialLockDate":"2024-12-31"}}}'`,
        )
        .run();

      // Seed accounts: Cash (1000), Retained Earnings (3900), dormant Equipment (1500),
      // bank-mapped custom asset Vault (1050), and card-mapped liability Corporate Card (2100).
      sqlite
        .prepare(
          `INSERT INTO journal_entry_accounts (source_id, account_number, name, account_name, account_type, currency_code, raw_json)
           VALUES ('acct-cash', '1000', 'Cash', 'Cash', 'asset', 'CAD', '{}'),
                  ('acct-eq', '1500', 'Equipment', 'Equipment', 'asset', 'CAD', '{}'),
                  ('acct-re', '3900', 'Retained Earnings', 'Retained Earnings', 'equity', 'CAD', '{}'),
                  ('acct-vault', '1050', 'Vault', 'Vault', 'asset', 'CAD', '{}'),
                  ('acct-card', '2100', 'Corporate Card', 'Corporate Card', 'liability', 'CAD', '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO bank_connections (source_id, account_name, account_type, currency_code, account_source_id, raw_json)
           VALUES ('bc-vault', 'Main Account', 'checking', 'CAD', 'acct-vault', '{}'),
                  ('bc-card', 'Company Card', 'credit_card', 'CAD', 'acct-card', '{}')`,
        )
        .run();

      // Prior-year 2024: big expense ($565 = $500 + $65 HST) -> prior-year NET LOSS (-$500) in FY2024 (starts 2024-06-16)!
      // Also a dormant 2024 manual entry (Dr Equipment 300 / Cr Cash 300 on 2024-07-01) and
      // a prior-year manual entry on Retained Earnings (Dr Retained Earnings 150 / Cr Cash 150 on 2024-08-01).
      // Neither 2024 manual entry should appear in 2025 movement!
      sqlite
        .prepare(
          `INSERT INTO expenses (source_id, category_source_id, vendor, date, currency_code, amount, visibility_state, raw_json)
           VALUES ('4900', '50', 'Cloud Co', '2024-09-01', 'CAD', '565.00', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO expense_taxes (expense_source_id, slot, tax_name, tax_percent, tax_amount)
           VALUES ('4900', 1, 'HST', '13', '65.00')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO journal_entry_details (source_id, entry_id, account_source_id, account_name, account_number, account_type, user_entered_date, debit_amount, credit_amount, currency_code, detail_type, raw_json)
           VALUES ('je-p1', 'mje-p1', 'acct-eq', 'Equipment', '1500', 'asset', '2024-07-01', '300.00', '0.00', 'CAD', 'manual', '{}'),
                  ('je-p2', 'mje-p1', 'acct-cash', 'Cash', '1000', 'asset', '2024-07-01', '0.00', '300.00', 'CAD', 'manual', '{}'),
                  ('je-p3', 'mje-p2', 'acct-re', 'Retained Earnings', '3900', 'equity', '2024-08-01', '150.00', '0.00', 'CAD', 'manual', '{}'),
                  ('je-p4', 'mje-p2', 'acct-cash', 'Cash', '1000', 'asset', '2024-08-01', '0.00', '150.00', 'CAD', 'manual', '{}')`,
        )
        .run();

      // In 2025: seed already has 2025-04-10 invoice ($1000 + $130 HST), 2025-04-15 payment ($1130), 2025-04-20 expense ($100 + $13 HST).
      // Cash flips from -$1015.00 (Cr at 2024-12-31) to +$2.00 (Dr at 2025-12-31): movement = +$1017.00 Dr!
      // Notice 2025-01-01..2025-12-31 crosses the 2025-06-16 fiscal year boundary with a net profit (+400) in FY2024 (2024-06-16..2025-06-15)!
      // Also test a pure 2025-06-16..2025-12-31 period with a 2025-08-01 expense ($226 = $200 + $26 HST) so FY2024 net loss/profit rolls over on 2025-06-16!
      sqlite
        .prepare(
          `INSERT INTO expenses (source_id, category_source_id, vendor, date, currency_code, amount, visibility_state, raw_json)
           VALUES ('4901', '50', 'Cloud Co', '2025-08-01', 'CAD', '226.00', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO expense_taxes (expense_source_id, slot, tax_name, tax_percent, tax_amount)
           VALUES ('4901', 1, 'HST', '13', '26.00')`,
        )
        .run();

      // 2025-01-01..2025-12-31 movement: Cash = +1017 - 226 = +791.00 Dr (flipped from -1015 Cr to -224 Cr!);
      // Sales Taxes Payable = 117 - 26 = 91.00 Cr; Sales = 1000.00 Cr; Operating Expenses (Software) = 300.00 Dr.
      // Neither dormant Equipment (300) nor 2024 Retained Earnings (150) nor FY2024 closing rollover should appear!
      insertRun.run(
        "report:trial_balance:2025-01-01:2025-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "CAD",
          data: [
            row("Cash", "1000", "asset", cad("791.00"), cad("0.00")),
            row("Sales Taxes Payable", "2200", "liability", cad("0.00"), cad("91.00"), "HST"),
            row("Sales", "4000", "income", cad("0.00"), cad("1000.00")),
            row("Operating Expenses", "6000", "expense", cad("300.00"), cad("0.00"), "Software"),
            row("Total", null, null, cad("1091.00"), cad("1091.00")),
          ],
        }),
      );

      // KWD (3 decimals) & JPY (0 decimals) 2-year books: prior 2024 profit + 2025 movement.
      sqlite
        .prepare(
          `INSERT INTO clients (source_id, organization, currency_code, visibility_state, raw_json)
           VALUES ('20', 'Kuwait Co', 'KWD', 0, '{}'),
                  ('21', 'Tokyo Co', 'JPY', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
           VALUES ('5001', '20', 'KWD-24', 'paid', 'KWD', '10.125', '10.125', '0.000', '2024-05-01', 0, '{}'),
                  ('5002', '20', 'KWD-25', 'paid', 'KWD', '25.375', '25.375', '0.000', '2025-09-01', 0, '{}'),
                  ('5003', '21', 'JPY-24', 'paid', 'JPY', '1000', '1000', '0', '2024-05-01', 0, '{}'),
                  ('5004', '21', 'JPY-25', 'paid', 'JPY', '2500', '2500', '0', '2025-09-01', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, raw_json)
           VALUES ('5001', 1, 'Work', '1', '10.125', '10.125', '{}'),
                  ('5002', 1, 'Work', '1', '25.375', '25.375', '{}'),
                  ('5003', 1, 'Work', '1', '1000', '1000', '{}'),
                  ('5004', 1, 'Work', '1', '2500', '2500', '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('6001', '5001', '20', 'Wire', 'KWD', '10.125', '2024-05-02', 0, '{}'),
                  ('6002', '5002', '20', 'Wire', 'KWD', '25.375', '2025-09-02', 0, '{}'),
                  ('6003', '5003', '21', 'Wire', 'JPY', '1000', '2024-05-02', 0, '{}'),
                  ('6004', '5004', '21', 'Wire', 'JPY', '2500', '2025-09-02', 0, '{}')`,
        )
        .run();
      insertRun.run(
        "report:trial_balance:2025-01-01:2025-12-31:KWD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "KWD",
          data: [
            row("Cash", "1000", "asset", kwd("25.375"), kwd("0.000")),
            row("Sales", "4000", "income", kwd("0.000"), kwd("25.375")),
            row("Total", null, null, kwd("25.375"), kwd("25.375")),
          ],
        }),
      );
      insertRun.run(
        "report:trial_balance:2025-01-01:2025-12-31:JPY:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "JPY",
          data: [
            row("Cash", "1000", "asset", jpy("2500"), jpy("0")),
            row("Sales", "4000", "income", jpy("0"), jpy("2500")),
            row("Total", null, null, jpy("2500"), jpy("2500")),
          ],
        }),
      );

      // Bank-mapped custom asset ("Vault", 1050) -> recognized as cash & compared!
      // Credit card liability ("Corporate Card", 2100) -> NOT cash, so 2016 is skipped when Payments Collected has CAD payments!
      // Cross-currency isolation: 2017 USD has no cash line, Payments Collected only has CAD -> 2017 USD IS compared!
      insertRun.run(
        "report:trial_balance:2016-01-01:2016-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2016-01-01",
          end_date: "2016-12-31",
          currency_code: "CAD",
          data: [row("Corporate Card", "2100", "liability", cad("0.00"), cad("50.00"))],
        }),
      );
      insertRun.run(
        "report:payments_collected:2016-01-01:2016-12-31:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2016-01-01",
          end_date: "2016-12-31",
          currency_codes: ["CAD"],
          payments: [
            {
              date: "2016-04-01",
              client: "Acme Corp",
              clientid: 10,
              method: "Check",
              from_credit: false,
              amount: cad("50.00"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:trial_balance:2017-01-01:2017-12-31:CAD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2017-01-01",
          end_date: "2017-12-31",
          currency_code: "CAD",
          data: [row("Vault", "1050", "asset", cad("0.00"), cad("0.00"))],
        }),
      );
      insertRun.run(
        "report:trial_balance:2017-01-01:2017-12-31:USD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2017-01-01",
          end_date: "2017-12-31",
          currency_code: "USD",
          data: [
            row(
              "Accounts Receivable",
              "1200",
              "asset",
              { amount: "0.00", code: "USD" },
              { amount: "0.00", code: "USD" },
            ),
          ],
        }),
      );
      insertRun.run(
        "report:payments_collected:2017-01-01:2017-12-31:CAD:default",
        "report:payments_collected",
        JSON.stringify({
          start_date: "2017-01-01",
          end_date: "2017-12-31",
          currency_codes: ["CAD"],
          payments: [
            {
              date: "2017-04-01",
              client: "Acme Corp",
              clientid: 10,
              method: "Check",
              from_credit: false,
              amount: cad("25.00"),
            },
          ],
        }),
      );

      const beforeBytes = readFileSync(dbPath);
      const r1 = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      const r2 = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(r1).toEqual(r2);
      expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);

      // 2016 CAD skipped (Corporate Card is liability, not cash); 2017 CAD (Vault bank-mapped asset),
      // 2017 USD (no USD payments in Payments Collected), and 2025 CAD/KWD/JPY ALL compared with 0 diffs!
      expect(r1.notCompared).toEqual([
        {
          reportType: "trial-balance",
          period: { start: "2016-01-01", end: "2016-12-31" },
          currency: "CAD",
          basis: "accrual",
          reason: "FreshBooks' journal doesn't cover these dates",
        },
      ]);
      expect(r1.reports.map((r) => `${r.period.start}:${r.currency}`)).toEqual([
        "2017-01-01:CAD",
        "2017-01-01:USD",
        "2025-01-01:CAD",
        "2025-01-01:JPY",
        "2025-01-01:KWD",
      ]);
      expect(r1.differences).toEqual([]);

      // Soft-delete & restore payment 6002 (KWD): deleting surfaces exact KWD cash & AR diff; restoring returns to 0.
      sqlite.prepare("UPDATE payments SET visibility_state = 1 WHERE source_id = '6002'").run();
      const afterDel = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(
        afterDel.differences.filter((d) => d.currency === "KWD").map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Accounts Receivable (1200) / Debit", "+25.375"],
        ["Cash / Debit", "-25.375"],
      ]);
      sqlite.prepare("UPDATE payments SET visibility_state = 0 WHERE source_id = '6002'").run();
      expect(
        compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] }).differences,
      ).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("reports trial balance money under another account or sub-account name once per parent as an intentional difference, states whether profit and loss compared categories, stays redacted, and exits 0", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const ctx: ImportContext = {
      sqlite,
      db,
      importedAt: "2026-01-15T00:00:00.000Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "CAD",
        timezone: "UTC",
      },
    };
    const opt = { exportId: "exp-1", mode: "merge" as const };

    try {
      // Seed FreshBooks expense categories: Other Expenses (100) with subcategories Bank Fees (101) & Online Services (102),
      // plus COGS Other Expenses (200) with Subcontractors (201), and an unused Travel category (103).
      importRecordBatch(ctx, opt, "expenseCategories", [
        { id: 100, categoryid: 100, category: "Other Expenses", is_cogs: false, vis_state: 0 },
        {
          id: 101,
          categoryid: 101,
          category: "Bank Fees",
          parentid: 100,
          is_cogs: false,
          vis_state: 0,
        },
        {
          id: 102,
          categoryid: 102,
          category: "Online Services",
          parentid: 100,
          is_cogs: false,
          vis_state: 0,
        },
        { id: 103, categoryid: 103, category: "Travel", is_cogs: false, vis_state: 0 },
        { id: 200, categoryid: 200, category: "Cost of Goods Sold", is_cogs: true, vis_state: 0 },
        {
          id: 201,
          categoryid: 201,
          category: "Subcontractors",
          parentid: 200,
          is_cogs: true,
          vis_state: 0,
        },
      ]);
      // Add matching imported expenses:
      // - Bank Fees $40 net (no tax)
      // - Online Services $50 net (no tax)
      // - Subcontractors (COGS) $200 net (no tax)
      // Total cash movement: 1017 - 40 - 50 - 200 = 727.00 Dr.
      importRecordBatch(ctx, opt, "expenses", [
        {
          id: 4010,
          expenseid: 4010,
          categoryid: 101,
          vendor: "Bank Co",
          date: "2025-05-01",
          amount: cad("40.00"),
          is_cogs: false,
          vis_state: 0,
        },
        {
          id: 4011,
          expenseid: 4011,
          categoryid: 102,
          vendor: "SaaS Co",
          date: "2025-05-02",
          amount: cad("50.00"),
          is_cogs: false,
          vis_state: 0,
        },
        {
          id: 4012,
          expenseid: 4012,
          categoryid: 201,
          vendor: "Builder Co",
          date: "2025-05-03",
          amount: cad("200.00"),
          is_cogs: true,
          vis_state: 0,
        },
      ]);

      // FreshBooks trial balance uses "Revenue" for income, rolls Bank Fees + Online Services into
      // Operating Expenses — Other Expenses ($90), and rolls Subcontractors into Cost of Goods Sold — Other Expenses ($200).
      const setFbTb = (overrides?: { revenue?: string; opOther?: string; cash?: string }) => {
        changeReport(sqlite, "report:trial_balance", (r) => {
          r.data = [
            {
              account_name: "Cash",
              account_number: "1000",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "asset",
              debit: cad(overrides?.cash ?? "727.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Sales Taxes Payable",
              account_number: "2200",
              account_sub_name: "HST",
              account_sub_number: "2200-1",
              account_type: "liability",
              debit: cad("0.00"),
              credit: cad("117.00"),
            },
            {
              account_name: "Revenue",
              account_number: "4000",
              account_sub_name: null,
              account_sub_number: null,
              account_type: "income",
              debit: cad("0.00"),
              credit: cad(overrides?.revenue ?? "1000.00"),
            },
            {
              account_name: "Cost of Goods Sold",
              account_number: "5000",
              account_sub_name: "Other Expenses",
              account_sub_number: "5000-1",
              account_type: "expense",
              debit: cad("200.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Operating Expenses",
              account_number: "6000",
              account_sub_name: "Software",
              account_sub_number: "6000-1",
              account_type: "expense",
              debit: cad("100.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Operating Expenses",
              account_number: "6000",
              account_sub_name: "Other Expenses",
              account_sub_number: "6000-2",
              account_type: "expense",
              debit: cad(overrides?.opOther ?? "90.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_sub_number: null,
              account_type: null,
              debit: cad("1117.00"),
              credit: cad("1117.00"),
            },
          ];
        });
      };

      // Also seed a matching nested Profit & Loss report so we can test both with and without P&L.
      changeReport(sqlite, "report:profitloss_entity", (r) => {
        r.income = [
          { description: "Sales", total: cad("1000.00"), children: [] },
          {
            description: "Cost of Goods Sold",
            total: cad("200.00"),
            children: [{ description: "Subcontractors", total: cad("200.00"), children: [] }],
          },
        ];
        r.expenses = [
          {
            description: "Other Expenses",
            total: cad("90.00"),
            entry_type: "debit",
            children: [
              {
                description: "Bank Fees",
                total: cad("40.00"),
                children: [{ description: "Expenses", total: cad("40.00"), children: [] }],
              },
              {
                description: "Online Services",
                total: cad("50.00"),
                children: [{ description: "Expenses", total: cad("50.00"), children: [] }],
              },
            ],
          },
          {
            description: "Software",
            total: cad("100.00"),
            entry_type: "debit",
            children: [{ description: "Expenses", total: cad("100.00"), children: [] }],
          },
        ];
        r.total_income = { description: "Gross Profit", total: cad("800.00") };
        r.total_expenses = { description: "Total Expenses", total: cad("190.00") };
        r.net_profit = { description: "Net Profit (CAD)", total: cad("610.00") };
      });

      // 1) Exact match in money, differing only in names (income + Operating Expenses + COGS).
      //    When P&L is compared for the same dates & currency, the names lines say categories are compared under profit and loss.
      setFbTb();
      const withPl = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["profit-loss", "trial-balance"],
      });
      expect(withPl.differences.filter(countsAsDifference)).toEqual([]);
      const tbDiffsWithPl = withPl.differences.filter((d) => d.reportType === "trial-balance");
      expect(tbDiffsWithPl).toHaveLength(3);
      for (const d of tbDiffsWithPl) {
        expect(d.category).toBe("intentional_difference");
        expect(d.deltaMinor).toBe(0);
        expect(countsAsDifference(d)).toBe(false);
        expect(d.line).toContain("categories are compared under profit and loss");
        expect(d.shareableLine).toContain("categories are compared under profit and loss");
      }

      //    When no P&L report is compared for those dates & currency, the names lines say categories were not compared.
      const res = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(res.reports).toHaveLength(1);
      expect(res.differences.filter(countsAsDifference)).toEqual([]);
      expect(res.differences).toHaveLength(3);
      for (const d of res.differences) {
        expect(d.category).toBe("intentional_difference");
        expect(d.deltaMinor).toBe(0);
        expect(countsAsDifference(d)).toBe(false);
        expect(d.line).toContain("categories were not compared");
        expect(d.shareableLine).toContain("categories were not compared");
      }
      const incomeNote = res.differences.find((d) => d.line.toLowerCase().includes("income"));
      const opNote = res.differences.find((d) => d.line.includes("Operating Expenses"));
      const cogsNote = res.differences.find((d) => d.line.includes("Cost of Goods Sold"));
      expect(incomeNote).toMatchObject({
        freshBooksAmount: "1000.00",
        bosBooksAmount: "1000.00",
        delta: "0.00",
      });
      expect(incomeNote!.line).toContain("1 name in FreshBooks vs 1 name in BosBooks");
      expect(opNote).toMatchObject({
        freshBooksAmount: "190.00",
        bosBooksAmount: "190.00",
        delta: "0.00",
      });
      expect(opNote!.line).toContain(
        "2 sub-account names in FreshBooks vs 3 sub-account names in BosBooks",
      );
      expect(cogsNote).toMatchObject({
        freshBooksAmount: "200.00",
        bosBooksAmount: "200.00",
        delta: "0.00",
      });

      // Detailed and shareable outputs both show the intentional name differences without counting them as differences.
      const detailed = formatDetailedComparison(res);
      expect(detailed).not.toContain("Found ");
      expect(detailed).toContain("0 difference(s)");
      expect(detailed).toContain("3 intentional name difference(s)");
      expect(detailed).toContain("Revenue");
      expect(detailed).toContain("Other Expenses");

      const shared = formatShareableComparison(res);
      expect(shared).not.toContain("Found ");
      expect(shared).toContain("0 difference(s)");
      expect(shared).toContain("3 intentional name difference(s)");
      expect(shared).toContain("kind: intentional difference");
      expect(shared).toContain("diff: 0.00 CAD");
      expect(shared).toContain("1 name in FreshBooks vs 1 name in BosBooks");
      expect(shared).toContain(
        "2 sub-account names in FreshBooks vs 3 sub-account names in BosBooks",
      );
      // Redacted output must stay free of all account/sub-account names and all real amounts.
      for (const secret of [
        "Revenue",
        "Sales",
        "Operating Expenses",
        "Cost of Goods Sold",
        "Other Expenses",
        "Bank Fees",
        "Online Services",
        "Subcontractors",
        "1000.00",
        "200.00",
        "190.00",
        "90.00",
        "40.00",
        "50.00",
      ]) {
        expect(shared).not.toContain(secret);
      }

      // 2) One cent off on Operating Expenses Other Expenses (90.01 vs 90.00) -> every line shows as not_explained_yet!
      setFbTb({ opOther: "90.01" });
      const offByCent = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      const opRealDiffs = offByCent.differences
        .filter(countsAsDifference)
        .filter((d) => d.line.includes("Operating Expenses"));
      expect(opRealDiffs.map((d) => [d.line, d.delta, d.category])).toEqual([
        ["Operating Expenses / Debit", "-0.01", "not_explained_yet"],
        ["Operating Expenses — Bank Fees / Debit", "+40.00", "not_explained_yet"],
        ["Operating Expenses — Online Services / Debit", "+50.00", "not_explained_yet"],
        ["Operating Expenses — Other Expenses / Debit", "-90.01", "not_explained_yet"],
      ]);
      // Income & COGS still remain intentional name differences.
      expect(offByCent.differences.filter((d) => !countsAsDifference(d))).toHaveLength(2);

      // 3) Real mistake in BosBooks: expense 4010 booked under the wrong category (Travel instead of Bank Fees)
      //    is caught in profit and loss!
      setFbTb();
      sqlite
        .prepare("UPDATE expenses SET category_source_id = '103' WHERE source_id = '4010'")
        .run();
      const wrongCat = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["profit-loss", "trial-balance"],
      });
      expect(
        wrongCat.differences
          .filter(countsAsDifference)
          .filter((d) => d.reportType === "profit-loss")
          .map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Expense / Other Expenses", "-40.00"],
        ["Expense / Other Expenses / Bank Fees", "-40.00"],
        ["Expense / Travel", "+40.00"],
      ]);
      // Restore expense 4010 to Bank Fees.
      sqlite
        .prepare("UPDATE expenses SET category_source_id = '101' WHERE source_id = '4010'")
        .run();

      // 4) "Other Expenses" as a real category on BOTH sides (expense 4010 filed directly under Other Expenses):
      //    trial balance still collapses cleanly with no false alarm!
      sqlite
        .prepare("UPDATE expenses SET category_source_id = '100' WHERE source_id = '4010'")
        .run();
      const bothOther = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(bothOther.differences.filter(countsAsDifference)).toEqual([]);
      expect(
        bothOther.differences.some(
          (d) => d.category === "intentional_difference" && d.line.includes("Operating Expenses"),
        ),
      ).toBe(true);
      sqlite
        .prepare("UPDATE expenses SET category_source_id = '101' WHERE source_id = '4010'")
        .run();

      // 5) Non-income top-level accounts with equal amounts (e.g. Tax Liability vs Sales Taxes Payable,
      //    or Direct Costs vs Cost of Goods Sold) MUST NOT merge!
      changeReport(sqlite, "report:trial_balance", (r) => {
        const rows = r.data as Array<Record<string, unknown>>;
        rows[1]!.account_name = "Tax Liability";
        rows[1]!.account_number = "2250";
        rows[3]!.account_name = "Direct Costs";
        rows[3]!.account_number = "5100";
      });
      const wrongNonIncome = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["trial-balance"],
      });
      expect(
        wrongNonIncome.differences
          .filter(countsAsDifference)
          .map((d) => [d.line, d.delta, d.category]),
      ).toEqual([
        ["Cost of Goods Sold (5000) / Debit", "+200.00", "not_explained_yet"],
        ["Direct Costs / Debit", "-200.00", "not_explained_yet"],
        ["Sales Taxes Payable (2200) / Credit", "+117.00", "not_explained_yet"],
        ["Tax Liability / Credit", "-117.00", "not_explained_yet"],
      ]);

      // Restore matching FreshBooks trial balance for CLI exit-code check below.
      setFbTb();
    } finally {
      sqlite.close();
    }

    // 6) Verify CLI exits 0 (does not fail) when only intentional name differences exist, and --share --json redacts properly.
    let printed = "";
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      printed += String(line);
    });
    process.argv = [
      "node",
      "compare-freshbooks-reports.ts",
      "--report=trial-balance",
      "--share",
      "--json",
    ];
    vi.resetModules();
    await import("./compare-freshbooks-reports");
    expect(process.exitCode).toBeUndefined();
    const parsed = JSON.parse(printed) as {
      reports: Array<{ differenceCount: number }>;
      differences: Array<{ line: string; category: string; delta: string }>;
    };
    expect(parsed.reports).toHaveLength(1);
    expect(parsed.reports[0]!.differenceCount).toBe(0);
    expect(parsed.differences).toHaveLength(3);
    expect(parsed.differences.every((d) => d.category === "intentional_difference")).toBe(true);
    expect(parsed.differences.every((d) => d.delta === "0.00 CAD")).toBe(true);
    expect(printed).not.toContain("Revenue");
    expect(printed).not.toContain("Other Expenses");
    expect(printed).not.toContain("Bank Fees");
    expect(printed).not.toContain("1000.00");
    expect(printed).not.toContain("90.00");
  });

  it("counts a category named like its account when matching money under other names", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const ctx: ImportContext = {
      sqlite,
      db,
      importedAt: "2026-01-15T00:00:00.000Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "CAD",
        timezone: "UTC",
      },
    };
    const opt = { exportId: "exp-1", mode: "merge" as const };
    try {
      importRecordBatch(ctx, opt, "expenseCategories", [
        { id: 200, category: "Cost of Goods Sold", is_cogs: true, vis_state: 0 },
        { id: 201, category: "Subcontractors", is_cogs: true, vis_state: 0 },
      ]);
      importRecordBatch(ctx, opt, "expenses", [
        { id: 4020, categoryid: 200, date: "2025-05-01", amount: cad("300.00"), vis_state: 0 },
        { id: 4021, categoryid: 201, date: "2025-05-02", amount: cad("200.00"), vis_state: 0 },
      ]);
      const saveTb = (otherExpenses: string) =>
        changeReport(sqlite, "report:trial_balance", (r) => {
          const rows = (r.data as Array<Record<string, unknown>>).slice(0, 4);
          rows[0]!.debit = cad("517.00");
          r.data = [
            ...rows,
            {
              account_name: "Cost of Goods Sold",
              account_sub_name: "Other Expenses",
              account_type: "expense",
              debit: cad(otherExpenses),
              credit: cad("0.00"),
            },
          ];
        });
      const compare = () =>
        compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] }).differences;

      saveTb("500.00");
      expect(compare().map((d) => [d.category, d.line])).toEqual([
        [
          "intentional_difference",
          "Cost of Goods Sold (1 sub-account name in FreshBooks vs 1 sub-account name in BosBooks; equal amounts; categories were not compared (no profit and loss report compared for these dates and currency))",
        ],
      ]);

      // One cent off is still a difference in the money.
      saveTb("500.01");
      expect(compare().filter(countsAsDifference)).toHaveLength(3);
    } finally {
      sqlite.close();
    }
  });

  it("handles stress cases for account name differences and empty trial balances: cancelling mistakes, bills, taxed expenses, JPY/KWD, sign flips, delete/restore, locked month, repeated runs, and mixed real+name CLI exit code", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedMatchingBooks(dbPath);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const kwd = (amount: string) => ({ amount, code: "KWD" });
    const jpy = (amount: string) => ({ amount, code: "JPY" });
    const ctx: ImportContext = {
      sqlite,
      db,
      importedAt: "2026-01-15T00:00:00.000Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "CAD",
        timezone: "UTC",
      },
    };
    const opt = { exportId: "exp-1", mode: "merge" as const };
    const insertRun = sqlite.prepare(
      `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
       VALUES (?, ?, '2026-01-15', '{}', ?)`,
    );

    try {
      // Lock through 2024-12-31.
      sqlite
        .prepare(
          `UPDATE business_settings
           SET raw_json = '{"timezone":"UTC","expenseTaxRecoverable":true,"settings":{"accounting":{"financialLockDate":"2024-12-31"}}}'`,
        )
        .run();

      importRecordBatch(ctx, opt, "expenseCategories", [
        { id: 100, categoryid: 100, category: "Other Expenses", is_cogs: false, vis_state: 0 },
        {
          id: 101,
          categoryid: 101,
          category: "Bank Fees",
          parentid: 100,
          is_cogs: false,
          vis_state: 0,
        },
        {
          id: 102,
          categoryid: 102,
          category: "Online Services",
          parentid: 100,
          is_cogs: false,
          vis_state: 0,
        },
        { id: 103, categoryid: 103, category: "Travel", is_cogs: false, vis_state: 0 },
      ]);
      // Taxed expense in Bank Fees: $45.20 total ($40.00 net + $5.20 recoverable HST) + untaxed Online Services $50.00.
      // Plus a posted bill in Bank Fees ($30.00 net, no tax -> AP $30.00 Cr).
      importRecordBatch(ctx, opt, "expenses", [
        {
          id: 4010,
          expenseid: 4010,
          categoryid: 101,
          vendor: "Bank Co",
          date: "2025-05-01",
          amount: cad("45.20"),
          taxName1: "HST",
          taxPercent1: "13",
          taxAmount1: cad("5.20"),
          vis_state: 0,
        },
        {
          id: 4011,
          expenseid: 4011,
          categoryid: 102,
          vendor: "SaaS Co",
          date: "2025-05-02",
          amount: cad("50.00"),
          vis_state: 0,
        },
      ]);
      importRecordBatch(ctx, opt, "bills", [
        {
          id: 7001,
          bill_number: "BILL-1",
          issue_date: "2025-05-05",
          due_date: "2025-06-05",
          currency_code: "CAD",
          total_amount: cad("30.00"),
          amount: cad("30.00"),
          outstanding: cad("30.00"),
          status: "unpaid",
          vis_state: 0,
          lines: [
            {
              description: "Wire fee",
              categoryid: 101,
              category: { id: 101, category: "Bank Fees" },
              amount: cad("30.00"),
              total_amount: cad("30.00"),
            },
          ],
        },
      ]);

      // Operating Expenses: Software $100 + Bank Fees ($40 exp + $30 bill = $70) + Online Services $50 -> Other Expenses = $120.
      // Cash = 1017 - 45.20 - 50.00 = 921.80 Dr; HST = 117 - 5.20 = 111.80 Cr; AP = 30.00 Cr; Revenue = 1000.00 Cr.
      const setCadTb = (revenueDebit = "0.00", revenueCredit = "1000.00", cash = "921.80") => {
        changeReport(sqlite, "report:trial_balance", (r) => {
          r.data = [
            {
              account_name: "Cash",
              account_number: "1000",
              account_sub_name: null,
              account_type: "asset",
              debit: cad(cash),
              credit: cad("0.00"),
            },
            {
              account_name: "Accounts Payable",
              account_number: "2000",
              account_sub_name: null,
              account_type: "liability",
              debit: cad("0.00"),
              credit: cad("30.00"),
            },
            {
              account_name: "Sales Taxes Payable",
              account_number: "2200",
              account_sub_name: "HST",
              account_type: "liability",
              debit: cad("0.00"),
              credit: cad("111.80"),
            },
            {
              account_name: "Revenue",
              account_number: "4000",
              account_sub_name: null,
              account_type: "income",
              debit: cad(revenueDebit),
              credit: cad(revenueCredit),
            },
            {
              account_name: "Operating Expenses",
              account_number: "6000",
              account_sub_name: "Software",
              account_type: "expense",
              debit: cad("100.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Operating Expenses",
              account_number: "6000",
              account_sub_name: "Other Expenses",
              account_type: "expense",
              debit: cad("120.00"),
              credit: cad("0.00"),
            },
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_type: null,
              debit: cad("1141.80"),
              credit: cad("1141.80"),
            },
          ];
        });
      };

      // Seed matching nested Profit & Loss for CAD (Other Expenses = $120: Bank Fees $70 + Online Services $50; Software = $100).
      changeReport(sqlite, "report:profitloss_entity", (r) => {
        r.income = [
          { description: "Sales", total: cad("1000.00"), children: [] },
          { description: "Cost of Goods Sold", total: cad("0.00"), children: [] },
        ];
        r.expenses = [
          {
            description: "Other Expenses",
            total: cad("120.00"),
            entry_type: "debit",
            children: [
              {
                description: "Bank Fees",
                total: cad("70.00"),
                children: [{ description: "Expenses", total: cad("70.00"), children: [] }],
              },
              {
                description: "Online Services",
                total: cad("50.00"),
                children: [{ description: "Expenses", total: cad("50.00"), children: [] }],
              },
            ],
          },
          {
            description: "Software",
            total: cad("100.00"),
            entry_type: "debit",
            children: [{ description: "Expenses", total: cad("100.00"), children: [] }],
          },
        ];
        r.total_income = { description: "Gross Profit", total: cad("1000.00") };
        r.total_expenses = { description: "Total Expenses", total: cad("220.00") };
        r.net_profit = { description: "Net Profit (CAD)", total: cad("780.00") };
      });

      // 1) Baseline with taxed expense + bill -> zero real diffs across P&L, trial balance, and invoice details!
      setCadTb();
      const baseRes = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["profit-loss", "trial-balance", "invoice-details"],
      });
      expect(baseRes.differences.filter(countsAsDifference)).toEqual([]);
      const baseTbNames = baseRes.differences.filter((d) => d.reportType === "trial-balance");
      expect(baseTbNames).toHaveLength(2);
      expect(baseTbNames.find((d) => d.line.includes("Operating Expenses"))!.reason).toContain(
        "categories are compared under profit and loss",
      );

      // 2) Cancelling mistake: delete imported expense 4011 ($50 Online Services) + add local expense 9999 ($50 Travel).
      //    Caught in profit and loss!
      sqlite.prepare("UPDATE expenses SET visibility_state = 1 WHERE source_id = '4011'").run();
      sqlite
        .prepare(
          `INSERT INTO expenses (source_id, category_source_id, vendor, date, currency_code, amount, visibility_state, raw_json)
           VALUES ('9999', '103', 'Local Co', '2025-05-02', 'CAD', '50.00', 0, '{}')`,
        )
        .run();
      const swappedRes = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["profit-loss", "trial-balance"],
      });
      expect(
        swappedRes.differences
          .filter(countsAsDifference)
          .filter((d) => d.reportType === "profit-loss")
          .map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Expense / Other Expenses", "-50.00"],
        ["Expense / Other Expenses / Online Services", "-50.00"],
        ["Expense / Travel", "+50.00"],
      ]);
      // Clean up local expense & restore 4011 -> back to 0 real diffs!
      sqlite.prepare("DELETE FROM expenses WHERE source_id = '9999'").run();
      sqlite.prepare("UPDATE expenses SET visibility_state = 0 WHERE source_id = '4011'").run();
      expect(
        compareFreshBooksReports(db, sqlite, {
          reportTypes: ["profit-loss", "trial-balance"],
        }).differences.filter(countsAsDifference),
      ).toEqual([]);

      // 3) Cancelling mistake: rename category 102 in BosBooks ("Online Services" -> "Secret Fees").
      //    Caught in profit and loss!
      sqlite
        .prepare("UPDATE expense_categories SET category = 'Secret Fees' WHERE source_id = '102'")
        .run();
      const renamedCatRes = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["profit-loss", "trial-balance"],
      });
      expect(
        renamedCatRes.differences
          .filter(countsAsDifference)
          .filter((d) => d.reportType === "profit-loss")
          .map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Expense / Other Expenses / Online Services", "-50.00"],
        ["Expense / Other Expenses / Secret Fees", "+50.00"],
      ]);
      sqlite
        .prepare(
          "UPDATE expense_categories SET category = 'Online Services' WHERE source_id = '102'",
        )
        .run();

      // 4) Cancelling mistake: local manual JE moving $50 from Online Services to Travel!
      //    Caught in trial balance even when P&L is not compared!
      sqlite
        .prepare(
          `INSERT INTO journal_entry_details (source_id, entry_id, account_name, account_number, account_type, sub_account_name, user_entered_date, debit_amount, credit_amount, currency_code, detail_type, raw_json)
           VALUES ('loc-je-1', 'loc-mje-1', 'Operating Expenses', '6000', 'expense', 'Travel', '2025-05-10', '50.00', '0.00', 'CAD', 'manual', '{}'),
                  ('loc-je-2', 'loc-mje-1', 'Operating Expenses', '6000', 'expense', 'Online Services', '2025-05-10', '0.00', '50.00', 'CAD', 'manual', '{}')`,
        )
        .run();
      const localJeRes = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(
        localJeRes.differences
          .filter(countsAsDifference)
          .some((d) => d.line.includes("Operating Expenses — Travel")),
      ).toBe(true);
      sqlite.prepare("DELETE FROM journal_entry_details WHERE entry_id = 'loc-mje-1'").run();

      // 5) Cancelling mistake on bill: recategorize bill 7001 line from Bank Fees (101) to Online Services (102)!
      //    Parent "Other Expenses" stays $120.00, and second-level profit and loss shows exact 2 lines!
      const origBillRaw = (
        sqlite.prepare("SELECT raw_json FROM bills WHERE source_id = '7001'").get() as {
          raw_json: string;
        }
      ).raw_json;
      const badBillRaw = JSON.parse(origBillRaw) as Record<string, unknown>;
      (badBillRaw.lines as Array<Record<string, unknown>>)[0]!.categoryid = 102;
      (badBillRaw.lines as Array<Record<string, unknown>>)[0]!.category = {
        id: 102,
        category: "Online Services",
      };
      sqlite
        .prepare("UPDATE bills SET raw_json = ? WHERE source_id = '7001'")
        .run(JSON.stringify(badBillRaw));
      const badBillRes = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["profit-loss", "trial-balance"],
      });
      expect(
        badBillRes.differences
          .filter(countsAsDifference)
          .filter((d) => d.reportType === "profit-loss")
          .map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Expense / Other Expenses / Bank Fees", "-30.00"],
        ["Expense / Other Expenses / Online Services", "+30.00"],
      ]);
      sqlite.prepare("UPDATE bills SET raw_json = ? WHERE source_id = '7001'").run(origBillRaw);

      // 6) Cancelling mistake in income: lower invoice 2001 by $100 and add $100 local other income.
      //    Total income stays $1000, and profit and loss catches Sales -100.00 (and invoice details catches it too)!
      sqlite
        .prepare(
          `INSERT INTO other_incomes (source_id, source_name, currency_code, amount, date, visibility_state, raw_json)
           VALUES ('loc-oi-1', 'Local Shop', 'CAD', '100.00', '2025-05-12', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          "UPDATE invoices SET amount = '1030.00', paid_amount = '1030.00' WHERE source_id = '2001'",
        )
        .run();
      sqlite
        .prepare(
          "UPDATE invoice_lines SET unit_cost_amount = '900.00', amount = '900.00' WHERE invoice_source_id = '2001'",
        )
        .run();
      const badIncomeRes = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["profit-loss", "trial-balance", "invoice-details"],
      });
      expect(
        badIncomeRes.differences
          .filter(countsAsDifference)
          .some(
            (d) =>
              d.reportType === "profit-loss" &&
              d.line === "Income / Sales" &&
              d.delta === "-100.00",
          ),
      ).toBe(true);
      expect(
        badIncomeRes.differences
          .filter(countsAsDifference)
          .some(
            (d) =>
              d.reportType === "invoice-details" &&
              d.line === "Total Invoiced" &&
              d.delta === "-100.00",
          ),
      ).toBe(true);
      sqlite.prepare("DELETE FROM other_incomes WHERE source_id = 'loc-oi-1'").run();
      sqlite
        .prepare(
          "UPDATE invoices SET amount = '1130.00', paid_amount = '1130.00' WHERE source_id = '2001'",
        )
        .run();
      sqlite
        .prepare(
          "UPDATE invoice_lines SET unit_cost_amount = '1000.00', amount = '1000.00' WHERE invoice_source_id = '2001'",
        )
        .run();

      // 7) Debit vs credit sign flip on Revenue ($1000 Dr vs Sales $1000 Cr) MUST NOT pass as names!
      setCadTb("1000.00", "0.00");
      const signFlipRes = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(
        signFlipRes.differences.filter(countsAsDifference).map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Revenue / Debit", "-1000.00"],
        ["Sales (4000) / Credit", "+1000.00"],
      ]);

      // 8) JPY (0 decimals) & KWD (3 decimals): exact name matches + 1-fils off + empty zero-Total reports!
      setCadTb();
      importRecordBatch(ctx, opt, "clients", [
        { id: 20, userid: 20, organization: "Kuwait Co", currency_code: "KWD", vis_state: 0 },
        { id: 21, userid: 21, organization: "Tokyo Co", currency_code: "JPY", vis_state: 0 },
      ]);
      importRecordBatch(ctx, opt, "invoices", [
        {
          id: 5001,
          invoiceid: 5001,
          invoice_number: "KWD-25",
          customerid: 20,
          create_date: "2025-09-01",
          currency_code: "KWD",
          amount: kwd("25.000"),
          paid: kwd("25.000"),
          outstanding: kwd("0.000"),
          v3_status: "paid",
          vis_state: 0,
          lines: [
            { lineid: 1, name: "Work", qty: "1", unit_cost: kwd("25.000"), amount: kwd("25.000") },
          ],
        },
        {
          id: 5002,
          invoiceid: 5002,
          invoice_number: "JPY-25",
          customerid: 21,
          create_date: "2025-09-01",
          currency_code: "JPY",
          amount: jpy("2500"),
          paid: jpy("2500"),
          outstanding: jpy("0"),
          v3_status: "paid",
          vis_state: 0,
          lines: [
            { lineid: 1, name: "Work", qty: "1", unit_cost: jpy("2500"), amount: jpy("2500") },
          ],
        },
      ]);
      importRecordBatch(ctx, opt, "payments", [
        {
          id: 6001,
          logid: 6001,
          invoiceid: 5001,
          clientid: 20,
          amount: kwd("25.000"),
          date: "2025-09-02",
          type: "Wire",
          vis_state: 0,
        },
        {
          id: 6002,
          logid: 6002,
          invoiceid: 5002,
          clientid: 21,
          amount: jpy("2500"),
          date: "2025-09-02",
          type: "Wire",
          vis_state: 0,
        },
      ]);
      importRecordBatch(ctx, opt, "expenses", [
        {
          id: 4020,
          expenseid: 4020,
          categoryid: 101,
          vendor: "KWD Bank",
          date: "2025-09-03",
          amount: kwd("5.120"),
          vis_state: 0,
        },
        {
          id: 4021,
          expenseid: 4021,
          categoryid: 102,
          vendor: "KWD Cloud",
          date: "2025-09-04",
          amount: kwd("7.225"),
          vis_state: 0,
        },
      ]);
      // KWD: Cash = 25.000 - 12.345 = 12.655 Dr; Revenue = 25.000 Cr; Operating Expenses — Other Expenses = 12.345 Dr.
      insertRun.run(
        "report:trial_balance:2025-01-01:2025-12-31:KWD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "KWD",
          data: [
            {
              account_name: "Cash",
              account_number: "1000",
              account_sub_name: null,
              account_type: "asset",
              debit: kwd("12.655"),
              credit: kwd("0.000"),
            },
            {
              account_name: "Revenue",
              account_number: "4000",
              account_sub_name: null,
              account_type: "income",
              debit: kwd("0.000"),
              credit: kwd("25.000"),
            },
            {
              account_name: "Operating Expenses",
              account_number: "6000",
              account_sub_name: "Other Expenses",
              account_type: "expense",
              debit: kwd("12.345"),
              credit: kwd("0.000"),
            },
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_type: null,
              debit: kwd("25.000"),
              credit: kwd("25.000"),
            },
          ],
        }),
      );
      // JPY: Revenue = 2500 Cr vs Sales = 2500 Cr.
      insertRun.run(
        "report:trial_balance:2025-01-01:2025-12-31:JPY:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "JPY",
          data: [
            {
              account_name: "Cash",
              account_number: "1000",
              account_sub_name: null,
              account_type: "asset",
              debit: jpy("2500"),
              credit: jpy("0"),
            },
            {
              account_name: "Revenue",
              account_number: "4000",
              account_sub_name: null,
              account_type: "income",
              debit: jpy("0"),
              credit: jpy("2500"),
            },
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_type: null,
              debit: jpy("2500"),
              credit: jpy("2500"),
            },
          ],
        }),
      );
      // Empty 1-day KWD & JPY trial balances (zero Total only) -> compared with 0 diffs!
      insertRun.run(
        "report:trial_balance:2025-10-01:2025-10-01:KWD:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-10-01",
          end_date: "2025-10-01",
          currency_code: "KWD",
          data: [
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_type: null,
              debit: kwd("0.000"),
              credit: kwd("0.000"),
            },
          ],
        }),
      );
      insertRun.run(
        "report:trial_balance:2025-10-01:2025-10-01:JPY:default",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-10-01",
          end_date: "2025-10-01",
          currency_code: "JPY",
          data: [
            {
              account_name: "Total",
              account_number: null,
              account_sub_name: null,
              account_type: null,
              debit: jpy("0"),
              credit: jpy("0"),
            },
          ],
        }),
      );

      // Repeated runs produce identical results and leave SQLite byte-for-byte identical.
      const beforeBytes = readFileSync(dbPath);
      const run1 = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      const run2 = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(run1).toEqual(run2);
      expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);
      expect(run1.notCompared).toEqual([]);
      expect(run1.reports).toHaveLength(5);
      expect(run1.differences.filter(countsAsDifference)).toEqual([]);
      // 2 CAD + 2 KWD + 1 JPY intentional name differences, 0 on the two empty days.
      expect(run1.differences).toHaveLength(5);
      expect(run1.differences.find((d) => d.currency === "JPY")!.delta).toBe("0");
      expect(run1.differences.find((d) => d.currency === "KWD")!.delta).toBe("0.000");

      // 1 fils off on KWD Other Expenses (12.346 vs 12.345) -> real diffs + CLI exits 1!
      sqlite
        .prepare(
          `UPDATE report_runs
           SET raw_json = replace(raw_json, '"12.345"', '"12.346"')
           WHERE source_id = 'report:trial_balance:2025-01-01:2025-12-31:KWD:default'`,
        )
        .run();
      const kwdOff = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(
        kwdOff.differences
          .filter(countsAsDifference)
          .filter((d) => d.currency === "KWD")
          .map((d) => [d.line, d.delta]),
      ).toEqual([
        ["Operating Expenses / Debit", "-0.001"],
        ["Operating Expenses — Bank Fees / Debit", "+5.120"],
        ["Operating Expenses — Online Services / Debit", "+7.225"],
        ["Operating Expenses — Other Expenses / Debit", "-12.346"],
      ]);
      // Mixed output: both real differences AND intentional name differences show cleanly!
      const mixedShared = formatShareableComparison(kwdOff);
      expect(mixedShared).toContain("Found 4 difference(s)");
      expect(mixedShared).toContain("Intentional name differences");
      expect(mixedShared).toContain("4 difference(s), 1 intentional name difference(s)");
    } finally {
      sqlite.close();
    }

    // CLI exits 1 when real differences exist alongside intentional name differences.
    let printed = "";
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      printed += String(line);
    });
    process.argv = [
      "node",
      "compare-freshbooks-reports.ts",
      "--report=trial-balance",
      "--share",
      "--json",
    ];
    vi.resetModules();
    await import("./compare-freshbooks-reports");
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(printed) as {
      reports: Array<{ currency: string; period: { start: string }; differenceCount: number }>;
    };
    const kwdReport = parsed.reports.find(
      (r) => r.currency === "KWD" && r.period.start === "2025-01-01",
    );
    expect(kwdReport!.differenceCount).toBe(4);
    const cadReport = parsed.reports.find(
      (r) => r.currency === "CAD" && r.period.start === "2025-01-01",
    );
    expect(cadReport!.differenceCount).toBe(0);
  });

  it("compares second-level categories in profit and loss on both bases, redacts names, ignores third level, and keeps first-level categories working", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    const ctx: ImportContext = {
      sqlite,
      db,
      importedAt: "2026-01-15T00:00:00.000Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "CAD",
        timezone: "UTC",
      },
    };
    const opt = { exportId: "exp-1", mode: "merge" as const };
    try {
      importRecordBatch(ctx, opt, "expenseCategories", [
        { id: 100, categoryid: 100, category: "Other Expenses", is_cogs: false, vis_state: 0 },
        {
          id: 101,
          categoryid: 101,
          category: "Hosting",
          parentid: 100,
          is_cogs: false,
          vis_state: 0,
        },
        {
          id: 102,
          categoryid: 102,
          category: "Travel",
          parentid: 100,
          is_cogs: false,
          vis_state: 0,
        },
        {
          id: 200,
          categoryid: 200,
          category: "Cost of Goods Sold",
          is_cogs: true,
          vis_state: 0,
        },
        {
          id: 201,
          categoryid: 201,
          category: "Subcontractors",
          parentid: 200,
          is_cogs: true,
          vis_state: 0,
        },
        {
          id: 202,
          categoryid: 202,
          category: "Materials",
          parentid: 200,
          is_cogs: true,
          vis_state: 0,
        },
      ]);
      importRecordBatch(ctx, opt, "expenses", [
        {
          id: 4101,
          expenseid: 4101,
          categoryid: 101,
          vendor: "Host Co",
          date: "2025-05-01",
          amount: cad("60.00"),
          vis_state: 0,
        },
        {
          id: 4102,
          expenseid: 4102,
          categoryid: 102,
          vendor: "Air Co",
          date: "2025-05-02",
          amount: cad("40.00"),
          vis_state: 0,
        },
        {
          id: 4103,
          expenseid: 4103,
          categoryid: 201,
          vendor: "Contractor Co",
          date: "2025-05-03",
          amount: cad("200.00"),
          is_cogs: true,
          vis_state: 0,
        },
      ]);

      const plReport = (basis: "accrual" | "cash") => ({
        id: `report:profitloss_entity:2025-01-01:2025-12-31:CAD:${basis}`,
        start_date: "2025-01-01",
        end_date: "2025-12-31",
        currency_code: "CAD",
        cash_based: basis === "cash",
        income: [
          {
            description: "Sales",
            total: cad("1000.00"),
            children: [
              {
                description: basis === "cash" ? "Payment" : "Invoice",
                total: cad("1000.00"),
                children: [],
              },
            ],
          },
          {
            description: "Cost of Goods Sold",
            total: cad("200.00"),
            children: [{ description: "Subcontractors", total: cad("200.00"), children: [] }],
          },
        ],
        expenses: [
          {
            description: "Other Expenses",
            total: cad("100.00"),
            entry_type: "debit",
            children: [
              {
                description: "Hosting",
                total: cad("60.00"),
                children: [{ description: "Expenses", total: cad("60.00"), children: [] }],
              },
              {
                description: "Travel",
                total: cad("40.00"),
                children: [{ description: "Expenses", total: cad("40.00"), children: [] }],
              },
            ],
          },
          {
            description: "Software",
            total: cad("100.00"),
            entry_type: "debit",
            children: [{ description: "Expenses", total: cad("100.00"), children: [] }],
          },
        ],
        total_income: { description: "Gross Profit", total: cad("800.00") },
        total_expenses: { description: "Total Expenses", total: cad("200.00") },
        net_profit: { description: "Net Profit (CAD)", total: cad("600.00") },
      });

      sqlite
        .prepare("DELETE FROM report_runs WHERE report_type = 'report:profitloss_entity'")
        .run();
      importRecordBatch(ctx, opt, "report:profitloss_entity", [
        plReport("accrual"),
        plReport("cash"),
      ]);

      // Matching books on both bases: zero differences, third-level "Expenses" ignored.
      const clean = compareFreshBooksReports(db, sqlite, { reportTypes: ["profit-loss"] });
      expect(clean.reports).toHaveLength(2);
      expect(clean.differences).toEqual([]);

      // Move Travel ($40) to Hosting in BosBooks -> exactly two lines in P&L on both bases!
      sqlite
        .prepare("UPDATE expenses SET category_source_id = '101' WHERE source_id = '4102'")
        .run();
      const moved = compareFreshBooksReports(db, sqlite, { reportTypes: ["profit-loss"] });
      for (const basis of ["accrual", "cash"] as const) {
        const basisDiffs = moved.differences.filter((d) => d.basis === basis);
        expect(basisDiffs.map((d) => [d.line, d.delta])).toEqual([
          ["Expense / Other Expenses / Hosting", "+40.00"],
          ["Expense / Other Expenses / Travel", "-40.00"],
        ]);
      }
      // Redacted output hides all category names and single-sided amounts.
      const shared = formatShareableComparison(moved);
      expect(shared).not.toContain("Other Expenses");
      expect(shared).not.toContain("Hosting");
      expect(shared).not.toContain("Travel");
      expect(shared).toContain("diff: only in FreshBooks");

      // Restore expense 4102, move COGS expense 4103 from Subcontractors to Materials -> two lines under COGS.
      sqlite
        .prepare("UPDATE expenses SET category_source_id = '102' WHERE source_id = '4102'")
        .run();
      sqlite
        .prepare("UPDATE expenses SET category_source_id = '202' WHERE source_id = '4103'")
        .run();
      const movedCogs = compareFreshBooksReports(db, sqlite, { reportTypes: ["profit-loss"] });
      for (const basis of ["accrual", "cash"] as const) {
        const basisDiffs = movedCogs.differences.filter((d) => d.basis === basis);
        expect(basisDiffs.map((d) => [d.line, d.delta])).toEqual([
          ["Income / Cost of Goods Sold / Materials", "+200.00"],
          ["Income / Cost of Goods Sold / Subcontractors", "-200.00"],
        ]);
      }
      const sharedCogs = formatShareableComparison(movedCogs);
      expect(sharedCogs).not.toContain("Subcontractors");
      expect(sharedCogs).not.toContain("Materials");
      expect(sharedCogs).not.toContain("200.00");
    } finally {
      sqlite.close();
    }
  });

  it("compares the categories of the cost of goods sold when there are several main ones", () => {
    const books = seedMatchingBooks(process.env.DATABASE_URL!);
    const { sqlite, db } = books;
    try {
      addExpenses(
        books,
        [
          { id: 200, category: "Cost of Goods Sold", is_cogs: true },
          { id: 201, category: "Subcontractors", parentid: 200, is_cogs: true },
          { id: 210, category: "Direct Labour", is_cogs: true },
        ],
        [
          { id: 4101, categoryid: 201, amount: "60.00" },
          { id: 4102, categoryid: 210, amount: "40.00" },
        ],
      );
      changeReport(sqlite, "report:profitloss_entity", (r) => {
        r.income = [
          plLine("Sales", "1000.00"),
          plLine("Cost of Goods Sold", "100.00", [
            plLine("Subcontractors", "60.00"),
            plLine("Direct Labour", "40.00"),
          ]),
        ];
        r.total_income = plLine("Gross Profit", "900.00");
        r.net_profit = plLine("Net Profit (CAD)", "800.00");
      });
      const lines = () =>
        compareFreshBooksReports(db, sqlite, { reportTypes: ["profit-loss"] }).differences.map(
          (d) => [d.line, d.delta],
        );
      expect(lines()).toEqual([]);

      sqlite
        .prepare("UPDATE expenses SET category_source_id = '210' WHERE source_id = '4101'")
        .run();
      expect(lines()).toEqual([
        ["Income / Cost of Goods Sold / Direct Labour", "+60.00"],
        ["Income / Cost of Goods Sold / Subcontractors", "-60.00"],
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("shows an expense moved from a category to the one above it, also when nothing else is below", () => {
    const books = seedMatchingBooks(process.env.DATABASE_URL!);
    const { sqlite, db } = books;
    try {
      addExpenses(
        books,
        [
          { id: 100, category: "Other Expenses", is_cogs: false },
          { id: 101, category: "Hosting", parentid: 100, is_cogs: false },
          { id: 200, category: "Cost of Goods Sold", is_cogs: true },
          { id: 201, category: "Subcontractors", parentid: 200, is_cogs: true },
        ],
        [
          { id: 4101, categoryid: 101, amount: "60.00" },
          { id: 4102, categoryid: 100, amount: "15.00" },
          { id: 4103, categoryid: 201, amount: "200.00" },
        ],
      );
      changeReport(sqlite, "report:profitloss_entity", (r) => {
        r.income = [
          plLine("Sales", "1000.00"),
          plLine("Cost of Goods Sold", "200.00", [plLine("Subcontractors", "200.00")]),
        ];
        r.expenses = [
          // FreshBooks lists what is filed on "Other Expenses" itself by kind of record.
          plLine("Other Expenses", "75.00", [
            plLine("Hosting", "60.00", [plLine("Expenses", "60.00")]),
            plLine("Expenses", "15.00"),
          ]),
          plLine("Software", "100.00", [plLine("Expenses", "100.00")]),
        ];
        r.total_income = plLine("Gross Profit", "800.00");
        r.total_expenses = plLine("Total Expenses", "175.00");
        r.net_profit = plLine("Net Profit (CAD)", "625.00");
      });
      const lines = () =>
        compareFreshBooksReports(db, sqlite, { reportTypes: ["profit-loss"] }).differences.map(
          (d) => [d.line, d.delta],
        );
      expect(lines()).toEqual([]);

      const move = sqlite.prepare("UPDATE expenses SET category_source_id = ? WHERE source_id = ?");
      move.run("100", "4101");
      expect(lines()).toEqual([
        ["Expense / Other Expenses / (no subcategory)", "+60.00"],
        ["Expense / Other Expenses / Hosting", "-60.00"],
      ]);
      move.run("101", "4101");
      move.run("200", "4103");
      expect(lines()).toEqual([
        ["Income / Cost of Goods Sold / (no subcategory)", "+200.00"],
        ["Income / Cost of Goods Sold / Subcontractors", "-200.00"],
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("doesn't call a tax balance on another tax's name a difference in names", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    try {
      changeReport(sqlite, "report:trial_balance", (r) => {
        const rows = r.data as Array<Record<string, unknown>>;
        const hst = rows[1]!;
        rows.splice(
          1,
          1,
          { ...hst, credit: { amount: "100.00", code: "CAD" } },
          { ...hst, account_sub_name: "PST", credit: { amount: "17.00", code: "CAD" } },
        );
      });
      const res = compareFreshBooksReports(db, sqlite, { reportTypes: ["trial-balance"] });
      expect(res.differences.map((d) => [d.line, d.delta, d.category])).toEqual([
        ["Sales Taxes Payable — HST / Credit", "+17.00", "not_explained_yet"],
        ["Sales Taxes Payable — PST / Credit", "-17.00", "not_explained_yet"],
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("puts older trial balance and invoice details shapes under notCompared rather than passing them as equal", () => {
    const { sqlite, db } = seedMatchingBooks(process.env.DATABASE_URL!);
    const cad = (amount: string) => ({ amount, code: "CAD" });
    try {
      sqlite.prepare("DELETE FROM report_runs").run();
      const insertRun = sqlite.prepare(
        `INSERT INTO report_runs (source_id, report_type, started_at, filters_json, raw_json)
         VALUES (?, ?, '2026-01-15', '{}', ?)`,
      );
      insertRun.run(
        "report:trial_balance:legacy-accounts",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "CAD",
          accounts: [{ account_name: "Cash", account_type: "asset", debit: cad("1017.00") }],
          total_debit: cad("1117.00"),
          total_credit: cad("1117.00"),
        }),
      );
      insertRun.run(
        "report:trial_balance:legacy-rows",
        "report:trial_balance",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "CAD",
          rows: [{ account_name: "Cash", account_type: "asset", debit: cad("1017.00") }],
        }),
      );
      insertRun.run(
        "report:invoice_details:legacy-flat",
        "report:invoice_details",
        JSON.stringify({
          start_date: "2025-01-01",
          end_date: "2025-12-31",
          currency_code: "CAD",
          total_invoiced: cad("1130.00"),
          total_paid: cad("1130.00"),
          total_outstanding: cad("0.00"),
          clients: [
            {
              userid: 10,
              organization: "Acme Corp",
              total_invoiced: cad("1130.00"),
              total_paid: cad("1130.00"),
              total_outstanding: cad("0.00"),
            },
          ],
        }),
      );

      const res = compareFreshBooksReports(db, sqlite, {
        reportTypes: ["trial-balance", "invoice-details"],
      });
      expect(res.reports).toEqual([]);
      expect(res.notCompared).toMatchObject([
        { reportType: "trial-balance", reason: "none of its lines could be read" },
        { reportType: "trial-balance", reason: "none of its lines could be read" },
        { reportType: "invoice-details", reason: "none of its lines could be read" },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
