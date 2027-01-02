import { encodePathSegment } from "../security";
import { LONG_OPERATION_TIMEOUT_MS } from "../client";
import type { CommandContext, CommandGroup, OptionSpec } from "../types";
import {
  archiveLifecycleActions,
  endpointCommand,
  getOrNull,
  requireArg,
  resourceCrudCommands,
  resourceFilters,
} from "./crud";
import type { Row } from "./paging";

const TIME_LIST_OPTIONS: readonly OptionSpec[] = [
  { name: "member", type: "string", description: "Filter by team member sourceId" },
  { name: "query", alias: "Q", type: "string", description: "Free-text search filter (q)" },
  {
    name: "status",
    type: "string",
    choices: ["Unbilled", "Billed", "Billable", "Non-Billable"],
    description: "Filter by billing status (Unbilled, Billed, Billable, Non-Billable)",
  },
  { name: "project", type: "string", description: "Filter by project sourceId" },
  { name: "from", type: "string", description: "Start date (YYYY-MM-DD)" },
  { name: "to", type: "string", description: "End date (YYYY-MM-DD)" },
  { name: "sort", type: "string", description: "Sort column (date, clientProject, etc.)" },
  { name: "dir", type: "string", choices: ["asc", "desc"], description: "Sort direction" },
];

const TIME_LIST_QUERY_MAP: Record<string, string> = {
  member: "member",
  query: "q",
  status: "status",
  project: "project",
  from: "from",
  to: "to",
  sort: "sort",
  dir: "dir",
};

async function withInvoiceNumbers(ctx: CommandContext, entries: Row[]): Promise<Row[] | undefined> {
  const numbers = new Map<unknown, unknown>();
  if (entries.some((entry) => entry.invoiceSourceId)) {
    for (const view of ["active", "archived", "deleted"]) {
      const list = await getOrNull<{ rows: Row[] }>(
        ctx,
        "/api/invoices/list",
        { view, all: 1 },
        LONG_OPERATION_TIMEOUT_MS,
      );
      for (const row of list?.rows ?? []) numbers.set(row.sourceId, row.invoiceNumber);
    }
  }
  if (entries.some((e) => e.invoiceSourceId && !numbers.has(e.invoiceSourceId))) return undefined;
  return entries.map((entry) => ({
    ...entry,
    invoiceNumber: numbers.get(entry.invoiceSourceId) ?? null,
  }));
}

const isPreview = (body: Record<string, unknown>) => body.preview === true;

export const projectsGroup: CommandGroup = {
  name: "projects",
  aliases: ["project"],
  summary: "Manage projects, services, tasks, comments, files, team rates and time billing",
  commands: [
    ...resourceCrudCommands({
      resource: "projects",
      singular: "project",
      plural: "projects",
      listOptions: resourceFilters("status", "client", "currency", "visibility"),
      columns: ["sourceId", "title", "clientSourceId", "projectType", "status", "fixedPriceAmount"],
      createOptions: [
        { name: "title", type: "string", description: "Project title" },
        { name: "client", type: "string", description: "Client sourceId", clearable: true },
        { name: "type", type: "string", description: "Project type (hourly_rate, fixed_price)" },
        {
          name: "description",
          type: "string",
          description: "Project description",
          clearable: true,
        },
        {
          name: "rate",
          type: "number",
          description: "Hourly billing rate (for hourly_rate projects)",
        },
        {
          name: "fixed-price",
          type: "number",
          description: "Flat-rate total price (fixedPriceAmount, for fixed_price projects)",
        },
      ],
      createOptionMap: {
        title: "title",
        client: "clientSourceId",
        type: "projectType",
        description: "description",
        rate: "rate",
        "fixed-price": "fixedPriceAmount",
      },
      includeHistory: true,
      actions: [
        { name: "duplicate", action: "duplicate", summary: "Duplicate a project" },
        {
          name: "generate-invoice",
          action: "generate_invoice",
          summary: "Generate an invoice from unbilled time/expenses on a project",
          readOnly: isPreview,
        },
        ...archiveLifecycleActions("project"),
      ],
    }),
  ],
  subgroups: [
    {
      name: "comments",
      summary: "Read and post project comments",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List comments on a project",
          method: "GET",
          path: "/api/projects/:sourceId/comments",
          args: [{ name: "sourceId", description: "Project sourceId", required: true }],
        }),
        endpointCommand({
          name: "add",
          summary: "Add a comment to a project",
          method: "POST",
          path: "/api/projects/:sourceId/comments",
          args: [{ name: "sourceId", description: "Project sourceId", required: true }],
          options: [{ name: "body", type: "string", description: "Comment text" }],
          bodyMap: { body: "body" },
        }),
      ],
    },
    {
      name: "files",
      summary: "Manage project files (up to 50 MB raw stream or multipart)",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List files on a project",
          method: "GET",
          path: "/api/projects/:sourceId/files",
          args: [{ name: "sourceId", description: "Project sourceId", required: true }],
        }),
        {
          name: "upload",
          summary: "Upload a file to a project",
          args: [
            { name: "sourceId", description: "Project sourceId", required: true },
            { name: "file", description: "Local file path", required: true },
          ],
          endpoints: [{ method: "POST", path: "/api/projects/:sourceId/files" }],
          mutating: true,
          takesBody: false,
          async run(ctx) {
            const sourceId = encodePathSegment(requireArg(ctx, "sourceId"), "sourceId");
            const filePath = requireArg(ctx, "file");
            const data = await ctx.client.uploadRaw(
              "POST",
              `/api/projects/${sourceId}/files`,
              filePath,
              { filenameHeader: "X-Filename" },
            );
            return { data };
          },
        },
        endpointCommand({
          name: "download",
          summary: "Download a project file",
          method: "GET",
          path: "/api/projects/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Project sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
          binary: true,
        }),
        endpointCommand({
          name: "delete",
          summary: "Delete a project file",
          method: "DELETE",
          path: "/api/projects/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Project sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
        }),
      ],
    },
    {
      name: "team-rates",
      summary: "Get or set per-member hourly rates on a project",
      commands: [
        endpointCommand({
          name: "get",
          summary: "Get team member billing rates for a project",
          method: "GET",
          path: "/api/projects/:sourceId/team-rates",
          args: [{ name: "sourceId", description: "Project sourceId", required: true }],
        }),
        endpointCommand({
          name: "set",
          summary: "Update team member billing rates for a project",
          method: "PUT",
          path: "/api/projects/:sourceId/team-rates",
          args: [{ name: "sourceId", description: "Project sourceId", required: true }],
        }),
      ],
    },
    {
      name: "services",
      summary: "Manage project services",
      commands: resourceCrudCommands({
        resource: "services",
        singular: "service",
        plural: "services",
        listOptions: resourceFilters("currency", "visibility"),
        columns: ["sourceId", "name", "billable", "visibilityState"],
        createOptions: [
          { name: "name", type: "string", description: "Service name" },
          { name: "billable", type: "boolean", description: "Billable by default" },
        ],
        createOptionMap: { name: "name", billable: "billable" },
      }),
    },
    {
      name: "tasks",
      summary: "Manage project tasks",
      commands: resourceCrudCommands({
        resource: "tasks",
        singular: "task",
        plural: "tasks",
        listOptions: resourceFilters("currency", "visibility"),
        columns: ["sourceId", "name", "description", "rate", "billable"],
      }),
    },
  ],
};

export const timeGroup: CommandGroup = {
  name: "time",
  aliases: ["time-entries"],
  summary: "Track time entries, run the live timer and generate invoices from logged time",
  commands: [
    ...resourceCrudCommands({
      resource: "timeEntries",
      singular: "time entry",
      plural: "time entries",
      listPath: "/api/time-entries/list",
      listOptions: TIME_LIST_OPTIONS,
      listQueryMap: TIME_LIST_QUERY_MAP,
      listEvery: { resource: "timeEntries", complete: withInvoiceNumbers },
      columns: [
        "sourceId",
        "startedAt",
        "duration",
        "clientSourceId",
        "projectSourceId",
        "billable",
        "billed",
        "note",
      ],
      createOptions: [
        { name: "client", type: "string", description: "Client sourceId" },
        { name: "project", type: "string", description: "Project sourceId", clearable: true },
        { name: "service", type: "string", description: "Service sourceId", clearable: true },
        { name: "duration", type: "number", description: "Duration in seconds" },
        { name: "started-at", type: "string", description: "Start timestamp (ISO 8601)" },
        { name: "note", type: "string", description: "Work description / note", clearable: true },
        { name: "billable", type: "boolean", description: "Whether time is billable" },
      ],
      createOptionMap: {
        client: "clientSourceId",
        project: "projectSourceId",
        service: "serviceSourceId",
        duration: "duration",
        "started-at": "startedAt",
        note: "note",
        billable: "billable",
      },
      includeHistory: true,
      actions: [
        {
          name: "start",
          action: "start_timer",
          summary: "Start a timer on a time entry",
          idOptional: true,
          defaultId: "new",
        },
        { name: "stop", action: "stop_timer", summary: "Stop a running timer on a time entry" },
        { name: "mark-billed", action: "mark_billed", summary: "Mark a time entry as billed" },
        {
          name: "mark-unbilled",
          action: "mark_unbilled",
          summary: "Mark a time entry as unbilled",
        },
        {
          name: "unbilled-summary",
          action: "unbilled_summary",
          summary: "Preview unbilled time entries and expenses by client",
          idOptional: true,
          defaultId: "all",
          options: [
            {
              name: "from",
              type: "string",
              description: "Start date filter (YYYY-MM-DD, dateFrom)",
            },
            {
              name: "to",
              type: "string",
              description: "End date filter (YYYY-MM-DD, dateTo)",
            },
            {
              name: "layout",
              type: "string",
              choices: ["detailed", "grouped", "simple"],
              description: "Invoice line item grouping used for rounding (mapped to `format`)",
            },
          ],
          optionMap: { from: "dateFrom", to: "dateTo", layout: "format" },
          readOnly: true,
        },
        {
          name: "generate-invoice",
          action: "generate_invoice",
          summary: "Generate an invoice from unbilled time entries",
          idOptional: true,
          defaultId: "all",
          options: [
            {
              name: "client",
              type: "string",
              description: "Client sourceId",
            },
            {
              name: "project",
              type: "string",
              description: "Project sourceId",
            },
            { name: "preview", type: "boolean", description: "Preview without creating invoice" },
            {
              name: "layout",
              type: "string",
              choices: ["detailed", "grouped", "simple"],
              description: "Invoice line item grouping (mapped to `format`)",
            },
          ],
          optionMap: {
            client: "clientSourceId",
            project: "projectSourceId",
            preview: "preview",
            layout: "format",
          },
          readOnly: isPreview,
        },
        {
          name: "copy-previous-week",
          action: "copy_previous_week",
          summary: "Copy time entries from the previous week into the given week",
          idOptional: true,
          defaultId: "all",
          options: [
            {
              name: "week-start",
              type: "string",
              description: "Target week start date (YYYY-MM-DD, mapped to weekStart)",
            },
            {
              name: "member",
              type: "string",
              description: "Optional team member identitySourceId",
            },
          ],
          optionMap: { "week-start": "weekStart", member: "identitySourceId" },
        },
      ],
    }),
    endpointCommand({
      name: "intake",
      summary: "Replace one day of imported time entries from an external tracker",
      method: "PUT",
      path: "/api/time-intake/:source/:day",
      args: [
        {
          name: "source",
          description: "Source tracker identifier (e.g. acme-timer)",
          required: true,
        },
        { name: "day", description: "Day (YYYY-MM-DD)", required: true },
      ],
      options: [
        {
          name: "entries",
          type: "json",
          description: "JSON array of time intake entries",
        },
      ],
      bodyMap: { entries: "entries" },
    }),
  ],
  subgroups: [
    {
      name: "timer",
      summary: "Read, save or clear the floating live timer state (/api/timer)",
      commands: [
        endpointCommand({
          name: "get",
          summary: "Get the active live timer state",
          method: "GET",
          path: "/api/timer",
        }),
        endpointCommand({
          name: "set",
          summary: "Start or update the live timer state",
          method: "PUT",
          path: "/api/timer",
        }),
        endpointCommand({
          name: "clear",
          summary: "Clear / discard the live timer state",
          method: "DELETE",
          path: "/api/timer",
        }),
      ],
    },
  ],
};
