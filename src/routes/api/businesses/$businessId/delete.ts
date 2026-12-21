import { createFileRoute } from "@tanstack/react-router";
import { BUSINESS_HEADER } from "../../../../server/business-id";
import { invalidateBusinessRoute } from "../../../../server/business-routing";
import { BusinessLifecycleConfirmInput } from "../../../../server/ops/business";
import { apiHandlers, callOp, opResponse, readJson, requestStub } from "../../../../server/rpc";

/**
 * POST /api/businesses/:businessId/delete: soft-deletes a business for 30 days before permanent
 * purge (Owner only + fresh password/2FA + exact business name confirmation). Runs in that
 * business's own Durable Object (#290).
 */
export const Route = createFileRoute("/api/businesses/$businessId/delete")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request: original, params }) => {
        const body = await readJson(original, BusinessLifecycleConfirmInput);
        const headers = new Headers(original.headers);
        headers.set(BUSINESS_HEADER, params.businessId);
        const request = new Request(original.url, { method: "POST", headers });
        const target = await requestStub(request);
        const result = await callOp(request, "business.delete", body);
        if (result.ok) {
          invalidateBusinessRoute(params.businessId);
          await target?.stub.cancelAlarm().catch(() => {});
        }
        return opResponse(result);
      },
    }),
  },
});
