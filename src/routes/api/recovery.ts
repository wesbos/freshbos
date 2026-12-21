import { createFileRoute } from "@tanstack/react-router";
import { env, exports } from "cloudflare:workers";
import { z } from "zod";
import { listAllActiveBusinesses } from "../../server/business-routing";
import { rateLimitIp } from "../../server/client-ip";
import { DIRECTORY_DO_NAME, PRIMARY_DO_NAME } from "../../server/directory/identity";
import { directoryClient } from "../../server/directory/service";
import type { DirectoryMethod } from "../../server/directory/service";
import { loadRuntimeConfig } from "../../server/runtime/env";
import { safeEqual } from "../../server/security/passwords";
import {
  apiHandlers,
  databaseStub,
  jsonResponse,
  readJson,
  requestMeta,
  requestStub,
  restartWithRestore,
} from "../../server/rpc";
import type { RecoveryInput, RecoveryResponse } from "../../server/backups/recovery";

const FIFTEEN_MIN = 15 * 60 * 1000;

function directory() {
  const namespace = (exports as unknown as { FreshbosDirectoryDO: DurableObjectNamespace })
    .FreshbosDirectoryDO;
  const stub = namespace.get(namespace.idFromName(DIRECTORY_DO_NAME)) as unknown as {
    invoke(method: DirectoryMethod, args: unknown[]): Promise<unknown>;
  };
  return directoryClient((method, args) => stub.invoke(method, args));
}

type BusinessRecoverySummary = {
  businessId: string;
  name: string;
  primary: boolean;
  recovery: boolean;
};

/** Probes every active business's recovery status (called only after SETUP_TOKEN verification). */
async function probeAllBusinesses(clientIp: string): Promise<BusinessRecoverySummary[]> {
  const active = await listAllActiveBusinesses().catch(() => []);
  const results = await Promise.all(
    active.map(async (b) => {
      try {
        const res = (await databaseStub(b.doName).recoveryRequest(null, {
          clientIp,
        })) as unknown as RecoveryResponse;
        return {
          businessId: b.businessId,
          name: b.name,
          primary: b.primary,
          recovery: Boolean(res.body?.recovery),
        };
      } catch {
        return {
          businessId: b.businessId,
          name: b.name,
          primary: b.primary,
          recovery: true,
        };
      }
    }),
  );
  return results;
}

/** The Durable Object's recovery RPC (its answer is plain JSON data). */
async function recoveryRequest(
  request: Request,
  input: RecoveryInput | null,
): Promise<{ res: RecoveryResponse; businessId: string | null; doName: string | null }> {
  const target = await requestStub(request);
  if (!target)
    return {
      res: { status: 404, body: { ok: false, error: "Unknown business" } },
      businessId: null,
      doName: null,
    };
  const res = (await target.stub.recoveryRequest(input, {
    clientIp: requestMeta(request).clientIp,
  })) as unknown as RecoveryResponse;
  return { res, businessId: target.businessId, doName: target.doName };
}

const RecoveryBody = z.object({
  action: z.enum(["status", "restore", "retry", "list"]),
  code: z.string().max(500).optional(),
});

/**
 * /api/recovery: the only thing that works when a business's database couldn't start after an
 * update (src/server/backups/recovery.ts). Supports per-business targeting via `?business=<id>` or
 * `X-Freshbos-Business`.
 * - GET: is this business in recovery mode? (Never leaks other businesses' names before auth.)
 * - POST `{ action: "list", code }`: with SETUP_TOKEN, lists all active businesses and which need
 *   recovery so an operator can pick one.
 * - POST `{ action: "status" | "restore" | "retry", code }`: inspects, restores or retries the
 *   targeted business without affecting others.
 */
export const Route = createFileRoute("/api/recovery")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const { res, businessId } = await recoveryRequest(request, null);
        if (res.status !== 200) return jsonResponse(res.body, { status: res.status });
        const active = await listAllActiveBusinesses().catch(() => []);
        const setupTokenSet = Boolean(loadRuntimeConfig(env).runtimeEnv.setupToken);
        return jsonResponse(
          {
            ...res.body,
            businessId,
            multiBusiness: active.length > 1,
            setupTokenSet,
          },
          { status: res.status },
        );
      },
      POST: async ({ request }) => {
        const input = await readJson(request, RecoveryBody);
        const clientIp = requestMeta(request).clientIp;
        const setupToken = loadRuntimeConfig(env).runtimeEnv.setupToken;

        if (input.action === "list") {
          const allowed = await directory()
            .rateLimit(`recovery-list-ip:${rateLimitIp(clientIp)}`, 10, FIFTEEN_MIN)
            .catch(() => true);
          if (!allowed)
            return jsonResponse(
              { ok: false, error: "Too many attempts. Try again later." },
              { status: 429 },
            );
          if (!setupToken)
            return jsonResponse(
              {
                ok: false,
                error:
                  "Listing businesses requires SETUP_TOKEN on the server. Open /recovery?business=<id> for a specific business instead.",
              },
              { status: 403 },
            );
          const presented = String(input.code ?? "").trim();
          if (!presented || !safeEqual(presented, setupToken))
            return jsonResponse(
              { ok: false, error: "Enter the SETUP_TOKEN secret you set on the server." },
              { status: 403 },
            );
          const businesses = await probeAllBusinesses(clientIp);
          return jsonResponse({ ok: true, businesses }, { status: 200 });
        }

        const { res, businessId, doName } = await recoveryRequest(request, {
          action: input.action,
          code: input.code,
        });
        if (res.restart) await restartWithRestore(request, res.carry ?? null);
        if (res.status !== 200) return jsonResponse(res.body, { status: res.status });

        const active = await listAllActiveBusinesses().catch(() => []);
        const matched = active.find(
          (b) =>
            (businessId && b.businessId === businessId) ||
            (!businessId && doName === PRIMARY_DO_NAME && b.primary),
        );
        const tokenMatched =
          Boolean(setupToken) &&
          Boolean(input.code?.trim()) &&
          safeEqual(input.code!.trim(), setupToken!);
        const businesses =
          tokenMatched && active.length > 1 ? await probeAllBusinesses(clientIp) : undefined;
        return jsonResponse(
          {
            ...res.body,
            businessId: matched?.businessId ?? businessId,
            businessName: matched?.name ?? null,
            ...(businesses ? { businesses } : {}),
          },
          { status: res.status },
        );
      },
    }),
  },
});
