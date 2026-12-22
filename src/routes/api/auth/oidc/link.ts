import { env } from "cloudflare:workers";
import { createFileRoute } from "@tanstack/react-router";
import { FreshAuthInput } from "../../../../server/ops/fresh-auth";
import { OIDC_STATE_COOKIE, oidcPublicOrigin } from "../../../../server/ops/oidc";
import { apiHandlers, callDb, callOp, readJson } from "../../../../server/rpc";
import { loadRuntimeConfig } from "../../../../server/runtime/env";

/**
 * GET /api/auth/oidc/link: signed-in user's linked OIDC identity in My Account (#1114).
 * POST /api/auth/oidc/link: confirms password (+ 2FA when enabled) and starts an OIDC link flow.
 * DELETE /api/auth/oidc/link: unlinks OIDC for the signed-in user.
 */
export const Route = createFileRoute("/api/auth/oidc/link")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "auth.oidc.linkStatus"),
      POST: async ({ request }) => {
        const body = await readJson(request, FreshAuthInput);
        const { runtimeEnv } = loadRuntimeConfig(env);
        const origin = oidcPublicOrigin(runtimeEnv, {
          url: request.url,
          forwardedProto: request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? null,
        });
        const secure = origin.startsWith("https://") ? "; Secure" : "";
        const result = await callOp(request, "auth.oidc.startLink", body);
        const headers = new Headers({ "content-type": "application/json" });
        for (const [k, v] of result.headers) headers.append(k, v);
        if (!result.ok) {
          return new Response(
            JSON.stringify({ ok: false, error: result.error, ...(result.details ?? {}) }),
            { status: result.status, headers },
          );
        }
        headers.append(
          "Set-Cookie",
          `${OIDC_STATE_COOKIE}=${encodeURIComponent(result.data.bindingToken)}; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
        );
        return new Response(JSON.stringify({ ok: true, authorizeUrl: result.data.authorizeUrl }), {
          status: 200,
          headers,
        });
      },
      DELETE: ({ request }) => callDb(request, "auth.oidc.unlink"),
    }),
  },
});
