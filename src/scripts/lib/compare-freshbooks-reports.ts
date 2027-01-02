import type Database from "better-sqlite3";
import type { DatabaseClient } from "../../db/client";
import { money, refOrNull, stringOrNull } from "../../importers/context";
import { loadReportBusinessInfo } from "../../server/repositories/business-info";
import { loadTaxRules, normalizeAccountType } from "../../server/repositories/account-mapping";
import type { AccountType } from "../../server/repositories/account-mapping";
import { isBalanceSheetType } from "../../server/repositories/ledger";
import { loadExpenseTaxSplit } from "../../server/repositories/tax-lines";
import { billTaxes, isPostedBill } from "../../server/repositories/bill-tax";
import { runReport } from "../../server/repositories/reports";
import type { Params, Report } from "../../server/repositories/reports";
import { bills, expenseCategories, expenses, taxes } from "../../db/schema";
import { fiscalYearOf, fiscalYearRange } from "../../shared/fiscal-year";
import { formatMinor, moneyDecimals, parseMinor, parseScaled } from "../../shared/money";
import { isReceivableInvoice } from "../../shared/receivables";
import { addDays } from "../../shared/report-presets";

export type ComparedReportType =
  | "tax-summary"
  | "profit-loss"
  | "trial-balance"
  | "payments-collected"
  | "invoice-details";

export type DifferenceCategory =
  | "bosbooks_bug"
  | "import_bug"
  | "intentional_difference"
  | "not_explained_yet";

export type ReportDifference = {
  reportType: ComparedReportType;
  runSourceId: string;
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  line: string;
  /** Redacted line identifier safe for public/external sharing (no names or invoice numbers). */
  shareableLine: string;
  freshBooksAmount: string;
  bosBooksAmount: string;
  /** BosBooks minus FreshBooks, formatted with explicit sign (+/-). */
  delta: string;
  deltaMinor: number;
  category: DifferenceCategory;
  reason: string;
};

export type ComparedReportRun = {
  reportType: ComparedReportType;
  freshBooksEndpointId: string;
  runSourceId: string;
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  linesCompared: number;
  /** Lines FreshBooks sent in a form this command can't read: left out, never taken as zero. */
  linesUnread: number;
  /** Set when FreshBooks answered for something other than what it was asked. */
  note: string | null;
  differences: ReportDifference[];
};

/** A report nothing can be said about, and why. */
export type NotComparedReport = {
  reportType: ComparedReportType;
  period?: { start: string; end: string };
  currency?: string;
  basis?: "accrual" | "cash";
  reason: string;
};

export type ComparisonResult = {
  reports: ComparedReportRun[];
  notCompared: NotComparedReport[];
  differences: ReportDifference[];
};

export type CompareOptions = {
  reportTypes?: ComparedReportType[];
  /** Override for testing BosBooks report divergences. */
  runReportFn?: (db: DatabaseClient, type: string, params: Params) => Report;
};

const REPORT_ORDER: Array<{ fbType: string; bbType: ComparedReportType }> = [
  { fbType: "report:taxsummary", bbType: "tax-summary" },
  { fbType: "report:profitloss_entity", bbType: "profit-loss" },
  { fbType: "report:trial_balance", bbType: "trial-balance" },
  { fbType: "report:payments_collected", bbType: "payments-collected" },
  { fbType: "report:invoice_details", bbType: "invoice-details" },
];

type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJson(raw: string): JsonRecord {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function unwrapReport(raw: JsonRecord): JsonRecord {
  if (isRecord(raw.response)) {
    const resp = raw.response;
    if (isRecord(resp.result)) {
      for (const k of [
        "taxsummary",
        "profitloss",
        "payments_collected",
        "trial_balance",
        "invoice_details",
        "report",
      ]) {
        if (isRecord(resp.result[k])) return resp.result[k] as JsonRecord;
      }
      return resp.result;
    }
    return resp;
  }
  return raw;
}

/** An amount in minor units; NaN when it is missing or unreadable, so it is never taken for zero. */
function moneyToMinor(value: unknown, decimals: number): number {
  if (isRecord(value) && "total" in value) return moneyToMinor(value.total, decimals);
  const minor = parseScaled(isRecord(value) ? money(value).amount : stringOrNull(value), decimals);
  return minor === null ? Number.NaN : Number(minor);
}

type Scope = {
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  note: string | null;
};

function periodText(period: { start: string; end: string }): string {
  return period.start ? `${period.start}..${period.end}` : `as of ${period.end}`;
}

/**
 * The dates, currency and basis a saved report covers: as its answer says, else as it was asked for.
 * Anything neither says is the reason it can't be compared, never a guess.
 */
function reportScope(
  type: ComparedReportType,
  resp: JsonRecord,
  asked: JsonRecord,
): Scope | { reason: string } {
  const day = (v: unknown) => /^\d{4}-\d{2}-\d{2}/.exec(stringOrNull(v) ?? "")?.[0] ?? null;
  const code = (v: unknown) => stringOrNull(v)?.trim().toUpperCase() || null;
  const askedStart = day(asked.start_date);
  const askedEnd = day(asked.end_date);
  const askedCurrency = code(asked.currency_code);
  const askedBasis =
    asked.cash_based === "true" ? "cash" : asked.cash_based === "false" ? "accrual" : null;

  const start = day(resp.start_date) ?? askedStart;
  const end = day(resp.end_date) ?? askedEnd;
  if (!start || !end || start > end)
    return { reason: "FreshBooks didn't say which dates it covers" };

  const codes = (Array.isArray(resp.currency_codes) ? resp.currency_codes : [])
    .map(code)
    .filter((c) => c !== null);
  const currency =
    code(resp.currency_code) ??
    (codes.length === 0 || (askedCurrency && codes.includes(askedCurrency))
      ? askedCurrency
      : codes.length === 1
        ? codes[0]!
        : null);
  if (!currency) return { reason: "FreshBooks didn't say which currency it is in" };

  // Payments Collected is cash-only; Invoice Details and Trial Balance are accrual-only
  // (FreshBooks' trial_balance ignores cash_based and never reports it).
  const basis =
    type === "payments-collected"
      ? "cash"
      : type === "invoice-details" || type === "trial-balance"
        ? "accrual"
        : typeof resp.cash_based === "boolean"
          ? resp.cash_based
            ? "cash"
            : "accrual"
          : askedBasis;
  if (!basis) return { reason: "FreshBooks didn't say whether it is cash or accrual" };

  const period = { start: start ?? "", end };
  const differs =
    (askedStart && askedStart !== start) ||
    (askedEnd && askedEnd !== end) ||
    (askedCurrency && askedCurrency !== currency) ||
    (askedBasis && askedBasis !== basis);
  const askedPeriod = askedEnd ? periodText({ start: askedStart ?? "", end: askedEnd }) : null;
  return {
    period,
    currency,
    basis,
    note: differs
      ? `FreshBooks was asked for ${[askedPeriod, askedCurrency, askedBasis].filter(Boolean).join(", ")} and answered with ${periodText(period)}, ${currency}, ${basis}`
      : null,
  };
}

function signedDelta(diffMinor: number, decimals: number): string {
  const abs = formatMinor(Math.abs(diffMinor), decimals);
  return diffMinor > 0 ? `+${abs}` : diffMinor < 0 ? `-${abs}` : abs;
}

/** A name as people wrote it: "Acme (USD)" and "Acme (CAD)" are two clients. */
function nameKey(value: string): string {
  return value.trim().toLowerCase();
}

/** A label of BosBooks' own, without the account number or currency it adds. */
function normLabel(value: string): string {
  return value
    .replace(/\s*\(#[^)]*\)\s*$/, "")
    .replace(/\s*\(\d+(?:-\d+)*\)\s*$/, "")
    .replace(/\s*\([A-Z]{3}\)\s*$/, "")
    .trim()
    .toLowerCase();
}

function inRange(date: string | null | undefined, start: string, end: string): boolean {
  if (!date) return false;
  const d = date.slice(0, 10);
  return d >= start && d <= end;
}

class Redactor {
  private readonly maps = new Map<string, Map<string, string>>();

  alias(kind: string, value: string): string {
    const key = value.trim().toLowerCase();
    let map = this.maps.get(kind);
    if (!map) {
      map = new Map();
      this.maps.set(kind, map);
    }
    const existing = map.get(key);
    if (existing) return existing;
    const label = `${kind} #${map.size + 1}`;
    map.set(key, label);
    return label;
  }
}

type RecordTable = "invoices" | "payments" | "expenses";
type RecordCopy = { amount: string | null; code: string; date: string | null; counts: boolean };
/** FreshBooks' own copy of an imported record (null: made in BosBooks) beside BosBooks' (null: missing). */
type RecordPair = {
  label: string;
  freshBooks: RecordCopy | null;
  bosBooks: RecordCopy | null;
  editedHere: boolean;
  missingTaxAmount: boolean;
};

function loadRecordPairs(
  sqlite: Database.Database,
  baseCurrency: string,
): Record<RecordTable, RecordPair[]> {
  const codeOf = (c: string | null) => (c?.trim() ? c.trim().toUpperCase() : baseCurrency);
  const missingTax = new Set(
    (
      sqlite
        .prepare(
          "SELECT expense_source_id AS id FROM expense_taxes WHERE CAST(tax_percent AS REAL) > 0 AND CAST(COALESCE(tax_amount, '0') AS REAL) = 0",
        )
        .all() as Array<{ id: string }>
    ).map((r) => r.id),
  );
  const load = (table: RecordTable, columns: string): RecordPair[] => {
    const copies = new Map(
      (
        sqlite
          .prepare("SELECT source_id, raw_json FROM source_records WHERE endpoint_id = ?")
          .all(table) as Array<{ source_id: string; raw_json: string }>
      ).map((r) => [r.source_id, parseJson(r.raw_json)]),
    );
    const rows = new Map(
      (
        sqlite
          .prepare(
            `SELECT source_id, amount, currency_code, visibility_state, updated_at, ${columns} FROM ${table}`,
          )
          .all() as JsonRecord[]
      ).map((r) => [String(r.source_id), r]),
    );
    return [...new Set([...copies.keys(), ...rows.keys()])].map((id) => {
      const raw = copies.get(id);
      const row = rows.get(id);
      const amount = money(raw?.amount);
      // Payments made from a credit aren't cash, and drafts aren't invoiced yet.
      const counts = (r: JsonRecord) =>
        table === "invoices"
          ? isReceivableInvoice({
              status: stringOrNull(r.status),
              v3Status: stringOrNull(r.v3_status),
              displayStatus: stringOrNull(r.display_status),
              visibilityState: Number(r.vis_state ?? r.visibility_state ?? 0),
            })
          : Number(r.vis_state ?? r.visibility_state ?? 0) !== 1 && !r.from_credit;
      return {
        label: `${table.slice(0, -1)} ${id}`,
        freshBooks: raw
          ? {
              amount: amount.amount,
              code: codeOf(stringOrNull(raw.currency_code) ?? amount.code),
              date: stringOrNull(table === "invoices" ? raw.create_date : raw.date),
              counts: counts(raw),
            }
          : null,
        bosBooks: row
          ? {
              amount: stringOrNull(row.amount),
              code: codeOf(stringOrNull(row.currency_code)),
              date: stringOrNull(row.date),
              counts: counts(row),
            }
          : null,
        // The import stores FreshBooks' own time, and every edit in BosBooks replaces it.
        editedHere: Boolean(
          raw && row && stringOrNull(row.updated_at) !== stringOrNull(raw.updated),
        ),
        missingTaxAmount: table === "expenses" && missingTax.has(id),
      };
    });
  };
  return {
    invoices: load("invoices", "create_date AS date, status, v3_status, display_status"),
    payments: load("payments", "date, from_credit"),
    expenses: load("expenses", "date"),
  };
}

type RecordAudit = {
  /** BosBooks minus FreshBooks over the imported records; null when some were edited here since. */
  importedDelta: Record<RecordTable, number | null>;
  /** What BosBooks' records add up to; null when some aren't from FreshBooks. */
  recordTotal: Record<RecordTable, number | null>;
  /** Records in this period that no longer match FreshBooks' copy: where to look first. */
  leads: string[];
};

function auditPeriodRecords(
  sqlite: Database.Database,
  pairs: Record<RecordTable, RecordPair[]>,
  period: { start: string; end: string },
  currency: string,
  baseCurrency: string,
): RecordAudit {
  const decimals = moneyDecimals(currency);
  const inPeriod = (c: RecordCopy | null): c is RecordCopy =>
    c !== null && c.counts && c.code === currency && inRange(c.date, period.start, period.end);
  const minorOf = (c: RecordCopy | null) => (inPeriod(c) ? parseMinor(c.amount, decimals) : 0);
  const leads: string[] = [];
  const audit = (table: RecordTable) => {
    let delta: number | null = 0;
    let total: number | null = 0;
    for (const p of pairs[table]) {
      const bosBooks = minorOf(p.bosBooks);
      if (total !== null) total = p.freshBooks || !bosBooks ? total + bosBooks : null;
      if (!p.freshBooks) continue;
      const diff = bosBooks - minorOf(p.freshBooks);
      if (diff !== 0) {
        if (delta !== null) delta = p.editedHere ? null : delta + diff;
        leads.push(
          `${p.label}${!p.bosBooks ? " (not in BosBooks)" : p.editedHere ? " (edited in BosBooks since)" : ""}`,
        );
      } else if (p.missingTaxAmount && inPeriod(p.bosBooks)) {
        leads.push(`${p.label} (a tax rate but no tax amount)`);
      }
    }
    return { delta, total };
  };
  const invoices = audit("invoices");
  const payments = audit("payments");
  const expenses = audit("expenses");
  // Payments Collected also counts other income and credit, so payments alone can't vouch for it.
  const otherMoneyIn = sqlite
    .prepare(
      `SELECT date, currency_code FROM other_incomes WHERE COALESCE(visibility_state, 0) != 1
       UNION ALL SELECT date, currency_code FROM credit_notes WHERE COALESCE(visibility_state, 0) != 1`,
    )
    .all() as Array<{ date: string | null; currency_code: string | null }>;
  if (
    otherMoneyIn.some(
      (r) =>
        (r.currency_code?.trim() || baseCurrency).toUpperCase() === currency &&
        inRange(r.date, period.start, period.end),
    )
  )
    payments.total = null;
  return {
    importedDelta: {
      invoices: invoices.delta,
      payments: payments.delta,
      expenses: expenses.delta,
    },
    recordTotal: { invoices: invoices.total, payments: payments.total, expenses: expenses.total },
    leads,
  };
}

/** Non-recoverable tax paid on expenses and bills in a period/currency, total and per tax name. */
function nonRecoverablePurchaseTax(
  db: DatabaseClient,
  period: { start: string; end: string },
  currency: string,
  baseCurrency: string,
  expenseTaxRecoverable: boolean,
): {
  totalMinor: number;
  byTaxName: Map<string, number>;
  hasExplicitNonRecoverableSetting: boolean;
} {
  const rules = loadTaxRules(db, expenseTaxRecoverable);
  const configuredNonRec = db
    .select({ recoverable: taxes.recoverable })
    .from(taxes)
    .all()
    .some((t) => t.recoverable === false);
  const hasExplicitNonRecoverableSetting = !expenseTaxRecoverable || configuredNonRec;

  const byTaxName = new Map<string, number>();
  let totalMinor = 0;

  const expSplits = loadExpenseTaxSplit(db, rules);
  for (const e of db.select().from(expenses).all()) {
    if (e.visibilityState === 1 || e.isPersonal || !inRange(e.date, period.start, period.end))
      continue;
    if ((e.currencyCode || baseCurrency).toUpperCase() !== currency) continue;
    const split = expSplits.get(e.sourceId);
    if (!split || split.nonRecoverableMinor === 0) continue;
    for (const t of split.taxes) {
      if (!rules.recoverable(t.name, e.date)) {
        const key = t.name.trim().toLowerCase();
        byTaxName.set(key, (byTaxName.get(key) ?? 0) + t.amountMinor);
        totalMinor += t.amountMinor;
      }
    }
  }

  for (const b of db.select().from(bills).all()) {
    if (!isPostedBill(b) || !inRange(b.issueDate, period.start, period.end)) continue;
    if ((b.currencyCode || baseCurrency).toUpperCase() !== currency) continue;
    for (const t of billTaxes(b.rawJson, currency)) {
      if (!rules.recoverable(t.name, b.issueDate)) {
        const key = t.name.trim().toLowerCase();
        byTaxName.set(key, (byTaxName.get(key) ?? 0) + t.amountMinor);
        totalMinor += t.amountMinor;
      }
    }
  }

  return { totalMinor, byTaxName, hasExplicitNonRecoverableSetting };
}

function classifyDifference(params: {
  reportType: ComparedReportType;
  line: string;
  taxNameKey?: string;
  fbMinor: number;
  deltaMinor: number;
  audit: RecordAudit;
  nonRec: ReturnType<typeof nonRecoverablePurchaseTax>;
  /** The records this line is the plain sum of, when it is one. */
  records?: RecordTable;
}): { category: DifferenceCategory; reason: string } {
  const { reportType, line, taxNameKey, deltaMinor, audit, nonRec, records } = params;

  // 1. Intentional difference ONLY when an explicit BosBooks setting explains the exact delta to the minor unit.
  if (nonRec.hasExplicitNonRecoverableSetting && nonRec.totalMinor > 0) {
    if (reportType === "tax-summary") {
      const expected = taxNameKey ? (nonRec.byTaxName.get(taxNameKey) ?? 0) : nonRec.totalMinor;
      if (
        expected > 0 &&
        ((line.includes("Tax Paid") && deltaMinor === -expected) ||
          (line.includes("Net Tax") && deltaMinor === expected))
      ) {
        return {
          category: "intentional_difference",
          reason:
            "Tax is marked non-recoverable in BosBooks settings, so BosBooks keeps expense/bill tax in expense cost while FreshBooks deducts it.",
        };
      }
    }
    if (
      reportType === "profit-loss" &&
      ((line === "Total Expenses" && deltaMinor === nonRec.totalMinor) ||
        (line === "Net Profit" && deltaMinor === -nonRec.totalMinor))
    ) {
      return {
        category: "intentional_difference",
        reason:
          "Non-recoverable sales tax on expenses/bills is included in BosBooks expense cost by setting, unlike FreshBooks.",
      };
    }
  }

  // 2. The import's own difference: the records this line adds up differ from FreshBooks' copies by
  // exactly this much, and nobody has edited them in BosBooks since.
  if (records && deltaMinor === audit.importedDelta[records]) {
    return {
      category: "import_bug",
      reason: `The imported records differ from FreshBooks' copies by exactly this much: ${leadText(audit.leads)}.`,
    };
  }

  // 3. BosBooks' report: its records match FreshBooks' copies and add up to FreshBooks' figure.
  if (
    records &&
    audit.importedDelta[records] === 0 &&
    audit.recordTotal[records] === params.fbMinor
  ) {
    return {
      category: "bosbooks_bug",
      reason:
        "BosBooks' records add up to FreshBooks' figure, but BosBooks' report shows a different one.",
    };
  }

  // 4. Everything else, whatever else is off in the period: a mismatch is a lead, not an answer.
  return {
    category: "not_explained_yet",
    reason: audit.leads.length
      ? `Records that no longer match FreshBooks' copy: ${leadText(audit.leads)}.`
      : "",
  };
}

function leadText(leads: string[]): string {
  return leads.length > 10
    ? `${leads.slice(0, 10).join(", ")} and ${leads.length - 10} more`
    : leads.join(", ");
}

function makeDiff(params: {
  reportType: ComparedReportType;
  runSourceId: string;
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  line: string;
  shareableLine: string;
  fbMinor: number;
  bbMinor: number;
  decimals: number;
  audit: RecordAudit;
  nonRec: ReturnType<typeof nonRecoverablePurchaseTax>;
  taxNameKey?: string;
  records?: RecordTable;
}): ReportDifference | null {
  const deltaMinor = params.bbMinor - params.fbMinor;
  if (deltaMinor === 0) return null;
  const { category, reason } = classifyDifference({
    reportType: params.reportType,
    line: params.line,
    taxNameKey: params.taxNameKey,
    fbMinor: params.fbMinor,
    deltaMinor,
    audit: params.audit,
    nonRec: params.nonRec,
    records: params.records,
  });
  return {
    reportType: params.reportType,
    runSourceId: params.runSourceId,
    period: params.period,
    currency: params.currency,
    basis: params.basis,
    line: params.line,
    shareableLine: params.shareableLine,
    freshBooksAmount: formatMinor(params.fbMinor, params.decimals),
    bosBooksAmount: formatMinor(params.bbMinor, params.decimals),
    delta: signedDelta(deltaMinor, params.decimals),
    deltaMinor,
    category,
    reason,
  };
}

type TrialSub = { label: string; debit: number; credit: number };
type TrialAcct = {
  label: string;
  type: AccountType | null;
  typeConflict?: boolean;
  debit: number;
  credit: number;
  subs: Map<string, TrialSub>;
};

function mergeAccountType(
  current: { type: AccountType | null; typeConflict?: boolean },
  next: AccountType | null,
): void {
  if (!next || current.typeConflict) return;
  if (!current.type) {
    current.type = next;
  } else if (current.type !== next) {
    current.type = null;
    current.typeConflict = true;
  }
}

type ParsedBbTrialLine = {
  parentKey: string;
  parentLabel: string;
  subKey: string | null;
  subLabel: string | null;
  type: AccountType | null;
  /** Signed balance in minor units (debit minus credit). */
  net: number;
};

/**
 * Computes BosBooks' trial-balance movement over `[period.start, period.end]` using only
 * BosBooks' own `trial-balance` reports:
 * - Balance-sheet accounts (asset, liability, equity): balance at `period.end` minus balance on
 *   the day before `period.start`.
 * - Income & expense accounts: summed across each fiscal-year segment in `[period.start, period.end]`
 *   (because BosBooks' trial balance resets income & expenses at each fiscal year start).
 * - Retained Earnings: removes only the synthetic closing transfer of prior fiscal years' net
 *   income between `dayBefore(period.start)` and `period.end`, leaving any real postings to
 *   Retained Earnings (or any other equity account) intact.
 */
function trialBalanceMovement(params: {
  runReportImpl: (db: DatabaseClient, type: string, params: Params) => Report;
  db: DatabaseClient;
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  decimals: number;
  fiscalStartMonth: number;
  fiscalStartDay: number;
}): Map<string, TrialAcct> {
  const { runReportImpl, db, period, currency, basis, decimals, fiscalStartMonth, fiscalStartDay } =
    params;

  const cache = new Map<string, ParsedBbTrialLine[]>();
  const getTb = (asOf: string): ParsedBbTrialLine[] => {
    const hit = cache.get(asOf);
    if (hit) return hit;
    const report = runReportImpl(db, "trial-balance", { asOf, currency, method: basis });
    const parsed: ParsedBbTrialLine[] = [];
    for (const row of report.rows) {
      if (row.kind !== "line" || row.cells[0] === "—") continue;
      const parts = row.label.split(/\s+—\s+/);
      const parentRaw = parts[0] ?? row.label;
      const subRaw = parts.length > 1 ? parts.slice(1).join(" — ") : null;
      const parentKey = normLabel(parentRaw);
      const subKey = subRaw && normLabel(subRaw) !== parentKey ? normLabel(subRaw) : null;
      const debit = moneyToMinor(row.cells[1] ?? 0, decimals);
      const credit = moneyToMinor(row.cells[2] ?? 0, decimals);
      parsed.push({
        parentKey,
        parentLabel: parentRaw,
        subKey,
        subLabel: subKey ? subRaw : null,
        type: normalizeAccountType(String(row.cells[0] ?? "")),
        net: debit - credit,
      });
    }
    cache.set(asOf, parsed);
    return parsed;
  };

  type NetSub = { label: string; net: number };
  type NetAcct = {
    label: string;
    type: AccountType | null;
    typeConflict?: boolean;
    net: number;
    subs: Map<string, NetSub>;
  };
  const nets = new Map<string, NetAcct>();
  const addLine = (line: ParsedBbTrialLine, sign: 1 | -1) => {
    const prev = nets.get(line.parentKey) ?? {
      label: line.parentLabel,
      type: null,
      net: 0,
      subs: new Map<string, NetSub>(),
    };
    mergeAccountType(prev, line.type);
    prev.net += sign * line.net;
    if (line.subKey && line.subLabel) {
      const prevSub = prev.subs.get(line.subKey) ?? { label: line.subLabel, net: 0 };
      prevSub.net += sign * line.net;
      prev.subs.set(line.subKey, prevSub);
    }
    nets.set(line.parentKey, prev);
  };

  const beforeStart = addDays(period.start, -1);
  // 1) Balance-sheet accounts: cumulative end minus cumulative day-before-start.
  for (const line of getTb(period.end)) {
    if (!line.type || isBalanceSheetType(line.type)) addLine(line, 1);
  }
  for (const line of getTb(beforeStart)) {
    if (!line.type || isBalanceSheetType(line.type)) addLine(line, -1);
  }

  // 2) Income & expense accounts: sum each fiscal-year segment covered by [period.start, period.end].
  const startFy = fiscalYearOf(period.start, fiscalStartMonth, fiscalStartDay);
  const endFy = fiscalYearOf(period.end, fiscalStartMonth, fiscalStartDay);
  for (let fy = startFy; fy <= endFy; fy += 1) {
    const { start: fyStart, end: fyEnd } = fiscalYearRange(fy, fiscalStartMonth, fiscalStartDay);
    const segStart = fy === startFy ? period.start : fyStart;
    const segEnd = fy === endFy ? period.end : fyEnd;
    for (const line of getTb(segEnd)) {
      if (line.type && !isBalanceSheetType(line.type)) addLine(line, 1);
    }
    if (segStart > fyStart) {
      for (const line of getTb(addDays(segStart, -1))) {
        if (line.type && !isBalanceSheetType(line.type)) addLine(line, -1);
      }
    }
  }

  // 3) Remove only the synthetic prior-year profit closing transfer into Retained Earnings.
  const beforeStartFy = fiscalYearOf(beforeStart, fiscalStartMonth, fiscalStartDay);
  let closedPriorIeNet = 0;
  for (let fy = beforeStartFy; fy < endFy; fy += 1) {
    const { end: fyEnd } = fiscalYearRange(fy, fiscalStartMonth, fiscalStartDay);
    for (const line of getTb(fyEnd)) {
      if (line.type && !isBalanceSheetType(line.type)) closedPriorIeNet += line.net;
    }
  }
  if (closedPriorIeNet !== 0) {
    const re = nets.get("retained earnings") ?? {
      label: "Retained Earnings",
      type: "equity" as AccountType,
      net: 0,
      subs: new Map<string, NetSub>(),
    };
    mergeAccountType(re, "equity");
    re.net -= closedPriorIeNet;
    nets.set("retained earnings", re);
  }

  const toDebitCredit = (net: number) =>
    net > 0 ? { debit: net, credit: 0 } : { debit: 0, credit: -net };

  const out = new Map<string, TrialAcct>();
  for (const [key, entry] of nets) {
    const subs = new Map<string, TrialSub>();
    for (const [subKey, sub] of entry.subs) {
      if (sub.net === 0) continue;
      subs.set(subKey, { label: sub.label, ...toDebitCredit(sub.net) });
    }
    if (entry.net === 0 && subs.size === 0) continue;
    out.set(key, { label: entry.label, type: entry.type, ...toDebitCredit(entry.net), subs });
  }
  return out;
}

/** True when a saved FreshBooks Payments Collected report for the exact dates & currency has non-credit payments. */
function hasPaymentsCollectedForPeriod(
  storedRuns: Array<{ report_type: string; raw_json: string }>,
  period: { start: string; end: string },
  currency: string,
  decimals: number,
): boolean {
  const day = (v: unknown) => /^\d{4}-\d{2}-\d{2}/.exec(stringOrNull(v) ?? "")?.[0] ?? null;
  const code = (v: unknown) => stringOrNull(v)?.trim().toUpperCase() || null;

  for (const run of storedRuns) {
    if (run.report_type !== "report:payments_collected") continue;
    const raw = parseJson(run.raw_json);
    const resp = unwrapReport(raw);
    const asked = isRecord(raw._query) ? raw._query : {};
    const start = day(resp.start_date) ?? day(asked.start_date);
    const end = day(resp.end_date) ?? day(asked.end_date);
    if (start !== period.start || end !== period.end) continue;

    const codes = (Array.isArray(resp.currency_codes) ? resp.currency_codes : [])
      .map(code)
      .filter((c): c is string => c !== null);
    const fallbackCurrency =
      code(resp.currency_code) ??
      code(asked.currency_code) ??
      (codes.length === 1 ? codes[0] : null);

    if (Array.isArray(resp.payments)) {
      for (const item of resp.payments) {
        if (!isRecord(item) || item.from_credit) continue;
        const amt = money(item.amount);
        const itemCurrency = (amt.code ?? fallbackCurrency)?.toUpperCase();
        if (itemCurrency !== currency) continue;
        const minor = moneyToMinor(item.amount, decimals);
        if (!Number.isNaN(minor) && minor !== 0) return true;
      }
    } else if (Array.isArray(resp.totals)) {
      for (const t of resp.totals) {
        if (!isRecord(t)) continue;
        const totalCurrency = (code(t.code) ?? fallbackCurrency)?.toUpperCase();
        if (totalCurrency !== currency) continue;
        const minor = moneyToMinor(t, decimals);
        if (!Number.isNaN(minor) && minor !== 0) return true;
      }
    }
  }
  return false;
}

function nameCountText(fbCount: number, bbCount: number, noun: string): string {
  const plural = (n: number) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  return `${plural(fbCount)} in FreshBooks vs ${plural(bbCount)} in BosBooks`;
}

function hasLocalJournalEntryForPeriod(
  sqlite: Database.Database,
  period: { start: string; end: string },
  currency: string,
  baseCurrency: string,
  match: (row: { accountName: string; accountType: AccountType | null }) => boolean,
): boolean {
  const idSet = (sql: string) =>
    new Set((sqlite.prepare(sql).all() as Array<{ source_id: string }>).map((r) => r.source_id));
  const deletedManual = idSet(
    "SELECT source_id FROM manual_journal_entries WHERE visibility_state = 1",
  );
  const importedDetailIds = idSet(
    "SELECT source_id FROM source_records WHERE endpoint_id = 'journalEntryDetails'",
  );
  const importedManualIds = idSet(
    "SELECT source_id FROM source_records WHERE endpoint_id = 'manualJournalEntries'",
  );

  const rows = sqlite
    .prepare(
      `SELECT source_id, entry_id, account_name, account_type, user_entered_date, detail_type, currency_code
       FROM journal_entry_details`,
    )
    .all() as JsonRecord[];

  for (const r of rows) {
    const entryId = stringOrNull(r.entry_id);
    if (r.detail_type === "manual" && entryId && deletedManual.has(entryId)) continue;
    if (!inRange(stringOrNull(r.user_entered_date), period.start, period.end)) continue;
    const code = (stringOrNull(r.currency_code)?.trim() || baseCurrency).toUpperCase();
    if (code !== currency) continue;
    const acctName = stringOrNull(r.account_name) ?? "";
    if (
      !match({
        accountName: acctName,
        accountType: normalizeAccountType(stringOrNull(r.account_type)),
      })
    )
      continue;
    const sourceId = stringOrNull(r.source_id) ?? "";
    const isImported =
      importedDetailIds.has(sourceId) ||
      (r.detail_type === "manual" && Boolean(entryId && importedManualIds.has(entryId)));
    if (!isImported) return true;
  }
  return false;
}

/** Compares every stored FreshBooks report run line-by-line against BosBooks' own reports. Read-only. */
export function compareFreshBooksReports(
  db: DatabaseClient,
  sqlite: Database.Database,
  options: CompareOptions = {},
): ComparisonResult {
  const runReportImpl = options.runReportFn ?? runReport;
  const business = loadReportBusinessInfo(db);
  const baseCurrency = business.baseCurrency.toUpperCase();
  const redactor = new Redactor();
  const pairs = loadRecordPairs(sqlite, baseCurrency);
  const categoryNames = new Set(
    db
      .select({ name: expenseCategories.category })
      .from(expenseCategories)
      .all()
      .map((c) => nameKey(c.name ?? "")),
  );

  const storedRuns = sqlite
    .prepare("SELECT source_id, report_type, raw_json FROM report_runs ORDER BY source_id")
    .all() as Array<{ source_id: string; report_type: string; raw_json: string }>;

  const allowedTypes = options.reportTypes ? new Set(options.reportTypes) : null;
  const reports: ComparedReportRun[] = [];
  const notCompared: NotComparedReport[] = [];
  const allDifferences: ReportDifference[] = [];

  for (const { fbType, bbType } of REPORT_ORDER) {
    if (allowedTypes && !allowedTypes.has(bbType)) continue;
    const runs = storedRuns.filter((r) => r.report_type === fbType);
    if (runs.length === 0)
      notCompared.push({
        reportType: bbType,
        reason: "FreshBooks' report isn't saved in these books",
      });
    for (const run of runs) {
      const raw = parseJson(run.raw_json);
      const resp = unwrapReport(raw);
      const scope = reportScope(bbType, resp, isRecord(raw._query) ? raw._query : {});
      if ("reason" in scope) {
        notCompared.push({ reportType: bbType, reason: scope.reason });
        continue;
      }
      const { period, currency, basis } = scope;
      const decimals = moneyDecimals(currency);

      const audit = auditPeriodRecords(sqlite, pairs, period, currency, baseCurrency);
      const nonRec = nonRecoverablePurchaseTax(
        db,
        period,
        currency,
        baseCurrency,
        business.expenseTaxRecoverable,
      );

      let linesCompared = 0;
      let linesUnread = 0;
      let runNote = scope.note;
      const diffs: ReportDifference[] = [];
      const check = (
        line: string,
        shareableLine: string,
        fbMinor: number,
        bbMinor: number,
        extra: { taxNameKey?: string; records?: RecordTable } = {},
      ) => {
        if (Number.isNaN(fbMinor)) {
          linesUnread += 1;
          return;
        }
        linesCompared += 1;
        const diff = makeDiff({
          reportType: bbType,
          runSourceId: run.source_id,
          period,
          currency,
          basis,
          line,
          shareableLine,
          fbMinor,
          bbMinor,
          decimals,
          audit,
          nonRec,
          ...extra,
        });
        if (diff) diffs.push(diff);
      };

      if (bbType === "tax-summary") {
        const bb = runReportImpl(db, "tax-summary", {
          start: period.start,
          end: period.end,
          currency,
          method: basis,
        });
        if (resp.total_invoiced !== undefined) {
          const fbTotal = moneyToMinor(resp.total_invoiced, decimals);
          const bbCard = bb.summaryCards?.find(
            (c) => c.label === "Total Invoiced" || c.label === "Total Collected",
          );
          const bbTotal = moneyToMinor(bbCard?.value ?? 0, decimals);
          check("Total Invoiced", "Total Invoiced", fbTotal, bbTotal);
        }
        const fbTaxes = new Map<string, { displayName: string; rows: JsonRecord[] }>();
        for (const item of Array.isArray(resp.taxes) ? resp.taxes : []) {
          if (!isRecord(item)) continue;
          const name = stringOrNull(item.tax_name) ?? "Tax";
          const key = nameKey(name);
          const rows = fbTaxes.get(key)?.rows ?? [];
          fbTaxes.set(key, { displayName: name, rows: [...rows, item] });
        }
        const bbTaxes = new Map<string, { displayName: string; cells: Array<string | number> }>();
        for (const row of bb.rows) {
          if (row.kind !== "line") continue;
          const key = nameKey(row.label.replace(/ \(#[^)]*\)$/, ""));
          bbTaxes.set(key, { displayName: row.label, cells: row.cells });
        }
        const keys = Array.isArray(resp.taxes)
          ? [...new Set([...fbTaxes.keys(), ...bbTaxes.keys()])].sort()
          : [];
        for (const key of keys) {
          const fbEntry = fbTaxes.get(key);
          const bbEntry = bbTaxes.get(key);
          const display = fbEntry?.displayName ?? bbEntry?.displayName ?? key;
          const anon = redactor.alias("tax", key);
          const fbCell = (field: string) =>
            (fbEntry?.rows ?? []).reduce((sum, r) => sum + moneyToMinor(r[field], decimals), 0);
          const bbCells = bbEntry?.cells ?? [];
          check(
            `${display} / Taxable Collected (Sales)`,
            `${anon} / Taxable Collected (Sales)`,
            fbCell("taxable_amount_collected"),
            moneyToMinor(bbCells[1] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Tax Collected (Sales)`,
            `${anon} / Tax Collected (Sales)`,
            fbCell("tax_collected"),
            moneyToMinor(bbCells[2] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Taxable Paid (Expenses)`,
            `${anon} / Taxable Paid (Expenses)`,
            fbCell("taxable_amount_paid"),
            moneyToMinor(bbCells[3] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Tax Paid (Expenses)`,
            `${anon} / Tax Paid (Expenses)`,
            fbCell("tax_paid"),
            moneyToMinor(bbCells[4] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Net Tax`,
            `${anon} / Net Tax`,
            fbCell("net_tax"),
            moneyToMinor(bbCells[5] ?? 0, decimals),
            { taxNameKey: key },
          );
        }
      } else if (bbType === "profit-loss") {
        const bb = runReportImpl(db, "profit-loss", {
          start: period.start,
          end: period.end,
          currency,
          method: basis,
        });
        const bbLastCell = (label: string) => {
          const row = bb.rows.find((r) => normLabel(r.label) === normLabel(label));
          return row ? moneyToMinor(row.cells.at(-1) ?? 0, decimals) : 0;
        };
        if (resp.total_income !== undefined) {
          const desc = isRecord(resp.total_income)
            ? (stringOrNull(resp.total_income.description) ?? "Gross Profit")
            : "Gross Profit";
          const bbTarget = normLabel(desc) === "gross profit" ? "Gross Profit" : "Total Income";
          check(
            bbTarget,
            bbTarget,
            moneyToMinor(resp.total_income, decimals),
            bbLastCell(bbTarget),
          );
        }
        if (resp.total_expenses !== undefined) {
          check(
            "Total Expenses",
            "Total Expenses",
            moneyToMinor(resp.total_expenses, decimals),
            bbLastCell("Total Expenses"),
          );
        }
        if (resp.net_profit !== undefined) {
          const bbCard = bb.summaryCards?.find((c) => normLabel(c.label) === "net profit");
          const bbTotalRow = bb.rows.find((r) => r.kind === "total");
          const bbNet = bbCard
            ? moneyToMinor(bbCard.value, decimals)
            : bbTotalRow
              ? moneyToMinor(bbTotalRow.cells.at(-1) ?? 0, decimals)
              : bbLastCell("Net Profit");
          check("Net Profit", "Net Profit", moneyToMinor(resp.net_profit, decimals), bbNet);
        }
        const bbChildrenByParentKey = new Map<
          string,
          Map<string, { label: string; minor: number }>
        >();
        for (const row of bb.rows) {
          if (row.kind !== "line" || !row.parentKey) continue;
          let kids = bbChildrenByParentKey.get(row.parentKey);
          if (!kids) {
            kids = new Map();
            bbChildrenByParentKey.set(row.parentKey, kids);
          }
          const k = nameKey(row.label);
          kids.set(k, {
            label: row.label,
            minor: (kids.get(k)?.minor ?? 0) + moneyToMinor(row.cells.at(-1) ?? 0, decimals),
          });
        }
        // Money filed on a category itself and not on one below it has the key "".
        const ownLabel = "(no subcategory)";
        const collectFbChildren = (
          item: JsonRecord,
        ): Map<string, { label: string; minor: number }> => {
          const map = new Map<string, { label: string; minor: number }>();
          if (!Array.isArray(item.children)) return map;
          for (const child of item.children) {
            if (!isRecord(child)) continue;
            const desc = stringOrNull(child.description) ?? "Uncategorized";
            // FreshBooks lists that money by kind of record ("Expenses"), with nothing below it.
            const isOwn =
              !(Array.isArray(child.children) && child.children.length) &&
              !categoryNames.has(nameKey(desc));
            const k = isOwn ? "" : nameKey(desc);
            map.set(k, {
              label: isOwn ? ownLabel : desc,
              minor: (map.get(k)?.minor ?? 0) + moneyToMinor(child.total, decimals),
            });
          }
          return map;
        };
        const compareChildren = (
          section: "Income" | "Expense",
          parentLabel: string,
          parentAnon: string,
          fbChildren: Map<string, { label: string; minor: number }>,
          bbCategories: Map<string, { label: string; minor: number }>,
          bbTotal: number,
        ) => {
          if (!fbChildren.size) return;
          const bbOwn = [...bbCategories.values()].reduce((rest, c) => rest - c.minor, bbTotal);
          const bbChildren = new Map(bbCategories).set("", { label: ownLabel, minor: bbOwn });
          const childKeys = [...new Set([...fbChildren.keys(), ...bbChildren.keys()])].sort();
          // Neither side has a category below this one: its own line says it all.
          if (childKeys.length === 1) return;
          const pKey = nameKey(parentLabel);
          for (const childKey of childKeys) {
            const childLabel =
              fbChildren.get(childKey)?.label ?? bbChildren.get(childKey)?.label ?? childKey;
            const childAnon = redactor.alias("category", `${pKey}:${childKey}`);
            check(
              `${section} / ${parentLabel} / ${childLabel}`,
              `${section} / ${parentAnon} / ${childAnon}`,
              fbChildren.get(childKey)?.minor ?? 0,
              bbChildren.get(childKey)?.minor ?? 0,
            );
          }
        };
        // Top-level income lines (Sales, Cost of Goods Sold), and the categories of the cost of goods sold
        for (const item of Array.isArray(resp.income) ? resp.income : []) {
          if (!isRecord(item)) continue;
          const desc = stringOrNull(item.description) ?? "Income";
          const isCogs = normLabel(desc) === "cost of goods sold";
          const anon =
            normLabel(desc) === "sales" || isCogs ? desc : redactor.alias("income", desc);
          const bbRow =
            bb.rows.find(
              (r) =>
                (r.parentKey === "income" || r.rowKey === "cogs") &&
                normLabel(r.label) === normLabel(desc),
            ) ?? bb.rows.find((r) => normLabel(r.label) === normLabel(desc));
          check(
            `Income / ${desc}`,
            `Income / ${anon}`,
            moneyToMinor(item.total, decimals),
            bbRow ? moneyToMinor(bbRow.cells.at(-1) ?? 0, decimals) : 0,
          );
          // Below Sales, FreshBooks lists the kind of record ("Invoice", "Payment"), not a category.
          if (isCogs && bbRow) {
            const fbChildren = collectFbChildren(item);
            const bbCategories = new Map<string, { label: string; minor: number }>();
            const add = (label: string, minor: number) => {
              const k = nameKey(label);
              // What is left on "Cost of Goods Sold" itself is its own money.
              if (k !== nameKey(desc))
                bbCategories.set(k, { label, minor: (bbCategories.get(k)?.minor ?? 0) + minor });
            };
            // With several categories, BosBooks shows each one's total and then "Parent › Child".
            for (const { label, minor } of bbChildrenByParentKey.get("cogs")?.values() ?? []) {
              const [group, child] = label.split(" › ");
              if (child === undefined) add(label, minor);
              else if (!fbChildren.has(nameKey(group!))) {
                add(child, minor);
                add(group!, -minor);
              }
            }
            compareChildren(
              "Income",
              desc,
              anon,
              fbChildren,
              bbCategories,
              moneyToMinor(bbRow.cells.at(-1) ?? 0, decimals),
            );
          }
        }
        // Top-level expense categories (union of FreshBooks and BosBooks) and their second-level breakdown
        const fbExp = new Map<
          string,
          { label: string; minor: number; children: Map<string, { label: string; minor: number }> }
        >();
        for (const item of Array.isArray(resp.expenses) ? resp.expenses : []) {
          if (!isRecord(item)) continue;
          const desc = stringOrNull(item.description) ?? "Uncategorized";
          const key = nameKey(desc);
          const prev = fbExp.get(key) ?? { label: desc, minor: 0, children: new Map() };
          prev.minor += moneyToMinor(item.total, decimals);
          for (const [ck, cv] of collectFbChildren(item)) {
            const existing = prev.children.get(ck);
            prev.children.set(ck, {
              label: existing?.label ?? cv.label,
              minor: (existing?.minor ?? 0) + cv.minor,
            });
          }
          fbExp.set(key, prev);
        }
        const bbExp = new Map<
          string,
          { label: string; minor: number; children: Map<string, { label: string; minor: number }> }
        >();
        for (const row of bb.rows) {
          if (row.kind !== "line" || row.parentKey !== "expenses") continue;
          const amt = moneyToMinor(row.cells.at(-1) ?? 0, decimals);
          if (amt === 0 && normLabel(row.label) === "expenses") continue;
          const key = nameKey(row.label);
          const prev = bbExp.get(key) ?? { label: row.label, minor: 0, children: new Map() };
          prev.minor += amt;
          if (row.rowKey) {
            for (const [ck, cv] of bbChildrenByParentKey.get(row.rowKey) ?? []) {
              const existing = prev.children.get(ck);
              prev.children.set(ck, {
                label: existing?.label ?? cv.label,
                minor: (existing?.minor ?? 0) + cv.minor,
              });
            }
          }
          bbExp.set(key, prev);
        }
        const expenseKeys = Array.isArray(resp.expenses) ? [...fbExp.keys(), ...bbExp.keys()] : [];
        for (const key of [...new Set(expenseKeys)].sort()) {
          const fbEntry = fbExp.get(key);
          const bbEntry = bbExp.get(key);
          const label = fbEntry?.label ?? bbEntry?.label ?? key;
          const anon = redactor.alias("category", key);
          check(
            `Expense / ${label}`,
            `Expense / ${anon}`,
            fbEntry?.minor ?? 0,
            bbEntry?.minor ?? 0,
          );
          if (fbEntry && bbEntry)
            compareChildren(
              "Expense",
              label,
              anon,
              fbEntry.children,
              bbEntry.children,
              bbEntry.minor,
            );
        }
      } else if (bbType === "trial-balance") {
        const fbAccountsRaw = Array.isArray(resp.data) ? resp.data : null;
        const fbAccts = new Map<string, TrialAcct>();
        let fbHasNonReceivableAsset = false;
        let fbHasZeroTotal = false;
        let fbHasNonZeroTotal = false;
        for (const item of fbAccountsRaw ?? []) {
          if (!isRecord(item)) continue;
          const rawAcctName = stringOrNull(item.account_name);
          const rawSubName = stringOrNull(item.account_sub_name);
          // FreshBooks ends `data` with a summary "Total" row whose `account_type` is null; never treat it as an account.
          if (
            rawAcctName !== null &&
            normLabel(rawAcctName) === "total" &&
            stringOrNull(item.account_type) === null &&
            rawSubName === null
          ) {
            const totalDebit = moneyToMinor(
              item.debit ?? (item.credit == null ? null : 0),
              decimals,
            );
            const totalCredit = moneyToMinor(
              item.credit ?? (item.debit == null ? null : 0),
              decimals,
            );
            if (Number.isNaN(totalDebit) || Number.isNaN(totalCredit)) linesUnread += 1;
            else if (totalDebit === 0 && totalCredit === 0) fbHasZeroTotal = true;
            else fbHasNonZeroTotal = true;
            continue;
          }
          const acctType = normalizeAccountType(stringOrNull(item.account_type));
          const acctNum = stringOrNull(item.account_number)?.trim() ?? "";
          if (
            acctType === "asset" &&
            acctNum !== "1200" &&
            !/\breceivables?\b/.test(normLabel(rawAcctName ?? ""))
          ) {
            fbHasNonReceivableAsset = true;
          }
          const acctName =
            rawAcctName ??
            rawSubName ??
            stringOrNull(item.account_number) ??
            stringOrNull(item.account_type) ??
            "Unnamed account";
          const subName =
            rawAcctName && rawSubName && normLabel(rawSubName) !== normLabel(acctName)
              ? rawSubName
              : null;
          const key = normLabel(acctName);
          const prev = fbAccts.get(key) ?? {
            label: acctName,
            type: null,
            debit: 0,
            credit: 0,
            subs: new Map<string, TrialSub>(),
          };
          mergeAccountType(prev, acctType);
          // An account has a balance on one side; the other may be left out.
          const debit = moneyToMinor(item.debit ?? (item.credit == null ? null : 0), decimals);
          const credit = moneyToMinor(item.credit ?? (item.debit == null ? null : 0), decimals);
          prev.debit += debit;
          prev.credit += credit;
          if (subName) {
            const subKey = normLabel(subName);
            const prevSub = prev.subs.get(subKey) ?? { label: subName, debit: 0, credit: 0 };
            prevSub.debit += debit;
            prevSub.credit += credit;
            prev.subs.set(subKey, prevSub);
          }
          fbAccts.set(key, prev);
        }
        if (
          fbAccountsRaw &&
          !fbHasNonReceivableAsset &&
          hasPaymentsCollectedForPeriod(storedRuns, period, currency, decimals)
        ) {
          notCompared.push({
            reportType: bbType,
            period,
            currency,
            basis,
            reason: "FreshBooks' journal doesn't cover these dates",
          });
          continue;
        }
        const bbAccts = trialBalanceMovement({
          runReportImpl,
          db,
          period,
          currency,
          basis,
          decimals,
          fiscalStartMonth: business.fiscalYearStartMonth,
          fiscalStartDay: business.fiscalYearStartDay,
        });
        const movementNote = `BosBooks used ${period.start}..${period.end} movement from its trial balance reports`;
        runNote = [runNote, movementNote].filter(Boolean).join(". ");
        for (const acct of fbAccts.values()) {
          if (
            !Number.isNaN(acct.debit) &&
            !Number.isNaN(acct.credit) &&
            acct.debit > 0 &&
            acct.credit > 0
          ) {
            const net = acct.debit - acct.credit;
            acct.debit = net > 0 ? net : 0;
            acct.credit = net < 0 ? -net : 0;
          }
          for (const sub of acct.subs.values()) {
            if (
              !Number.isNaN(sub.debit) &&
              !Number.isNaN(sub.credit) &&
              sub.debit > 0 &&
              sub.credit > 0
            ) {
              const net = sub.debit - sub.credit;
              sub.debit = net > 0 ? net : 0;
              sub.credit = net < 0 ? -net : 0;
            }
          }
        }
        const fbReadableEmpty =
          Boolean(fbAccountsRaw) &&
          fbAccts.size === 0 &&
          fbHasZeroTotal &&
          !fbHasNonZeroTotal &&
          linesUnread === 0;
        const accountKeys =
          fbAccountsRaw && (fbAccts.size > 0 || fbReadableEmpty)
            ? [...new Set([...fbAccts.keys(), ...bbAccts.keys()])].sort()
            : [];

        const hasProfitLoss = reports.some(
          (r) =>
            r.reportType === "profit-loss" &&
            r.period.start === period.start &&
            r.period.end === period.end &&
            r.currency === currency,
        );
        const categoryNote = hasProfitLoss
          ? "categories are compared under profit and loss"
          : "categories were not compared (no profit and loss report compared for these dates and currency)";
        const pushNameDiff = (p: {
          label: string;
          shareableLabel: string;
          fbNames: string[];
          bbNames: string[];
          noun: string;
          contextDesc: string;
          debit: number;
          credit: number;
        }) => {
          const amountMinor =
            p.credit === 0 ? p.debit : p.debit === 0 ? p.credit : Math.abs(p.debit - p.credit);
          const amountText = formatMinor(amountMinor, decimals);
          const counts = nameCountText(p.fbNames.length, p.bbNames.length, p.noun);
          const bothSidesText =
            p.debit > 0 && p.credit > 0
              ? ` (debits ${formatMinor(p.debit, decimals)}, credits ${formatMinor(p.credit, decimals)})`
              : "";
          diffs.push({
            reportType: bbType,
            runSourceId: run.source_id,
            period,
            currency,
            basis,
            line: `${p.label} (${counts}; equal amounts; ${categoryNote})`,
            shareableLine: `${p.shareableLabel} (${counts}; equal amounts; ${categoryNote})`,
            freshBooksAmount: amountText,
            bosBooksAmount: amountText,
            delta: formatMinor(0, decimals),
            deltaMinor: 0,
            category: "intentional_difference",
            reason: `Same money under different ${p.contextDesc}: FreshBooks has ${p.fbNames.join(", ")}; BosBooks has ${p.bbNames.join(", ")}. Debit and credit totals are equal${bothSidesText}; ${categoryNote}.`,
          });
        };

        const fbOnlyIncome: Array<{ key: string; label: string; debit: number; credit: number }> =
          [];
        const bbOnlyIncome: Array<{ key: string; label: string; debit: number; credit: number }> =
          [];
        for (const key of accountKeys) {
          const fbAcct = fbAccts.get(key);
          const bbAcct = bbAccts.get(key);
          if (
            fbAcct &&
            !bbAcct &&
            fbAcct.type === "income" &&
            (fbAcct.debit !== 0 || fbAcct.credit !== 0)
          ) {
            fbOnlyIncome.push({
              key,
              label: fbAcct.label,
              debit: fbAcct.debit,
              credit: fbAcct.credit,
            });
          } else if (
            bbAcct &&
            !fbAcct &&
            bbAcct.type === "income" &&
            (bbAcct.debit !== 0 || bbAcct.credit !== 0)
          ) {
            bbOnlyIncome.push({
              key,
              label: bbAcct.label,
              debit: bbAcct.debit,
              credit: bbAcct.credit,
            });
          }
        }
        const collapsedIncomeKeys = new Set<string>();
        if (fbOnlyIncome.length > 0 && bbOnlyIncome.length > 0) {
          const fbDebit = fbOnlyIncome.reduce((s, e) => s + e.debit, 0);
          const fbCredit = fbOnlyIncome.reduce((s, e) => s + e.credit, 0);
          const bbDebit = bbOnlyIncome.reduce((s, e) => s + e.debit, 0);
          const bbCredit = bbOnlyIncome.reduce((s, e) => s + e.credit, 0);
          if (
            !Number.isNaN(fbDebit) &&
            !Number.isNaN(fbCredit) &&
            fbDebit === bbDebit &&
            fbCredit === bbCredit &&
            (fbDebit !== 0 || fbCredit !== 0) &&
            !hasLocalJournalEntryForPeriod(
              sqlite,
              period,
              currency,
              baseCurrency,
              (r) => r.accountType === "income",
            )
          ) {
            linesCompared += 2 * (fbOnlyIncome.length + bbOnlyIncome.length);
            pushNameDiff({
              label: "Income accounts",
              shareableLabel: "income accounts",
              fbNames: fbOnlyIncome.map((e) => e.label),
              bbNames: bbOnlyIncome.map((e) => e.label),
              noun: "name",
              contextDesc: "income account names",
              debit: fbDebit,
              credit: fbCredit,
            });
            for (const e of [...fbOnlyIncome, ...bbOnlyIncome]) collapsedIncomeKeys.add(e.key);
          }
        }

        for (const key of accountKeys) {
          if (collapsedIncomeKeys.has(key)) continue;
          const fbAcct = fbAccts.get(key);
          const bbAcct = bbAccts.get(key);
          const label = fbAcct?.label ?? bbAcct?.label ?? key;
          const anon = redactor.alias("account", key);
          check(`${label} / Debit`, `${anon} / Debit`, fbAcct?.debit ?? 0, bbAcct?.debit ?? 0);
          check(`${label} / Credit`, `${anon} / Credit`, fbAcct?.credit ?? 0, bbAcct?.credit ?? 0);
          // List sub-accounts only where both sides break this account down into sub-accounts.
          if ((fbAcct?.subs.size ?? 0) > 0 && (bbAcct?.subs.size ?? 0) > 0) {
            const subKeys = [...new Set([...fbAcct!.subs.keys(), ...bbAcct!.subs.keys()])].sort();
            const subsReadable = [...fbAcct!.subs.values()].every(
              (s) => !Number.isNaN(s.debit) && !Number.isNaN(s.credit),
            );
            const subsDiffer = subKeys.some((subKey) => {
              const f = fbAcct!.subs.get(subKey);
              const b = bbAcct!.subs.get(subKey);
              return (f?.debit ?? 0) !== (b?.debit ?? 0) || (f?.credit ?? 0) !== (b?.credit ?? 0);
            });
            // Only expense categories show elsewhere: a tax or a bank account of the wrong name wouldn't.
            if (
              (fbAcct!.type ?? bbAcct!.type) === "expense" &&
              subsDiffer &&
              subsReadable &&
              !Number.isNaN(fbAcct!.debit) &&
              !Number.isNaN(fbAcct!.credit) &&
              fbAcct!.debit === bbAcct!.debit &&
              fbAcct!.credit === bbAcct!.credit &&
              !hasLocalJournalEntryForPeriod(
                sqlite,
                period,
                currency,
                baseCurrency,
                (r) => normLabel(r.accountName) === key,
              )
            ) {
              linesCompared += 2 * subKeys.length;
              pushNameDiff({
                label,
                shareableLabel: anon,
                fbNames: [...fbAcct!.subs.values()].map((s) => s.label),
                bbNames: [...bbAcct!.subs.values()].map((s) => s.label),
                noun: "sub-account name",
                contextDesc: `sub-account names in ${label}`,
                debit: fbAcct!.debit,
                credit: fbAcct!.credit,
              });
            } else {
              for (const subKey of subKeys) {
                const fbSub = fbAcct!.subs.get(subKey);
                const bbSub = bbAcct!.subs.get(subKey);
                const subLabel = fbSub?.label ?? bbSub?.label ?? subKey;
                const subAnon = redactor.alias("sub-account", `${key}:${subKey}`);
                check(
                  `${label} — ${subLabel} / Debit`,
                  `${anon} — ${subAnon} / Debit`,
                  fbSub?.debit ?? 0,
                  bbSub?.debit ?? 0,
                );
                check(
                  `${label} — ${subLabel} / Credit`,
                  `${anon} — ${subAnon} / Credit`,
                  fbSub?.credit ?? 0,
                  bbSub?.credit ?? 0,
                );
              }
            }
          }
        }
        if (fbReadableEmpty && bbAccts.size === 0) {
          check("Total Debits", "Total Debits", 0, 0);
          check("Total Credits", "Total Credits", 0, 0);
        }
      } else if (bbType === "payments-collected") {
        const bb = runReportImpl(db, "payments-collected", {
          start: period.start,
          end: period.end,
          currency,
        });
        const fbTotals = Array.isArray(resp.totals) ? resp.totals.filter(isRecord) : [];
        const fbTotalForCurrency = fbTotals.find(
          (t) => stringOrNull(t.code)?.toUpperCase() === currency,
        );
        const bbTotalRow = bb.rows.find((r) => r.kind === "total");
        const bbTotalMinor = moneyToMinor(bbTotalRow?.cells.at(-1) ?? 0, decimals);
        if (fbTotalForCurrency) {
          check(
            "Total Collected",
            "Total Collected",
            moneyToMinor(fbTotalForCurrency, decimals),
            bbTotalMinor,
            { records: "payments" },
          );
        }
        type PaymentMethodBucket = { method: string; minor: number };
        type PaymentEntityGroup = {
          key: string;
          date: string;
          clientId: string | null;
          clientName: string;
          invoiceId: string | null;
          invoiceNumber: string;
          creditId: string | null;
          creditNumber: string;
          methods: Map<string, PaymentMethodBucket>;
        };
        const hrefId = (href: string | null | undefined, prefix: string): string | null =>
          href && href.startsWith(prefix) ? refOrNull(href.slice(prefix.length)) : null;
        const addPaymentLine = (
          map: Map<string, PaymentEntityGroup>,
          entry: {
            date: string;
            clientId: string | null;
            clientName: string;
            invoiceId: string | null;
            invoiceNumber: string;
            creditId: string | null;
            creditNumber: string;
            method: string;
            minor: number;
          },
        ) => {
          const entityKey = [
            entry.date,
            entry.clientId ? `cid:${entry.clientId}` : `cname:${nameKey(entry.clientName)}`,
            entry.invoiceId
              ? `iid:${entry.invoiceId}`
              : `inum:${entry.invoiceNumber.toLowerCase()}`,
            entry.creditId ? `crid:${entry.creditId}` : `crnum:${entry.creditNumber.toLowerCase()}`,
          ].join("|");
          const group = map.get(entityKey) ?? {
            key: entityKey,
            date: entry.date,
            clientId: entry.clientId,
            clientName: entry.clientName,
            invoiceId: entry.invoiceId,
            invoiceNumber: entry.invoiceNumber,
            creditId: entry.creditId,
            creditNumber: entry.creditNumber,
            methods: new Map<string, PaymentMethodBucket>(),
          };
          const mKey = entry.method.trim().toLowerCase();
          const prev = group.methods.get(mKey);
          group.methods.set(mKey, {
            method: prev?.method ?? entry.method,
            minor: (prev?.minor ?? 0) + entry.minor,
          });
          map.set(entityKey, group);
        };

        const fbGroups = new Map<string, PaymentEntityGroup>();
        for (const item of Array.isArray(resp.payments) ? resp.payments : []) {
          if (!isRecord(item) || item.from_credit) continue;
          const amt = money(item.amount);
          const code = (amt.code ?? currency).toUpperCase();
          if (code !== currency) continue;
          addPaymentLine(fbGroups, {
            date: (stringOrNull(item.date) ?? "").slice(0, 10),
            clientId: refOrNull(item.clientid),
            clientName: stringOrNull(item.client) ?? "",
            invoiceId: refOrNull(item.invoiceid),
            invoiceNumber: stringOrNull(item.invoice_number) ?? "",
            creditId: refOrNull(item.creditid),
            creditNumber: stringOrNull(item.credit_number) ?? "",
            method: stringOrNull(item.method) ?? "Payment",
            minor: moneyToMinor(item.amount, decimals),
          });
        }
        const bbGroups = new Map<string, PaymentEntityGroup>();
        for (const row of bb.rows) {
          if (
            row.kind !== "line" ||
            row.label.endsWith("*") ||
            row.label === "No payments in this period"
          )
            continue;
          const rawInv = String(row.cells[2] ?? "");
          addPaymentLine(bbGroups, {
            date: row.label.slice(0, 10),
            clientId: refOrNull(row.sourceIds?.clientId) ?? hrefId(row.cellHrefs?.[0], "/clients/"),
            clientName: String(row.cells[0] ?? ""),
            invoiceId:
              refOrNull(row.sourceIds?.invoiceId) ?? hrefId(row.cellHrefs?.[2], "/invoices/"),
            invoiceNumber: rawInv === "—" ? "" : rawInv.replace(/^#/, ""),
            creditId: refOrNull(row.sourceIds?.creditId),
            creditNumber: stringOrNull(row.sourceIds?.creditNumber) ?? "",
            method: String(row.cells[3] ?? "Payment"),
            minor: moneyToMinor(row.cells.at(-1) ?? 0, decimals),
          });
        }

        const matchScore = (f: PaymentEntityGroup, b: PaymentEntityGroup): number => {
          if (f.date !== b.date) return -1;
          let score = 0;
          if (f.clientId && b.clientId) {
            if (f.clientId !== b.clientId) return -1;
            score += 4;
          } else if (nameKey(f.clientName) !== nameKey(b.clientName)) {
            return -1;
          } else {
            score += 1;
          }
          if (f.invoiceId && b.invoiceId) {
            if (f.invoiceId !== b.invoiceId) return -1;
            score += 4;
          } else if (f.invoiceNumber && b.invoiceNumber) {
            if (f.invoiceNumber.toLowerCase() !== b.invoiceNumber.toLowerCase()) return -1;
            score += 1;
          } else if (f.invoiceId || f.invoiceNumber || b.invoiceId || b.invoiceNumber) {
            return -1;
          }
          if (f.creditId && b.creditId) {
            if (f.creditId !== b.creditId) return -1;
            score += 4;
          } else if (f.creditNumber && b.creditNumber) {
            if (f.creditNumber.toLowerCase() !== b.creditNumber.toLowerCase()) return -1;
            score += 1;
          } else if (f.creditId || f.creditNumber || b.creditId || b.creditNumber) {
            return -1;
          }
          return score;
        };

        const paymentBaseLabel = (f: PaymentEntityGroup | null, b: PaymentEntityGroup | null) => {
          const date = f?.date || b?.date || "";
          const client = f?.clientName || b?.clientName || "";
          const invNum = f?.invoiceNumber || b?.invoiceNumber || "";
          const credNum = f?.creditNumber || b?.creditNumber || "";
          const doc = invNum ? ` #${invNum}` : credNum ? ` credit #${credNum}` : "";
          return `${date} ${client}${doc}`.trim();
        };

        if (Array.isArray(resp.payments)) {
          const fbSorted = [...fbGroups.values()].sort((a, b) => a.key.localeCompare(b.key));
          const bbSorted = [...bbGroups.values()].sort((a, b) => a.key.localeCompare(b.key));
          const matchedBb = new Set<number>();
          const pairsOut: Array<{ fb: PaymentEntityGroup | null; bb: PaymentEntityGroup | null }> =
            [];

          for (const f of fbSorted) {
            let bestIdx = -1;
            let bestScore = -1;
            for (let i = 0; i < bbSorted.length; i += 1) {
              if (matchedBb.has(i)) continue;
              const s = matchScore(f, bbSorted[i]!);
              if (s > bestScore) {
                bestScore = s;
                bestIdx = i;
              }
            }
            if (bestIdx >= 0) {
              matchedBb.add(bestIdx);
              pairsOut.push({ fb: f, bb: bbSorted[bestIdx]! });
            } else {
              pairsOut.push({ fb: f, bb: null });
            }
          }
          for (let i = 0; i < bbSorted.length; i += 1) {
            if (!matchedBb.has(i)) pairsOut.push({ fb: null, bb: bbSorted[i]! });
          }

          for (const { fb: f, bb: b } of pairsOut) {
            const base = paymentBaseLabel(f, b);
            const pairKey = f?.key ?? b!.key;
            if (!f && b) {
              for (const [mKey, bm] of [...b.methods.entries()].sort((x, y) =>
                x[0].localeCompare(y[0]),
              )) {
                check(
                  `Payment / ${base} (${bm.method})`,
                  redactor.alias("payment", `${pairKey}|${mKey}`),
                  0,
                  bm.minor,
                );
              }
              continue;
            }
            if (f && !b) {
              for (const [mKey, fm] of [...f.methods.entries()].sort((x, y) =>
                x[0].localeCompare(y[0]),
              )) {
                check(
                  `Payment / ${base} (${fm.method})`,
                  redactor.alias("payment", `${pairKey}|${mKey}`),
                  fm.minor,
                  0,
                );
              }
              continue;
            }
            const fbRem = new Map(f!.methods);
            const bbRem = new Map(b!.methods);
            // Pass 1: exact method match (case-insensitive).
            for (const mKey of [...fbRem.keys()].sort()) {
              if (!bbRem.has(mKey)) continue;
              const fm = fbRem.get(mKey)!;
              const bm = bbRem.get(mKey)!;
              fbRem.delete(mKey);
              bbRem.delete(mKey);
              check(
                `Payment / ${base} (${fm.method})`,
                redactor.alias("payment", `${pairKey}|${mKey}`),
                fm.minor,
                bm.minor,
              );
            }
            // Pass 2: unmatched methods on the same (date, entity) with identical amount -> method differs.
            for (const mKey of [...fbRem.keys()].sort()) {
              const fm = fbRem.get(mKey)!;
              if (Number.isNaN(fm.minor)) continue;
              const matchEntry = [...bbRem.entries()]
                .sort((x, y) => x[0].localeCompare(y[0]))
                .find(([, bm]) => bm.minor === fm.minor);
              if (!matchEntry) continue;
              const [bbMKey, bm] = matchEntry;
              fbRem.delete(mKey);
              bbRem.delete(bbMKey);
              linesCompared += 1;
              const anon = redactor.alias("payment", `${pairKey}|method|${mKey}|${bbMKey}`);
              diffs.push({
                reportType: bbType,
                runSourceId: run.source_id,
                period,
                currency,
                basis,
                line: `Payment / ${base} (method differs: FreshBooks ${fm.method} vs BosBooks ${bm.method})`,
                shareableLine: `${anon} (method differs: FreshBooks ${fm.method} vs BosBooks ${bm.method})`,
                freshBooksAmount: formatMinor(fm.minor, decimals),
                bosBooksAmount: formatMinor(bm.minor, decimals),
                delta: formatMinor(0, decimals),
                deltaMinor: 0,
                category: "not_explained_yet",
                reason: `Method differs: FreshBooks "${fm.method}" vs BosBooks "${bm.method}".`,
              });
            }
            // If exactly one unmatched method remains on each side for the same entity, compare them directly.
            if (fbRem.size === 1 && bbRem.size === 1) {
              const [[fKey, fm]] = [...fbRem.entries()];
              const [[bKey, bm]] = [...bbRem.entries()];
              fbRem.delete(fKey);
              bbRem.delete(bKey);
              const anon = redactor.alias("payment", `${pairKey}|${fKey}|${bKey}`);
              check(
                `Payment / ${base} (FreshBooks ${fm.method} vs BosBooks ${bm.method})`,
                `${anon} (FreshBooks ${fm.method} vs BosBooks ${bm.method})`,
                fm.minor,
                bm.minor,
              );
            }
            for (const [mKey, fm] of [...fbRem.entries()].sort((x, y) =>
              x[0].localeCompare(y[0]),
            )) {
              check(
                `Payment / ${base} (${fm.method})`,
                redactor.alias("payment", `${pairKey}|fb|${mKey}`),
                fm.minor,
                0,
              );
            }
            for (const [mKey, bm] of [...bbRem.entries()].sort((x, y) =>
              x[0].localeCompare(y[0]),
            )) {
              check(
                `Payment / ${base} (${bm.method})`,
                redactor.alias("payment", `${pairKey}|bb|${mKey}`),
                0,
                bm.minor,
              );
            }
          }
        }
      } else if (bbType === "invoice-details") {
        const dateType = stringOrNull(resp.date_type)?.toLowerCase();
        const dateField = dateType === "paid" ? "paid" : undefined;
        const bb = runReportImpl(db, "invoice-details", {
          start: period.start,
          end: period.end,
          currency,
          ...(dateField ? { dateField } : {}),
        });
        const cardMinor = (label: string) => {
          const c = bb.summaryCards?.find((x) => x.label === label);
          return moneyToMinor(c?.value ?? 0, decimals);
        };
        const fbSummary = isRecord(resp.summary) ? resp.summary : null;
        if (fbSummary) {
          if (fbSummary.total !== undefined) {
            check(
              "Total Invoiced",
              "Total Invoiced",
              moneyToMinor(fbSummary.total, decimals),
              cardMinor("Total Invoiced"),
              { records: "invoices" },
            );
          }
          if (fbSummary.paid !== undefined) {
            check(
              "Total Paid",
              "Total Paid",
              moneyToMinor(fbSummary.paid, decimals),
              cardMinor("Total Paid"),
            );
          }
          if (fbSummary.outstanding !== undefined) {
            check(
              "Total Outstanding",
              "Total Outstanding",
              moneyToMinor(fbSummary.outstanding, decimals),
              cardMinor("Total Outstanding"),
            );
          }
        }

        type ClientTotals = {
          label: string;
          invoiced: number;
          paid: number;
          outstanding: number;
        };
        type InvoiceTotals = {
          label: string;
          total: number;
          paid: number;
          outstanding: number;
          subtotal: number;
          discount: number;
          tax: number;
        };
        const fbClients = new Map<string, ClientTotals>();
        const fbInvoices = new Map<string, InvoiceTotals>();
        // An empty list on a summary-only report means the client rows were omitted.
        // Still compare any rows FreshBooks supplies, even if it sets the flag.
        const sentClients = Array.isArray(resp.clients) ? resp.clients : null;
        const summaryOnly = resp.summary_only === true && !sentClients?.length;
        if (summaryOnly) {
          runNote = [
            runNote,
            "FreshBooks sent only the totals for this period, so clients and invoices weren't compared. Export a shorter period with --start and --end to compare them",
          ]
            .filter(Boolean)
            .join(". ");
        }
        const respClients = summaryOnly ? null : sentClients;
        let fbHasInvoices = Boolean(respClients && respClients.length === 0 && fbSummary);
        for (const item of respClients ?? []) {
          if (!isRecord(item)) continue;
          const uid = refOrNull(item.userid);
          const fullName = [stringOrNull(item.fname), stringOrNull(item.lname)]
            .filter(Boolean)
            .join(" ");
          const name =
            stringOrNull(item.organization) ??
            (fullName || null) ??
            (uid ? `Client ${uid}` : "Client");
          const key = uid ? `id:${uid}` : `name:${nameKey(name)}`;
          const cSummary = isRecord(item.summary) ? item.summary : null;
          const prev = fbClients.get(key) ?? { label: name, invoiced: 0, paid: 0, outstanding: 0 };
          prev.invoiced += moneyToMinor(cSummary?.total, decimals);
          prev.paid += moneyToMinor(cSummary?.paid, decimals);
          prev.outstanding += moneyToMinor(cSummary?.outstanding, decimals);
          fbClients.set(key, prev);

          if (Array.isArray(item.invoices)) {
            fbHasInvoices = true;
            for (const inv of item.invoices) {
              if (!isRecord(inv)) continue;
              const invId = refOrNull(inv.invoiceid ?? inv.id);
              const invNum = stringOrNull(inv.invoice_number);
              const invKey = invId ? `id:${invId}` : `num:${(invNum ?? "").toLowerCase()}`;
              const invLabel = invNum ? `Invoice #${invNum}` : `Invoice ${invId ?? "?"}`;
              const prevInv = fbInvoices.get(invKey) ?? {
                label: invLabel,
                total: 0,
                paid: 0,
                outstanding: 0,
                subtotal: 0,
                discount: 0,
                tax: 0,
              };
              prevInv.total += moneyToMinor(inv.total, decimals);
              prevInv.paid += moneyToMinor(inv.paid, decimals);
              prevInv.outstanding += moneyToMinor(inv.outstanding, decimals);
              prevInv.subtotal += moneyToMinor(inv.subtotal, decimals);
              prevInv.discount += moneyToMinor(inv.discount_total, decimals);
              prevInv.tax += moneyToMinor(inv.tax, decimals);
              fbInvoices.set(invKey, prevInv);
            }
          }
        }

        const bbClients = new Map<string, ClientTotals>();
        const bbInvoices = new Map<string, InvoiceTotals>();
        for (const row of respClients ? bb.rows : []) {
          if (row.kind === "subtotal" && row.label.startsWith("Total ")) {
            const name = row.label.slice("Total ".length).trim();
            const uid = refOrNull(row.key);
            const key = uid ? `id:${uid}` : `name:${nameKey(name)}`;
            const prev = bbClients.get(key) ?? {
              label: name,
              invoiced: 0,
              paid: 0,
              outstanding: 0,
            };
            prev.invoiced += moneyToMinor(row.cells[4] ?? 0, decimals);
            prev.paid += moneyToMinor(row.cells[5] ?? 0, decimals);
            prev.outstanding += moneyToMinor(row.cells[6] ?? 0, decimals);
            bbClients.set(key, prev);
          } else if (row.kind === "line" && row.href?.startsWith("/invoices/")) {
            const invId = row.href.slice("/invoices/".length);
            const invKey = `id:${invId}`;
            const prevInv = bbInvoices.get(invKey) ?? {
              label: `Invoice ${row.label}`,
              total: 0,
              paid: 0,
              outstanding: 0,
              subtotal: 0,
              discount: 0,
              tax: 0,
            };
            prevInv.total += moneyToMinor(row.cells[4] ?? 0, decimals);
            prevInv.paid += moneyToMinor(row.cells[5] ?? 0, decimals);
            prevInv.outstanding += moneyToMinor(row.cells[6] ?? 0, decimals);
            bbInvoices.set(invKey, prevInv);
          }
        }
        // The details view only feeds the per-invoice checks, so skip it when there are none to make.
        const bbDetails = fbHasInvoices
          ? runReportImpl(db, "invoice-details", {
              start: period.start,
              end: period.end,
              currency,
              view: "details",
              ...(dateField ? { dateField } : {}),
            })
          : null;
        let currentInv: InvoiceTotals | null = null;
        for (const row of bbDetails?.rows ?? []) {
          if (row.kind === "line" && row.indentLevel === 1 && row.href?.startsWith("/invoices/")) {
            const invId = row.href.slice("/invoices/".length);
            currentInv = bbInvoices.get(`id:${invId}`) ?? null;
            if (currentInv) {
              currentInv.tax +=
                moneyToMinor(row.cells[4] ?? 0, decimals) +
                moneyToMinor(row.cells[5] ?? 0, decimals);
            }
          } else if (row.kind === "line" && row.indentLevel === 2 && currentInv) {
            if (
              row.key === "discount" ||
              (row.label === "Discount" && row.cells[2] === "" && row.cells[3] === "")
            ) {
              currentInv.discount += moneyToMinor(row.cells[6] ?? 0, decimals);
            } else {
              currentInv.subtotal += moneyToMinor(row.cells[6] ?? 0, decimals);
            }
          } else {
            currentInv = null;
          }
        }

        const clientKeys = respClients ? [...fbClients.keys(), ...bbClients.keys()] : [];
        for (const key of [...new Set(clientKeys)].sort()) {
          const label = fbClients.get(key)?.label ?? bbClients.get(key)?.label ?? key;
          const anon = redactor.alias("client", key);
          check(
            `${label} / Total Invoiced`,
            `${anon} / Total Invoiced`,
            fbClients.get(key)?.invoiced ?? 0,
            bbClients.get(key)?.invoiced ?? 0,
          );
          check(
            `${label} / Total Paid`,
            `${anon} / Total Paid`,
            fbClients.get(key)?.paid ?? 0,
            bbClients.get(key)?.paid ?? 0,
          );
          check(
            `${label} / Total Outstanding`,
            `${anon} / Total Outstanding`,
            fbClients.get(key)?.outstanding ?? 0,
            bbClients.get(key)?.outstanding ?? 0,
          );
        }

        if (fbHasInvoices) {
          const invoiceKeys = [...new Set([...fbInvoices.keys(), ...bbInvoices.keys()])].sort();
          for (const key of invoiceKeys) {
            const fbInv = fbInvoices.get(key);
            const bbInv = bbInvoices.get(key);
            const label = fbInv?.label ?? bbInv?.label ?? key;
            const anon = redactor.alias("invoice", key);
            check(`${label} / Total`, `${anon} / Total`, fbInv?.total ?? 0, bbInv?.total ?? 0);
            check(`${label} / Paid`, `${anon} / Paid`, fbInv?.paid ?? 0, bbInv?.paid ?? 0);
            check(
              `${label} / Outstanding`,
              `${anon} / Outstanding`,
              fbInv?.outstanding ?? 0,
              bbInv?.outstanding ?? 0,
            );
            check(
              `${label} / Subtotal`,
              `${anon} / Subtotal`,
              fbInv?.subtotal ?? 0,
              bbInv?.subtotal ?? 0,
            );
            check(
              `${label} / Discount`,
              `${anon} / Discount`,
              fbInv?.discount ?? 0,
              bbInv?.discount ?? 0,
            );
            check(`${label} / Tax`, `${anon} / Tax`, fbInv?.tax ?? 0, bbInv?.tax ?? 0);
          }
        }
      }

      if (linesCompared === 0) {
        notCompared.push({
          reportType: bbType,
          period,
          currency,
          basis,
          reason: "none of its lines could be read",
        });
        continue;
      }
      reports.push({
        reportType: bbType,
        freshBooksEndpointId: fbType,
        runSourceId: run.source_id,
        period,
        currency,
        basis,
        linesCompared,
        linesUnread,
        note: runNote,
        differences: diffs,
      });
      allDifferences.push(...diffs);
    }
  }

  return { reports, notCompared, differences: allDifferences };
}

/** False only for same-money intentional differences (e.g. account/category names with equal debit and credit). */
export function countsAsDifference(d: ReportDifference): boolean {
  return !(d.category === "intentional_difference" && d.deltaMinor === 0);
}

/** What was compared and what wasn't, the same in both outputs: no names and no amounts. */
function coverageLines(result: ComparisonResult): string[] {
  const lines = result.reports.map((r) => {
    const diffCount = r.differences.filter(countsAsDifference).length;
    const nameDiffCount = r.differences.length - diffCount;
    return `${r.reportType} (${periodText(r.period)}, ${r.currency}, ${r.basis}): ${diffCount} difference(s)${nameDiffCount ? `, ${nameDiffCount} intentional name difference(s)` : ""}, ${r.linesCompared} line(s) compared${r.linesUnread ? `, ${r.linesUnread} line(s) couldn't be read` : ""}${r.note ? `. ${r.note}` : ""}`;
  });
  for (const n of result.notCompared) {
    const scope =
      n.period && n.currency
        ? ` (${periodText(n.period)}, ${n.currency}${n.basis ? `, ${n.basis}` : ""})`
        : "";
    lines.push(`${n.reportType}${scope}: not compared, because ${n.reason}`);
  }
  return [result.reports.length === 0 ? "Nothing was compared." : "What was compared:", ...lines];
}

/** How far apart, without giving a real amount away: with one side at zero the difference is one. */
export function shareableDelta(d: ReportDifference): string {
  if (d.deltaMinor === 0) return `${d.delta} ${d.currency}`;
  if (Number(d.bosBooksAmount) === 0) return "only in FreshBooks";
  if (Number(d.freshBooksAmount) === 0) return "only in BosBooks";
  return `${d.delta} ${d.currency}`;
}

/**
 * Formats a comparison for sharing: report, redacted line, kind of difference and delta only.
 * Contains no client/vendor/business names, no invoice numbers, and no real amounts.
 */
export function formatShareableComparison(result: ComparisonResult): string {
  const realDiffs = result.differences.filter(countsAsDifference);
  const nameDiffs = result.differences.filter((d) => !countsAsDifference(d));
  const formatLine = (d: ReportDifference) =>
    `- [${d.reportType}] (${periodText(d.period)}, ${d.currency}, ${d.basis}) | line: ${d.shareableLine} | kind: ${d.category.replaceAll("_", " ")} | diff: ${shareableDelta(d)}`;
  const lines: string[] = [];
  if (realDiffs.length > 0) {
    lines.push(
      `Found ${realDiffs.length} difference(s) (redacted for sharing: no names, invoice numbers, or real amounts):`,
      ...realDiffs.map(formatLine),
    );
  }
  if (nameDiffs.length > 0) {
    lines.push(
      "Intentional name differences (same money, not counted as differences; redacted for sharing: no names, invoice numbers, or real amounts):",
      ...nameDiffs.map(formatLine),
    );
  }
  return [...lines, ...coverageLines(result)].join("\n");
}

/** Formats the full local comparison showing both FreshBooks and BosBooks amounts. */
export function formatDetailedComparison(result: ComparisonResult): string {
  const realDiffs = result.differences.filter(countsAsDifference);
  const nameDiffs = result.differences.filter((d) => !countsAsDifference(d));
  const formatLine = (d: ReportDifference) =>
    `- [${d.reportType}] (${periodText(d.period)}, ${d.currency}, ${d.basis}) ${d.line}: FreshBooks ${d.freshBooksAmount} ${d.currency} vs BosBooks ${d.bosBooksAmount} ${d.currency} (diff ${d.delta} ${d.currency})${d.reason && `. ${d.reason}`}`;
  const lines: string[] = [];
  if (realDiffs.length > 0) {
    lines.push(`Found ${realDiffs.length} difference(s):`, ...realDiffs.map(formatLine));
  }
  if (nameDiffs.length > 0) {
    lines.push(
      "Intentional name differences (same money, not counted as differences):",
      ...nameDiffs.map(formatLine),
    );
  }
  return [...lines, ...coverageLines(result)].join("\n");
}
