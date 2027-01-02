import { AGING_RANGES } from "../../shared/receivables";
import type { CommandGroup, OptionSpec } from "../types";
import {
  archiveLifecycleActions,
  buildMappedQuery,
  COMMON_LIST_OPTIONS,
  endpointCommand,
  multipartUploadCommand,
  onlyInActiveView,
  resourceCrudCommands,
  resourceFilters,
} from "./crud";

const BILL_LIST_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_LIST_OPTIONS,
  {
    name: "status",
    type: "string",
    description: "Filter by one status, such as draft, unpaid, overdue, partial or paid",
  },
  { name: "vendor", type: "string", description: "Filter by vendor sourceId" },
  {
    name: "aging",
    type: "string",
    choices: AGING_RANGES.map((r) => r.key),
    description: "Filter by days past due",
  },
  { name: "from", type: "string", description: "Issue date start (YYYY-MM-DD)" },
  { name: "to", type: "string", description: "Issue date end (YYYY-MM-DD)" },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
];

const BILL_LIST_QUERY_MAP: Record<string, string> = {
  view: "view",
  query: "q",
  status: "status",
  vendor: "vendor",
  aging: "aging",
  from: "from",
  to: "to",
  currency: "currency",
  sort: "sort",
  dir: "dir",
};

const BILL_OPTIONS: readonly OptionSpec[] = [
  { name: "vendor", type: "string", description: "Vendor sourceId" },
  { name: "bill-number", type: "string", description: "Vendor bill number" },
  { name: "issue-date", type: "string", description: "Issue date (YYYY-MM-DD)" },
  { name: "due-date", type: "string", description: "Due date (YYYY-MM-DD)" },
  { name: "currency", type: "string", description: "3-letter currency code" },
  { name: "amount", type: "number", description: "Bill total amount" },
  { name: "notes", type: "string", description: "Bill notes", clearable: true },
  { name: "lines", type: "json", description: "Bill line items as JSON array" },
];

const BILL_MAP: Record<string, string> = {
  vendor: "vendorSourceId",
  "bill-number": "billNumber",
  "issue-date": "issueDate",
  "due-date": "dueDate",
  currency: "currencyCode",
  amount: "amount",
  notes: "notes",
  lines: "lines",
};

export const billsGroup: CommandGroup = {
  name: "bills",
  aliases: ["bill"],
  summary: "Manage vendor bills, attachments, scanning, bill payments and vendors",
  commands: [
    ...resourceCrudCommands({
      resource: "bills",
      singular: "bill",
      plural: "bills",
      listPath: "/api/bills/list",
      listOptions: BILL_LIST_OPTIONS,
      listQueryBuilder(ctx) {
        onlyInActiveView(ctx.options, ["aging"]);
        return buildMappedQuery(ctx.options, BILL_LIST_QUERY_MAP);
      },
      listEvery: "ids",
      listBulkKeys: ["review"],
      columns: [
        "sourceId",
        "billNumber",
        "vendorSourceId",
        "issueDate",
        "dueDate",
        "status",
        "currencyCode",
        "amount",
      ],
      createOptions: BILL_OPTIONS,
      createOptionMap: BILL_MAP,
      includeHistory: true,
      actions: archiveLifecycleActions("bill"),
    }),
    multipartUploadCommand({
      name: "upload",
      summary: "Upload a vendor bill document (PDF/image) prior to scanning or attaching",
      path: "/api/bills/uploads",
    }),
    endpointCommand({
      name: "scan",
      summary: "AI-scan an uploaded vendor bill document to extract fields",
      method: "POST",
      path: "/api/bills/scan",
      readOnly: true,
      options: [{ name: "file-id", type: "string", description: "Uploaded fileSourceId" }],
      bodyMap: { "file-id": "fileSourceId" },
    }),
    endpointCommand({
      name: "vendors-summary",
      summary: "List vendors with accounts-payable totals (/api/bills/vendors)",
      method: "GET",
      path: "/api/bills/vendors",
    }),
  ],
  subgroups: [
    {
      name: "files",
      summary: "Manage documents attached to a vendor bill",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List files attached to a bill",
          method: "GET",
          path: "/api/bills/:sourceId/files",
          args: [{ name: "sourceId", description: "Bill sourceId", required: true }],
        }),
        multipartUploadCommand({
          name: "upload",
          summary: "Attach a PDF or image to a bill",
          path: "/api/bills/:sourceId/files",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "file", description: "Local file path", required: true },
          ],
        }),
        endpointCommand({
          name: "download",
          summary: "Download a bill attachment",
          method: "GET",
          path: "/api/bills/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
          binary: true,
        }),
        endpointCommand({
          name: "link",
          summary: "Link an already-uploaded file to a bill",
          method: "POST",
          path: "/api/bills/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "delete",
          summary: "Remove an attachment from a bill",
          method: "DELETE",
          path: "/api/bills/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
        }),
      ],
    },
    {
      name: "payments",
      summary: "Manage payments made toward vendor bills",
      commands: resourceCrudCommands({
        resource: "billPayments",
        singular: "bill payment",
        plural: "bill payments",
        listOptions: resourceFilters("currency", "dates", "visibility"),
        columns: ["sourceId", "billSourceId", "date", "type", "currencyCode", "amount"],
        createOptions: [
          { name: "bill", type: "string", description: "Bill sourceId" },
          { name: "amount", type: "number", description: "Payment amount" },
          { name: "date", type: "string", description: "Paid date (YYYY-MM-DD)" },
          {
            name: "type",
            type: "string",
            description: "Payment method (e.g. Cash, Bank Transfer)",
          },
          { name: "currency", type: "string", description: "3-letter currency code" },
          { name: "note", type: "string", description: "Notes" },
        ],
        createOptionMap: {
          bill: "billSourceId",
          amount: "amount",
          date: "date",
          type: "type",
          currency: "currencyCode",
          note: "note",
        },
        includeHistory: true,
        actions: [
          {
            name: "link-bill",
            action: "link_bill",
            summary: "Link an unlinked bill payment to a vendor bill",
            options: [{ name: "bill", type: "string", description: "Bill sourceId" }],
            optionMap: { bill: "billSourceId" },
          },
          {
            name: "keep-supplier-credit",
            action: "keep_supplier_credit",
            summary: "Keep a bill payment as supplier credit",
          },
        ],
      }).filter((cmd) => cmd.name !== "update"),
    },
    {
      name: "vendors",
      summary: "Manage bill vendors (suppliers)",
      commands: resourceCrudCommands({
        resource: "billVendors",
        singular: "vendor",
        plural: "vendors",
        listOptions: resourceFilters("visibility"),
        columns: ["sourceId", "name", "email", "phone"],
        createOptions: [
          { name: "name", type: "string", description: "Vendor name" },
          { name: "email", type: "string", description: "Vendor email", clearable: true },
          { name: "phone", type: "string", description: "Vendor phone", clearable: true },
          { name: "currency", type: "string", description: "Currency code" },
        ],
        createOptionMap: {
          name: "name",
          email: "email",
          phone: "phone",
          currency: "currencyCode",
        },
        includeHistory: true,
        actions: archiveLifecycleActions("vendor"),
      }),
    },
  ],
};
