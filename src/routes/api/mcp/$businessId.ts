import { createFileRoute } from "@tanstack/react-router";
import { mcpPost } from "../../../server/mcp/http";
import { apiHandlers, callOp } from "../../../server/rpc";

/**
 * POST /api/mcp/:businessId: the MCP endpoint of a business other than #1 (#290). Its own OAuth
 * protected resource: a connected app's token for another business doesn't work here. Business #1
 * keeps /api/mcp.
 */
export const Route = createFileRoute("/api/mcp/$businessId")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) =>
        mcpPost(request, (payload) => callOp(request, "mcp.handle", { payload })),
    }),
  },
});
