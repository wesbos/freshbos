/**
 * "Add an account for it" under Accounting → Bank Reconciliation: gives a bank account or credit
 * card a ledger account of its own, so its matched transactions post there instead of to Cash
 * (src/server/repositories/ledger.ts). As in FreshBooks, a bank account becomes a sub-account of
 * Cash, and a card a sub-account of a liability account.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankConnections } from "../../db/schema";

import {
  loadChart,
  resolveRoleAccounts,
  SUB_ACCOUNT_PREFIX,
} from "../repositories/account-mapping";
import type { ChartAccount } from "../repositories/account-mapping";
import { ensureDefaultChartOfAccounts } from "../repositories/chart-of-accounts";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { createTypedResource, getResource, inTransaction } from "../repositories/resources";
import { isCreditAccount } from "../../shared/bank-account-type";

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

/**
 * The liability account cards (or loans) sit under. "Credit Cards" would also fit the Client credits
 * role, which looks for "credit" (account-mapping.ts), so a new one is named Cards Payable.
 */
const DEBT_PARENTS = {
  card: { name: "Cards Payable", fits: /\bcards?\b/i, firstNumber: 2100 },
  loan: { name: "Loans Payable", fits: /\bloans?\b/i, firstNumber: 2500 },
};

/** A loan or mortgage rather than a card: from Plaid's own type when it has one. */
function isLoan(conn: typeof bankConnections.$inferSelect): boolean {
  const raw = conn.rawJson as { plaidType?: unknown } | null;
  if (raw?.plaidType === "loan") return true;
  if (raw?.plaidType === "credit") return false;
  return /loan|mortgage|student|auto|home equity|heloc/i.test(conn.accountType ?? "");
}

function debtParent(db: DatabaseClient, conn: typeof bankConnections.$inferSelect) {
  const { name, fits, firstNumber } = DEBT_PARENTS[isLoan(conn) ? "loan" : "card"];
  const chart = loadChart(db).filter((a) => !a.parentSourceId);
  const existing = chart.find((a) => a.type === "liability" && !a.archived && fits.test(a.name));
  if (existing) return existing.sourceId;
  const taken = new Set(chart.map((a) => a.number));
  let number = firstNumber;
  while (taken.has(String(number))) number += 1;
  const created = createTypedResource(db, "journalEntryAccounts", {
    accountName: name,
    accountNumber: String(number),
    accountType: "liability",
    currencyCode: conn.currencyCode,
  }) as { sourceId: string };
  return created.sourceId;
}

/** The business's Cash account: what every payment and expense posts to. */
function cashAccount(db: DatabaseClient, chart: ChartAccount[]): string {
  const id = resolveRoleAccounts(chart).cash.accountSourceId;
  const cash = chart.find((a) => a.sourceId === id);
  if (!cash || cash.archived)
    throw httpError(409, "Add a Cash account to your chart of accounts first.");
  return cash.sourceId;
}

/** Creates the ledger account for a bank account or card and posts its transactions there. */
export function createBankLedgerAccount(db: DatabaseClient, connectionSourceId: string) {
  return inTransaction(db, () => {
    const conn = db
      .select()
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, connectionSourceId))
      .get();
    if (!conn) throw httpError(404, "Bank account not found");
    if (conn.accountSourceId)
      throw httpError(409, "This bank account already has an account in your chart of accounts.");
    ensureDefaultChartOfAccounts(db, loadReportBusinessInfo(db).baseCurrency);
    const parent = isCreditAccount(conn.accountType, conn.rawJson)
      ? debtParent(db, conn)
      : cashAccount(db, loadChart(db));
    const label = conn.accountName || conn.institutionName || "Bank account";
    const masked = conn.accountMask ? `${label} (${conn.accountMask})` : label;
    // Two accounts called Checking keep their own line in the reports: by their bank, else a number.
    const taken = new Set(
      loadChart(db).flatMap((a) => (a.parentSourceId === parent ? [a.name] : [])),
    );
    const named =
      conn.accountName && conn.institutionName ? `${conn.institutionName} ${masked}` : masked;
    let name = taken.has(masked) ? named : masked;
    for (let n = 2; taken.has(name); n++) name = `${named} ${n}`;
    const sub = createTypedResource(db, "journalEntrySubAccounts", {
      parentAccountSourceId: parent,
      name,
      currencyCode: conn.currencyCode,
    }) as { sourceId: string };
    db.update(bankConnections)
      .set({ accountSourceId: `${SUB_ACCOUNT_PREFIX}${sub.sourceId}` })
      .where(eq(bankConnections.sourceId, connectionSourceId))
      .run();
    return getResource(db, "bankConnections", connectionSourceId);
  });
}
