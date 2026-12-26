import { AGREEMENT_STATUSES } from "../../shared/agreements";
import type { CommandGroup } from "../types";
import { CliError, ExitCode } from "../types";
import { endpointCommand } from "./crud";

export const agreementsGroup: CommandGroup = {
  name: "agreements",
  aliases: ["agreement", "contracts"],
  summary:
    "Create, send, countersign, void, export PDF and manage client e-sign agreements and templates",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List agreements",
      method: "GET",
      path: "/api/agreements",
      options: [
        {
          name: "status",
          type: "string",
          choices: AGREEMENT_STATUSES,
          description: "Filter by status",
        },
        { name: "client", type: "string", description: "Filter by clientSourceId" },
        { name: "deleted", type: "boolean", description: "Show deleted agreements" },
        { name: "estimate", type: "string", description: "Filter by linked estimateSourceId" },
        { name: "invoice", type: "string", description: "Filter by linked invoiceSourceId" },
        { name: "project", type: "string", description: "Filter by linked projectSourceId" },
      ],
      queryMap: {
        status: "status",
        client: "clientSourceId",
        deleted: "deleted",
        estimate: "estimateSourceId",
        invoice: "invoiceSourceId",
        project: "projectSourceId",
      },
      booleanQueryStyle: "1",
      columns: ["sourceId", "title", "clientSourceId", "status", "createdAt"],
    }),
    endpointCommand({
      name: "get",
      summary: "Get full details and audit trail for an agreement",
      method: "GET",
      path: "/api/agreements/:sourceId",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
    }),
    endpointCommand({
      name: "create",
      summary: "Create a new agreement draft",
      method: "POST",
      path: "/api/agreements",
      options: [
        { name: "title", type: "string", description: "Agreement title" },
        { name: "client", type: "string", description: "Client sourceId" },
        { name: "template", type: "string", description: "Optional agreement templateSourceId" },
        { name: "body", type: "string", description: "Agreement text / HTML body (bodyHtml)" },
        { name: "project", type: "string", description: "Linked projectSourceId" },
        { name: "invoice", type: "string", description: "Linked invoiceSourceId" },
        { name: "estimate", type: "string", description: "Linked estimateSourceId" },
        { name: "effective-date", type: "string", description: "Effective date (YYYY-MM-DD)" },
        { name: "expires-on", type: "string", description: "Expiration date (YYYY-MM-DD)" },
        {
          name: "requires-countersign",
          type: "boolean",
          description: "Require business owner/admin countersignature after signers sign",
        },
        { name: "signers", type: "json", description: "Signers JSON array" },
      ],
      bodyMap: {
        title: "title",
        client: "clientSourceId",
        template: "templateSourceId",
        body: "bodyHtml",
        project: "projectSourceId",
        invoice: "invoiceSourceId",
        estimate: "estimateSourceId",
        "effective-date": "effectiveDate",
        "expires-on": "expiresOn",
        "requires-countersign": "requiresCountersign",
        signers: "signers",
      },
    }),
    endpointCommand({
      name: "update",
      summary: "Update a draft agreement",
      method: "PUT",
      path: "/api/agreements/:sourceId",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      options: [
        { name: "title", type: "string", description: "Agreement title" },
        { name: "client", type: "string", description: "Client sourceId", clearable: true },
        { name: "body", type: "string", description: "Agreement text / HTML body (bodyHtml)" },
        {
          name: "effective-date",
          type: "string",
          description: "Effective date (YYYY-MM-DD)",
          clearable: true,
        },
        {
          name: "expires-on",
          type: "string",
          description: "Expiration date (YYYY-MM-DD)",
          clearable: true,
        },
        { name: "signers", type: "json", description: "Signers JSON array" },
      ],
      bodyMap: {
        title: "title",
        client: "clientSourceId",
        body: "bodyHtml",
        "effective-date": "effectiveDate",
        "expires-on": "expiresOn",
        signers: "signers",
      },
    }),
    endpointCommand({
      name: "delete",
      summary: "Delete / archive an agreement",
      method: "DELETE",
      path: "/api/agreements/:sourceId",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
    }),
    endpointCommand({
      name: "send",
      summary: "Send an agreement to its signers",
      method: "POST",
      path: "/api/agreements/:sourceId/send",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "countersign",
      summary: "Countersign an agreement awaiting your signature",
      method: "POST",
      path: "/api/agreements/:sourceId/countersign",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      options: [
        {
          name: "signature",
          type: "string",
          description:
            'Typed signature name (sent as {"type":"typed","text":"<name>"}; pass --data for drawn signatures)',
        },
        {
          name: "consent",
          type: "boolean",
          description: "Explicitly confirm electronic signature consent (required by the server)",
        },
        {
          name: "content-hash",
          type: "string",
          description: "Optional agreement contentHash for optimistic verification",
        },
      ],
      bodyMap: { "content-hash": "contentHash" },
      bodyTransform(ctx, body) {
        if (ctx.options.signature !== undefined) {
          body.signature = { type: "typed", text: String(ctx.options.signature) };
        }
        if (ctx.options.consent === true) {
          body.consent = true;
        }
        if (!body.signature) {
          throw new CliError(
            'Missing signature: pass --signature "Your Name" (or --data \'{"signature":...}\')',
            ExitCode.USAGE,
          );
        }
        return body;
      },
    }),
    endpointCommand({
      name: "duplicate",
      summary: "Duplicate an agreement into a new draft",
      method: "POST",
      path: "/api/agreements/:sourceId/duplicate",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "remind",
      summary: "Send a signing reminder to pending signers",
      method: "POST",
      path: "/api/agreements/:sourceId/remind",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "resend-completion",
      summary: "Resend the signed completion copy to a signer",
      method: "POST",
      path: "/api/agreements/:sourceId/resend-completion",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      options: [
        {
          name: "signer",
          type: "string",
          description: "Signer sourceId to resend completion email to",
        },
      ],
      bodyMap: { signer: "signerSourceId" },
    }),
    endpointCommand({
      name: "void",
      summary: "Void an outstanding agreement",
      method: "POST",
      path: "/api/agreements/:sourceId/void",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      options: [{ name: "reason", type: "string", description: "Reason for voiding" }],
      bodyMap: { reason: "reason" },
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "restore",
      summary: "Restore an archived/deleted agreement",
      method: "POST",
      path: "/api/agreements/:sourceId/restore",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "pdf",
      summary: "Download the signed or draft agreement PDF",
      method: "GET",
      path: "/api/agreements/:sourceId/pdf",
      args: [{ name: "sourceId", description: "Agreement sourceId", required: true }],
      staticQuery: { download: "1" },
      binary: true,
    }),
    endpointCommand({
      name: "signers",
      summary: "List known signer contacts across clients",
      method: "GET",
      path: "/api/agreements/signers",
      options: [
        {
          name: "client",
          type: "string",
          required: true,
          description: "Client sourceId to list signer contacts for",
        },
      ],
      queryMap: { client: "clientSourceId" },
    }),
  ],
  subgroups: [
    {
      name: "templates",
      summary: "Manage reusable agreement templates",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List agreement templates",
          method: "GET",
          path: "/api/agreements/templates",
          columns: ["sourceId", "name", "updatedAt"],
        }),
        endpointCommand({
          name: "create",
          summary: "Create a reusable agreement template",
          method: "POST",
          path: "/api/agreements/templates",
          options: [
            { name: "name", type: "string", description: "Template name" },
            { name: "title", type: "string", description: "Default agreement title" },
            { name: "body", type: "string", description: "Template HTML body (bodyHtml)" },
          ],
          bodyMap: { name: "name", title: "title", body: "bodyHtml" },
        }),
        endpointCommand({
          name: "update",
          summary: "Update an agreement template",
          method: "PUT",
          path: "/api/agreements/templates/:templateId",
          args: [{ name: "templateId", description: "Template ID", required: true }],
          options: [
            { name: "name", type: "string", description: "Template name" },
            { name: "title", type: "string", description: "Default agreement title" },
            { name: "body", type: "string", description: "Template HTML body (bodyHtml)" },
          ],
          bodyMap: { name: "name", title: "title", body: "bodyHtml" },
        }),
        endpointCommand({
          name: "delete",
          summary: "Delete / archive an agreement template",
          method: "DELETE",
          path: "/api/agreements/templates/:templateId",
          args: [{ name: "templateId", description: "Template ID", required: true }],
        }),
        endpointCommand({
          name: "restore",
          summary: "Restore a deleted agreement template",
          method: "POST",
          path: "/api/agreements/templates/:templateId/restore",
          args: [{ name: "templateId", description: "Template ID", required: true }],
          sendEmptyObject: true,
        }),
      ],
    },
  ],
};
