import type { CommandGroup, OptionSpec } from "../types";
import {
  archiveLifecycleActions,
  COMMON_LIST_OPTIONS,
  endpointCommand,
  resourceCrudCommands,
  resourceFilters,
} from "./crud";

const CLIENT_LIST_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_LIST_OPTIONS,
  { name: "company", type: "string", description: "Filter by company / organization name" },
  { name: "contact", type: "string", description: "Filter by contact name" },
  { name: "email", type: "string", description: "Filter by email address" },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
  {
    name: "balance-status",
    type: "string",
    choices: ["overdue", "outstanding", "draft", "credit", "zero"],
    description: "Filter by balance status (overdue, outstanding, draft, credit, zero)",
  },
  { name: "kpi-currency", type: "string", description: "Currency for summary KPI totals" },
];

const CLIENT_LIST_QUERY_MAP: Record<string, string> = {
  view: "view",
  query: "q",
  company: "company",
  contact: "contact",
  email: "email",
  currency: "currency",
  "balance-status": "balanceStatus",
  "kpi-currency": "kpiCurrency",
  sort: "sort",
  dir: "dir",
};

const CLIENT_FIELDS: readonly OptionSpec[] = [
  {
    name: "organization",
    type: "string",
    description: "Client organization / company name",
    clearable: true,
  },
  {
    name: "first-name",
    type: "string",
    description: "Primary contact first name",
    clearable: true,
  },
  { name: "last-name", type: "string", description: "Primary contact last name", clearable: true },
  { name: "email", type: "string", description: "Primary contact email", clearable: true },
  { name: "phone", type: "string", description: "Business phone number" },
  { name: "currency", type: "string", description: "3-letter currency code (e.g. USD, GBP, ZAR)" },
  { name: "language", type: "string", description: "BCP 47 language code" },
  { name: "street", type: "string", description: "Street address line 1", clearable: true },
  { name: "street2", type: "string", description: "Street address line 2", clearable: true },
  { name: "city", type: "string", description: "City", clearable: true },
  { name: "province", type: "string", description: "Province / state", clearable: true },
  { name: "postal-code", type: "string", description: "Postal / ZIP code", clearable: true },
  { name: "country", type: "string", description: "Country", clearable: true },
  { name: "note", type: "string", description: "Internal client note", clearable: true },
];

const CLIENT_MAP: Record<string, string> = {
  organization: "organization",
  "first-name": "firstName",
  "last-name": "lastName",
  email: "email",
  phone: "phone",
  currency: "currencyCode",
  language: "language",
  street: "street",
  street2: "street2",
  city: "city",
  province: "province",
  "postal-code": "postalCode",
  country: "country",
  note: "note",
};

function otherCurrenciesNote(response: unknown): string | undefined {
  const { data } = response as {
    data?: { currency: string; otherCurrencies?: { currency: string }[] };
  };
  const others = data?.otherCurrencies?.map((statement) => statement.currency) ?? [];
  if (!data || others.length === 0) return undefined;
  return `These rows are in ${data.currency} only. The client also has rows in ${others.join(", ")}. Use --currency to see them.`;
}

export const clientsGroup: CommandGroup = {
  name: "clients",
  aliases: ["client"],
  summary: "Manage clients, contacts, statements, duplicates, portal access and saved cards",
  commands: [
    ...resourceCrudCommands({
      resource: "clients",
      singular: "client",
      plural: "clients",
      listPath: "/api/clients/list",
      listOptions: CLIENT_LIST_OPTIONS,
      listQueryMap: CLIENT_LIST_QUERY_MAP,
      listEvery: { query: { full: 1 } },
      listBulkKeys: ["recent", "invoiceCounts"],
      columns: ["sourceId", "organization", "firstName", "lastName", "email", "currencyCode"],
      createOptions: CLIENT_FIELDS,
      createOptionMap: CLIENT_MAP,
      includeHistory: true,
      actions: archiveLifecycleActions("client"),
    }),
    endpointCommand({
      name: "pick",
      summary: "Lightweight client picker search",
      method: "GET",
      path: "/api/clients/pick",
      options: [
        { name: "query", alias: "Q", type: "string", description: "Search text" },
        {
          name: "limit",
          type: "number",
          integer: true,
          min: 1,
          description:
            "Maximum results, up to 100 (default 20). `clients list` returns every client",
        },
      ],
      queryMap: { query: "q", limit: "limit" },
      columns: ["sourceId", "organization", "firstName", "lastName", "email", "currencyCode"],
    }),
    endpointCommand({
      name: "statement",
      summary:
        "Get a client account statement as JSON (default), PDF (--pdf), or printable HTML (--html)",
      method: "GET",
      path: "/api/clients/:sourceId/statement",
      args: [{ name: "sourceId", description: "Client sourceId", required: true }],
      options: [
        { name: "start", type: "string", description: "Statement start date (YYYY-MM-DD)" },
        { name: "end", type: "string", description: "Statement end date (YYYY-MM-DD)" },
        { name: "currency", type: "string", description: "Currency code" },
        { name: "pdf", type: "boolean", description: "Download statement as a binary PDF file" },
        { name: "html", type: "boolean", description: "Download statement as printable HTML" },
      ],
      queryMap: { start: "start", end: "end", currency: "currency" },
      queryTransform(ctx, query) {
        if (ctx.options.pdf) {
          return { ...query, format: "pdf", download: "1" };
        }
        if (ctx.options.html) {
          return query;
        }
        return { ...query, format: "json" };
      },
      isBinary: (ctx) => Boolean(ctx.options.pdf || ctx.options.html),
      allowHtml: true,
      rowsNote: otherCurrenciesNote,
    }),
    endpointCommand({
      name: "merge",
      summary: "Merge another client into this client",
      method: "POST",
      path: "/api/clients/:sourceId/merge",
      args: [
        { name: "sourceId", description: "Target (surviving) client sourceId", required: true },
      ],
      options: [
        { name: "from", type: "string", description: "Duplicate client sourceId to merge in" },
      ],
      bodyMap: { from: "duplicateSourceId" },
    }),
    endpointCommand({
      name: "dismiss-duplicates",
      summary: "Dismiss duplicate warnings for a client",
      method: "POST",
      path: "/api/clients/:sourceId/dismiss-duplicates",
      args: [{ name: "sourceId", description: "Client sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "portal-invite",
      summary: "Send a client portal invitation email to the client's primary email",
      method: "POST",
      path: "/api/clients/:sourceId/portal-invite",
      args: [{ name: "sourceId", description: "Client sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "portal-team",
      summary: "List client portal team members",
      method: "GET",
      path: "/api/clients/:sourceId/portal-team",
      args: [{ name: "sourceId", description: "Client sourceId", required: true }],
    }),
    endpointCommand({
      name: "portal-team-remove",
      summary: "Remove a member from a client's portal team",
      method: "DELETE",
      path: "/api/clients/:sourceId/portal-team/:memberId",
      args: [
        { name: "sourceId", description: "Client sourceId", required: true },
        { name: "memberId", description: "Portal team member ID", required: true },
      ],
    }),
    endpointCommand({
      name: "card-request",
      summary: "Email a client a link to save a payment card on file",
      method: "POST",
      path: "/api/clients/:sourceId/card-request",
      args: [{ name: "sourceId", description: "Client sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "saved-card",
      summary: "Inspect a client's saved payment card(s)",
      method: "GET",
      path: "/api/clients/:sourceId/saved-card",
      args: [{ name: "sourceId", description: "Client sourceId", required: true }],
    }),
    endpointCommand({
      name: "saved-card-delete",
      summary: "Remove a client's saved payment card",
      method: "DELETE",
      path: "/api/clients/:sourceId/saved-card",
      args: [{ name: "sourceId", description: "Client sourceId", required: true }],
    }),
    endpointCommand({
      name: "saved-card-remove",
      summary: "Remove a specific saved payment method by methodId",
      method: "DELETE",
      path: "/api/clients/:sourceId/saved-cards/:methodId",
      args: [
        { name: "sourceId", description: "Client sourceId", required: true },
        { name: "methodId", description: "Saved payment method ID", required: true },
      ],
    }),
    endpointCommand({
      name: "saved-card-default",
      summary: "Set a client's default saved payment method",
      method: "POST",
      path: "/api/clients/:sourceId/saved-cards/:methodId/default",
      args: [
        { name: "sourceId", description: "Client sourceId", required: true },
        { name: "methodId", description: "Saved payment method ID", required: true },
      ],
      sendEmptyObject: true,
    }),
  ],
  subgroups: [
    {
      name: "contacts",
      summary: "Manage primary and secondary contacts on clients",
      commands: resourceCrudCommands({
        resource: "clientContacts",
        singular: "client contact",
        plural: "client contacts",
        listOptions: resourceFilters("client"),
        columns: ["sourceId", "clientSourceId", "firstName", "lastName", "email", "phone"],
        // Pass --client on get/update/delete so `primary` contacts resolve cleanly.
        itemQueryOptions: [
          {
            name: "client",
            type: "string",
            description: "Client sourceId (required when looking up a client's `primary` contact)",
          },
        ],
        itemQueryMap: { client: "clientSourceId" },
        createOptions: [
          { name: "client", type: "string", description: "Client sourceId" },
          { name: "first-name", type: "string", description: "First name", clearable: true },
          { name: "last-name", type: "string", description: "Last name", clearable: true },
          { name: "email", type: "string", description: "Email address", clearable: true },
          { name: "phone", type: "string", description: "Phone number", clearable: true },
        ],
        createOptionMap: {
          client: "clientSourceId",
          "first-name": "firstName",
          "last-name": "lastName",
          email: "email",
          phone: "phone",
        },
      }),
    },
  ],
};
