/**
 * Processing fees as expenses: Stripe and PayPal keep their fee before paying out, so without it the
 * books show more cash (and profit) than reached the bank. FreshBooks adds an expense for the fee of
 * each online payment (https://support.freshbooks.com/hc/en-us/articles/25362149006349).
 *
 * Off until the business switches it on (Settings → Payment Options), from that day on, so books
 * where the fees are entered another way don't count them twice. `feeExpensesFrom` is that day.
 *
 * Each online payment gets one expense once its fee is known, kept on the order as
 * `fee_expense_source_id`: a repeated event adds nothing, and an expense the owner deletes isn't
 * added again. A refund leaves it, as the gateways don't give the fee back.
 */
import { and, eq, gt, gte, like, or, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { expenseCategories, onlinePaymentOrders } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { isRecord } from "../app-helpers";
import { trackAutomaticChanges } from "../audit/record-changes";
import { addDays } from "../recurring/recurring";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { financialLockDate } from "../repositories/lock-date";
import { createTypedResource, inTransaction } from "../repositories/resources";
import { readSettings } from "../settings-store";
import { repairConvertedStripeFees } from "./stripe-fees";

/** Expenses added per run; the rest wait for the next alarm, right after. */
export const FEE_EXPENSE_BATCH = 200;
const BATCH_GAP_MS = 1_000;

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

/** The first payment date whose fee is recorded (YYYY-MM-DD), or null when it is switched off. */
export function feeExpensesFrom(db: DatabaseClient): string | null {
  const options = readSettings(db)["payment-options"] as Record<string, unknown> | undefined;
  const from = options?.feeExpensesFrom;
  return typeof from === "string" && from ? from.slice(0, 10) : null;
}

/**
 * The business's category for these fees: its own, else Bank Fees (a default category). A hidden one
 * is used only when there is no other, since its name can't be given to a new category.
 */
function feeCategory(db: DatabaseClient): string {
  const all = db
    .select({
      sourceId: expenseCategories.sourceId,
      category: expenseCategories.category,
      visibilityState: expenseCategories.visibilityState,
    })
    .from(expenseCategories)
    .orderBy(expenseCategories.id)
    .all();
  for (const visibility of [0, 2])
    for (const name of [
      /\b(merchant|processing|transaction)( account| processing)? fees?\b/i,
      /\bbank fees?\b/i,
    ]) {
      const found = all.find(
        (c) => (c.visibilityState ?? 0) === visibility && name.test(c.category ?? ""),
      );
      if (found) return found.sourceId;
    }
  const created = createTypedResource(db, "expenseCategories", { category: "Bank Fees" }) as {
    sourceId: string;
  };
  return created.sourceId;
}

/**
 * Adds the expense for online payments whose fee is known and not recorded yet, up to a batch.
 * Returns how many were added. Never throws: the payment is recorded whatever happens here, and the
 * next payment tries again.
 */
export function recordFeeExpenses(db: DatabaseClient, recordEvent?: RecordEvent): number {
  try {
    const from = feeExpensesFrom(db);
    if (!from) return 0;
    // Fees converted with an older rule are corrected before they go in the books.
    repairConvertedStripeFees(db);
    const lock = financialLockDate(db);
    // Stripe's fee can arrive after the period was locked: it goes on the first open day. When that
    // day is still to come, it waits for it (or for the books to be unlocked).
    const firstOpenDay = lock ? addDays(lock, 1) : null;
    const waits =
      firstOpenDay !== null && firstOpenDay > todayISO(loadReportBusinessInfo(db).timezone);
    const orders = db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          // Recorded by Freshbos: an imported payment's fee is in the import's own expenses.
          or(
            like(onlinePaymentOrders.sourceId, "stripe-%"),
            like(onlinePaymentOrders.sourceId, "paypal-%"),
          ),
          gte(
            onlinePaymentOrders.transactionDate,
            waits && firstOpenDay > from ? firstOpenDay : from,
          ),
          gt(sql`CAST(${onlinePaymentOrders.feeAmount} AS REAL)`, 0),
          sql`json_extract(${onlinePaymentOrders.rawJson}, '$.fee_expense_source_id') IS NULL`,
        ),
      )
      .orderBy(onlinePaymentOrders.id)
      .limit(FEE_EXPENSE_BATCH)
      .all();
    if (orders.length === 0) return 0;
    const categorySourceId = feeCategory(db);
    const audit = trackAutomaticChanges(db);
    let added = 0;
    for (const order of orders) {
      const paid = (order.transactionDate ?? "").slice(0, 10);
      try {
        // Each on its own: one fee that can't be recorded doesn't hold back the others.
        const expenseSourceId = inTransaction(db, () => {
          const expense = createTypedResource(db, "expenses", {
            vendor: order.gateway,
            categorySourceId,
            date: firstOpenDay && paid < firstOpenDay ? firstOpenDay : paid,
            amount: order.feeAmount,
            currencyCode: order.currencyCode,
            taxInclusive: true,
            notes: `${order.gateway} processing fee${order.chargeId ? ` (${order.chargeId})` : ""}`,
          }) as { sourceId: string };
          db.update(onlinePaymentOrders)
            .set({
              rawJson: {
                ...(isRecord(order.rawJson) ? order.rawJson : {}),
                fee_expense_source_id: expense.sourceId,
              },
            })
            .where(eq(onlinePaymentOrders.id, order.id))
            .run();
          return expense.sourceId;
        });
        audit.created("expenses", expenseSourceId);
        added += 1;
      } catch (err) {
        console.error(`[Freshbos] The fee of payment ${order.sourceId} wasn't recorded`, err);
      }
    }
    audit.record(recordEvent, "Processing fees", "payments");
    return added;
  } catch (err) {
    console.error("[Freshbos] Recording processing fees as expenses failed", err);
    return 0;
  }
}

/** Alarm step: the next batch. Returns when to run again (epoch ms), or null when none are left. */
export function runFeeExpensesStep(db: DatabaseClient, recordEvent?: RecordEvent): number | null {
  return recordFeeExpenses(db, recordEvent) < FEE_EXPENSE_BATCH ? null : Date.now() + BATCH_GAP_MS;
}
