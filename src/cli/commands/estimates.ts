import type { CommandGroup, OptionSpec } from "../types";
import {
  archiveLifecycleActions,
  COMMON_LIST_OPTIONS,
  endpointCommand,
  multipartUploadCommand,
  resourceCrudCommands,
} from "./crud";

const ESTIMATE_LIST_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_LIST_OPTIONS,
  {
    name: "status",
    type: "string",
    choices: ["draft", "sent", "viewed", "accepted", "declined", "invoiced"],
    description: "Filter by status",
  },
  { name: "client", type: "string", description: "Filter by client sourceId" },
  { name: "currency", type: "string", description: "Filter by 3-letter currency code" },
  {
    name: "doc-type",
    type: "string",
    choices: ["estimate", "proposal"],
    description: "Filter by document type (estimate or proposal)",
  },
];

const ESTIMATE_LIST_QUERY_MAP: Record<string, string> = {
  view: "view",
  query: "q",
  status: "status",
  client: "client",
  currency: "currency",
  "doc-type": "docType",
  sort: "sort",
  dir: "dir",
};

const ESTIMATE_OPTIONS: readonly OptionSpec[] = [
  { name: "client", type: "string", description: "Client sourceId" },
  { name: "estimate-number", type: "string", description: "Estimate / proposal number" },
  { name: "create-date", type: "string", description: "Issue date (YYYY-MM-DD)" },
  { name: "currency", type: "string", description: "3-letter currency code" },
  { name: "notes", type: "string", description: "Notes", clearable: true },
  { name: "terms", type: "string", description: "Terms", clearable: true },
  { name: "lines", type: "json", description: "Line items as JSON array" },
];

const ESTIMATE_MAP: Record<string, string> = {
  client: "clientSourceId",
  "estimate-number": "estimateNumber",
  "create-date": "createDate",
  currency: "currencyCode",
  notes: "notes",
  terms: "terms",
  lines: "lines",
};

export const estimatesGroup: CommandGroup = {
  name: "estimates",
  aliases: ["estimate", "proposals"],
  summary: "Create, edit, send, convert, download PDF and manage estimates and proposals",
  commands: [
    ...resourceCrudCommands({
      resource: "estimates",
      singular: "estimate",
      plural: "estimates",
      listPath: "/api/estimates/list",
      listOptions: ESTIMATE_LIST_OPTIONS,
      listQueryMap: ESTIMATE_LIST_QUERY_MAP,
      listEvery: { resource: "estimates" },
      listBulkKeys: ["recent"],
      columns: [
        "sourceId",
        "estimateNumber",
        "clientSourceId",
        "createDate",
        "status",
        "currencyCode",
        "amount",
      ],
      createOptions: ESTIMATE_OPTIONS,
      createOptionMap: ESTIMATE_MAP,
      includeHistory: true,
      actions: [
        {
          name: "mark-sent",
          action: "mark_sent",
          summary: "Mark a draft estimate as sent (no email)",
        },
        {
          name: "send",
          action: "send_by_email",
          summary: "Email an estimate to the client",
          options: [
            {
              name: "to",
              type: "string",
              description: "Recipient email address",
            },
            { name: "subject", type: "string", description: "Email subject" },
            { name: "message", type: "string", description: "Email message body" },
          ],
          optionMap: { to: "to", subject: "subject", message: "message" },
        },
        { name: "accept", action: "accept", summary: "Mark an estimate as accepted" },
        { name: "decline", action: "decline", summary: "Mark an estimate as declined" },
        {
          name: "convert-to-invoice",
          action: "convert_to_invoice",
          summary: "Convert an estimate into a new invoice",
        },
        {
          name: "convert-to-project",
          action: "convert_to_project",
          summary: "Convert an estimate into a new project",
        },
        {
          name: "duplicate",
          action: "duplicate",
          summary: "Duplicate an estimate into a new draft",
        },
        ...archiveLifecycleActions("estimate"),
      ],
    }),
    endpointCommand({
      name: "recent",
      summary: "List the 10 estimates created most recently",
      method: "GET",
      path: "/api/estimates/recent",
    }),
    endpointCommand({
      name: "next-number",
      summary: "Preview the next automatic estimate number",
      method: "GET",
      path: "/api/estimates/next-number",
    }),
    endpointCommand({
      name: "pdf",
      summary: "Download an estimate as a binary PDF file",
      method: "GET",
      path: "/api/estimates/:sourceId/pdf",
      args: [{ name: "sourceId", description: "Estimate sourceId", required: true }],
      staticQuery: { download: "1" },
      binary: true,
    }),
    endpointCommand({
      name: "share-link",
      aliases: ["share-link-get"],
      summary: "Get the public share link for an estimate (does not mark drafts as sent)",
      method: "GET",
      path: "/api/estimates/:sourceId/share-link",
      args: [{ name: "sourceId", description: "Estimate sourceId", required: true }],
    }),
  ],
  subgroups: [
    {
      name: "comments",
      summary: "Read and post comments on an estimate",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List comments on an estimate",
          method: "GET",
          path: "/api/estimates/:sourceId/comments",
          args: [{ name: "sourceId", description: "Estimate sourceId", required: true }],
        }),
        endpointCommand({
          name: "add",
          summary: "Add a comment to an estimate",
          method: "POST",
          path: "/api/estimates/:sourceId/comments",
          args: [{ name: "sourceId", description: "Estimate sourceId", required: true }],
          options: [{ name: "body", type: "string", description: "Comment text" }],
          bodyMap: { body: "body" },
        }),
      ],
    },
    {
      name: "attachments",
      summary: "Manage files attached to an estimate",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List attachments on an estimate",
          method: "GET",
          path: "/api/estimates/:sourceId/attachments",
          args: [{ name: "sourceId", description: "Estimate sourceId", required: true }],
        }),
        multipartUploadCommand({
          name: "upload",
          summary: "Attach a PDF or image file to an estimate",
          path: "/api/estimates/:sourceId/attachments",
          args: [
            { name: "sourceId", description: "Estimate sourceId", required: true },
            { name: "file", description: "Local file path", required: true },
          ],
        }),
        endpointCommand({
          name: "download",
          summary: "Download an estimate attachment",
          method: "GET",
          path: "/api/estimates/:sourceId/attachments/:fileSourceId",
          args: [
            { name: "sourceId", description: "Estimate sourceId", required: true },
            { name: "fileSourceId", description: "Attachment file sourceId", required: true },
          ],
          binary: true,
        }),
        endpointCommand({
          name: "delete",
          summary: "Remove an attachment from an estimate",
          method: "DELETE",
          path: "/api/estimates/:sourceId/attachments/:fileSourceId",
          args: [
            { name: "sourceId", description: "Estimate sourceId", required: true },
            { name: "fileSourceId", description: "Attachment file sourceId", required: true },
          ],
        }),
      ],
    },
  ],
};
