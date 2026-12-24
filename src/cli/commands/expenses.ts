import type { CommandGroup, OptionSpec } from "../types";
import {
  archiveLifecycleActions,
  buildMappedQuery,
  COMMON_PAGED_LIST_OPTIONS,
  endpointCommand,
  fetchAllResourcePages,
  resourceCrudCommands,
} from "./crud";

const EXPENSE_PAGE_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_PAGED_LIST_OPTIONS,
  { name: "category", type: "string", description: "Filter by expense category" },
  {
    name: "archived",
    type: "string",
    choices: ["include"],
    description: "Pass 'include' to include archived",
  },
  { name: "client", type: "string", description: "Filter by client sourceId" },
  {
    name: "billable",
    type: "string",
    choices: ["billable", "non-billable"],
    description: "Filter by billable state",
  },
  {
    name: "receipt",
    type: "string",
    choices: ["with-receipt", "no-receipt"],
    description: "Filter by receipt presence",
  },
  { name: "from", type: "string", description: "Start date (YYYY-MM-DD, dateFrom)" },
  { name: "to", type: "string", description: "End date (YYYY-MM-DD, dateTo)" },
  { name: "merchant", type: "string", description: "Filter by merchant/vendor" },
  { name: "exact", type: "boolean", description: "Require exact merchant match" },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
];

const EXPENSE_PAGE_QUERY_MAP: Record<string, string> = {
  view: "view",
  query: "q",
  category: "category",
  archived: "archived",
  client: "client",
  billable: "billable",
  receipt: "receipt",
  from: "dateFrom",
  to: "dateTo",
  merchant: "merchant",
  exact: "exact",
  currency: "currency",
  sort: "sort",
  dir: "dir",
  limit: "limit",
  offset: "offset",
  all: "all",
};

export const expensesGroup: CommandGroup = {
  name: "expenses",
  aliases: ["expense", "exp"],
  summary:
    "Manage business expenses, categories, receipts, AI categorization, drafts, recurring expenses and mileage",
  commands: [
    {
      name: "list",
      summary: "List or filter expenses",
      endpoints: [{ method: "GET", path: "/api/expenses" }],
      defaultColumns: [
        "source_id",
        "date",
        "vendor",
        "category_name",
        "currency_code",
        "amount",
        "billable",
        "status",
      ],
      options: [
        {
          name: "query",
          alias: "Q",
          type: "string",
          description: "Search vendor, notes or category",
        },
        { name: "vendor", type: "string", description: "Filter by vendor name" },
        { name: "category", type: "string", description: "Filter by category name or sourceId" },
        {
          name: "receipt",
          type: "string",
          choices: ["yes", "no"],
          description: "Filter by receipt presence",
        },
        { name: "client", type: "string", description: "Filter by clientSourceId" },
        { name: "project", type: "string", description: "Filter by projectSourceId" },
        {
          name: "include-archived",
          type: "boolean",
          description: "Include archived and deleted expenses",
        },
        { name: "page", type: "number", description: "1-indexed page number" },
        { name: "page-size", type: "number", description: "Rows per page" },
        { name: "limit", type: "number", description: "Maximum rows" },
        { name: "offset", type: "number", description: "Offset" },
        { name: "all", type: "boolean", description: "Fetch all pages automatically" },
      ],
      async run(ctx) {
        const query = buildMappedQuery(
          ctx.options,
          {
            query: "q",
            vendor: "vendor",
            category: "category",
            receipt: "receipt",
            client: "clientSourceId",
            project: "projectSourceId",
            "include-archived": "includeArchived",
            limit: "limit",
            offset: "offset",
          },
          {
            supportPagination: "page" in ctx.options || "page-size" in ctx.options,
            booleanStyle: "1",
          },
        );
        if (ctx.options.all === true) {
          return { data: await fetchAllResourcePages(ctx, "/api/expenses", query) };
        }
        return { data: await ctx.client.requestJson("GET", "/api/expenses", { query }) };
      },
    },
    endpointCommand({
      name: "page",
      summary: "List expenses using the paginated UI endpoint (/api/expenses/page)",
      method: "GET",
      path: "/api/expenses/page",
      options: EXPENSE_PAGE_OPTIONS,
      queryMap: EXPENSE_PAGE_QUERY_MAP,
      booleanQueryStyle: "1",
    }),
    endpointCommand({
      name: "get",
      summary: "Get a single expense by sourceId",
      method: "GET",
      path: "/api/expenses/:sourceId",
      args: [{ name: "sourceId", description: "Expense sourceId", required: true }],
    }),
    endpointCommand({
      name: "create",
      summary: "Record a new business expense (supports 1-step local --receipt upload)",
      method: "POST",
      path: "/api/expenses",
      options: [
        { name: "vendor", type: "string", description: "Vendor / merchant name" },
        { name: "amount", type: "number", description: "Expense amount" },
        { name: "date", type: "string", description: "Expense date (YYYY-MM-DD)" },
        { name: "currency", type: "string", description: "3-letter currency code" },
        { name: "category", type: "string", description: "Expense category sourceId" },
        { name: "notes", type: "string", description: "Notes / description" },
        { name: "client", type: "string", description: "Client sourceId (when billable)" },
        { name: "project", type: "string", description: "Project sourceId" },
        { name: "billable", type: "boolean", description: "Mark expense as billable to client" },
        { name: "personal", type: "boolean", description: "Mark expense as personal" },
        {
          name: "receipt-file",
          type: "string",
          description: "Already-uploaded receipt fileSourceId",
        },
        {
          name: "receipt",
          type: "string",
          description: "Local receipt file path to upload and attach in one step",
        },
      ],
      bodyMap: {
        vendor: "vendor",
        amount: "amount",
        date: "date",
        currency: "currencyCode",
        category: "categorySourceId",
        notes: "notes",
        client: "clientSourceId",
        project: "projectSourceId",
        billable: "billable",
        personal: "isPersonal",
        "receipt-file": "receiptFileSourceId",
      },
      async bodyTransform(ctx, body) {
        const localReceipt = ctx.options.receipt as string | undefined;
        if (localReceipt && !body.receiptFileSourceId && !ctx.global.dryRun) {
          const uploaded = await ctx.client.uploadMultipart<Record<string, unknown>>(
            "/api/files/upload",
            localReceipt,
            { fieldName: "file" },
          );
          const inner = (uploaded.data ?? uploaded) as Record<string, unknown>;
          const fileId = (inner.sourceId ?? inner.id) as string | undefined;
          if (fileId) body.receiptFileSourceId = fileId;
        }
        return body;
      },
    }),
    endpointCommand({
      name: "update",
      summary: "Update an existing expense by sourceId",
      method: "PUT",
      path: "/api/expenses/:sourceId",
      args: [{ name: "sourceId", description: "Expense sourceId", required: true }],
      options: [
        { name: "vendor", type: "string", description: "Vendor name" },
        { name: "amount", type: "number", description: "Amount" },
        { name: "date", type: "string", description: "Date (YYYY-MM-DD)" },
        { name: "currency", type: "string", description: "Currency code" },
        { name: "category", type: "string", description: "Category sourceId" },
        { name: "notes", type: "string", description: "Notes" },
        { name: "client", type: "string", description: "Client sourceId" },
        { name: "project", type: "string", description: "Project sourceId" },
        { name: "billable", type: "boolean", description: "Billable flag" },
        { name: "personal", type: "boolean", description: "Personal expense flag" },
        { name: "receipt-file", type: "string", description: "Uploaded receipt fileSourceId" },
      ],
      bodyMap: {
        vendor: "vendor",
        amount: "amount",
        date: "date",
        currency: "currencyCode",
        category: "categorySourceId",
        notes: "notes",
        client: "clientSourceId",
        project: "projectSourceId",
        billable: "billable",
        personal: "isPersonal",
        "receipt-file": "receiptFileSourceId",
      },
    }),
    endpointCommand({
      name: "delete",
      summary: "Delete an expense by sourceId",
      method: "DELETE",
      path: "/api/expenses/:sourceId",
      args: [{ name: "sourceId", description: "Expense sourceId", required: true }],
    }),
    endpointCommand({
      name: "bulk-update",
      summary: "Bulk update category, client, archive or delete across multiple expenses",
      method: "POST",
      path: "/api/expenses/bulk-update",
    }),
    endpointCommand({
      name: "mark-bill-payment",
      summary: "Convert or link an expense as a bill payment",
      method: "POST",
      path: "/api/expenses/mark-bill-payment",
    }),
    endpointCommand({
      name: "scan-receipt-status",
      summary: "Check whether AI receipt scanning is configured",
      method: "GET",
      path: "/api/expenses/scan-receipt",
    }),
    endpointCommand({
      name: "scan-receipt",
      summary: "Extract vendor, date, total and tax from an uploaded receipt fileSourceId",
      method: "POST",
      path: "/api/expenses/scan-receipt",
      options: [
        {
          name: "file-id",
          type: "string",
          description: "Uploaded fileSourceId from `files upload`",
        },
      ],
      bodyMap: { "file-id": "fileSourceId" },
    }),
    endpointCommand({
      name: "receipts-export",
      summary: "Export a ZIP archive of expense receipts in a date range",
      method: "POST",
      path: "/api/expenses/receipts-export",
      options: [
        { name: "start", type: "string", description: "Start date (YYYY-MM-DD)" },
        { name: "end", type: "string", description: "End date (YYYY-MM-DD)" },
        { name: "currency", type: "string", description: "Currency code" },
        { name: "include-archived", type: "boolean", description: "Include archived expenses" },
      ],
      bodyMap: {
        start: "start",
        end: "end",
        currency: "currency",
        "include-archived": "includeArchived",
      },
      binary: true,
    }),
    ...resourceCrudCommands({
      resource: "expenses",
      singular: "expense",
      plural: "expenses",
      includeHistory: true,
      actions: [
        {
          name: "resolve-duplicate",
          action: "resolve_duplicate",
          summary: "Resolve a duplicate expense pair",
        },
        ...archiveLifecycleActions("expense"),
      ],
    }).filter((c) => !["list", "get", "create", "update", "delete"].includes(c.name)),
  ],
  subgroups: [
    {
      name: "categories",
      summary: "Manage expense categories",
      commands: resourceCrudCommands({
        resource: "expenseCategories",
        singular: "expense category",
        plural: "expense categories",
        columns: ["sourceId", "category", "parentSourceId", "isCogs"],
        createOptions: [
          { name: "name", type: "string", description: "Category name" },
          { name: "parent-id", type: "string", description: "Parent category sourceId" },
          { name: "cogs", type: "boolean", description: "Cost of Goods Sold category" },
        ],
        createOptionMap: { name: "category", "parent-id": "parentSourceId", cogs: "isCogs" },
      }),
    },
    {
      name: "duplicates",
      summary: "Find, check and resolve duplicate expenses",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List suspected duplicate expense groups",
          method: "GET",
          path: "/api/expenses/duplicates",
        }),
        endpointCommand({
          name: "check",
          summary: "Check whether a candidate expense matches existing expenses",
          method: "POST",
          path: "/api/expenses/duplicates/check",
        }),
        endpointCommand({
          name: "batch",
          summary: "Batch-check multiple candidate expenses for duplicates",
          method: "POST",
          path: "/api/expenses/duplicates/batch",
        }),
      ],
    },
    {
      name: "drafts",
      summary: "Review, approve or delete email/receipt expense drafts",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List pending expense drafts",
          method: "GET",
          path: "/api/expenses/drafts",
        }),
        endpointCommand({
          name: "approve",
          summary: "Approve and save an expense draft",
          method: "POST",
          path: "/api/expenses/drafts/:sourceId",
          args: [{ name: "sourceId", description: "Draft sourceId", required: true }],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "delete",
          summary: "Discard an expense draft",
          method: "DELETE",
          path: "/api/expenses/drafts/:sourceId",
          args: [{ name: "sourceId", description: "Draft sourceId", required: true }],
        }),
      ],
    },
    {
      name: "ai",
      summary: "AI expense categorization status, suggestions, run and test",
      commands: [
        endpointCommand({
          name: "status",
          summary: "Check AI categorization configuration and status",
          method: "GET",
          path: "/api/expenses/ai/status",
        }),
        endpointCommand({
          name: "suggestions",
          summary: "List pending AI category suggestions for expenses",
          method: "GET",
          path: "/api/expenses/ai/suggestions",
        }),
        endpointCommand({
          name: "decide",
          summary: "Accept or dismiss an AI category suggestion for an expense",
          method: "POST",
          path: "/api/expenses/ai/suggestions/:expenseSourceId",
          args: [{ name: "expenseSourceId", description: "Expense sourceId", required: true }],
        }),
        endpointCommand({
          name: "run",
          summary: "Run AI categorization across uncategorized expenses",
          method: "POST",
          path: "/api/expenses/ai/run",
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "test",
          summary: "Test AI categorization on a sample vendor/description",
          method: "POST",
          path: "/api/expenses/ai/test",
        }),
      ],
    },
    {
      name: "recurring",
      summary: "Manage recurring expense schedules",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List recurring expenses",
          method: "GET",
          path: "/api/expenses/recurring",
          columns: [
            "sourceId",
            "vendor",
            "frequency",
            "nextDate",
            "currencyCode",
            "amount",
            "status",
          ],
        }),
        endpointCommand({
          name: "get",
          summary: "Get a recurring expense by sourceId",
          method: "GET",
          path: "/api/expenses/recurring/:sourceId",
          args: [{ name: "sourceId", description: "Recurring expense sourceId", required: true }],
        }),
        endpointCommand({
          name: "create",
          summary: "Create a recurring expense schedule",
          method: "POST",
          path: "/api/expenses/recurring",
        }),
        endpointCommand({
          name: "update",
          summary: "Update a recurring expense schedule",
          method: "PUT",
          path: "/api/expenses/recurring/:sourceId",
          args: [{ name: "sourceId", description: "Recurring expense sourceId", required: true }],
        }),
        endpointCommand({
          name: "delete",
          summary: "Delete a recurring expense schedule",
          method: "DELETE",
          path: "/api/expenses/recurring/:sourceId",
          args: [{ name: "sourceId", description: "Recurring expense sourceId", required: true }],
        }),
      ],
    },
    {
      name: "mileage",
      summary: "Track business mileage trips and mileage deduction rates",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List mileage trips",
          method: "GET",
          path: "/api/expenses/mileage",
          columns: ["source_id", "date", "purpose", "distance", "unit", "amount", "currency_code"],
        }),
        endpointCommand({
          name: "get",
          summary: "Get a mileage trip by sourceId",
          method: "GET",
          path: "/api/expenses/mileage/:sourceId",
          args: [{ name: "sourceId", description: "Mileage sourceId", required: true }],
        }),
        endpointCommand({
          name: "create",
          summary: "Log a new mileage trip",
          method: "POST",
          path: "/api/expenses/mileage",
        }),
        endpointCommand({
          name: "update",
          summary: "Update a mileage trip",
          method: "PUT",
          path: "/api/expenses/mileage/:sourceId",
          args: [{ name: "sourceId", description: "Mileage sourceId", required: true }],
        }),
        endpointCommand({
          name: "delete",
          summary: "Delete a mileage trip",
          method: "DELETE",
          path: "/api/expenses/mileage/:sourceId",
          args: [{ name: "sourceId", description: "Mileage sourceId", required: true }],
        }),
        endpointCommand({
          name: "preview",
          summary: "Preview mileage deduction amount for a distance and date",
          method: "POST",
          path: "/api/expenses/mileage/preview",
        }),
        endpointCommand({
          name: "rates",
          summary: "Get configured mileage deduction rates",
          method: "GET",
          path: "/api/expenses/mileage/rates",
        }),
        endpointCommand({
          name: "rates-set",
          summary: "Update mileage deduction rates",
          method: "PUT",
          path: "/api/expenses/mileage/rates",
        }),
      ],
    },
  ],
};
