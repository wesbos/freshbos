import { CliError, ExitCode } from "../types";
import type { CommandGroup, HttpMethod } from "../types";
import { endpointCommand, PAGE_LIST_OPTIONS, requireArg, resourceListQuery } from "./crud";

export const portalGroup: CommandGroup = {
  name: "portal",
  summary:
    "Client portal operations (session, documents, agreements, payments, saved cards, team, project files)",
  commands: [
    endpointCommand({
      name: "session",
      summary: "Check current client portal session",
      method: "GET",
      path: "/api/portal/session",
    }),
    endpointCommand({
      name: "request-link",
      summary: "Request a client portal magic sign-in link",
      method: "POST",
      path: "/api/portal/request-link",
      options: [{ name: "email", type: "string", description: "Client contact email" }],
      bodyMap: { email: "email" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "verify",
      summary: "Verify a client portal sign-in token",
      method: "POST",
      path: "/api/portal/verify",
      options: [{ name: "portal-token", type: "string", description: "Portal magic token" }],
      bodyMap: { "portal-token": "token" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "logout",
      summary: "Sign out of the client portal",
      method: "POST",
      path: "/api/portal/logout",
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "documents",
      summary: "List invoices, estimates and documents visible in the client portal",
      method: "GET",
      path: "/api/portal/documents",
    }),
    endpointCommand({
      name: "download",
      summary: "Download a portal document ZIP or PDF",
      method: "POST",
      path: "/api/portal/download",
      binary: true,
    }),
    endpointCommand({
      name: "comments",
      summary: "List portal document comments",
      method: "GET",
      path: "/api/portal/comments",
      options: [
        { name: "kind", type: "string", description: "Document kind (invoice, estimate)" },
        { name: "id", type: "string", description: "Document sourceId" },
      ],
      queryMap: { kind: "kind", id: "sourceId" },
    }),
    endpointCommand({
      name: "comment-add",
      summary: "Post a comment in the client portal",
      method: "POST",
      path: "/api/portal/comments",
    }),
    endpointCommand({
      name: "checkout",
      summary: "Start an online checkout payment from the client portal",
      method: "POST",
      path: "/api/portal/checkout",
    }),
    endpointCommand({
      name: "pay-saved-info",
      summary: "Get saved-card payment options in the client portal",
      method: "GET",
      path: "/api/portal/pay-saved",
    }),
    endpointCommand({
      name: "pay-saved",
      summary: "Pay an invoice with a saved card in the client portal",
      method: "POST",
      path: "/api/portal/pay-saved",
    }),
    endpointCommand({
      name: "card-setup-get",
      summary: "Get card-on-file setup status in the client portal",
      method: "GET",
      path: "/api/portal/card-setup",
    }),
    endpointCommand({
      name: "card-setup",
      summary: "Start saving a payment card in the client portal",
      method: "POST",
      path: "/api/portal/card-setup",
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "saved-card",
      summary: "Inspect saved card in the client portal",
      method: "GET",
      path: "/api/portal/saved-card",
    }),
    endpointCommand({
      name: "saved-card-delete",
      summary: "Delete saved card in the client portal",
      method: "DELETE",
      path: "/api/portal/saved-card",
    }),
    endpointCommand({
      name: "saved-card-remove",
      summary: "Remove a specific saved card in the client portal",
      method: "DELETE",
      path: "/api/portal/saved-cards/:methodId",
      args: [{ name: "methodId", description: "Payment method ID", required: true }],
    }),
    endpointCommand({
      name: "saved-card-default",
      summary: "Set default saved card in the client portal",
      method: "POST",
      path: "/api/portal/saved-cards/:methodId/default",
      args: [{ name: "methodId", description: "Payment method ID", required: true }],
      sendEmptyObject: true,
    }),
  ],
  subgroups: [
    {
      name: "agreements",
      summary: "Client portal e-sign agreements",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List portal agreements",
          method: "GET",
          path: "/api/portal/agreements",
        }),
        endpointCommand({
          name: "get",
          summary: "Get a portal agreement",
          method: "GET",
          path: "/api/portal/agreements/:sourceId",
          args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
        }),
        endpointCommand({
          name: "pdf",
          summary: "Download a portal agreement PDF",
          method: "GET",
          path: "/api/portal/agreements/:sourceId/pdf",
          args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
          binary: true,
        }),
        endpointCommand({
          name: "image",
          summary: "Download an inline image from a portal agreement",
          method: "GET",
          path: "/api/portal/agreements/:sourceId/images/:fileSourceId",
          args: [
            { name: "sourceId", description: "Agreement sourceId", required: true },
            { name: "fileSourceId", description: "Image fileSourceId", required: true },
          ],
          binary: true,
        }),
        endpointCommand({
          name: "sign",
          summary: "Sign an agreement in the client portal",
          method: "POST",
          path: "/api/portal/agreements/:sourceId/sign",
          args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
        }),
        endpointCommand({
          name: "decline",
          summary: "Decline an agreement in the client portal",
          method: "POST",
          path: "/api/portal/agreements/:sourceId/decline",
          args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
        }),
        endpointCommand({
          name: "viewed",
          summary: "Record a portal agreement view",
          method: "POST",
          path: "/api/portal/agreements/:sourceId/viewed",
          args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
          sendEmptyObject: true,
        }),
      ],
    },
    {
      name: "team",
      summary: "Manage client portal team contacts",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List portal team members",
          method: "GET",
          path: "/api/portal/team",
        }),
        endpointCommand({
          name: "add",
          summary: "Invite/add a portal team member",
          method: "POST",
          path: "/api/portal/team",
        }),
        endpointCommand({
          name: "delete",
          summary: "Remove a portal team member",
          method: "DELETE",
          path: "/api/portal/team/:id",
          args: [{ name: "id", description: "Team member ID", required: true }],
        }),
      ],
    },
    {
      name: "projects",
      summary: "Client portal project comments and files",
      commands: [
        endpointCommand({
          name: "comments",
          summary: "List project comments in the client portal",
          method: "GET",
          path: "/api/portal/projects/:projectSourceId/comments",
          args: [{ name: "projectSourceId", description: "Project sourceId", required: true }],
        }),
        endpointCommand({
          name: "comment-add",
          summary: "Add a project comment in the client portal",
          method: "POST",
          path: "/api/portal/projects/:projectSourceId/comments",
          args: [{ name: "projectSourceId", description: "Project sourceId", required: true }],
        }),
        {
          name: "file-upload",
          summary: "Upload a file to a project from the client portal",
          args: [
            { name: "projectSourceId", description: "Project sourceId", required: true },
            { name: "file", description: "Local file path", required: true },
          ],
          endpoints: [{ method: "POST", path: "/api/portal/projects/:projectSourceId/files" }],
          mutating: true,
          async run(ctx) {
            const projectSourceId = requireArg(ctx, "projectSourceId");
            const filePath = requireArg(ctx, "file");
            const data = await ctx.client.uploadRaw(
              "POST",
              `/api/portal/projects/${encodeURIComponent(projectSourceId)}/files`,
              filePath,
              { filenameHeader: "X-Filename" },
            );
            return { data };
          },
        },
        endpointCommand({
          name: "file-download",
          summary: "Download a project file from the client portal",
          method: "GET",
          path: "/api/portal/projects/:projectSourceId/files/:fileSourceId",
          args: [
            { name: "projectSourceId", description: "Project sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
          binary: true,
        }),
        endpointCommand({
          name: "file-delete",
          summary: "Delete a project file from the client portal",
          method: "DELETE",
          path: "/api/portal/projects/:projectSourceId/files/:fileSourceId",
          args: [
            { name: "projectSourceId", description: "Project sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
        }),
      ],
    },
  ],
};

export const publicGroup: CommandGroup = {
  name: "public",
  summary:
    "Interact with public token/slug links (invoices, estimates, agreements, checkout links, logo)",
  commands: [
    endpointCommand({
      name: "logo",
      summary: "Download the public business logo",
      method: "GET",
      path: "/api/public/logo",
      skipAuth: true,
      binary: true,
    }),
  ],
  subgroups: [
    {
      name: "invoice",
      summary: "Public shared invoice endpoints",
      commands: [
        endpointCommand({
          name: "get",
          summary: "View a public invoice by token",
          method: "GET",
          path: "/api/public/invoices/:token",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "pdf",
          summary: "Download a public invoice PDF",
          method: "GET",
          path: "/api/public/invoices/:token/pdf",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
          binary: true,
        }),
        endpointCommand({
          name: "attachment",
          summary: "Download an attachment from a public invoice",
          method: "GET",
          path: "/api/public/invoices/:token/attachments/:fileSourceId",
          args: [
            { name: "token", description: "Public invoice token", required: true },
            { name: "fileSourceId", description: "Attachment fileSourceId", required: true },
          ],
          skipAuth: true,
          binary: true,
        }),
        endpointCommand({
          name: "comments",
          summary: "List comments on a public invoice",
          method: "GET",
          path: "/api/public/invoices/:token/comments",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "comment-add",
          summary: "Add a client comment to a public invoice",
          method: "POST",
          path: "/api/public/invoices/:token/comments",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "viewed",
          summary: "Mark a public invoice as viewed",
          method: "POST",
          path: "/api/public/invoices/:token/viewed",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "checkout",
          summary: "Start Stripe checkout on a public invoice",
          method: "POST",
          path: "/api/public/invoices/:token/checkout",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "pay",
          summary: "Submit payment on a public invoice",
          method: "POST",
          path: "/api/public/invoices/:token/pay",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "paypal",
          summary: "Create a PayPal order for a public invoice",
          method: "POST",
          path: "/api/public/invoices/:token/paypal",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "paypal-capture",
          summary: "Capture a PayPal order for a public invoice",
          method: "POST",
          path: "/api/public/invoices/:token/paypal-capture",
          args: [{ name: "token", description: "Public invoice token", required: true }],
          skipAuth: true,
        }),
      ],
    },
    {
      name: "estimate",
      summary: "Public shared estimate endpoints",
      commands: [
        endpointCommand({
          name: "get",
          summary: "View a public estimate by token",
          method: "GET",
          path: "/api/public/estimates/:token",
          args: [{ name: "token", description: "Public estimate token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "pdf",
          summary: "Download a public estimate PDF",
          method: "GET",
          path: "/api/public/estimates/:token/pdf",
          args: [{ name: "token", description: "Public estimate token", required: true }],
          skipAuth: true,
          binary: true,
        }),
        endpointCommand({
          name: "attachment",
          summary: "Download an attachment from a public estimate",
          method: "GET",
          path: "/api/public/estimates/:token/attachments/:fileSourceId",
          args: [
            { name: "token", description: "Public estimate token", required: true },
            { name: "fileSourceId", description: "Attachment fileSourceId", required: true },
          ],
          skipAuth: true,
          binary: true,
        }),
        endpointCommand({
          name: "image",
          summary: "Download an inline image from a public estimate",
          method: "GET",
          path: "/api/public/estimates/:token/images/:fileSourceId",
          args: [
            { name: "token", description: "Public estimate token", required: true },
            { name: "fileSourceId", description: "Image fileSourceId", required: true },
          ],
          skipAuth: true,
          binary: true,
        }),
        endpointCommand({
          name: "comments",
          summary: "List comments on a public estimate",
          method: "GET",
          path: "/api/public/estimates/:token/comments",
          args: [{ name: "token", description: "Public estimate token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "comment-add",
          summary: "Post a comment on a public estimate",
          method: "POST",
          path: "/api/public/estimates/:token/comments",
          args: [{ name: "token", description: "Public estimate token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "accept",
          summary: "Accept a public estimate",
          method: "POST",
          path: "/api/public/estimates/:token/accept",
          args: [{ name: "token", description: "Public estimate token", required: true }],
          skipAuth: true,
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "checkout",
          summary: "Start deposit checkout for a public estimate",
          method: "POST",
          path: "/api/public/estimates/:token/checkout",
          args: [{ name: "token", description: "Public estimate token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "viewed",
          summary: "Record a public estimate view",
          method: "POST",
          path: "/api/public/estimates/:token/viewed",
          args: [{ name: "token", description: "Public estimate token", required: true }],
          skipAuth: true,
          sendEmptyObject: true,
        }),
      ],
    },
    {
      name: "agreement",
      summary: "Public shared agreement signing endpoints",
      commands: [
        endpointCommand({
          name: "get",
          summary: "View a public agreement by signer token",
          method: "GET",
          path: "/api/public/agreements/:token",
          args: [{ name: "token", description: "Public agreement token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "pdf",
          summary: "Download a public agreement PDF",
          method: "GET",
          path: "/api/public/agreements/:token/pdf",
          args: [{ name: "token", description: "Public agreement token", required: true }],
          skipAuth: true,
          binary: true,
        }),
        endpointCommand({
          name: "image",
          summary: "Download an inline image from a public agreement",
          method: "GET",
          path: "/api/public/agreements/:token/images/:fileSourceId",
          args: [
            { name: "token", description: "Public agreement token", required: true },
            { name: "fileSourceId", description: "Image fileSourceId", required: true },
          ],
          skipAuth: true,
          binary: true,
        }),
        endpointCommand({
          name: "sign",
          summary: "Sign a public agreement",
          method: "POST",
          path: "/api/public/agreements/:token/sign",
          args: [{ name: "token", description: "Public agreement token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "decline",
          summary: "Decline a public agreement",
          method: "POST",
          path: "/api/public/agreements/:token/decline",
          args: [{ name: "token", description: "Public agreement token", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "viewed",
          summary: "Record a public agreement view",
          method: "POST",
          path: "/api/public/agreements/:token/viewed",
          args: [{ name: "token", description: "Public agreement token", required: true }],
          skipAuth: true,
          sendEmptyObject: true,
        }),
      ],
    },
    {
      name: "checkout-link",
      summary: "Public hosted checkout link endpoints",
      commands: [
        endpointCommand({
          name: "get",
          summary: "Inspect a public checkout link by slug",
          method: "GET",
          path: "/api/public/checkout-links/:slug",
          args: [{ name: "slug", description: "Checkout link slug", required: true }],
          skipAuth: true,
        }),
        endpointCommand({
          name: "checkout",
          summary: "Start checkout on a public checkout link",
          method: "POST",
          path: "/api/public/checkout-links/:slug/checkout",
          args: [{ name: "slug", description: "Checkout link slug", required: true }],
          skipAuth: true,
        }),
      ],
    },
  ],
};

export const resourcesGroup: CommandGroup = {
  name: "resources",
  aliases: ["res"],
  summary: "Generic CRUD, actions and history across any /api/resources/:resource collection",
  commands: [
    {
      name: "list",
      summary: "List any resource collection by name",
      args: [
        {
          name: "resource",
          description: "Resource name (e.g. invoices, clients, items, taxes)",
          required: true,
        },
      ],
      options: PAGE_LIST_OPTIONS,
      endpoints: [{ method: "GET", path: "/api/resources/:resource" }],
      async run(ctx) {
        const resource = requireArg(ctx, "resource");
        const data = await ctx.client.requestJson(
          "GET",
          `/api/resources/${encodeURIComponent(resource)}`,
          {
            query: resourceListQuery(ctx.options),
          },
        );
        return { data };
      },
    },
    {
      name: "get",
      summary: "Get a single record by resource name and sourceId",
      args: [
        { name: "resource", description: "Resource name", required: true },
        { name: "id", description: "Record sourceId", required: true },
      ],
      endpoints: [{ method: "GET", path: "/api/resources/:resource/:sourceId" }],
      async run(ctx) {
        const resource = requireArg(ctx, "resource");
        const id = requireArg(ctx, "id");
        const data = await ctx.client.requestJson(
          "GET",
          `/api/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}`,
        );
        return { data };
      },
    },
    {
      name: "create",
      summary: "Create a record in any resource collection",
      args: [{ name: "resource", description: "Resource name", required: true }],
      endpoints: [{ method: "POST", path: "/api/resources/:resource" }],
      mutating: true,
      async run(ctx) {
        const resource = requireArg(ctx, "resource");
        const body = await ctx.resolveBody();
        const data = await ctx.client.requestJson(
          "POST",
          `/api/resources/${encodeURIComponent(resource)}`,
          {
            body,
          },
        );
        return { data };
      },
    },
    {
      name: "update",
      summary: "Update a record in any resource collection",
      args: [
        { name: "resource", description: "Resource name", required: true },
        { name: "id", description: "Record sourceId", required: true },
      ],
      endpoints: [{ method: "PUT", path: "/api/resources/:resource/:sourceId" }],
      mutating: true,
      async run(ctx) {
        const resource = requireArg(ctx, "resource");
        const id = requireArg(ctx, "id");
        const body = await ctx.resolveBody();
        const data = await ctx.client.requestJson(
          "PUT",
          `/api/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}`,
          { body },
        );
        return { data };
      },
    },
    {
      name: "delete",
      summary: "Delete a record in any resource collection",
      args: [
        { name: "resource", description: "Resource name", required: true },
        { name: "id", description: "Record sourceId", required: true },
      ],
      endpoints: [{ method: "DELETE", path: "/api/resources/:resource/:sourceId" }],
      mutating: true,
      async run(ctx) {
        const resource = requireArg(ctx, "resource");
        const id = requireArg(ctx, "id");
        const data = await ctx.client.requestJson(
          "DELETE",
          `/api/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}`,
        );
        return { data };
      },
    },
    {
      name: "action",
      summary: "Invoke a named action on any resource record",
      args: [
        { name: "resource", description: "Resource name", required: true },
        { name: "id", description: "Record sourceId", required: true },
        {
          name: "action",
          description: "Action name (e.g. mark_sent, duplicate, archive)",
          required: true,
        },
      ],
      endpoints: [{ method: "POST", path: "/api/resources/:resource/:sourceId/actions/:action" }],
      mutating: true,
      async run(ctx) {
        const resource = requireArg(ctx, "resource");
        const id = requireArg(ctx, "id");
        const action = requireArg(ctx, "action");
        const body = await ctx.resolveBody();
        const data = await ctx.client.requestJson(
          "POST",
          `/api/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`,
          { body: Object.keys(body).length > 0 ? body : {} },
        );
        return { data };
      },
    },
    {
      name: "history",
      summary: "Get audit history for any resource record",
      args: [
        { name: "resource", description: "Resource name", required: true },
        { name: "id", description: "Record sourceId", required: true },
      ],
      endpoints: [{ method: "GET", path: "/api/resources/:resource/:sourceId/history" }],
      async run(ctx) {
        const resource = requireArg(ctx, "resource");
        const id = requireArg(ctx, "id");
        const data = await ctx.client.requestJson(
          "GET",
          `/api/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}/history`,
        );
        return { data };
      },
    },
  ],
};

const HTTP_METHODS = new Set<HttpMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export const apiGroup: CommandGroup = {
  name: "api",
  summary: "Low-level authenticated HTTP escape hatch for any BosBooks API endpoint",
  commands: [
    {
      name: "request",
      aliases: ["call"],
      summary:
        "Send an authenticated request to any BosBooks API path (e.g. bosbooks api request GET /api/health)",
      args: [
        {
          name: "method",
          description: "HTTP method: GET, POST, PUT, PATCH, DELETE",
          required: true,
        },
        { name: "path", description: "API path starting with /api/", required: true },
      ],
      options: [
        { name: "query", type: "array", description: "Query parameter key=value (repeatable)" },
        { name: "binary", type: "boolean", description: "Treat response as raw binary bytes" },
      ],
      mutating: true,
      async run(ctx) {
        const method = requireArg(ctx, "method").toUpperCase() as HttpMethod;
        if (!HTTP_METHODS.has(method)) {
          throw new CliError(
            `Unsupported HTTP method "${method}". Expected: ${[...HTTP_METHODS].join(", ")}`,
            ExitCode.USAGE,
          );
        }
        const endpointPath = requireArg(ctx, "path");
        const query: Record<string, string> = {};
        const qList = (ctx.options.query as string[] | undefined) ?? [];
        for (const item of qList) {
          const eq = item.indexOf("=");
          if (eq <= 0) {
            throw new CliError(`Invalid --query "${item}". Expected key=value`, ExitCode.USAGE);
          }
          query[item.slice(0, eq)] = item.slice(eq + 1);
        }
        const body = method === "GET" ? undefined : await ctx.resolveBody();
        const payload = body && Object.keys(body).length > 0 ? body : undefined;
        if (ctx.options.binary) {
          const binary = await ctx.client.requestBinary(method, endpointPath, {
            query,
            body: payload,
          });
          return { binary };
        }
        const data = await ctx.client.requestJson(method, endpointPath, {
          query,
          body: payload,
        });
        return { data };
      },
    },
  ],
};
