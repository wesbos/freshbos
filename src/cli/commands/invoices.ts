import type { CommandGroup, OptionSpec } from "../types";
import {
  archiveLifecycleActions,
  endpointCommand,
  multipartUploadCommand,
  resourceCrudCommands,
} from "./crud";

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
  { name: "po-number", type: "string", description: "Purchase order number" },
  { name: "notes", type: "string", description: "Invoice notes" },
  { name: "terms", type: "string", description: "Payment terms / bank instructions" },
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
            { name: "to", type: "string", description: "Recipient email address" },
            { name: "subject", type: "string", description: "Email subject" },
            { name: "message", type: "string", description: "Email message body" },
          ],
          optionMap: { to: "to", subject: "subject", message: "message" },
        },
        { name: "remind", action: "send_reminder", summary: "Send a payment reminder email" },
        {
          name: "share-link",
          action: "share_link",
          summary: "Create or fetch the client share link",
        },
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
      summary: "Download an invoice as a PDF file",
      method: "GET",
      path: "/api/invoices/:sourceId/pdf",
      args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
      binary: true,
    }),
    endpointCommand({
      name: "print",
      summary: "Download a combined print PDF for multiple invoices",
      method: "GET",
      path: "/api/invoices/print",
      options: [{ name: "ids", type: "string", description: "Comma-separated invoice sourceIds" }],
      queryMap: { ids: "ids" },
      binary: true,
    }),
    endpointCommand({
      name: "share-link-get",
      summary: "Get the public share link for an invoice",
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
      summary: "Inspect and configure AutoPay on an invoice",
      commands: [
        endpointCommand({
          name: "get",
          summary: "Get AutoPay status for an invoice",
          method: "GET",
          path: "/api/invoices/:sourceId/autopay",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        endpointCommand({
          name: "set",
          summary: "Enable, update or disable AutoPay on an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/autopay",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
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
          summary: "Initiate a card charge for an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/charge",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
        }),
        endpointCommand({
          name: "confirm",
          summary: "Confirm a 3DS / pending card charge on an invoice",
          method: "POST",
          path: "/api/invoices/:sourceId/charge/confirm",
          args: [{ name: "sourceId", description: "Invoice sourceId", required: true }],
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
