import { randomUUID } from "node:crypto";
import { ONLINE_STATUSES } from "../../shared/online-payment-list";
import { encodePathSegment } from "../security";
import type { CommandContext, CommandGroup, OptionSpec } from "../types";
import { CliError, ExitCode } from "../types";
import {
  archiveLifecycleActions,
  buildMappedQuery,
  COMMON_LIST_OPTIONS,
  endpointCommand,
  getOrNull,
  onlyLookup,
  resourceCrudCommands,
  resourceFilters,
} from "./crud";
import type { Query, Row } from "./paging";

const PAYMENT_LIST_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_LIST_OPTIONS,
  { name: "client", type: "string", description: "Filter by client sourceId" },
  { name: "invoice", type: "string", description: "Filter by invoice sourceId" },
  {
    name: "client-or-invoice",
    type: "string",
    description: "Filter by text in the client name or invoice number (clientOrInvoice)",
  },
  { name: "method", type: "string", description: "Filter by payment method" },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
  { name: "from", type: "string", description: "Start payment date (YYYY-MM-DD, dateFrom)" },
  { name: "to", type: "string", description: "End payment date (YYYY-MM-DD, dateTo)" },
  { name: "checkout", type: "boolean", description: "Only checkout link payments" },
];

const PAYMENT_LIST_QUERY_MAP: Record<string, string> = {
  view: "view",
  query: "q",
  "client-or-invoice": "clientOrInvoice",
  method: "method",
  currency: "currency",
  from: "dateFrom",
  to: "dateTo",
  checkout: "checkout",
  sort: "sort",
  dir: "dir",
};

async function paymentSearchText(ctx: CommandContext): Promise<string | undefined> {
  const { invoice, client } = ctx.options as Record<string, string | undefined>;
  if (invoice !== undefined) {
    const id = encodePathSegment(invoice, "invoice");
    const found = await getOrNull<Row>(ctx, `/api/resources/invoices/${id}`);
    return found ? String(found.invoiceNumber ?? invoice) : undefined;
  }
  const rows = await getOrNull<Row[]>(ctx, "/api/clients/pick", { ids: client });
  const found = rows?.find((r) => r.sourceId === client);
  const hasBlankName = [found?.organization, found?.firstName, found?.lastName].some(
    (v) => typeof v === "string" && v !== "" && !v.trim(),
  );
  return found && !hasBlankName ? String(found.name) : undefined;
}

async function paymentListQuery(ctx: CommandContext): Promise<Query> {
  const query = buildMappedQuery(ctx.options, PAYMENT_LIST_QUERY_MAP);
  const byId = ctx.options.client !== undefined || ctx.options.invoice !== undefined;
  if (byId && query.clientOrInvoice === undefined) {
    query.clientOrInvoice = (await paymentSearchText(ctx))?.trim().slice(0, 200) || undefined;
  }
  return query;
}

const ONLINE_PAYMENT_LIST_OPTIONS: readonly OptionSpec[] = [
  { name: "query", alias: "Q", type: "string", description: "Free-text search query (q)" },
  {
    name: "status",
    type: "string",
    choices: ONLINE_STATUSES,
    description: "Filter by online payment status",
  },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
  { name: "from", type: "string", description: "Start date (YYYY-MM-DD, dateFrom)" },
  { name: "to", type: "string", description: "End date (YYYY-MM-DD, dateTo)" },
  { name: "dir", type: "string", choices: ["asc", "desc"], description: "Sort direction" },
];

const ONLINE_PAYMENT_QUERY_MAP: Record<string, string> = {
  query: "q",
  status: "status",
  currency: "currency",
  from: "dateFrom",
  to: "dateTo",
  dir: "dir",
};

const INCOME_TAB_LIST_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_LIST_OPTIONS,
  {
    name: "ids",
    type: "string",
    description:
      "Look up sourceIds (comma-separated, up to 500), in any view. Can't be combined with other filters",
  },
];

const INCOME_TAB_QUERY_MAP: Record<string, string> = {
  view: "view",
  query: "q",
  sort: "sort",
  dir: "dir",
  ids: "ids",
};

const PAYMENT_FIELDS: readonly OptionSpec[] = [
  { name: "invoice", type: "string", description: "Invoice sourceId" },
  { name: "client", type: "string", description: "Client sourceId" },
  { name: "amount", type: "number", description: "Payment amount" },
  { name: "date", type: "string", description: "Payment date (YYYY-MM-DD)" },
  {
    name: "type",
    type: "string",
    description: "Payment method (e.g. Bank Transfer, Cash, Credit Card)",
  },
  { name: "currency", type: "string", description: "3-letter currency code" },
  { name: "note", type: "string", description: "Payment note", clearable: true },
];

const IDS_MAX = 500;

function incomeTabQuery({ options }: CommandContext): Query {
  onlyLookup(options, "ids");
  const count = options.ids === undefined ? 0 : String(options.ids).split(",").length;
  if (count > IDS_MAX) {
    throw new CliError(`--ids takes up to ${IDS_MAX} sourceIds, got ${count}`, ExitCode.USAGE);
  }
  return buildMappedQuery(options, INCOME_TAB_QUERY_MAP);
}

function withInvoiceForGuard(_ctx: CommandContext, body: Record<string, unknown>) {
  const expected = body.expectedOutstanding ?? body.expected_outstanding;
  if (expected !== undefined && !(body.invoiceSourceId ?? body.invoiceid)) {
    throw new CliError(
      "--expected-outstanding needs --invoice: without an invoice there is no balance to check",
      ExitCode.USAGE,
    );
  }
  return body;
}

export const paymentsGroup: CommandGroup = {
  name: "payments",
  aliases: ["payment"],
  summary: "Record invoice payments, refunds, thank-you emails and list online payments",
  commands: [
    ...resourceCrudCommands({
      resource: "payments",
      singular: "payment",
      plural: "payments",
      listPath: "/api/payments/list",
      listOptions: PAYMENT_LIST_OPTIONS,
      listQueryBuilder: paymentListQuery,
      listEvery: { resource: "payments", fields: ["clientName", "invoiceNumber"] },
      listOnly: ({ client, invoice }) => ({
        clientSourceId: client as string | undefined,
        invoiceSourceId: invoice as string | undefined,
      }),
      columns: [
        "sourceId",
        "invoiceSourceId",
        "clientSourceId",
        "date",
        "type",
        "currencyCode",
        "amount",
      ],
      createOptions: [
        ...PAYMENT_FIELDS,
        {
          name: "expected-outstanding",
          type: "number",
          description:
            "Optimistic balance guard: fail with 409 if the invoice outstanding balance has changed (prevents duplicate payment races)",
        },
        {
          name: "send-notification",
          type: "boolean",
          description:
            "Email client payment receipt notification (--no-send-notification to suppress)",
        },
      ],
      updateOptions: PAYMENT_FIELDS,
      createOptionMap: {
        invoice: "invoiceSourceId",
        client: "clientSourceId",
        amount: "amount",
        date: "date",
        type: "type",
        currency: "currencyCode",
        note: "note",
        "expected-outstanding": "expectedOutstanding",
        "send-notification": "sendClientNotification",
      },
      bodyTransform: withInvoiceForGuard,
      includeHistory: true,
      actions: archiveLifecycleActions("payment"),
    }),
    endpointCommand({
      name: "refund-info",
      summary: "Check refund eligibility and remaining refundable amount for a payment",
      method: "GET",
      path: "/api/payments/:sourceId/refund",
      args: [{ name: "sourceId", description: "Payment sourceId", required: true }],
    }),
    endpointCommand({
      name: "refund",
      summary: "Issue a full or partial refund for an online (Stripe) payment",
      method: "POST",
      path: "/api/payments/:sourceId/refund",
      args: [{ name: "sourceId", description: "Payment sourceId", required: true }],
      options: [
        {
          name: "amount",
          type: "number",
          description: "Optional partial refund amount (omit for full refund)",
        },
        {
          name: "reason",
          type: "string",
          choices: ["duplicate", "fraudulent", "requested_by_customer"],
          description: "Stripe refund reason",
        },
        {
          name: "request-id",
          type: "string",
          description:
            "Idempotency requestId (auto-generated if omitted so retries cannot double-refund)",
        },
      ],
      bodyMap: { amount: "amount", reason: "reason", "request-id": "requestId" },
      bodyTransform(_ctx, body) {
        if (!body.requestId) {
          body.requestId = `ref_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
        }
        return body;
      },
    }),
    endpointCommand({
      name: "thank-you-preview",
      summary: "Preview the payment thank-you email for a payment",
      method: "GET",
      path: "/api/payments/:sourceId/thank-you",
      args: [{ name: "sourceId", description: "Payment sourceId", required: true }],
    }),
    endpointCommand({
      name: "thank-you-send",
      summary: "Send a payment thank-you email to the client",
      method: "POST",
      path: "/api/payments/:sourceId/thank-you",
      args: [{ name: "sourceId", description: "Payment sourceId", required: true }],
      options: [
        { name: "to", type: "string", description: "Recipient email" },
        { name: "subject", type: "string", description: "Email subject" },
        { name: "message", type: "string", description: "Email body" },
      ],
      bodyMap: { to: "to", subject: "subject", message: "message" },
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "online",
      summary: "List online payments (Stripe / PayPal)",
      method: "GET",
      path: "/api/online-payments/list",
      options: ONLINE_PAYMENT_LIST_OPTIONS,
      paging: { kind: "total", every: "ids" },
      queryMap: ONLINE_PAYMENT_QUERY_MAP,
      booleanQueryStyle: "1",
    }),
  ],
};

export const creditNotesGroup: CommandGroup = {
  name: "credit-notes",
  aliases: ["credits"],
  summary: "Manage client credit notes and credit refunds",
  commands: [
    ...resourceCrudCommands({
      resource: "creditNotes",
      singular: "credit note",
      plural: "credit notes",
      listPath: "/api/credit-notes/list",
      listOptions: INCOME_TAB_LIST_OPTIONS,
      listQueryBuilder: incomeTabQuery,
      listEvery: {},
      columns: [
        "sourceId",
        "creditNumber",
        "clientSourceId",
        "date",
        "status",
        "currencyCode",
        "amount",
      ],
      includeHistory: true,
      actions: [
        {
          name: "refund",
          action: "refund_credit",
          summary: "Refund a client credit note",
          options: [
            { name: "amount", type: "number", description: "Refund amount" },
            { name: "date", type: "string", description: "Refund date (YYYY-MM-DD)" },
            { name: "note", type: "string", description: "Note" },
          ],
          optionMap: { amount: "amount", date: "date", note: "note" },
        },
        {
          name: "delete-refund",
          action: "delete_refund",
          summary: "Delete a refund recorded against a credit note",
          options: [
            {
              name: "refund-id",
              type: "string",
              description: "Refund ID (from the credit note's refunds list)",
            },
          ],
          optionMap: { "refund-id": "refundId" },
        },
        ...archiveLifecycleActions("credit note"),
      ],
    }),
    endpointCommand({
      name: "print",
      summary: "Download combined printable HTML for up to 50 credit notes",
      method: "GET",
      path: "/api/credit-notes/print",
      options: [
        { name: "ids", type: "string", description: "Comma-separated credit note sourceIds" },
        {
          name: "auto-print",
          type: "boolean",
          description: "Include print dialog trigger (?print=1)",
        },
      ],
      queryMap: { ids: "ids", "auto-print": "print" },
      booleanQueryStyle: "1",
      binary: true,
      allowHtml: true,
    }),
  ],
};

export const otherIncomeGroup: CommandGroup = {
  name: "other-income",
  summary: "Record and manage non-invoice other income",
  commands: resourceCrudCommands({
    resource: "otherIncomes",
    singular: "other income entry",
    plural: "other income entries",
    listPath: "/api/other-income/list",
    listOptions: INCOME_TAB_LIST_OPTIONS,
    listQueryBuilder: incomeTabQuery,
    listEvery: {},
    listBulkKeys: ["past"],
    columns: ["sourceId", "date", "sourceName", "categoryName", "currencyCode", "amount"],
    createOptions: [
      { name: "source", type: "string", description: "Income source / payer" },
      { name: "amount", type: "number", description: "Amount" },
      { name: "date", type: "string", description: "Date (YYYY-MM-DD)" },
      { name: "currency", type: "string", description: "3-letter currency code" },
      { name: "category", type: "string", description: "Income category name", clearable: true },
      { name: "payment-type", type: "string", description: "Payment method", clearable: true },
      { name: "note", type: "string", description: "Notes", clearable: true },
    ],
    createOptionMap: {
      source: "source",
      amount: "amount",
      date: "date",
      currency: "currencyCode",
      category: "categoryName",
      "payment-type": "paymentType",
      note: "note",
    },
    includeHistory: true,
    actions: archiveLifecycleActions("other income entry"),
  }),
};

export const checkoutLinksGroup: CommandGroup = {
  name: "checkout-links",
  summary: "Create and manage hosted payment checkout links",
  commands: [
    ...resourceCrudCommands({
      resource: "checkoutLinks",
      singular: "checkout link",
      plural: "checkout links",
      listOptions: resourceFilters("status", "currency", "visibility"),
      columns: ["sourceId", "title", "status", "currencyCode", "amount"],
      includeHistory: true,
      actions: archiveLifecycleActions("checkout link"),
    }),
    endpointCommand({
      name: "share-link",
      summary: "Get the public share URL for a checkout link",
      method: "GET",
      path: "/api/checkout-links/:sourceId/share-link",
      args: [{ name: "sourceId", description: "Checkout link sourceId", required: true }],
    }),
  ],
};
