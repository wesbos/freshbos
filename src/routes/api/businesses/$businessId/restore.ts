import { createFileRoute } from "@tanstack/react-router";
import { invalidateBusinessRoute } from "../../../../server/business-routing";
import {
  apiHandlers,
  callOp,
  databaseStub,
  jsonResponse,
  opResponse,
} from "../../../../server/rpc";

/**
 * POST /api/businesses/:businessId/restore: restores an archived or soft-deleted business back to
 * active. Runs from any active business the owner is signed in to; checks owner membership of the
 * target business in the directory (#290).
 */
export const Route = createFileRoute("/api/businesses/$businessId/restore")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const result = await callOp(request, "business.restore", { businessId: params.businessId });
        if (!result.ok) return opResponse(result);
        invalidateBusinessRoute(params.businessId);
        await databaseStub(result.data.doName)
          .resumeAlarms()
          .catch(() => {});
        return jsonResponse({
          ok: true,
          businessId: result.data.businessId,
          status: result.data.status,
          previousStatus: result.data.previousStatus,
        });
      },
    }),
  },
});
