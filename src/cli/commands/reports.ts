import { REPORT_TYPES } from "../../shared/report-types";
import type { CommandGroup, OptionSpec } from "../types";
import { endpointCommand } from "./crud";

const REPORT_QUERY_OPTIONS: readonly OptionSpec[] = [
  { name: "start", type: "string", description: "Start date (YYYY-MM-DD)" },
  { name: "end", type: "string", description: "End date (YYYY-MM-DD)" },
  {
    name: "as-of",
    type: "string",
    description: "Point-in-time date for Balance Sheet / Aging (YYYY-MM-DD)",
  },
  { name: "currency", type: "string", description: "3-letter currency code" },
  {
    name: "method",
    type: "string",
    choices: ["accrual", "cash"],
    description: "Accounting method (accrual or cash)",
  },
  { name: "compare", type: "string", description: "Comparison period" },
  { name: "account", type: "string", description: "Filter by account sourceId" },
  { name: "record", type: "string", description: "Filter by record type" },
  { name: "payment-for", type: "string", description: "Filter payments by invoice/retainer/etc." },
  { name: "payment-method", type: "string", description: "Filter by payment method" },
  {
    name: "all-currencies",
    type: "boolean",
    description: "Include every currency with its own total",
  },
  { name: "team-member", type: "string", description: "Filter by team member sourceId" },
  { name: "project", type: "string", description: "Filter by project sourceId" },
  { name: "client", type: "string", description: "Filter by client sourceId" },
  { name: "clients", type: "string", description: "Comma-separated client sourceIds" },
  { name: "group-by", type: "string", description: "Grouping dimension" },
  { name: "period", type: "string", description: "Period bucket (month, quarter, year)" },
  { name: "tax", type: "string", description: "Filter by tax name" },
  { name: "percent-of-income", type: "boolean", description: "Include % of Income column" },
  { name: "changes", type: "string", description: "Audit/period change mode" },
  { name: "revenue-type", type: "string", description: "Filter by revenue type" },
  { name: "item", type: "string", description: "Filter by catalog item" },
  { name: "items", type: "string", description: "Comma-separated item sourceIds" },
  { name: "invoice-status", type: "string", description: "Filter by invoice status" },
  { name: "date-field", type: "string", description: "Date field to filter on" },
  { name: "view", type: "string", description: "Report view mode" },
  { name: "limit-to", type: "string", description: "Limit report scope" },
  { name: "exclude-personal", type: "boolean", description: "Exclude personal expenses" },
  { name: "include-automatic", type: "boolean", description: "Include automatic entries" },
  {
    name: "time-status",
    type: "string",
    description: "Filter time entries (billed, unbilled, non-billable)",
  },
  { name: "columns", type: "string", description: "Report columns preset" },
  { name: "user", type: "string", description: "Audit log filter: user" },
  { name: "change-type", type: "string", description: "Audit log filter: change type" },
  { name: "entry-type", type: "string", description: "Audit log filter: entry type" },
  {
    name: "entry-number",
    type: "string",
    description: "Audit log filter: record number or sourceId",
  },
  { name: "show-team-members", type: "boolean", description: "Include per-member breakdown" },
  { name: "breakdown", type: "string", description: "Breakdown mode" },
  { name: "cursor", type: "string", description: "Pagination cursor (audit-log)" },
];

const REPORT_QUERY_MAP: Record<string, string> = {
  start: "start",
  end: "end",
  "as-of": "asOf",
  currency: "currency",
  method: "method",
  compare: "compare",
  account: "account",
  record: "record",
  "payment-for": "paymentFor",
  "payment-method": "paymentMethod",
  "all-currencies": "allCurrencies",
  "team-member": "teamMember",
  project: "project",
  client: "client",
  clients: "clients",
  "group-by": "groupBy",
  period: "period",
  tax: "tax",
  changes: "changes",
  "revenue-type": "revenueType",
  item: "item",
  items: "items",
  "invoice-status": "invoiceStatus",
  "date-field": "dateField",
  view: "view",
  "limit-to": "limitTo",
  "exclude-personal": "excludePersonal",
  "include-automatic": "includeAutomatic",
  "time-status": "timeStatus",
  columns: "columns",
  user: "user",
  "change-type": "changeType",
  "entry-type": "entryType",
  "entry-number": "entryNumber",
  "show-team-members": "showTeamMembers",
  breakdown: "breakdown",
  cursor: "cursor",
};

export const reportsGroup: CommandGroup = {
  name: "reports",
  aliases: ["report"],
  summary:
    "Run all 29 BosBooks financial, tax, time, aging, ledger and reconciliation reports and email them",
  commands: [
    {
      name: "types",
      summary: "List all supported BosBooks report identifiers",
      defaultColumns: ["type"],
      async run() {
        return { data: REPORT_TYPES.map((type) => ({ type })) };
      },
    },
    endpointCommand({
      name: "run",
      summary:
        "Run any financial report by type (e.g. profit-loss, balance-sheet, accounts-aging, bank-reconciliation)",
      method: "GET",
      path: "/api/reports/:type",
      args: [
        {
          name: "type",
          description: `Report identifier (${REPORT_TYPES.slice(0, 6).join(", ")}... — run \`reports types\` for all)`,
          required: true,
        },
      ],
      options: REPORT_QUERY_OPTIONS,
      queryMap: REPORT_QUERY_MAP,
      queryTransform(ctx, query) {
        // Server expects `percentOfIncome=show` (F-22).
        if (ctx.options["percent-of-income"] === true) {
          return { ...query, percentOfIncome: "show" };
        }
        return query;
      },
      examples: [
        "bosbooks reports run profit-loss --start 2026-01-01 --end 2026-12-31 --currency USD --format json",
        "bosbooks reports run accounts-aging --as-of 2026-12-31 --format table",
      ],
    }),
    endpointCommand({
      name: "send",
      summary: "Email a report as a PDF or CSV attachment",
      method: "POST",
      path: "/api/reports/:type/send",
      args: [{ name: "type", description: "Report identifier", required: true }],
      options: [
        { name: "to", type: "string", description: "Recipient email address" },
        { name: "cc", type: "string", description: "CC email address" },
        { name: "subject", type: "string", description: "Email subject" },
        { name: "message", type: "string", description: "Email message body" },
        {
          name: "attachment-format",
          type: "string",
          choices: ["pdf", "csv"],
          description: "Attachment format (pdf or csv)",
        },
        { name: "start", type: "string", description: "Start date (YYYY-MM-DD)" },
        { name: "end", type: "string", description: "End date (YYYY-MM-DD)" },
        { name: "as-of", type: "string", description: "As-of date (YYYY-MM-DD)" },
        { name: "currency", type: "string", description: "Currency code" },
        {
          name: "method",
          type: "string",
          choices: ["accrual", "cash"],
          description: "Accounting method",
        },
      ],
      bodyMap: {
        to: "to",
        cc: "cc",
        subject: "subject",
        message: "message",
        "attachment-format": "format",
        start: "start",
        end: "end",
        "as-of": "asOf",
        currency: "currency",
        method: "method",
      },
      bodyTransform(_ctx, body) {
        if (body.format === undefined) body.format = "pdf";
        return body;
      },
    }),
  ],
};
