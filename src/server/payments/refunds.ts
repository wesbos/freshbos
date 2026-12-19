/**
 * Refunds of online (Stripe and PayPal) payments, as in FreshBooks: a payment made through Stripe
 * Checkout, charged to a saved card, or paid with PayPal can be refunded in full or in part from
 * Freshbos, and refunds made in the Stripe dashboard or in PayPal sync back through the webhooks.
 *
 * Like FreshBooks, the payment itself is updated: its amount drops by what was refunded (to 0.00 for
 * a full refund), so the invoice goes back to Partially Paid, Sent or Overdue and every balance and
 * report that reads payments follows. The refunds are kept on the payment's raw_json under
 * `stripe_refunds`, keyed by Stripe's refund id, with `refunded_amount` (what was already taken off
 * the payment) and `original_amount`. Only succeeded refunds lower the payment; a pending one still
 * counts against what can be refunded. Every sync recomputes from the full list of refunds, so a
 * webhook delivered twice, or a refund recorded both from the app and from its webhook, is counted
 * once. The gateway order (online_payment_orders) shows Paid, Partially Refunded or Refunded.
 *
 * Card Rounding (#523, #535, #546): a KWD 24.696 balance is charged 24.700, recorded as a 24.696
 * payment and 0.004 of Card Rounding income. A refund comes off the payment first; only what is
 * refunded past it (a full refund gives the client back 24.700) reverses the rounding income, which
 * drops to 0.000: the client got those fils back, so they were never income (Dr Other Income /
 * Cr Cash, like the payment's own reversal). A partial refund within the invoice part leaves it.
 *
 * Tips (#548): a USD 100.00 invoice paid with a 10.00 tip is charged 110.00, recorded as a 100.00
 * payment and 10.00 of Tips income. The same rule: a refund comes off the payment first, then the
 * rounding, then the tip, so a full refund drops the Tips income to 0.00 too. A partial refund stays
 * on the invoice part, as FreshBooks refunds a payment's amount, the invoice going back to unpaid.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoices, onlinePaymentOrders, otherIncomes, payments } from "../../db/schema";
import { todayISO } from "../../shared/business";
import {
  currencyMinor,
  formatCurrencyMinor,
  fromThousandths,
  storedMoney,
  toThousandths,
} from "../../shared/money";
import { isRecord } from "../app-helpers";
import { loadReportBusinessInfo } from "../repositories/business-info";
import {
  inTransaction,
  recomputeClientBalances,
  recomputeInvoiceBalances,
} from "../repositories/resources";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import {
  assertPaymentAmountChangeable,
  isRecordReconciled,
} from "../repositories/reconciliation-lock";
import { CARD_ROUNDING_CATEGORY, TIPS_CATEGORY } from "./unapplied-payment";
import type { StripeRefund } from "../stripe";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
type PaymentRow = typeof payments.$inferSelect;
type OrderRow = typeof onlinePaymentOrders.$inferSelect;

/** A refund as kept on the payment. */
export type PaymentRefund = {
  /** Stripe's refund id (re_…). */
  id: string;
  amount: string;
  status: string;
  reason: string | null;
  /** YYYY-MM-DD, in the business's timezone. */
  date: string;
  /** Where it was started: in Freshbos, or in Stripe or PayPal (seen through the webhook). */
  source: "freshbos" | "stripe" | "paypal";
  /** When it was made (ISO), for ordering an invoice's History. */
  at?: string | null;
  /**
   * The refund form's request id, for a refund made in Freshbos: a retry of the same request (its
   * response was lost) finds this refund and gets it back instead of refunding again.
   */
  requestId?: string | null;
};

const COUNTED = new Set(["succeeded"]);
/** Not refunded yet, but Stripe holds the amount for it: it can't be refunded again. */
const HELD = new Set(["succeeded", "pending", "requires_action"]);

export function paymentRefunds(rawJson: unknown): PaymentRefund[] {
  const list = isRecord(rawJson) ? rawJson.stripe_refunds : null;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (r): r is PaymentRefund => isRecord(r) && typeof r.id === "string" && r.id.length > 0,
  );
}

/** The Stripe order a payment came from, when it was paid online through Stripe. */
export function stripeOrderForPayment(
  db: DatabaseClient,
  paymentSourceId: string,
): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          eq(onlinePaymentOrders.paymentSourceId, paymentSourceId),
          eq(onlinePaymentOrders.gateway, "Stripe"),
        ),
      )
      .get() ?? null
  );
}

/**
 * True when one Stripe charge paid several invoices (the client portal's "Pay outstanding
 * invoices"). Its refunds can't be matched to one invoice, so they're recorded by hand.
 */
export function isSharedCharge(order: OrderRow): boolean {
  return isRecord(order.rawJson) && order.rawJson.shared_charge === true;
}

/** The PaymentIntent a Stripe order charged; null for an order without one. */
export function orderPaymentIntentId(order: OrderRow): string | null {
  const raw = isRecord(order.rawJson) ? order.rawJson : {};
  const pi = typeof raw.payment_intent === "string" ? raw.payment_intent : order.chargeId;
  return pi && pi.startsWith("pi_") ? pi : null;
}

/** The PayPal order a payment came from, when it was paid with PayPal. */
export function paypalOrderForPayment(
  db: DatabaseClient,
  paymentSourceId: string,
): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          eq(onlinePaymentOrders.paymentSourceId, paymentSourceId),
          eq(onlinePaymentOrders.gateway, "PayPal"),
        ),
      )
      .get() ?? null
  );
}

/** The PayPal order (and so the payment) of a capture. */
export function paypalOrderForCapture(db: DatabaseClient, captureId: string): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(eq(onlinePaymentOrders.chargeId, captureId), eq(onlinePaymentOrders.gateway, "PayPal")),
      )
      .get() ?? null
  );
}

/** The Stripe order (and so the payment) that charged a PaymentIntent. */
export function stripeOrderForPaymentIntent(
  db: DatabaseClient,
  paymentIntentId: string,
): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          eq(onlinePaymentOrders.chargeId, paymentIntentId),
          eq(onlinePaymentOrders.gateway, "Stripe"),
        ),
      )
      .get() ?? null
  );
}

type IncomeRow = typeof otherIncomes.$inferSelect;

/** The income a charge booked beside its payment, and the raw_json key that names the charge. */
const EXTRA_KINDS = [
  { category: CARD_ROUNDING_CATEGORY, key: "card_rounding", label: "Card Rounding" },
  { category: TIPS_CATEGORY, key: "tip", label: "Tips" },
] as const;
type ExtraKind = (typeof EXTRA_KINDS)[number];

/**
 * The income of one kind booked with a payment's charge, found by the charge it names
 * (`card_rounding.transaction_id` / `tip.transaction_id`, or the note `(Stripe pi_…)` of one booked
 * before that was kept); null if none.
 */
function extraIncomeFor(db: DatabaseClient, order: OrderRow, kind: ExtraKind): IncomeRow | null {
  // The PaymentIntent or PayPal capture: what the payment and its extras were recorded under.
  const tx = order.chargeId;
  if (!tx) return null;
  const rows = db
    .select()
    .from(otherIncomes)
    .where(eq(otherIncomes.categoryName, kind.category))
    .all();
  return (
    rows.find((r) => {
      if ((r.visibilityState ?? 0) === 1) return false;
      const meta = isRecord(r.rawJson) ? r.rawJson[kind.key] : null;
      // One charge can pay several invoices (the portal): the income is the invoice's own.
      if (isRecord(meta))
        return (
          meta.transaction_id === tx &&
          (!order.invoiceSourceId ||
            !meta.invoice_source_id ||
            meta.invoice_source_id === order.invoiceSourceId)
        );
      return (r.note ?? "").endsWith(` ${tx})`);
    }) ?? null
  );
}

/** The Card Rounding income booked with a payment's charge (#523, #535); null if none. */
export function cardRoundingIncomeFor(db: DatabaseClient, order: OrderRow): IncomeRow | null {
  return extraIncomeFor(db, order, EXTRA_KINDS[0]);
}

/** The Tips income booked with a payment's charge (#548); null if none. */
export function tipIncomeFor(db: DatabaseClient, order: OrderRow): IncomeRow | null {
  return extraIncomeFor(db, order, EXTRA_KINDS[1]);
}

/**
 * What a payment's charge booked beside it (#703): the tip and the Card Rounding, as charged (before
 * any refund). The client was charged the payment plus these.
 */
export function chargeExtrasFor(
  db: DatabaseClient,
  paymentSourceId: string,
): { tipMinor: number; roundingMinor: number } {
  const order =
    stripeOrderForPayment(db, paymentSourceId) ?? paypalOrderForPayment(db, paymentSourceId);
  if (!order) return { tipMinor: 0, roundingMinor: 0 };
  const booked = (kind: ExtraKind) => {
    const income = extraIncomeFor(db, order, kind);
    if (!income) return 0;
    const meta = isRecord(income.rawJson) ? income.rawJson[kind.key] : null;
    const original = isRecord(meta) ? (meta.original_amount as string | undefined) : undefined;
    return toThousandths(original ?? income.amount);
  };
  return { roundingMinor: booked(EXTRA_KINDS[0]), tipMinor: booked(EXTRA_KINDS[1]) };
}

export type RefundState = {
  paymentSourceId: string;
  invoiceSourceId: string | null;
  currency: string;
  /** What Stripe charged. */
  chargedMinor: number;
  refundedMinor: number;
  pendingMinor: number;
  refundableMinor: number;
  refunds: PaymentRefund[];
};

export function refundState(payment: PaymentRow, order: OrderRow): RefundState {
  const refunds = paymentRefunds(payment.rawJson);
  const chargedMinor = toThousandths(order.amount);
  const sum = (set: Set<string>) =>
    refunds.filter((r) => set.has(r.status)).reduce((s, r) => s + toThousandths(r.amount), 0);
  const refundedMinor = sum(COUNTED);
  const heldMinor = sum(HELD);
  return {
    paymentSourceId: payment.sourceId,
    invoiceSourceId: payment.invoiceSourceId,
    currency: (order.currencyCode || payment.currencyCode || "").toUpperCase(),
    chargedMinor,
    refundedMinor,
    pendingMinor: heldMinor - refundedMinor,
    refundableMinor: Math.max(0, chargedMinor - heldMinor),
    refunds,
  };
}

export function refundStateDto(state: RefundState) {
  return {
    paymentSourceId: state.paymentSourceId,
    invoiceSourceId: state.invoiceSourceId,
    currencyCode: state.currency,
    charged: fromThousandths(state.chargedMinor),
    refunded: fromThousandths(state.refundedMinor),
    pending: fromThousandths(state.pendingMinor),
    refundable: fromThousandths(state.refundableMinor),
    refunds: state.refunds,
  };
}

const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

function refundDate(refund: StripeRefund, timeZone: string): string {
  return todayISO(timeZone, refund.created ? new Date(refund.created * 1000) : new Date());
}

/**
 * Records Stripe's refunds of a payment and takes the newly refunded amount off it.
 *
 * `authoritative` means `incoming` is Stripe's full, current list (it may move a refund to any
 * status); otherwise it's one refund from a webhook, which never moves a finished refund back to
 * pending (webhooks can arrive out of order). Returns the refunds that succeeded in this call.
 * Throws (and changes nothing) when the invoice can't take the change, e.g. its overpayment credit
 * was already used, or the payment is in a finished bank reconciliation or dated in locked books.
 */
export function applyStripeRefunds(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  input: {
    payment: PaymentRow;
    order: OrderRow;
    incoming: StripeRefund[];
    authoritative: boolean;
    source: "freshbos" | "stripe" | "paypal";
    actor: string;
  },
): { newlyRefunded: PaymentRefund[]; state: RefundState } {
  return inTransaction(db, () => {
    // Read again inside the transaction: the caller's copy may predate an await.
    const payment =
      db.select().from(payments).where(eq(payments.sourceId, input.payment.sourceId)).get() ??
      input.payment;
    const order =
      db
        .select()
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.sourceId, input.order.sourceId))
        .get() ?? input.order;
    const { timezone } = loadReportBusinessInfo(db);
    const audit = trackAutomaticChanges(db);
    audit.watch("payments", payment.sourceId);
    audit.watch("invoices", payment.invoiceSourceId);
    const before = paymentRefunds(payment.rawJson);
    const byId = new Map(before.map((r) => [r.id, r]));
    const newlyRefunded: PaymentRefund[] = [];
    for (const incoming of input.incoming) {
      const prev = byId.get(incoming.id);
      let status = incoming.status;
      if (!input.authoritative && prev && TERMINAL.has(prev.status) && !TERMINAL.has(status))
        status = prev.status;
      const next: PaymentRefund = {
        id: incoming.id,
        amount: fromThousandths(toThousandths(incoming.amount)),
        status,
        reason: incoming.reason ?? prev?.reason ?? null,
        date: prev?.date ?? refundDate(incoming, timezone),
        source: prev?.source ?? input.source,
        at:
          prev?.at ??
          (incoming.created ? new Date(incoming.created * 1000) : new Date()).toISOString(),
        requestId: incoming.requestId ?? prev?.requestId ?? null,
      };
      if (COUNTED.has(next.status) && !COUNTED.has(prev?.status ?? "")) newlyRefunded.push(next);
      byId.set(next.id, next);
    }
    const refunds = [...byId.values()];
    const raw = isRecord(payment.rawJson) ? { ...payment.rawJson } : {};
    const prevAppliedMinor = toThousandths(raw.refunded_amount as string | undefined);
    const appliedMinor = refunds
      .filter((r) => COUNTED.has(r.status))
      .reduce((s, r) => s + toThousandths(r.amount), 0);
    const chargedMinor = toThousandths(order.amount);
    // The income the charge booked beside the payment (Card Rounding, then a tip) comes back only
    // once the refunds pass the invoice part: the charge is laid out payment, rounding, tip, and a
    // refund comes off it in that order. Worked out from the full list every time, so a webhook
    // delivered again changes nothing.
    const booked = EXTRA_KINDS.flatMap((kind) => {
      const income = extraIncomeFor(db, order, kind);
      if (!income) return [];
      const meta =
        isRecord(income.rawJson) && isRecord(income.rawJson[kind.key])
          ? (income.rawJson[kind.key] as Record<string, unknown>)
          : {};
      const bookedMinor = toThousandths(
        (meta.original_amount as string | undefined) ?? income.amount,
      );
      return [{ kind, income, meta, bookedMinor }];
    });
    let fromMinor = chargedMinor - booked.reduce((sum, e) => sum + e.bookedMinor, 0);
    const extras = booked.map((e) => {
      const from = fromMinor;
      fromMinor += e.bookedMinor;
      const refundedOf = (refundedMinor: number) =>
        Math.min(e.bookedMinor, Math.max(0, refundedMinor - from));
      const nowMinor = refundedOf(appliedMinor);
      const amountNowMinor = e.bookedMinor - nowMinor;
      return {
        ...e,
        refundedOf,
        nowMinor,
        amountNowMinor,
        changes: toThousandths(e.income.amount) !== amountNowMinor,
      };
    });
    const extrasRefunded = (refundedMinor: number) =>
      extras.reduce((sum, e) => sum + e.refundedOf(refundedMinor), 0);
    // What comes off the payment: the refunds, less the part that gives back the extras.
    const deltaMinor =
      appliedMinor -
      extrasRefunded(appliedMinor) -
      (prevAppliedMinor - extrasRefunded(prevAppliedMinor));
    // A payment in a finished bank reconciliation is locked: its amount can't drop. The webhook
    // acknowledges and notifies the owner; the app refuses before any money moves.
    if (deltaMinor !== 0) {
      assertPaymentAmountChangeable(db, payment.sourceId);
      // Same for a payment dated in locked books (Settings → Accounting).
      assertTransactionUnlocked(db, "payments", payment.sourceId);
    }
    // And for the rounding and tip income, which are reversed with it.
    for (const e of extras) {
      if (!e.changes) continue;
      if (isRecordReconciled(db, "otherIncomes", e.income.sourceId))
        throw Object.assign(
          new Error(
            `This payment's ${e.kind.label} income is in a finished reconciliation. Undo the reconciliation first.`,
          ),
          { status: 409 },
        );
      assertTransactionUnlocked(db, "otherIncomes", e.income.sourceId);
      audit.watch("otherIncomes", e.income.sourceId);
    }
    const amountMinor = Math.max(0, toThousandths(payment.amount) - deltaMinor);
    const currency = (payment.currencyCode || order.currencyCode || "").toUpperCase();
    raw.stripe_refunds = refunds;
    raw.refunded_amount = fromThousandths(appliedMinor);
    if (raw.original_amount === undefined)
      raw.original_amount = fromThousandths(toThousandths(order.amount));
    // In the currency's own decimals, as payments are stored (KWD 0.000, USD 0.00, #460).
    const amountText = storedMoney(fromThousandths(amountMinor), currency);
    raw.amount = { amount: amountText, code: currency };
    db.update(payments)
      .set({ amount: amountText, rawJson: raw })
      .where(eq(payments.sourceId, payment.sourceId))
      .run();

    for (const e of extras) {
      if (!e.changes) continue;
      const incomeRaw = isRecord(e.income.rawJson) ? e.income.rawJson : {};
      const incomeCurrency = (e.income.currencyCode || currency).toUpperCase();
      // In the currency's own decimals, as it was booked (KWD 0.000, HUF 0.00).
      const incomeAmount = formatCurrencyMinor(
        currencyMinor(fromThousandths(e.amountNowMinor), incomeCurrency),
        incomeCurrency,
      );
      db.update(otherIncomes)
        .set({
          amount: incomeAmount,
          rawJson: {
            ...incomeRaw,
            amount: { amount: incomeAmount, code: incomeCurrency },
            [e.kind.key]: {
              ...e.meta,
              original_amount: fromThousandths(e.bookedMinor),
              refunded_amount: fromThousandths(e.nowMinor),
            },
          },
        })
        .where(eq(otherIncomes.sourceId, e.income.sourceId))
        .run();
    }

    const orderStatus =
      appliedMinor <= 0 ? "paid" : appliedMinor >= chargedMinor ? "refunded" : "partially_refunded";
    const orderRaw = isRecord(order.rawJson) ? order.rawJson : {};
    db.update(onlinePaymentOrders)
      .set({
        status: orderStatus,
        rawJson: { ...orderRaw, refunded_amount: fromThousandths(appliedMinor) },
      })
      .where(eq(onlinePaymentOrders.sourceId, order.sourceId))
      .run();

    if (deltaMinor !== 0) {
      // Recompute even for a deleted payment's invoice: it simply no longer counts.
      if (payment.invoiceSourceId) recomputeInvoiceBalances(db, payment.invoiceSourceId);
      else if (payment.clientSourceId) recomputeClientBalances(db, payment.clientSourceId);
    }
    const inv = payment.invoiceSourceId
      ? db.select().from(invoices).where(eq(invoices.sourceId, payment.invoiceSourceId)).get()
      : undefined;
    for (const r of newlyRefunded) {
      recordEvent("payments.refunded", input.actor, {
        paymentSourceId: payment.sourceId,
        invoiceSourceId: payment.invoiceSourceId,
        invoiceNumber: inv?.invoiceNumber ?? null,
        organization: inv?.organization ?? null,
        refundId: r.id,
        amount: r.amount,
        currencyCode: currency,
        full: orderStatus === "refunded",
        source: r.source,
      });
    }
    // The audit trail: the payment's lower amount and the invoice's balance, through the gateway.
    // A refund staff made in Freshbos also names them (the event's userSourceId).
    const gatewayName =
      input.source === "paypal" || order.gateway === "PayPal" ? "PayPal" : "Stripe";
    audit.record(recordEvent, gatewayName, input.actor);
    const updated = db.select().from(payments).where(eq(payments.sourceId, payment.sourceId)).get();
    return {
      newlyRefunded,
      state: refundState(updated ?? payment, { ...order, amount: order.amount }),
    };
  });
}
