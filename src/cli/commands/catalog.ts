import type { CommandGroup } from "../types";
import { archiveLifecycleActions, endpointCommand, resourceCrudCommands } from "./crud";

export const itemsGroup: CommandGroup = {
  name: "items",
  aliases: ["item"],
  summary: "Manage reusable line items and products/services catalog",
  commands: resourceCrudCommands({
    resource: "items",
    singular: "item",
    plural: "items",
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
      { name: "description", type: "string", description: "Item description" },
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
    columns: ["sourceId", "name", "amount", "number"],
    createOptions: [
      { name: "name", type: "string", description: "Tax name (e.g. VAT, GST, HST)" },
      { name: "rate", type: "number", description: "Tax rate percentage" },
      { name: "number", type: "string", description: "Tax registration number" },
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
          summary: "List tax payments",
          method: "GET",
          path: "/api/tax-payments",
          options: [
            { name: "tax", type: "string", description: "Filter by tax name" },
            { name: "start", type: "string", description: "Start date (YYYY-MM-DD)" },
            { name: "end", type: "string", description: "End date (YYYY-MM-DD)" },
            { name: "currency", type: "string", description: "Currency code" },
          ],
          queryMap: { tax: "tax", start: "start", end: "end", currency: "currency" },
          columns: ["sourceId", "taxName", "date", "currencyCode", "amount", "note"],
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
          options: [
            { name: "tax", type: "string", description: "Tax name" },
            { name: "amount", type: "number", description: "Amount paid" },
            { name: "date", type: "string", description: "Payment date (YYYY-MM-DD)" },
            { name: "currency", type: "string", description: "Currency code" },
            { name: "note", type: "string", description: "Reference / note" },
          ],
          bodyMap: {
            tax: "taxName",
            amount: "amount",
            date: "date",
            currency: "currencyCode",
            note: "note",
          },
        }),
        endpointCommand({
          name: "update",
          summary: "Update a tax payment",
          method: "PATCH",
          path: "/api/tax-payments/:sourceId",
          args: [{ name: "sourceId", description: "Tax payment sourceId", required: true }],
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
