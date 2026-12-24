import type { CommandGroup } from "../types";
import { archiveLifecycleActions, endpointCommand, resourceCrudCommands } from "./crud";

export const recurringGroup: CommandGroup = {
  name: "recurring",
  aliases: ["recurring-templates"],
  summary: "Manage recurring invoice templates and on-demand generation",
  commands: resourceCrudCommands({
    resource: "recurringProfiles",
    singular: "recurring template",
    plural: "recurring templates",
    columns: [
      "sourceId",
      "clientSourceId",
      "frequency",
      "nextIssueDate",
      "status",
      "currencyCode",
      "amount",
    ],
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
      columns: ["sourceId", "clientSourceId", "title", "status", "currencyCode", "amount"],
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
      summary: "Dismiss the retainer onboarding notice",
      method: "POST",
      path: "/api/retainers/setup/dismiss",
      sendEmptyObject: true,
    }),
  ],
};
