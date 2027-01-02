import { createFileRoute } from "@tanstack/react-router";
import { query } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/emails/templates?invoiceSourceId=: the email defaults from Settings → Email, for the send
 * dialog, and the email set on the recurring template that made the invoice.
 */
export const Route = createFileRoute("/api/emails/templates")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "emails.templates", { invoiceSourceId: query(request, "invoiceSourceId") }),
    }),
  },
});
