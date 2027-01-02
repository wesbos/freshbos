import type { CommandDef, CommandGroup, OptionSpec } from "../types";
import { CliError, ExitCode } from "../types";
import { camelizeKeys } from "./camel-keys";
import {
  archiveLifecycleActions,
  buildMappedQuery,
  COMMON_LIST_OPTIONS,
  endpointCommand,
  resourceCrudCommands,
  resourceFilters,
} from "./crud";
import { fetchList, PAGING_OPTIONS } from "./paging";

const EXPENSE_PAGE_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_LIST_OPTIONS,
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
};

const EXPENSE_COLUMNS = [
  "sourceId",
  "date",
  "vendor",
  "categoryName",
  "currencyCode",
  "amount",
  "billable",
  "status",
];

function withReceiptUpload(create: CommandDef): CommandDef {
  return {
    ...create,
    async run(ctx) {
      const receipt = ctx.options.receipt as string | undefined;
      if (receipt === undefined) return create.run(ctx);
      if (ctx.options["receipt-file"] !== undefined) {
        throw new CliError("Pass --receipt or --receipt-file, not both", ExitCode.USAGE);
      }
      const upload = await ctx.client.uploadMultipart<Record<string, unknown>>(
        "/api/files/upload",
        receipt,
        { fieldName: "file" },
      );
      if (ctx.global.dryRun) {
        const result = await create.run(ctx);
        return { data: { ...(result?.data as object), receiptUpload: upload } };
      }
      const fileId = (upload.data as { sourceId: string }).sourceId;
      try {
        return await create.run({
          ...ctx,
          options: { ...ctx.options, "receipt-file": fileId },
          explicitOptions: new Set([...ctx.explicitOptions, "receipt-file"]),
        });
      } catch (err) {
        const refused = err instanceof CliError && (err.status ?? 500) < 500;
        const removed =
          refused &&
          (await ctx.client.requestJson("DELETE", `/api/files/${encodeURIComponent(fileId)}`).then(
            () => true,
            () => false,
          ));
        ctx.io.stderr(
          removed
            ? "The expense was not created, so the uploaded receipt was removed.\n"
            : `The receipt was uploaded as ${fileId}. If no expense uses it, remove it with: bosbooks files delete ${fileId}\n`,
        );
        throw err;
      }
    },
  };
}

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
      defaultColumns: EXPENSE_COLUMNS,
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
        { name: "include-archived", type: "boolean", description: "Include archived expenses" },
        ...PAGING_OPTIONS,
      ],
      async run(ctx) {
        const query = buildMappedQuery(ctx.options, {
          query: "q",
          vendor: "vendor",
          category: "category",
          client: "clientSourceId",
          project: "projectSourceId",
          "include-archived": "includeArchived",
        });
        if (ctx.options.receipt !== undefined) query.receipt = ctx.options.receipt === "yes";
        return {
          data: camelizeKeys(await fetchList(ctx, "/api/expenses", query, { kind: "whole" })),
        };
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
      queryTransform(ctx, query) {
        if (ctx.options.exact && ctx.options.merchant === undefined) {
          throw new CliError("--exact needs --merchant", ExitCode.USAGE);
        }
        return query;
      },
      paging: { kind: "total", every: "ids" },
      responseTransform: camelizeKeys,
      columns: EXPENSE_COLUMNS,
      bulkKeys: ["recent", "merchants", "categoryUsage"],
    }),
    endpointCommand({
      responseTransform: camelizeKeys,
      name: "get",
      summary: "Get a single expense by sourceId",
      method: "GET",
      path: "/api/expenses/:sourceId",
      args: [{ name: "sourceId", description: "Expense sourceId", required: true }],
    }),
    withReceiptUpload(
      endpointCommand({
        responseTransform: camelizeKeys,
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
      }),
    ),
    endpointCommand({
      responseTransform: camelizeKeys,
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
        { name: "category", type: "string", description: "Category sourceId", clearable: true },
        { name: "notes", type: "string", description: "Notes", clearable: true },
        { name: "client", type: "string", description: "Client sourceId", clearable: true },
        { name: "project", type: "string", description: "Project sourceId", clearable: true },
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
      readOnly: true,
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
      readOnly: true,
      options: [
        {
          name: "start",
          type: "string",
          description: "Start date (YYYY-MM-DD)",
        },
        {
          name: "end",
          type: "string",
          description: "End date (YYYY-MM-DD)",
        },
        { name: "currency", type: "string", description: "Currency code" },
        {
          name: "include-archived",
          type: "boolean",
          description:
            "Include archived expenses (the default; --no-include-archived leaves them out)",
        },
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
        listOptions: resourceFilters("visibility"),
        columns: ["sourceId", "category", "parentSourceId", "isCogs"],
        createOptions: [
          { name: "name", type: "string", description: "Category name" },
          {
            name: "parent-id",
            type: "string",
            description: "Parent category sourceId",
            clearable: true,
          },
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
          responseTransform: camelizeKeys,
        }),
        endpointCommand({
          name: "check",
          summary: "Check whether a candidate expense matches existing expenses",
          method: "POST",
          path: "/api/expenses/duplicates/check",
          readOnly: true,
        }),
        endpointCommand({
          name: "batch",
          summary: "Batch-check multiple candidate expenses for duplicates",
          method: "POST",
          path: "/api/expenses/duplicates/batch",
          readOnly: true,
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
          readOnly: true,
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
          responseTransform: camelizeKeys,
          columns: ["sourceId", "date", "purpose", "distance", "unit", "amount", "currencyCode"],
        }),
        endpointCommand({
          name: "get",
          summary: "Get a mileage trip by sourceId",
          method: "GET",
          path: "/api/expenses/mileage/:sourceId",
          responseTransform: camelizeKeys,
          args: [{ name: "sourceId", description: "Mileage sourceId", required: true }],
        }),
        endpointCommand({
          name: "create",
          summary: "Log a new mileage trip",
          method: "POST",
          path: "/api/expenses/mileage",
          responseTransform: camelizeKeys,
        }),
        endpointCommand({
          name: "update",
          summary: "Update a mileage trip",
          method: "PUT",
          path: "/api/expenses/mileage/:sourceId",
          responseTransform: camelizeKeys,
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
          readOnly: true,
          responseTransform: camelizeKeys,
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
