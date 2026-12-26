import { assertNoBodyFlags, assertNoFields } from "../body";
import { encodePathSegment } from "../security";
import type { CommandDef, CommandGroup, HttpMethod } from "../types";
import { CliError, ExitCode } from "../types";
import { endpointCommand, requireArg, RESOURCE_LIST_OPTIONS, resourceListQuery } from "./crud";
import { fetchList, PAGING_OPTIONS } from "./paging";

type RouteOpts = {
  skipAuth?: boolean;
  binary?: boolean;
  readOnly?: boolean;
  sendEmptyObject?: boolean;
  staticQuery?: Record<string, string | number | boolean>;
  options?: Parameters<typeof endpointCommand>[0]["options"];
  queryMap?: Record<string, string>;
  bodyMap?: Record<string, string>;
};

/** Compact route builder for portal & public token endpoints: infers required `:param` args from `path`. */
function route(
  name: string,
  method: HttpMethod,
  path: string,
  summary: string,
  opts: RouteOpts = {},
): CommandDef {
  const args = [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({
    name: m[1]!,
    description: `${m[1]!} parameter`,
    required: true,
  }));
  return endpointCommand({
    name,
    method,
    path,
    summary,
    args: args.length > 0 ? args : undefined,
    ...opts,
  });
}

const pub = (
  name: string,
  method: HttpMethod,
  path: string,
  summary: string,
  opts: RouteOpts = {},
) => route(name, method, path, summary, { skipAuth: true, ...opts });

export const portalGroup: CommandGroup = {
  name: "portal",
  summary:
    "Client portal operations (session, documents, agreements, payments, saved cards, team, project files)",
  commands: [
    route("session", "GET", "/api/portal/session", "Check current client portal session"),
    pub(
      "request-link",
      "POST",
      "/api/portal/request-link",
      "Request a client portal magic sign-in link",
      {
        options: [{ name: "email", type: "string", description: "Client contact email" }],
        bodyMap: { email: "email" },
      },
    ),
    pub("verify", "POST", "/api/portal/verify", "Verify a client portal sign-in token", {
      options: [{ name: "portal-token", type: "string", description: "Portal magic token" }],
      bodyMap: { "portal-token": "token" },
    }),
    route("logout", "POST", "/api/portal/logout", "Sign out of the client portal", {
      sendEmptyObject: true,
    }),
    route(
      "documents",
      "GET",
      "/api/portal/documents",
      "List invoices, estimates and documents in the portal",
    ),
    route("download", "POST", "/api/portal/download", "Download a portal document ZIP or PDF", {
      binary: true,
      readOnly: true,
    }),
    route("comments", "GET", "/api/portal/comments", "List portal document comments", {
      options: [
        {
          name: "kind",
          type: "string",
          choices: ["invoice", "estimate"],
          description: "Document kind (invoice or estimate)",
        },
        { name: "share-token", type: "string", description: "Document portal share token" },
      ],
      queryMap: { kind: "kind", "share-token": "token" },
    }),
    route("comment-add", "POST", "/api/portal/comments", "Post a comment in the client portal", {
      options: [
        {
          name: "kind",
          type: "string",
          choices: ["invoice", "estimate"],
          description: "Document kind",
        },
        { name: "share-token", type: "string", description: "Document portal share token" },
        { name: "body", type: "string", description: "Comment text" },
      ],
      bodyMap: { kind: "kind", "share-token": "token", body: "body" },
    }),
    route(
      "checkout",
      "POST",
      "/api/portal/checkout",
      "Start an online checkout payment from the portal",
    ),
    route(
      "pay-saved-info",
      "GET",
      "/api/portal/pay-saved",
      "Get saved-card payment options in the portal",
    ),
    route(
      "pay-saved",
      "POST",
      "/api/portal/pay-saved",
      "Pay an invoice with a saved card in the portal",
    ),
    route(
      "card-setup-get",
      "GET",
      "/api/portal/card-setup",
      "Get card-on-file setup status in the portal",
    ),
    route(
      "card-setup",
      "POST",
      "/api/portal/card-setup",
      "Start saving a payment card in the portal",
      {
        sendEmptyObject: true,
      },
    ),
    route("saved-card", "GET", "/api/portal/saved-card", "Inspect saved card in the client portal"),
    route(
      "saved-card-delete",
      "DELETE",
      "/api/portal/saved-card",
      "Delete saved card in the client portal",
    ),
    route(
      "saved-card-remove",
      "DELETE",
      "/api/portal/saved-cards/:methodId",
      "Remove a saved card in the portal",
    ),
    route(
      "saved-card-default",
      "POST",
      "/api/portal/saved-cards/:methodId/default",
      "Set default saved card",
      {
        sendEmptyObject: true,
      },
    ),
  ],
  subgroups: [
    {
      name: "agreements",
      summary: "Client portal e-sign agreements",
      commands: [
        route("list", "GET", "/api/portal/agreements", "List portal agreements"),
        route("get", "GET", "/api/portal/agreements/:sourceId", "Get a portal agreement"),
        route(
          "pdf",
          "GET",
          "/api/portal/agreements/:sourceId/pdf",
          "Download a portal agreement PDF",
          {
            staticQuery: { download: "1" },
            binary: true,
          },
        ),
        route(
          "image",
          "GET",
          "/api/portal/agreements/:sourceId/images/:fileSourceId",
          "Download an inline image from a portal agreement",
          { binary: true },
        ),
        route(
          "sign",
          "POST",
          "/api/portal/agreements/:sourceId/sign",
          "Sign an agreement in the portal",
        ),
        route(
          "decline",
          "POST",
          "/api/portal/agreements/:sourceId/decline",
          "Decline an agreement in the portal",
        ),
        route(
          "viewed",
          "POST",
          "/api/portal/agreements/:sourceId/viewed",
          "Record a portal agreement view",
          {
            sendEmptyObject: true,
          },
        ),
      ],
    },
    {
      name: "team",
      summary: "Manage client portal team contacts",
      commands: [
        route("list", "GET", "/api/portal/team", "List portal team members"),
        route("add", "POST", "/api/portal/team", "Invite/add a portal team member"),
        route("delete", "DELETE", "/api/portal/team/:id", "Remove a portal team member"),
      ],
    },
    {
      name: "projects",
      summary: "Client portal project comments and files",
      commands: [
        route(
          "comments",
          "GET",
          "/api/portal/projects/:projectSourceId/comments",
          "List portal project comments",
        ),
        route(
          "comment-add",
          "POST",
          "/api/portal/projects/:projectSourceId/comments",
          "Add portal project comment",
        ),
        {
          name: "file-upload",
          summary: "Upload a file to a project from the client portal",
          args: [
            { name: "projectSourceId", description: "Project sourceId", required: true },
            { name: "file", description: "Local file path", required: true },
          ],
          endpoints: [{ method: "POST", path: "/api/portal/projects/:projectSourceId/files" }],
          mutating: true,
          takesBody: false,
          async run(ctx) {
            const projectSourceId = encodePathSegment(
              requireArg(ctx, "projectSourceId"),
              "projectSourceId",
            );
            const filePath = requireArg(ctx, "file");
            const data = await ctx.client.uploadRaw(
              "POST",
              `/api/portal/projects/${projectSourceId}/files`,
              filePath,
              { filenameHeader: "X-Filename" },
            );
            return { data };
          },
        },
        route(
          "file-download",
          "GET",
          "/api/portal/projects/:projectSourceId/files/:fileSourceId",
          "Download a project file from the client portal",
          { binary: true },
        ),
        route(
          "file-delete",
          "DELETE",
          "/api/portal/projects/:projectSourceId/files/:fileSourceId",
          "Delete a project file from the client portal",
        ),
      ],
    },
  ],
};

export const publicGroup: CommandGroup = {
  name: "public",
  summary:
    "Interact with public token/slug links (invoices, estimates, agreements, checkout links, logo)",
  commands: [
    pub("logo", "GET", "/api/public/logo", "Download the public business logo", { binary: true }),
  ],
  subgroups: [
    {
      name: "invoice",
      summary: "Public shared invoice endpoints",
      commands: [
        pub("get", "GET", "/api/public/invoices/:token", "View a public invoice by token"),
        pub("pdf", "GET", "/api/public/invoices/:token/pdf", "Download a public invoice PDF", {
          staticQuery: { download: "1" },
          binary: true,
        }),
        pub(
          "attachment",
          "GET",
          "/api/public/invoices/:token/attachments/:fileSourceId",
          "Download a public invoice attachment",
          { binary: true },
        ),
        pub(
          "comments",
          "GET",
          "/api/public/invoices/:token/comments",
          "List comments on a public invoice",
        ),
        pub(
          "comment-add",
          "POST",
          "/api/public/invoices/:token/comments",
          "Add a comment to a public invoice",
        ),
        pub(
          "viewed",
          "POST",
          "/api/public/invoices/:token/viewed",
          "Mark a public invoice as viewed",
          {
            sendEmptyObject: true,
          },
        ),
        pub(
          "checkout",
          "POST",
          "/api/public/invoices/:token/checkout",
          "Start Stripe checkout on a public invoice",
        ),
        pub("pay", "POST", "/api/public/invoices/:token/pay", "Submit payment on a public invoice"),
        pub(
          "paypal",
          "POST",
          "/api/public/invoices/:token/paypal",
          "Create a PayPal order for a public invoice",
        ),
        pub(
          "paypal-capture",
          "POST",
          "/api/public/invoices/:token/paypal-capture",
          "Capture a PayPal order for a public invoice",
        ),
      ],
    },
    {
      name: "estimate",
      summary: "Public shared estimate endpoints",
      commands: [
        pub("get", "GET", "/api/public/estimates/:token", "View a public estimate by token"),
        pub("pdf", "GET", "/api/public/estimates/:token/pdf", "Download a public estimate PDF", {
          staticQuery: { download: "1" },
          binary: true,
        }),
        pub(
          "attachment",
          "GET",
          "/api/public/estimates/:token/attachments/:fileSourceId",
          "Download a public estimate attachment",
          { binary: true },
        ),
        pub(
          "image",
          "GET",
          "/api/public/estimates/:token/images/:fileSourceId",
          "Download an inline image from a public estimate",
          { binary: true },
        ),
        pub(
          "comments",
          "GET",
          "/api/public/estimates/:token/comments",
          "List comments on a public estimate",
        ),
        pub(
          "comment-add",
          "POST",
          "/api/public/estimates/:token/comments",
          "Post a comment on a public estimate",
        ),
        pub("accept", "POST", "/api/public/estimates/:token/accept", "Accept a public estimate", {
          sendEmptyObject: true,
        }),
        pub(
          "checkout",
          "POST",
          "/api/public/estimates/:token/checkout",
          "Start deposit checkout on a public estimate",
        ),
        pub(
          "viewed",
          "POST",
          "/api/public/estimates/:token/viewed",
          "Record a public estimate view",
          {
            sendEmptyObject: true,
          },
        ),
      ],
    },
    {
      name: "agreement",
      summary: "Public shared agreement signing endpoints",
      commands: [
        pub(
          "get",
          "GET",
          "/api/public/agreements/:token",
          "View a public agreement by signer token",
        ),
        pub("pdf", "GET", "/api/public/agreements/:token/pdf", "Download a public agreement PDF", {
          staticQuery: { download: "1" },
          binary: true,
        }),
        pub(
          "image",
          "GET",
          "/api/public/agreements/:token/images/:fileSourceId",
          "Download an inline image from a public agreement",
          { binary: true },
        ),
        pub("sign", "POST", "/api/public/agreements/:token/sign", "Sign a public agreement"),
        pub(
          "decline",
          "POST",
          "/api/public/agreements/:token/decline",
          "Decline a public agreement",
        ),
        pub(
          "viewed",
          "POST",
          "/api/public/agreements/:token/viewed",
          "Record a public agreement view",
          {
            sendEmptyObject: true,
          },
        ),
      ],
    },
    {
      name: "checkout-link",
      summary: "Public hosted checkout link endpoints",
      commands: [
        pub(
          "get",
          "GET",
          "/api/public/checkout-links/:slug",
          "Inspect a public checkout link by slug",
        ),
        pub(
          "checkout",
          "POST",
          "/api/public/checkout-links/:slug/checkout",
          "Start checkout on a checkout link",
        ),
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
      options: [...RESOURCE_LIST_OPTIONS, ...PAGING_OPTIONS],
      endpoints: [{ method: "GET", path: "/api/resources/:resource" }],
      async run(ctx) {
        const resource = encodePathSegment(requireArg(ctx, "resource"), "resource");
        const query = resourceListQuery(ctx.options);
        return {
          data: await fetchList(ctx, `/api/resources/${resource}`, query, { kind: "whole" }),
        };
      },
    },
    route(
      "get",
      "GET",
      "/api/resources/:resource/:sourceId",
      "Get a record by resource name and sourceId",
    ),
    route(
      "create",
      "POST",
      "/api/resources/:resource",
      "Create a record in any resource collection",
    ),
    route(
      "update",
      "PUT",
      "/api/resources/:resource/:sourceId",
      "Update a record in any resource collection",
    ),
    route(
      "delete",
      "DELETE",
      "/api/resources/:resource/:sourceId",
      "Delete a record in any resource collection",
    ),
    route(
      "action",
      "POST",
      "/api/resources/:resource/:sourceId/actions/:action",
      "Invoke a named action on any resource record",
      { sendEmptyObject: true },
    ),
    route(
      "history",
      "GET",
      "/api/resources/:resource/:sourceId/history",
      "Get audit history for any record",
    ),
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
      takesBody: true,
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
        for (const item of (ctx.options.query as string[] | undefined) ?? []) {
          const eq = item.indexOf("=");
          if (eq <= 0)
            throw new CliError("Invalid --query format. Expected key=value", ExitCode.USAGE);
          query[item.slice(0, eq)] = item.slice(eq + 1);
        }
        if (method === "GET") assertNoBodyFlags(ctx.global, "api request GET");
        const body = method === "GET" ? undefined : await ctx.resolveBody();
        const payload = body && Object.keys(body).length > 0 ? body : undefined;
        if (ctx.options.binary) {
          assertNoFields(ctx.global);
          return {
            binary: await ctx.client.requestBinary(method, endpointPath, {
              query,
              body: payload,
              allowHtml: true,
            }),
          };
        }
        return {
          data: await ctx.client.requestJson(method, endpointPath, {
            query,
            body: payload,
            allowText: true,
          }),
        };
      },
    },
  ],
};
