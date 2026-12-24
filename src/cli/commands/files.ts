import type { CommandGroup } from "../types";
import { endpointCommand, multipartUploadCommand } from "./crud";

export const filesGroup: CommandGroup = {
  name: "files",
  aliases: ["file", "uploads"],
  summary: "Upload, list, inspect, link, download and delete files and receipts",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List uploaded files and inbox documents",
      method: "GET",
      path: "/api/files",
      options: [
        { name: "query", alias: "Q", type: "string", description: "Search filenames" },
        { name: "limit", type: "number", description: "Maximum rows" },
        { name: "offset", type: "number", description: "Row offset" },
      ],
      queryMap: { query: "q", limit: "limit", offset: "offset" },
      columns: ["sourceId", "filename", "contentType", "byteLength", "createdAt"],
    }),
    endpointCommand({
      name: "get",
      summary: "Get metadata for an uploaded file",
      method: "GET",
      path: "/api/files/:sourceId",
      args: [{ name: "sourceId", description: "File sourceId", required: true }],
    }),
    multipartUploadCommand({
      name: "upload",
      summary: "Upload a receipt, logo or document file (up to 10 MB)",
      path: "/api/files/upload",
      options: [
        {
          name: "purpose",
          type: "string",
          description: "Optional upload purpose (e.g. receipt, logo, inbox)",
        },
      ],
      extraFieldsMap: { purpose: "purpose" },
    }),
    endpointCommand({
      name: "download",
      summary: "Download the raw bytes of an uploaded file",
      method: "GET",
      path: "/api/files/:sourceId/content",
      args: [{ name: "sourceId", description: "File sourceId", required: true }],
      binary: true,
    }),
    endpointCommand({
      name: "link",
      summary: "Link an uploaded file to an expense, invoice, estimate or bill",
      method: "POST",
      path: "/api/files/:sourceId/links",
      args: [{ name: "sourceId", description: "File sourceId", required: true }],
    }),
    endpointCommand({
      name: "delete",
      summary: "Delete an uploaded file",
      method: "DELETE",
      path: "/api/files/:sourceId",
      args: [{ name: "sourceId", description: "File sourceId", required: true }],
    }),
  ],
};

export const emailsGroup: CommandGroup = {
  name: "emails",
  aliases: ["email"],
  summary: "List sent emails, inspect email templates and send emails",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List sent email log entries",
      method: "GET",
      path: "/api/emails",
      options: [
        { name: "client", type: "string", description: "Filter by clientSourceId" },
        { name: "entity", type: "string", description: "Filter by entitySourceId" },
        { name: "limit", type: "number", description: "Maximum rows" },
      ],
      queryMap: { client: "clientSourceId", entity: "entitySourceId", limit: "limit" },
      columns: ["sourceId", "to", "subject", "status", "sentAt"],
    }),
    endpointCommand({
      name: "send",
      summary: "Send an email through the configured BosBooks mail transport",
      method: "POST",
      path: "/api/emails/send",
      options: [
        { name: "to", type: "string", description: "Recipient email address" },
        { name: "subject", type: "string", description: "Email subject" },
        { name: "body", type: "string", description: "Email message body" },
      ],
      bodyMap: { to: "to", subject: "subject", body: "body" },
    }),
    endpointCommand({
      name: "templates",
      summary: "List available email templates and merge variables",
      method: "GET",
      path: "/api/emails/templates",
    }),
  ],
};
