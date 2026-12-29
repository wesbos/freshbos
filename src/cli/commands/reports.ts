import { AUDIT_CHANGE_TYPES, AUDIT_ENTRY_TYPES } from "../../shared/audit-filters";
import { REPORT_TYPES } from "../../shared/report-types";
import type { ReportType } from "../../shared/report-types";
import type { CommandContext, CommandDef, CommandGroup, CommandResult, OptionSpec } from "../types";
import { CliError, ExitCode } from "../types";
import { endpointCommand, requireArg } from "./crud";

const AS_OF_REPORTS: readonly ReportType[] = [
  "balance-sheet",
  "trial-balance",
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
  "project-profitability",
  "profitability-details",
];

const CLIENTS_REPORTS: readonly ReportType[] = [
  "expense-report",
  "revenue-by-client",
  "invoice-details",
  "payments-collected",
  "item-sales",
  "time-entry-details",
  "project-profitability",
  "profitability-details",
  "recurring-revenue",
  "recurring-revenue-details",
  "audit-log",
];

const GROUP_BY: Partial<Record<ReportType, readonly string[]>> = {
  "profit-loss": ["month", "quarter", "year", "total"],
  "revenue-by-client": ["month", "quarter", "year", "total"],
  "expense-report": ["merchant", "source", "client", "project"],
  "accounts-aging": ["overdue", "outstanding"],
  "accounts-payable-aging": ["overdue", "outstanding"],
  "time-entry-details": ["member", "client", "project", "service", "week"],
  "project-profitability": ["client"],
  "retainer-summary": ["team-member", "client", "project", "service"],
};

type ReportOption = OptionSpec & {
  reports?: readonly ReportType[];
  list?: readonly string[];
};

const METHOD_OPTION: ReportOption = {
  name: "method",
  type: "string",
  choices: ["accrual", "cash"],
  description: "Accounting method (accrual or cash)",
  reports: ["profit-loss", "tax-summary", "tax-payments", "revenue-by-client"],
};

const PERIOD_OPTIONS: readonly ReportOption[] = [
  {
    name: "start",
    type: "string",
    description: "Start date (YYYY-MM-DD). Reports as of a date have none",
    reports: REPORT_TYPES.filter((type) => !AS_OF_REPORTS.includes(type)),
  },
  { name: "end", type: "string", description: "End date (YYYY-MM-DD)" },
  {
    name: "as-of",
    type: "string",
    description: "Point-in-time date for Balance Sheet / Aging (YYYY-MM-DD, same as --end)",
  },
];

const REPORT_OPTIONS: readonly ReportOption[] = [
  ...PERIOD_OPTIONS,
  { name: "currency", type: "string", description: "3-letter currency code" },
  METHOD_OPTION,
  {
    name: "compare",
    type: "string",
    choices: ["previous-period", "previous-year"],
    description: "Show an earlier period side by side",
    reports: ["profit-loss", "revenue-by-client"],
  },
  {
    name: "account",
    type: "string",
    description: "Filter by account sourceId, or sub:<sourceId> for a sub-account",
    reports: ["general-ledger"],
  },
  {
    name: "record",
    type: "string",
    description: "One record's changes, as <resource>:<sourceId> (e.g. invoices:12)",
    reports: ["audit-log"],
  },
  {
    name: "payment-for",
    type: "string",
    choices: ["invoice", "credit", "other-income", "checkout-links"],
    description: "Filter payments by what they paid for",
    reports: ["payments-collected"],
  },
  {
    name: "payment-method",
    type: "string",
    description: "Filter by payment method (comma-separated)",
    reports: ["payments-collected"],
  },
  {
    name: "all-currencies",
    type: "boolean",
    description: "Include every currency with its own total",
    reports: ["payments-collected"],
  },
  {
    name: "team-member",
    type: "string",
    description: "Filter by team member userSourceId",
    reports: ["time-entry-details", "team-utilization"],
  },
  {
    name: "project",
    type: "string",
    description: "Filter by project sourceId",
    reports: [
      "expense-report",
      "time-entry-details",
      "project-profitability",
      "profitability-details",
    ],
  },
  {
    name: "client",
    type: "string",
    description: "Filter by client sourceId",
    reports: [...CLIENTS_REPORTS, "retainer-summary"],
  },
  {
    name: "clients",
    type: "string",
    description: "Filter by several clients (comma-separated sourceIds)",
    reports: CLIENTS_REPORTS,
  },
  {
    name: "group-by",
    type: "string",
    description: `Group rows: ${Object.entries(GROUP_BY)
      .map(([type, values]) => `${type} (${values.join(", ")})`)
      .join("; ")}`,
    reports: Object.keys(GROUP_BY) as ReportType[],
  },
  {
    name: "period",
    type: "string",
    description: "One retainer period, as <retainerSourceId>:<periodStart>",
    reports: ["retainer-summary"],
  },
  {
    name: "tax",
    type: "string",
    description: "Filter by tax name",
    reports: ["tax-payments"],
  },
  {
    name: "percent-of-income",
    type: "boolean",
    description: "Include % of Income column",
    reports: ["profit-loss", "revenue-by-client"],
  },
  {
    name: "changes",
    type: "string",
    choices: ["amount", "percent", "none"],
    description: "With --compare: which change columns to show (default both)",
    reports: ["profit-loss", "revenue-by-client"],
  },
  {
    name: "revenue-type",
    type: "string",
    choices: ["outstanding"],
    description: "Show total outstanding instead of revenue",
    reports: ["revenue-by-client"],
  },
  { name: "item", type: "string", description: "Filter by item name", reports: ["item-sales"] },
  {
    name: "items",
    type: "string",
    description: "Filter by several item names or sourceIds (comma-separated)",
    reports: ["item-sales"],
  },
  {
    name: "invoice-status",
    type: "string",
    description: "Filter by invoice status (comma-separated)",
    list: ["draft", "sent", "viewed", "partial", "overdue", "paid", "auto-paid"],
    reports: ["invoice-details", "item-sales"],
  },
  {
    name: "date-field",
    type: "string",
    choices: ["issue", "paid"],
    description: "The invoice date the range applies to",
    reports: ["invoice-details"],
  },
  {
    name: "view",
    type: "string",
    choices: ["details"],
    description: "List the records behind each summary row",
    reports: ["expense-report", "invoice-details", "item-sales"],
  },
  {
    name: "limit-to",
    type: "string",
    choices: ["internal", "clients"],
    description: "Only internal expenses, or only expenses assigned to clients",
    reports: ["expense-report"],
  },
  {
    name: "exclude-personal",
    type: "boolean",
    description: "Exclude personal expenses",
    reports: ["expense-report"],
  },
  {
    name: "include-automatic",
    type: "boolean",
    description: "Include automatic entries",
    reports: ["journal-entry"],
  },
  {
    name: "time-status",
    type: "string",
    choices: ["billed", "unbilled", "non-billable"],
    description: "Filter time entries by billing status",
    reports: ["time-entry-details"],
  },
  {
    name: "columns",
    type: "string",
    description: "Extra columns (comma-separated)",
    list: ["rate", "cost-rate", "cost"],
    reports: ["time-entry-details"],
  },
  {
    name: "user",
    type: "string",
    description: "Filter by who made the change: a userSourceId, or me",
    reports: ["audit-log"],
  },
  {
    name: "change-type",
    type: "string",
    choices: AUDIT_CHANGE_TYPES.map((c) => c.value),
    description: "Filter by kind of change",
    reports: ["audit-log"],
  },
  {
    name: "entry-type",
    type: "string",
    choices: AUDIT_ENTRY_TYPES.map((e) => e.value),
    description: "Filter by kind of record",
    reports: ["audit-log"],
  },
  {
    name: "entry-number",
    type: "string",
    description: "Filter by record number or sourceId",
    reports: ["audit-log"],
  },
  {
    name: "show-team-members",
    type: "boolean",
    description: "Include per-member breakdown",
    reports: ["profitability-details"],
  },
  {
    name: "breakdown",
    type: "string",
    choices: ["transactionType"],
    description: "Split each amount by transaction type",
    reports: ["profit-loss"],
  },
  {
    name: "cursor",
    type: "string",
    description: "Next page: the --cursor value the previous page printed",
    reports: ["audit-log"],
  },
];

const REPORT_QUERY_OPTIONS = REPORT_OPTIONS.map((option) =>
  option.reports && !["start", "group-by"].includes(option.name)
    ? { ...option, description: `${option.description} [${option.reports.join(", ")}]` }
    : option,
);

function assertReportOptions(ctx: CommandContext, specs: readonly ReportOption[]): ReportType {
  const type = requireArg(ctx, "type").replace(/(:|--)(cash|accrual)$/, "") as ReportType;
  if (!REPORT_TYPES.includes(type)) {
    throw new CliError(
      `Unknown report "${type}". Run \`bosbooks reports types\` for the list`,
      ExitCode.USAGE,
    );
  }
  for (const spec of specs) {
    const value = ctx.options[spec.name];
    if (value === undefined || value === false) continue;
    if (spec.reports && !spec.reports.includes(type)) {
      throw new CliError(
        `The ${type} report doesn't use --${spec.name}. Reports that do: ${spec.reports.join(", ")}`,
        ExitCode.USAGE,
      );
    }
    const allowed = spec.name === "group-by" ? GROUP_BY[type]! : spec.list;
    const wrong =
      allowed &&
      (spec.list ? String(value).split(",") : [value]).find(
        (v) => !allowed.includes(String(v).trim()),
      );
    if (wrong !== undefined && allowed) {
      throw new CliError(
        `--${spec.name} "${wrong}" isn't one of: ${allowed.join(", ")}`,
        ExitCode.USAGE,
      );
    }
  }
  for (const [a, b] of [
    ["end", "as-of"],
    ["client", "clients"],
    ["item", "items"],
  ] as const) {
    if (ctx.options[a] !== undefined && ctx.options[b] !== undefined) {
      throw new CliError(`Pass --${a} or --${b}, not both`, ExitCode.USAGE);
    }
  }
  return type;
}

type Report = {
  columns: { label: string }[];
  rows: { label: string; cells: (string | number)[]; currency?: string }[];
  nextCursor?: string;
};

function reportTable(report: Report): CommandResult["table"] {
  const [first, ...rest] = report.columns;
  const hasCurrency = report.rows.some((row) => row.currency);
  return {
    headings: [
      first?.label || "Account / Item",
      ...rest.map((c) => c.label),
      ...(hasCurrency ? ["Currency"] : []),
    ],
    keys: ["label", ...rest.map((_c, i) => `cells.${i}`), ...(hasCurrency ? ["currency"] : [])],
    rows: report.rows,
  };
}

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

function withReportTable(cmd: CommandDef): CommandDef {
  return {
    ...cmd,
    async run(ctx) {
      const result = (await cmd.run(ctx)) as CommandResult;
      const report = result.data as Report;
      if (report.nextCursor) {
        ctx.io.stderr(
          `More entries exist. For the next page, add: --cursor ${report.nextCursor}\n`,
        );
      }
      return { ...result, table: reportTable(report) };
    },
  };
}

const SEND_QUERY_OPTIONS = REPORT_QUERY_OPTIONS.filter((o) =>
  ["start", "end", "as-of", "currency", "method"].includes(o.name),
).map((o) => ({ ...o }));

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
    withReportTable(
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
          const type = assertReportOptions(ctx, REPORT_QUERY_OPTIONS);
          const record = ctx.options.record as string | undefined;
          if (record !== undefined && !/^[A-Za-z]+:[\w.-]+$/.test(record)) {
            throw new CliError(
              `--record must be <resource>:<sourceId> (e.g. invoices:12), got "${record}"`,
              ExitCode.USAGE,
            );
          }
          if (ctx.options["percent-of-income"] === true) query.percentOfIncome = "show";
          if (type !== "retainer-summary" && query.client !== undefined) {
            const { client, ...others } = query;
            return { ...others, clients: client };
          }
          return query;
        },
        examples: [
          "bosbooks reports run profit-loss --start 2026-01-01 --end 2026-12-31 --currency USD --format json",
          "bosbooks reports run accounts-aging --as-of 2026-12-31 --format table",
        ],
      }),
    ),
    endpointCommand({
      name: "send",
      summary: "Email a report as a PDF or CSV attachment",
      method: "POST",
      path: "/api/reports/:type/send",
      args: [{ name: "type", description: "Report identifier", required: true }],
      options: [
        {
          name: "to",
          type: "string",
          description: "Recipient email address",
        },
        { name: "cc", type: "string", description: "CC email address" },
        { name: "subject", type: "string", description: "Email subject" },
        { name: "message", type: "string", description: "Email message body" },
        {
          name: "attachment-format",
          type: "string",
          choices: ["pdf", "csv"],
          description: "Attachment format (pdf or csv)",
        },
        ...SEND_QUERY_OPTIONS,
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
      bodyTransform(ctx, body) {
        assertReportOptions(ctx, SEND_QUERY_OPTIONS);
        if (body.format === undefined) body.format = "pdf";
        return body;
      },
    }),
    endpointCommand({
      name: "locked-months",
      summary: "List locked months whose figures changed since they were locked",
      method: "GET",
      path: "/api/reports/locked-months",
    }),
    endpointCommand({
      name: "locked-months-keep",
      summary: "Accept current figures for changed locked months at the checked version",
      method: "POST",
      path: "/api/reports/locked-months",
      options: [
        {
          name: "snapshot-version",
          type: "string",
          description: "Version string returned by reports locked-months (mapped to version)",
        },
      ],
      bodyMap: { "snapshot-version": "version" },
    }),
  ],
};
