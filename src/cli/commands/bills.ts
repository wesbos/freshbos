import type { CommandGroup } from "../types";
import {
  archiveLifecycleActions,
  endpointCommand,
  multipartUploadCommand,
  resourceCrudCommands,
} from "./crud";

export const billsGroup: CommandGroup = {
  name: "bills",
  aliases: ["bill"],
  summary: "Manage vendor bills, attachments, scanning, bill payments and vendors",
  commands: [
    ...resourceCrudCommands({
      resource: "bills",
      singular: "bill",
      plural: "bills",
      listPath: "/api/bills/list",
      columns: [
        "sourceId",
        "billNumber",
        "vendorSourceId",
        "issueDate",
        "dueDate",
        "status",
        "currencyCode",
        "amount",
      ],
      includeHistory: true,
      actions: archiveLifecycleActions("bill"),
    }),
    multipartUploadCommand({
      name: "upload",
      summary: "Upload a vendor bill document (PDF/image) prior to scanning or attaching",
      path: "/api/bills/uploads",
    }),
    endpointCommand({
      name: "scan",
      summary: "AI-scan an uploaded vendor bill document to extract fields",
      method: "POST",
      path: "/api/bills/scan",
      options: [{ name: "file-id", type: "string", description: "Uploaded fileSourceId" }],
      bodyMap: { "file-id": "fileSourceId" },
    }),
    endpointCommand({
      name: "vendors-summary",
      summary: "List vendors with accounts-payable totals (/api/bills/vendors)",
      method: "GET",
      path: "/api/bills/vendors",
      options: [{ name: "query", alias: "Q", type: "string", description: "Search vendors" }],
      queryMap: { query: "q" },
    }),
  ],
  subgroups: [
    {
      name: "files",
      summary: "Manage documents attached to a vendor bill",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List files attached to a bill",
          method: "GET",
          path: "/api/bills/:sourceId/files",
          args: [{ name: "sourceId", description: "Bill sourceId", required: true }],
        }),
        multipartUploadCommand({
          name: "upload",
          summary: "Attach a PDF or image to a bill",
          path: "/api/bills/:sourceId/files",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "file", description: "Local file path", required: true },
          ],
        }),
        endpointCommand({
          name: "download",
          summary: "Download a bill attachment",
          method: "GET",
          path: "/api/bills/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
          binary: true,
        }),
        endpointCommand({
          name: "link",
          summary: "Link an already-uploaded file to a bill",
          method: "POST",
          path: "/api/bills/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "delete",
          summary: "Remove an attachment from a bill",
          method: "DELETE",
          path: "/api/bills/:sourceId/files/:fileSourceId",
          args: [
            { name: "sourceId", description: "Bill sourceId", required: true },
            { name: "fileSourceId", description: "File sourceId", required: true },
          ],
        }),
      ],
    },
    {
      name: "payments",
      summary: "Manage payments made toward vendor bills",
      commands: resourceCrudCommands({
        resource: "billPayments",
        singular: "bill payment",
        plural: "bill payments",
        columns: ["sourceId", "billSourceId", "paidDate", "paymentType", "currencyCode", "amount"],
        includeHistory: true,
      }),
    },
    {
      name: "vendors",
      summary: "Manage bill vendors (suppliers)",
      commands: resourceCrudCommands({
        resource: "billVendors",
        singular: "vendor",
        plural: "vendors",
        columns: ["sourceId", "vendorName", "email", "phone", "currencyCode"],
        createOptions: [
          { name: "name", type: "string", description: "Vendor name" },
          { name: "email", type: "string", description: "Vendor email" },
          { name: "phone", type: "string", description: "Vendor phone" },
          { name: "currency", type: "string", description: "Currency code" },
        ],
        createOptionMap: {
          name: "vendorName",
          email: "email",
          phone: "phone",
          currency: "currencyCode",
        },
        includeHistory: true,
        actions: archiveLifecycleActions("vendor"),
      }),
    },
  ],
};
