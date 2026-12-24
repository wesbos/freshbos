import type { CommandGroup } from "../types";
import { endpointCommand } from "./crud";

export const dashboardGroup: CommandGroup = {
  name: "dashboard",
  summary: "Read dashboard KPIs, charts, unbilled time and manage dashboard widget layout",
  commands: [
    endpointCommand({
      name: "summary",
      summary: "Get dashboard summary counts and totals",
      method: "GET",
      path: "/api/dashboard",
      options: [
        { name: "year", type: "number", description: "Calendar year" },
        { name: "currency", type: "string", description: "3-letter currency code" },
      ],
      queryMap: { year: "year", currency: "currency" },
    }),
    endpointCommand({
      name: "widgets",
      summary: "Get dashboard outstanding and spending widgets",
      method: "GET",
      path: "/api/dashboard/widgets",
      options: [
        {
          name: "outstanding-currency",
          type: "string",
          description: "Currency for outstanding receivables",
        },
        {
          name: "spending-currency",
          type: "string",
          description: "Currency for spending breakdown",
        },
        { name: "spending-period", type: "string", description: "Spending period preset" },
        {
          name: "spending-start",
          type: "string",
          description: "Spending custom start date (YYYY-MM-DD)",
        },
        {
          name: "spending-end",
          type: "string",
          description: "Spending custom end date (YYYY-MM-DD)",
        },
      ],
      queryMap: {
        "outstanding-currency": "outstandingCurrency",
        "spending-currency": "spendingCurrency",
        "spending-period": "spendingPeriod",
        "spending-start": "spendingStart",
        "spending-end": "spendingEnd",
      },
    }),
    endpointCommand({
      name: "revenue-expenses",
      summary: "Get dashboard revenue vs expenses chart series",
      method: "GET",
      path: "/api/dashboard/revenue-expenses",
      options: [
        { name: "currency", type: "string", description: "Currency code" },
        { name: "period", type: "string", description: "Time period" },
        { name: "year", type: "number", description: "Calendar year" },
      ],
      queryMap: { currency: "currency", period: "period", year: "year" },
    }),
    endpointCommand({
      name: "unbilled-time",
      summary: "Get unbilled time summary widget",
      method: "GET",
      path: "/api/dashboard/unbilled-time",
      options: [{ name: "currency", type: "string", description: "Currency code" }],
      queryMap: { currency: "currency" },
    }),
    endpointCommand({
      name: "layout",
      summary: "Get saved dashboard widget layout",
      method: "GET",
      path: "/api/dashboard/layout",
    }),
    endpointCommand({
      name: "layout-set",
      summary: "Save dashboard widget layout",
      method: "PUT",
      path: "/api/dashboard/layout",
    }),
    endpointCommand({
      name: "layout-reset",
      summary: "Reset dashboard widget layout to defaults",
      method: "DELETE",
      path: "/api/dashboard/layout",
    }),
  ],
};
