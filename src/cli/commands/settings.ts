import { LONG_OPERATION_TIMEOUT_MS } from "../client";
import { SETTINGS_SECTIONS } from "../../shared/settings-sections";
import type { CommandGroup } from "../types";
import { endpointCommand, liftIntoRecord } from "./crud";

export const settingsGroup: CommandGroup = {
  name: "settings",
  summary:
    "Read and update every BosBooks settings section, OIDC, payment options and Stripe saved cards",
  commands: [
    {
      name: "sections",
      summary: "List all editable settings section names",
      defaultColumns: ["section"],
      async run() {
        return { data: SETTINGS_SECTIONS.map((section) => ({ section })) };
      },
    },
    endpointCommand({
      name: "list",
      summary: "Get all redacted business settings sections",
      method: "GET",
      path: "/api/settings",
    }),
    endpointCommand({
      name: "get",
      summary:
        "Get a specific settings section (e.g. business, finance, brand, invoices, reminders, accounting, ai)",
      method: "GET",
      path: "/api/settings/:section",
      args: [{ name: "section", description: "Settings section name", required: true }],
    }),
    endpointCommand({
      name: "set",
      summary: "Update a settings section using --data / --set flags",
      method: "PUT",
      path: "/api/settings/:section",
      args: [{ name: "section", description: "Settings section name", required: true }],
      examples: [
        'bosbooks settings set invoices --set defaultTerms="Net 15" --set defaultNotes="Thank you"',
        "bosbooks settings set accounting --set lockDate=2025-12-31",
      ],
    }),
    endpointCommand({
      name: "oidc-get",
      summary: "Get OIDC single sign-on provider settings",
      method: "GET",
      path: "/api/settings/oidc",
    }),
    endpointCommand({
      name: "oidc-set",
      summary: "Update OIDC single sign-on provider settings",
      method: "PUT",
      path: "/api/settings/oidc",
    }),
    endpointCommand({
      name: "oidc-test",
      summary: "Test OIDC discovery/connectivity for configured issuer",
      method: "POST",
      path: "/api/settings/oidc/test",
      readOnly: true,
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "fee-expenses-preview",
      summary: "Preview automatic payment processor fee expense backfill",
      method: "GET",
      path: "/api/settings/payment-options/fee-expenses-preview",
      options: [
        {
          name: "from",
          type: "string",
          required: true,
          description: "Add fee expenses for payments from this date (YYYY-MM-DD)",
        },
      ],
      queryMap: { from: "from" },
    }),
    endpointCommand({
      name: "stripe-saved-cards-preview",
      summary: "Preview syncing saved Stripe payment methods to clients",
      method: "POST",
      path: "/api/settings/stripe-saved-cards/preview",
      readOnly: true,
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "stripe-saved-cards-apply",
      summary: "Apply saved Stripe payment methods sync",
      method: "POST",
      path: "/api/settings/stripe-saved-cards/apply",
      sendEmptyObject: true,
    }),
  ],
};

export const webhooksGroup: CommandGroup = {
  name: "webhooks",
  aliases: ["webhook"],
  summary: "Manage outbound webhooks, delivery logs, secret rotation and redeliveries",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List configured outbound webhooks",
      method: "GET",
      path: "/api/integrations/webhooks",
      columns: ["id", "url", "events", "active", "createdAt"],
    }),
    liftIntoRecord(
      endpointCommand({
        name: "create",
        summary: "Create a new outbound webhook endpoint (use --target-url, not global --url)",
        method: "POST",
        path: "/api/integrations/webhooks",
        options: [
          { name: "target-url", type: "string", description: "Webhook receiver HTTPS URL" },
          { name: "description", type: "string", description: "Optional webhook description" },
          { name: "events", type: "array", description: "Event name to subscribe to (repeatable)" },
          {
            name: "active",
            type: "boolean",
            description: "Whether the webhook is active (--no-active to create paused)",
          },
          {
            name: "enabled",
            type: "boolean",
            description: "Alias for --active (--no-enabled to create paused)",
          },
        ],
        bodyMap: {
          "target-url": "url",
          description: "description",
          events: "events",
          active: "active",
          enabled: "active",
        },
      }),
      {
        fields: ["secret"],
        idsNote: ({ id }) =>
          `The signing secret was not shown. To get a new one, run: bosbooks webhooks roll-secret ${String(id)}`,
      },
    ),
    endpointCommand({
      name: "update",
      summary: "Update an existing webhook",
      method: "PUT",
      path: "/api/integrations/webhooks/:id",
      args: [{ name: "id", description: "Webhook ID", required: true }],
      options: [
        { name: "target-url", type: "string", description: "Webhook receiver HTTPS URL" },
        {
          name: "description",
          type: "string",
          description: "Optional webhook description",
          clearable: true,
        },
        { name: "events", type: "array", description: "Event name to subscribe to (repeatable)" },
        { name: "active", type: "boolean", description: "Enable or pause webhook (--no-active)" },
      ],
      bodyMap: {
        "target-url": "url",
        description: "description",
        events: "events",
        active: "active",
      },
    }),
    endpointCommand({
      name: "delete",
      summary: "Delete a webhook",
      method: "DELETE",
      path: "/api/integrations/webhooks/:id",
      args: [{ name: "id", description: "Webhook ID", required: true }],
    }),
    endpointCommand({
      name: "test",
      summary: "Send a test event to a webhook",
      method: "POST",
      path: "/api/integrations/webhooks/:id/test",
      args: [{ name: "id", description: "Webhook ID", required: true }],
      sendEmptyObject: true,
    }),
    liftIntoRecord(
      endpointCommand({
        name: "roll-secret",
        summary:
          "Rotate the signing secret for a webhook and print the new one (it is shown only once)",
        method: "POST",
        path: "/api/integrations/webhooks/:id/roll-secret",
        args: [{ name: "id", description: "Webhook ID", required: true }],
        sendEmptyObject: true,
      }),
      { fields: ["secret"], idField: "secret" },
    ),
    endpointCommand({
      name: "deliveries",
      summary: "List recent webhook delivery attempts",
      method: "GET",
      path: "/api/integrations/webhooks/:id/deliveries",
      args: [{ name: "id", description: "Webhook ID", required: true }],
      columns: ["id", "event", "status", "responseStatus", "attempts", "createdAt"],
    }),
    endpointCommand({
      name: "redeliver",
      summary: "Replay a previous webhook delivery",
      method: "POST",
      path: "/api/integrations/webhook-deliveries/:deliveryId/redeliver",
      args: [{ name: "deliveryId", description: "Webhook delivery ID", required: true }],
      sendEmptyObject: true,
    }),
  ],
};

export const appsGroup: CommandGroup = {
  name: "apps",
  summary: "Run and monitor built-in BosBooks apps (Expense Categorizer)",
  commands: [],
  subgroups: [
    {
      name: "expense-categorizer",
      summary: "Built-in Expense Categorizer app",
      commands: [
        endpointCommand({
          name: "stats",
          summary: "Get Expense Categorizer statistics",
          method: "GET",
          path: "/api/apps/expense-categorizer/stats",
        }),
        endpointCommand({
          name: "run",
          summary: "Run the Expense Categorizer across expenses",
          method: "POST",
          path: "/api/apps/expense-categorizer/run",
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "test",
          summary: "Test Expense Categorizer rules/AI on a sample transaction",
          method: "POST",
          path: "/api/apps/expense-categorizer/test",
          readOnly: true,
        }),
      ],
    },
  ],
};

export const pluginsGroup: CommandGroup = {
  name: "plugins",
  aliases: ["plugin"],
  summary: "List, configure, disconnect and sync sandboxed BosBooks plugins",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List available plugins and your connections",
      method: "GET",
      path: "/api/plugins",
      columns: ["id", "name", "version", "connected"],
    }),
    endpointCommand({
      name: "save",
      summary: "Save your key and settings for a plugin (prefer --data @- for keys)",
      method: "PUT",
      path: "/api/plugins/:id",
      args: [{ name: "id", description: "Plugin ID (e.g. toggl)", required: true }],
      options: [
        { name: "key", type: "string", description: "Plugin API key (omit to keep saved key)" },
        { name: "settings", type: "json", description: "JSON object of plugin settings" },
      ],
      bodyMap: { key: "key", settings: "settings" },
    }),
    endpointCommand({
      name: "disconnect",
      summary: "Disconnect your saved plugin key and settings",
      method: "DELETE",
      path: "/api/plugins/:id",
      args: [{ name: "id", description: "Plugin ID", required: true }],
    }),
    endpointCommand({
      name: "sync",
      summary: "Run a plugin sync immediately",
      method: "POST",
      path: "/api/plugins/:id/sync",
      args: [{ name: "id", description: "Plugin ID", required: true }],
      sendEmptyObject: true,
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
  ],
};
