import type { CommandGroup } from "../types";
import { CliError, ExitCode } from "../types";
import {
  archiveLifecycleActions,
  endpointCommand,
  resourceCrudCommands,
  resourceFilters,
} from "./crud";

export const recurringGroup: CommandGroup = {
  name: "recurring",
  aliases: ["recurring-templates"],
  summary: "Manage recurring invoice templates and on-demand generation",
  commands: resourceCrudCommands({
    resource: "recurringProfiles",
    singular: "recurring template",
    plural: "recurring templates",
    listOptions: resourceFilters("status", "client", "currency", "dates", "visibility"),
    columns: [
      "sourceId",
      "clientSourceId",
      "frequency",
      "nextDate",
      "status",
      "currencyCode",
      "amount",
    ],
    createOptions: [
      { name: "client", type: "string", description: "Client sourceId" },
      {
        name: "frequency",
        type: "string",
        description: "Recurrence frequency (weekly, monthly, yearly, etc.)",
      },
      { name: "next-issue-date", type: "string", description: "Next issue date (YYYY-MM-DD)" },
      { name: "currency", type: "string", description: "3-letter currency code" },
      { name: "notes", type: "string", description: "Invoice notes", clearable: true },
      { name: "terms", type: "string", description: "Payment terms", clearable: true },
      { name: "lines", type: "json", description: "Line items as JSON array" },
    ],
    createOptionMap: {
      client: "clientSourceId",
      frequency: "frequency",
      "next-issue-date": "nextIssueDate",
      currency: "currencyCode",
      notes: "notes",
      terms: "terms",
      lines: "lines",
    },
    includeHistory: true,
    actions: [
      {
        name: "generate-now",
        action: "generate_now",
        summary: "Immediately generate an invoice from a recurring template",
      },
      { name: "duplicate", action: "duplicate", summary: "Duplicate a recurring template" },
      ...archiveLifecycleActions("recurring template"),
    ],
  }),
};

export const retainersGroup: CommandGroup = {
  name: "retainers",
  aliases: ["retainer"],
  summary: "Manage client retainers, period invoice generation and excess billing",
  commands: [
    ...resourceCrudCommands({
      resource: "retainers",
      singular: "retainer",
      plural: "retainers",
      listOptions: resourceFilters("status", "client", "currency", "dates", "visibility"),
      columns: ["sourceId", "clientSourceId", "title", "status", "currencyCode", "amount"],
      createOptions: [
        { name: "client", type: "string", description: "Client sourceId" },
        { name: "title", type: "string", description: "Retainer title" },
        { name: "amount", type: "number", description: "Retainer fee per period" },
        { name: "currency", type: "string", description: "3-letter currency code" },
        { name: "start-date", type: "string", description: "Start date (YYYY-MM-DD)" },
        { name: "hours", type: "number", description: "Included hours per period" },
      ],
      createOptionMap: {
        client: "clientSourceId",
        title: "title",
        amount: "amount",
        currency: "currencyCode",
        "start-date": "startDate",
        hours: "hoursBudget",
      },
      includeHistory: true,
      actions: [
        {
          name: "generate-invoice",
          action: "generate_invoice",
          summary: "Generate the current period retainer invoice",
        },
        {
          name: "invoice-excess",
          action: "invoice_excess",
          summary: "Invoice excess time logged beyond the retainer allowance",
        },
        ...archiveLifecycleActions("retainer"),
      ],
    }),
    endpointCommand({
      name: "setup-status",
      summary: "Check retainer onboarding/setup prompt status",
      method: "GET",
      path: "/api/retainers/setup",
    }),
    endpointCommand({
      name: "setup-dismiss",
      summary: "Dismiss the retainer onboarding notice for one or more clients",
      method: "POST",
      path: "/api/retainers/setup/dismiss",
      options: [
        {
          name: "client-id",
          type: "array",
          description: "Client sourceId to dismiss (repeatable; mapped to clientSourceIds)",
        },
      ],
      bodyMap: { "client-id": "clientSourceIds" },
      bodyTransform(_ctx, body) {
        if (!Array.isArray(body.clientSourceIds) || body.clientSourceIds.length === 0) {
          throw new CliError(
            'Missing client ID: pass --client-id <sourceId> (or --data \'{"clientSourceIds":["..."]}\')',
            ExitCode.USAGE,
          );
        }
        return body;
      },
      sendEmptyObject: true,
    }),
  ],
};
