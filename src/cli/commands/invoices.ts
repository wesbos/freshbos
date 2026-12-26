import { randomUUID } from "node:crypto";
import { formatSafeJsonParseError } from "../security";
import { AGING_RANGES } from "../../shared/receivables";
import type { CommandContext, CommandGroup, OptionSpec } from "../types";
import { CliError, ExitCode } from "../types";
import {
  archiveLifecycleActions,
  buildMappedQuery,
  COMMON_LIST_OPTIONS,
  endpointCommand,
  multipartUploadCommand,
  onlyInActiveView,
  onlyLookup,
  resourceCrudCommands,
} from "./crud";
import type { Query } from "./paging";

const INVOICE_LIST_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_LIST_OPTIONS,
  {
    name: "status",
    type: "string",
    description:
      "Filter by one status, such as draft, sent, viewed, partially paid, deposit paid, paid or overdue",
  },
  { name: "client", type: "string", description: "Filter by client sourceId" },
  { name: "template", type: "string", description: "Filter by recurring template sourceId" },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
  { name: "from", type: "string", description: "Issue date start (YYYY-MM-DD)" },
  { name: "to", type: "string", description: "Issue date end (YYYY-MM-DD)" },
  {
    name: "bucket",
    type: "string",
    choices: ["overdue", "outstanding", "draft"],
    description:
      "Filter by KPI bucket (overdue, outstanding, draft), in the --kpi-currency currency only",
  },
  {
    name: "aging",
    type: "string",
    choices: AGING_RANGES.map((r) => r.key),
    description: "Filter by aging bucket, in the --kpi-currency currency only",
  },
  {
    name: "kpi-currency",
    type: "string",
    description:
      "Currency for the summary totals, --bucket and --aging (default: the business currency)",
  },
  { name: "owed", type: "boolean", description: "Only invoices with an outstanding balance" },
  {
    name: "numbers",
    type: "string",
    description:
      "Look up exact invoice numbers (comma-separated, up to 1000). Can't be combined with other filters. Returns only the columns the table shows",
  },
  {
    name: "any-status",
    type: "boolean",
    description: "With --numbers: archived and deleted invoices too",
  },
];

const INVOICE_LIST_QUERY_MAP: Record<string, string> = {
  view: "view",
  query: "q",
  status: "status",
  client: "client",
  template: "template",
  currency: "currency",
  from: "from",
  to: "to",
  bucket: "bucket",
  aging: "aging",
  "kpi-currency": "kpiCurrency",
  sort: "sort",
  dir: "dir",
  owed: "owed",
  numbers: "numbers",
  "any-status": "anyStatus",
};

const NUMBERS_COLUMNS = [
  "sourceId",
  "invoiceNumber",
  "clientSourceId",
  "visibilityState",
  "currencyCode",
  "amount",
  "outstanding",
];
const NUMBERS_MAX = 1000;

function parseInvoiceNumbers(value: string): unknown[] {
  const text = value.trim();
  let numbers: unknown = text.split(",").flatMap((s) => s.trim() || []);
  if (text.startsWith("[")) {
    try {
      numbers = JSON.parse(text);
    } catch (err) {
      throw new CliError(formatSafeJsonParseError(err, "--numbers"), ExitCode.USAGE);
    }
  }
  const list = numbers as unknown[];
  if (list.length === 0 || list.length > NUMBERS_MAX) {
    throw new CliError(
      `--numbers takes 1 to ${NUMBERS_MAX} invoice numbers, got ${list.length}`,
      ExitCode.USAGE,
    );
  }
  return list;
}

function invoiceListQuery({ options }: CommandContext): Query {
  const query = buildMappedQuery(options, INVOICE_LIST_QUERY_MAP);
  if (options.numbers !== undefined) {
    onlyLookup(options, "numbers", ["any-status"]);
    return { ...query, numbers: JSON.stringify(parseInvoiceNumbers(String(options.numbers))) };
  }
  if (options["any-status"]) {
    throw new CliError("--any-status only works with --numbers", ExitCode.USAGE);
  }
  onlyInActiveView(options, ["status", "client", "currency", "from", "to", "bucket", "aging"]);
  if (options.owed && query.to === undefined) query.to = "9999-12-31";
  return query;
}

const INVOICE_OPTIONS: readonly OptionSpec[] = [
  { name: "client", type: "string", description: "Client sourceId" },
  {
    name: "invoice-number",
    type: "string",
    description: "Invoice number (auto-generated if omitted)",
  },
  { name: "create-date", type: "string", description: "Issue date (YYYY-MM-DD)" },
  { name: "due-date", type: "string", description: "Due date (YYYY-MM-DD)" },
  { name: "currency", type: "string", description: "3-letter currency code" },
  { name: "status", type: "string", description: "Initial status (draft, sent)" },
  { name: "po-number", type: "string", description: "Purchase order number", clearable: true },
  { name: "notes", type: "string", description: "Invoice notes", clearable: true },
  {
    name: "terms",
    type: "string",
    description: "Payment terms / bank instructions",
    clearable: true,
  },
  { name: "lines", type: "json", description: "Line items as JSON array" },
];

const INVOICE_MAP: Record<string, string> = {
  client: "clientSourceId",
  "invoice-number": "invoiceNumber",
  "create-date": "createDate",
  "due-date": "dueDate",
  currency: "currencyCode",
  status: "status",
  "po-number": "poNumber",
  notes: "notes",
  terms: "terms",
  lines: "lines",
};

export const invoicesGroup: CommandGroup = {
  name: "invoices",
  aliases: ["invoice", "inv"],
  summary: "Create, edit, send, print, download PDF, charge, autopay and manage invoices",
  commands: [
    ...resourceCrudCommands({
      resource: "invoices",
      singular: "invoice",
      plural: "invoices",
      listPath: "/api/invoices/list",
      listOptions: INVOICE_LIST_OPTIONS,
      listQueryBuilder: invoiceListQuery,
      listEvery: { resource: "invoices", fields: ["clientName"] },
      listColumns: (options) => (options.numbers === undefined ? undefined : NUMBERS_COLUMNS),
      listBulkKeys: ["recent"],
      columns: [
        "sourceId",
        "invoiceNumber",
        "clientSourceId",
        "createDate",
        "dueDate",
        "status",
        "currencyCode",
        "amount",
        "outstanding",
      ],
      createOptions: INVOICE_OPTIONS,
      createOptionMap: INVOICE_MAP,
      includeHistory: true,
      actions: [
        {
          name: "mark-sent",
          action: "mark_sent",
          summary: "Mark a draft invoice as sent (no email)",
        },
        {
          name: "send",
          action: "send_by_email",
          summary: "Email an invoice to the client",
          options: [
            {
              name: "to",
              type: "string",
              description: "Recipient email address",
            },
            { name: "subject", type: "string", description: "Email subject" },
            { name: "message", type: "string", description: "Email message body" },
          ],
          optionMap: { to: "to", subject: "subject", message: "message" },
        },
        { name: "remind", action: "send_reminder", summary: "Send a payment reminder email" },
        {
          name: "duplicate",
          action: "duplicate",
          summary: "Duplicate an invoice into a new draft",
        },
        {
          name: "apply-credit",
          action: "apply_credit",
          summary: "Apply a client credit note to an invoice",
          options: [
            { name: "credit-note", type: "string", description: "Credit note sourceId" },
            { name: "amount", type: "number", description: "Amount to apply" },
            { name: "date", type: "string", description: "Application date (YYYY-MM-DD)" },
          ],
          optionMap: {
            "credit-note": "creditNoteSourceId",
            amount: "amount",
            date: "date",
          },
        },
        ...archiveLifecycleActions("invoice"),
      ],
    }),
    endpointCommand({
      name: "next-number",
      summary: "Preview the next automatic invoice number",
      method: "GET",
      path: "/api/invoices/next-number",
    }),
    endpointCommand({
      name: "bulk",
      summary: "Bulk archive, restore or delete multiple invoices",
      method: "POST",
      path: "/api/invoices/bulk",
      options: [
        {
          name: "action",
          type: "string",
          choices: ["archive", "restore", "delete"],
          description: "Bulk action",
        },
        { name: "ids", type: "array", description: "Invoice sourceId (repeatable)" },
      ],
      bodyMap: { action: "action", ids: "sourceIds" },
    }),
    endpointCommand({
      name: "pdf",
      summary: "Download an invoice as a binary PDF file",
      method: "GET",
      path: "/api/invoices/:sourceId/pdf",
      args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
      staticQuery: { download: "1" },
      binary: true,
    }),
    endpointCommand({
      name: "print",
      summary: "Download combined printable HTML for up to 50 invoices",
      method: "GET",
      path: "/api/invoices/print",
      options: [
        { name: "ids", type: "string", description: "Comma-separated invoice sourceIds" },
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
    endpointCommand({
      name: "share-link",
      aliases: ["share-link-get"],
      summary: "Get the public client share link for an invoice (does not mark drafts as sent)",
      method: "GET",
      path: "/api/invoices/:sourceId/share-link",
      args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
    }),
    endpointCommand({
      name: "client-view",
      summary: "Preview the client-facing view payload for an invoice",
      method: "GET",
      path: "/api/invoices/:sourceId/client-view",
      args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
    }),
  ],
  subgroups: [
    {
      name: "comments",
      summary: "Read and post comments on an invoice",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List comments on an invoice",
          method: "GET",
          path: "/api/invoices/:sourceId/comments",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        endpointCommand({
          name: "add",
          summary: "Add a comment to an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/comments",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
          options: [{ name: "body", type: "string", description: "Comment text" }],
          bodyMap: { body: "body" },
        }),
      ],
    },
    {
      name: "attachments",
      summary: "Manage files attached to an invoice",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List attachments on an invoice",
          method: "GET",
          path: "/api/invoices/:sourceId/attachments",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        multipartUploadCommand({
          name: "upload",
          summary: "Attach a PDF or image file to an invoice",
          path: "/api/invoices/:sourceId/attachments",
          args: [
            { name: "sourceId", description: "Invoice sourceId", required: true },
            { name: "file", description: "Local file path", required: true },
          ],
        }),
        endpointCommand({
          name: "download",
          summary: "Download an invoice attachment",
          method: "GET",
          path: "/api/invoices/:sourceId/attachments/:fileSourceId",
          args: [
            { name: "sourceId", description: "Invoice sourceId", required: true },
            { name: "fileSourceId", description: "Attachment file sourceId", required: true },
          ],
          binary: true,
        }),
        endpointCommand({
          name: "delete",
          summary: "Remove an attachment from an invoice",
          method: "DELETE",
          path: "/api/invoices/:sourceId/attachments/:fileSourceId",
          args: [
            { name: "sourceId", description: "Invoice sourceId", required: true },
            { name: "fileSourceId", description: "Attachment file sourceId", required: true },
          ],
        }),
      ],
    },
    {
      name: "autopay",
      summary: "Inspect AutoPay status or retry charging a client's card on an invoice",
      commands: [
        endpointCommand({
          name: "get",
          summary: "Get AutoPay status for an invoice",
          method: "GET",
          path: "/api/invoices/:sourceId/autopay",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        endpointCommand({
          name: "retry",
          summary: "Retry charging the client's saved card via AutoPay (charges the card)",
          method: "POST",
          path: "/api/invoices/:sourceId/autopay",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
          sendEmptyObject: true,
        }),
      ],
    },
    {
      name: "charge",
      summary: "Charge a client's card or inspect pending/PayPal charges for an invoice",
      commands: [
        endpointCommand({
          name: "status",
          summary: "Get charge readiness / saved cards for an invoice",
          method: "GET",
          path: "/api/invoices/:sourceId/charge",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        endpointCommand({
          name: "run",
          summary: "Initiate a card charge PaymentIntent for an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/charge",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
          options: [
            { name: "amount", type: "number", description: "Optional partial charge amount" },
            {
              name: "request-id",
              type: "string",
              description: "Idempotency requestId (auto-generated UUID if omitted)",
            },
            {
              name: "save-card",
              type: "boolean",
              description: "Save the card on file for future charges",
            },
          ],
          bodyMap: {
            amount: "amount",
            "request-id": "requestId",
            "save-card": "saveCard",
          },
          bodyTransform(_ctx, body) {
            if (!body.requestId) {
              body.requestId = `chg_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
            }
            return body;
          },
        }),
        endpointCommand({
          name: "confirm",
          summary: "Confirm a 3DS / pending card charge on an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/charge/confirm",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
          options: [
            {
              name: "payment-intent",
              type: "string",
              description: "Stripe PaymentIntent ID (pi_...)",
            },
          ],
          bodyMap: { "payment-intent": "paymentIntentId" },
        }),
        endpointCommand({
          name: "pending",
          summary: "Record or reconcile a pending payment on an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/charge/pending",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        endpointCommand({
          name: "paypal-hold-get",
          summary: "Check PayPal hold status on an invoice",
          method: "GET",
          path: "/api/invoices/:sourceId/charge/paypal-hold",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        endpointCommand({
          name: "paypal-hold",
          summary: "Manage a PayPal payment hold on an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/charge/paypal-hold",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
      ],
    },
  ],
};
