import type { CommandGroup } from "../types";
import { camelizeKeys } from "./camel-keys";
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
      paging: { kind: "next", max: 5000 },
      responseTransform: camelizeKeys,
      columns: ["sourceId", "originalFilename", "mediaType", "byteLength", "downloadedAt"],
    }),
    endpointCommand({
      name: "get",
      summary: "Get metadata for an uploaded file",
      method: "GET",
      path: "/api/files/:sourceId",
      responseTransform: camelizeKeys,
      args: [{ name: "sourceId", description: "File sourceId", required: true }],
    }),
    multipartUploadCommand({
      name: "upload",
      summary: "Upload a receipt, logo or document file (up to 10 MB)",
      path: "/api/files/upload",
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
        { name: "query", alias: "Q", type: "string", description: "Free-text search query (q)" },
        { name: "client", type: "string", description: "Filter by clientSourceId" },
        { name: "entity", type: "string", description: "Filter by entitySourceId" },
      ],
      queryMap: { query: "q", client: "clientSourceId", entity: "entitySourceId" },
      paging: { kind: "next", max: 500 },
      columns: ["sourceId", "toEmail", "subject", "status", "sentAt"],
    }),
    endpointCommand({
      name: "send",
      summary: "Send an email through the configured BosBooks mail transport",
      method: "POST",
      path: "/api/emails/send",
      options: [
        {
          name: "to",
          type: "string",
          description: "Recipient email address",
          rejectBlank: true,
        },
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
