import type { CommandGroup, OptionSpec } from "../types";
import {
  archiveLifecycleActions,
  endpointCommand,
  resourceCrudCommands,
  resourceFilters,
  withoutClearing,
} from "./crud";

const TAX_PAYMENT_OPTIONS: readonly OptionSpec[] = [
  { name: "tax", type: "string", description: "Tax name" },
  { name: "amount", type: "number", description: "Amount paid (negative for refund)" },
  { name: "date", type: "string", description: "Payment date (YYYY-MM-DD)" },
  { name: "currency", type: "string", description: "3-letter currency code" },
  {
    name: "period-start",
    type: "string",
    description: "Tax period start date (YYYY-MM-DD)",
    clearable: true,
  },
  {
    name: "period-end",
    type: "string",
    description: "Tax period end date (YYYY-MM-DD)",
    clearable: true,
  },
  { name: "due-date", type: "string", description: "Tax due date (YYYY-MM-DD)", clearable: true },
  {
    name: "reference",
    type: "string",
    description: "Filing / remittance reference",
    clearable: true,
  },
  { name: "note", type: "string", description: "Notes (mapped to notes)", clearable: true },
];

const TAX_PAYMENT_MAP: Record<string, string> = {
  tax: "taxName",
  amount: "amount",
  date: "date",
  currency: "currencyCode",
  "period-start": "periodStart",
  "period-end": "periodEnd",
  "due-date": "dueDate",
  reference: "reference",
  note: "notes",
};

export const itemsGroup: CommandGroup = {
  name: "items",
  aliases: ["item"],
  summary: "Manage reusable line items and products/services catalog",
  commands: resourceCrudCommands({
    resource: "items",
    singular: "item",
    plural: "items",
    listOptions: resourceFilters("currency", "visibility"),
    columns: [
      "sourceId",
      "name",
      "description",
      "unitCostAmount",
      "unitCostCurrencyCode",
      "inventory",
    ],
    createOptions: [
      { name: "name", type: "string", description: "Item name" },
      { name: "description", type: "string", description: "Item description", clearable: true },
      { name: "unit-cost", type: "number", description: "Unit cost" },
      { name: "currency", type: "string", description: "3-letter currency code" },
      { name: "qty", type: "number", description: "Default quantity" },
    ],
    createOptionMap: {
      name: "name",
      description: "description",
      "unit-cost": "unitCost",
      currency: "currencyCode",
      qty: "qty",
    },
    includeHistory: true,
    actions: archiveLifecycleActions("item"),
  }),
};

export const taxesGroup: CommandGroup = {
  name: "taxes",
  aliases: ["tax"],
  summary: "Manage sales tax rates and recorded tax remittance payments",
  commands: resourceCrudCommands({
    resource: "taxes",
    singular: "tax",
    plural: "taxes",
    listOptions: resourceFilters("visibility"),
    columns: ["sourceId", "name", "amount", "number"],
    createOptions: [
      { name: "name", type: "string", description: "Tax name (e.g. VAT, GST, HST)" },
      { name: "rate", type: "number", description: "Tax rate percentage" },
      { name: "number", type: "string", description: "Tax registration number", clearable: true },
    ],
    createOptionMap: { name: "name", rate: "amount", number: "number" },
    includeHistory: true,
  }),
  subgroups: [
    {
      name: "payments",
      summary: "Record and track sales tax payments to tax authorities (/api/tax-payments)",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List all recorded sales tax payments and refunds",
          method: "GET",
          path: "/api/tax-payments",
          columns: ["sourceId", "taxName", "date", "currencyCode", "amount", "reference", "notes"],
        }),
        endpointCommand({
          name: "get",
          summary: "Get a tax payment by sourceId",
          method: "GET",
          path: "/api/tax-payments/:sourceId",
          args: [{ name: "sourceId", description: "Tax payment sourceId", required: true }],
        }),
        endpointCommand({
          name: "create",
          summary: "Record a sales tax payment",
          method: "POST",
          path: "/api/tax-payments",
          options: withoutClearing(TAX_PAYMENT_OPTIONS),
          bodyMap: TAX_PAYMENT_MAP,
        }),
        endpointCommand({
          name: "update",
          summary: "Update a tax payment",
          method: "PATCH",
          path: "/api/tax-payments/:sourceId",
          args: [{ name: "sourceId", description: "Tax payment sourceId", required: true }],
          options: TAX_PAYMENT_OPTIONS,
          bodyMap: TAX_PAYMENT_MAP,
        }),
        endpointCommand({
          name: "delete",
          summary: "Delete a tax payment",
          method: "DELETE",
          path: "/api/tax-payments/:sourceId",
          args: [{ name: "sourceId", description: "Tax payment sourceId", required: true }],
        }),
        endpointCommand({
          name: "history",
          summary: "Show audit history for a tax payment",
          method: "GET",
          path: "/api/tax-payments/:sourceId/history",
          args: [{ name: "sourceId", description: "Tax payment sourceId", required: true }],
        }),
      ],
    },
  ],
};
