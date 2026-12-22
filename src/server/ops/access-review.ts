/**
 * After a password reset: "is anything else still signed in as you?"
 *
 * A reset signs out every session, but personal access tokens and connected apps (MCP OAuth
 * grants) keep working, and an intruder may have created one. Revoking them automatically would
 * break working integrations, so a reset marks the member for review instead (markAccessReview);
 * the app then shows them the list once with "Revoke all" or "Keep them". A login is shared by the
 * person's businesses, so the list and "Revoke all" cover every one of them, and the review shows
 * in whichever business they open (the request is kept in the directory). A password change asks
 * for it too.
 *
 *   GET  /api/auth/access-review            { pending, since, tokens, apps }
 *   POST /api/auth/access-review { revokeAll }  revoke everything (or keep it) and clear the notice
 */
import { z } from "zod";
import { getMeta } from "../services/auth-store";
import type { SqlLike } from "../services/auth-store";
import { requireBrowserSession } from "./connected-apps";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const reviewKey = (userSourceId: string) => `access-review:${userSourceId}`;

/** What still has access to the account, besides browser sessions, in every business. */
export async function accessItems(ctx: OpContext, userSourceId: string) {
  const { tokens, apps, oidcLinks } = await ctx.services.identity.accessEverywhere(userSourceId);
  return {
    tokens: tokens.map((t) => ({
      id: t.id,
      name: t.name,
      tokenPrefix: t.tokenPrefix,
      readOnly: t.readOnly,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      /** The business the token works in. */
      businessName: t.businessName,
    })),
    apps: apps.map((a) => ({
      id: a.id,
      clientName: a.clientName,
      redirectHost: a.redirectHost,
      readOnly: a.readOnly,
      createdAt: a.createdAt,
      lastUsedAt: a.lastUsedAt,
      /** The businesses the app is connected to. */
      businessNames: a.businessNames,
    })),
    oidcLinks: oidcLinks.map((l) => ({
      issuer: l.issuer,
      subject: l.subject,
      email: l.email,
      providerName: l.providerName,
      linkedAt: l.linkedAt,
    })),
  };
}

/** Asks the person to review their tokens, apps and linked SSO identities next time they're signed in, anywhere. */
export async function markAccessReview(ctx: OpContext, userSourceId: string): Promise<void> {
  await ctx.services.identity.markAccessReview(userSourceId);
}

/** When the review was asked for: kept in the directory (older versions kept it in the business). */
async function reviewSince(ctx: OpContext, userSourceId: string): Promise<string | null> {
  return (
    (await ctx.services.identity.accessReviewSince(userSourceId)) ??
    getMeta(ctx.sqlite, reviewKey(userSourceId))
  );
}

async function clearAccessReview(ctx: OpContext, userSourceId: string): Promise<void> {
  await ctx.services.identity.clearAccessReview(userSourceId);
  clearLegacyReview(ctx.sqlite, userSourceId);
}

function clearLegacyReview(sqlite: SqlLike, userSourceId: string): void {
  sqlite.prepare("DELETE FROM app_meta WHERE key = ?").run(reviewKey(userSourceId));
}

/** GET /api/auth/access-review */
export const get = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = requireBrowserSession(ctx);
    const since = await reviewSince(ctx, auth.userSourceId);
    if (!since) return { pending: false, since: null, tokens: [], apps: [], oidcLinks: [] };
    const items = await accessItems(ctx, auth.userSourceId);
    if (items.tokens.length === 0 && items.apps.length === 0 && items.oidcLinks.length === 0) {
      // Nothing left to review (revoked on Settings → AI Assistants or My Account in the meantime).
      await clearAccessReview(ctx, auth.userSourceId);
      return { pending: false, since: null, tokens: [], apps: [], oidcLinks: [] };
    }
    return { pending: true, since, ...items };
  },
});

export const ResolveAccessReviewInput = z.object({ revokeAll: z.boolean() });

/** POST /api/auth/access-review { revokeAll } */
export const resolve = defineOp({
  access: "session",
  input: ResolveAccessReviewInput,
  run: async (ctx, { revokeAll }) => {
    const auth = requireBrowserSession(ctx);
    const userSourceId = auth.userSourceId;
    let tokens = 0;
    let apps = 0;
    let oidcLinks = 0;
    if (revokeAll) {
      const revoked = await ctx.services.identity.revokeAccessEverywhere(userSourceId);
      tokens = revoked.tokens;
      apps = revoked.apps;
      oidcLinks = revoked.oidcLinks;
    }
    await clearAccessReview(ctx, userSourceId);
    ctx.services.recordEvent(
      revokeAll ? "auth.access_review.revoke_all" : "auth.access_review.keep",
      "auth-api",
      { userSourceId, tokens, apps, oidcLinks },
    );
    return {
      ok: true as const,
      revokedTokens: tokens,
      revokedApps: apps,
      revokedOidcLinks: oidcLinks,
    };
  },
});
