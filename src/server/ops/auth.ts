/**
 * Sign-in, sign-out, password reset / invite acceptance and the signed-in user's own profile:
 * the /api/auth/* endpoints. Plus an admin-token op to set a password when an owner is locked out.
 */
import { z } from "zod";
import { APP_NAME } from "../../shared/app-info";
import { runAfterResponse } from "../app-context";
import { validatePasswordPolicy } from "../security/passwords";
import {
  activateInvitedMember,
  findLoginMember,
  getTeamMemberByUserId,
  parseSessionTokenFromHeaders,
  TeamMemberError,
  touchLastLogin,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import {
  durableRateLimit,
  markHasPassword,
  resetDurableRateLimit,
  retryAfterText,
} from "../services/auth-store";
import { EmailNotConfiguredError, isEmailConfigured, sendEmail } from "../services/email-service";
import { getBusinessProfile, isValidTimezone } from "../settings-store";
import { buildSessionPayload, emailLinkBase, INACTIVE_STATUSES, toSessionUser } from "./session";
import { accessItems, markAccessReview } from "./access-review";
import { nonPrimaryBusinessId } from "../business-context";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const GENERIC_LOGIN_ERROR = "Invalid email/username or password";
const INVALID_LINK = "This link is invalid or has expired.";
const FIFTEEN_MIN = 15 * 60 * 1000;

/** Text field that may be absent; other JSON types are tolerated and treated as absent. */
const looseText = z
  .unknown()
  .optional()
  .transform((v) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined));

const firstIdentifier = (...values: Array<string | undefined>) =>
  (values.find((v) => v !== undefined) ?? "").trim().toLowerCase().slice(0, 254);

/** Starts a session, then re-reads the member so the payload has the new status and lastLoginAt. */
async function signedInPayload(ctx: OpContext, member: TeamMemberRecord) {
  await ctx.startSession(member);
  const fresh = getTeamMemberByUserId(ctx.db, member.userSourceId)!;
  return {
    ...(await buildSessionPayload(ctx.services, fresh)),
    ok: true as const,
    user: toSessionUser(ctx.services, fresh),
  };
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** GET /api/auth/session */
export const session = defineOp({
  access: "public",
  run: (ctx) => buildSessionPayload(ctx.services, ctx.session?.member ?? null),
});

export const LoginInput = z.object({
  identifier: looseText,
  email: looseText,
  username: looseText,
  password: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : "")),
});

/**
 * POST /api/auth/login { identifier, password }: signs in through Better Auth's email/password
 * sign-in (src/server/auth/better-auth.ts), which checks the password and, for members with
 * two-factor authentication, answers `twoFactorRequired` instead of starting a session. The second
 * step is Better Auth's /api/auth/two-factor/verify-totp (or verify-backup-code).
 */
export const login = defineOp({
  access: "public",
  input: LoginInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.identifier, input.email, input.username);
    const password = input.password;
    if (!identifier || !password)
      throw new OpError(400, "Email/username and password are required");

    // Kept in the database, so a restart of the Durable Object doesn't hand out fresh tries.
    const byIp = durableRateLimit(sqlite, `login-ip:${ctx.request.clientIp}`, 30, FIFTEEN_MIN);
    const byAccount = byIp.allowed
      ? durableRateLimit(sqlite, `login-id:${identifier.toLowerCase()}`, 10, FIFTEEN_MIN)
      : byIp;
    if (!byIp.allowed || !byAccount.allowed) {
      const lockedAccount = byIp.allowed ? findLoginMember(db, identifier) : null;
      if (lockedAccount)
        ctx.services.recordEvent("auth.login.locked", "auth-api", {
          userSourceId: lockedAccount.userSourceId,
        });
      throw new OpError(
        429,
        `Too many sign-in attempts. ${retryAfterText(Math.max(byIp.retryAfterMs, byAccount.retryAfterMs))}`,
        {
          retryAfterSeconds: Math.ceil(Math.max(byIp.retryAfterMs, byAccount.retryAfterMs) / 1000),
        },
      );
    }

    const identity = ctx.services.identity;
    const member = findLoginMember(db, identifier);
    if (!member) {
      // Always run the slow hash, so a missing account takes as long as a wrong password.
      await identity.verifyPassword("__none__", password);
      throw new OpError(401, GENERIC_LOGIN_ERROR);
    }
    if (INACTIVE_STATUSES.has(member.status)) {
      if (!(await identity.verifyPassword(member.userSourceId, password)))
        throw new OpError(401, GENERIC_LOGIN_ERROR);
      throw new OpError(403, "This account is disabled. Ask an owner to reactivate it.");
    }

    // Better Auth's email/password sign-in in the directory (two-factor included); its cookies are
    // passed on. No password on file fails like a wrong one.
    const result = await identity.signIn(member.userSourceId, password, requestInfo(ctx));
    if (!result.ok) throw new OpError(401, GENERIC_LOGIN_ERROR);
    for (const cookie of result.cookies) ctx.appendHeader("Set-Cookie", cookie);
    resetDurableRateLimit(sqlite, `login-id:${identifier.toLowerCase()}`);
    if (member.status === "Invited") activateInvitedMember(db, member.userSourceId);
    if (result.twoFactorRequired) {
      return {
        ok: true as const,
        authenticated: false,
        twoFactorRequired: true,
      };
    }
    touchLastLogin(db, member.userSourceId);
    ctx.services.recordEvent("auth.login", "auth-api", { userSourceId: member.userSourceId });
    const fresh = getTeamMemberByUserId(db, member.userSourceId)!;
    return {
      ...(await buildSessionPayload(ctx.services, fresh)),
      ok: true as const,
      user: toSessionUser(ctx.services, fresh),
    };
  },
});

/** `/<businessId>` after /api/mcp for a business other than #1. */
function mcpSuffix(ctx: OpContext): string {
  const id = nonPrimaryBusinessId(ctx.sqlite);
  return id ? `/${id}` : "";
}

/** The request as the directory needs it for Better Auth calls. */
export function requestInfo(ctx: OpContext) {
  return {
    url: ctx.request.url,
    forwardedProto: ctx.request.forwardedProto,
    userAgent: ctx.request.userAgent,
    clientIp: ctx.request.clientIp,
    cookie: ctx.request.cookie,
    authorization: ctx.request.authorization,
  };
}

/** POST /api/auth/logout: revokes the session server-side and clears the cookie. */
export const logout = defineOp({
  access: "public",
  run: async (ctx) => {
    // Revoke whatever token was sent, even when its member has since been disabled.
    const raw = parseSessionTokenFromHeaders({
      authorization: ctx.request.authorization ?? undefined,
      cookie: ctx.request.cookie ?? undefined,
    });
    if (raw) await ctx.services.identity.logout(raw);
    ctx.clearSessionCookie();
    return { ok: true as const, authenticated: false };
  },
});

// ---------------------------------------------------------------------------
// Password reset (forgot password) and invite acceptance
// ---------------------------------------------------------------------------

export const ForgotPasswordInput = z.object({
  email: looseText,
  identifier: looseText,
  username: looseText,
});

/** POST /api/auth/forgot-password (and its alias /api/auth/magic-link). Never reveals whether an account exists. */
export const forgotPassword = defineOp({
  access: "public",
  input: ForgotPasswordInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.email, input.identifier, input.username);
    const generic = {
      ok: true as const,
      message: "If an account exists for that address, a reset link has been emailed.",
    };
    if (!identifier) throw new OpError(400, "Email is required");

    if (
      !durableRateLimit(sqlite, `forgot-ip:${ctx.request.clientIp}`, 5, FIFTEEN_MIN).allowed ||
      !durableRateLimit(sqlite, `forgot-id:${identifier.toLowerCase()}`, 3, 60 * 60 * 1000).allowed
    ) {
      return generic;
    }

    // Install-wide configuration problems are reported the same way for every address, so they
    // reveal nothing about which accounts exist.
    if (!isEmailConfigured(db)) throw new EmailNotConfiguredError(db);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) {
      console.warn(
        `[${APP_NAME}] Password reset requested but APP_URL is not set, so no link can be emailed.`,
      );
      throw new OpError(
        503,
        "Password reset links are not available: APP_URL is not set on the server.",
      );
    }

    const member = findLoginMember(db, identifier);
    if (!member || INACTIVE_STATUSES.has(member.status) || !member.email) return generic;

    const { token } = await ctx.services.identity.createUserToken(member.userSourceId, "reset");
    const url = `${base}/login?reset=${encodeURIComponent(token)}`;
    const businessName = getBusinessProfile(db).name;
    // Sent after the response, so a request for a real account answers as fast as one for an
    // unknown address (no timing difference to probe for accounts).
    const body = `Hi ${member.firstName || "there"},\n\nSomeone asked to reset the password for your ${APP_NAME} account${
      businessName ? ` at ${businessName}` : ""
    }. Use this link to choose a new password:\n\n${url}\n\nThe link works once and expires in 30 minutes. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`;
    const toEmail = member.email;
    runAfterResponse(ctx.services, "Password reset email", () =>
      sendEmail(db, {
        entityType: "auth_password_reset",
        entitySourceId: member.userSourceId,
        toEmail,
        subject: `Reset your ${APP_NAME} password`,
        body,
        attachPdf: false,
      }),
    );
    ctx.services.recordEvent("auth.password_reset_requested", "auth-api", {
      userSourceId: member.userSourceId,
    });
    return generic;
  },
});

export const CheckResetTokenInput = z.object({ token: z.string().max(512).default("") });

/** GET /api/auth/reset-password?token=: is this reset/invite link still valid, and for whom? */
export const checkResetToken = defineOp({
  access: "public",
  input: CheckResetTokenInput,
  run: async (ctx, { token }) => {
    const found = await ctx.services.identity.peekUserToken(token);
    if (!found) throw new OpError(400, INVALID_LINK, { valid: false });
    const member = getTeamMemberByUserId(ctx.db, found.userSourceId);
    return {
      ok: true as const,
      valid: true,
      purpose: found.purpose,
      email: member?.email ?? "",
      firstName: member?.firstName ?? "",
    };
  },
});

export const ResetPasswordInput = z.object({
  token: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : "")),
  password: z.unknown().optional(),
  newPassword: z.unknown().optional(),
});

/** POST /api/auth/reset-password (and its alias /api/auth/verify-token): set a password from a reset or invite link. */
export const resetPassword = defineOp({
  access: "public",
  input: ResetPasswordInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identity = ctx.services.identity;
    const limit = durableRateLimit(sqlite, `reset-ip:${ctx.request.clientIp}`, 20, FIFTEEN_MIN);
    if (!limit.allowed)
      throw new OpError(429, `Too many attempts. ${retryAfterText(limit.retryAfterMs)}`);
    const policy = validatePasswordPolicy(input.password ?? input.newPassword);
    if (!input.token) throw new OpError(400, "Token is required");
    if (!policy.ok) throw new OpError(400, policy.error);
    if (!(await identity.peekUserToken(input.token))) throw new OpError(400, INVALID_LINK);

    const consumed = await identity.consumeUserToken(input.token);
    if (!consumed) throw new OpError(400, INVALID_LINK);
    const member = getTeamMemberByUserId(db, consumed.userSourceId);
    if (!member || INACTIVE_STATUSES.has(member.status))
      throw new OpError(403, "This account is disabled.");
    await identity.setPassword(member.userSourceId, policy.password, { revokeSessions: true });
    markHasPassword(sqlite, member.userSourceId);
    if (consumed.purpose === "invite") activateInvitedMember(db, member.userSourceId);
    else await afterPasswordReset(ctx, member);
    // With two-factor authentication on, a reset link alone doesn't sign in: the member signs in
    // with the new password and their second factor.
    const payload = (await identity.hasTwoFactor(member.userSourceId))
      ? { ...(await buildSessionPayload(ctx.services, null)), ok: true as const }
      : await signedInPayload(ctx, member);
    ctx.services.recordEvent(
      consumed.purpose === "invite" ? "auth.invite_accepted" : "auth.password_reset",
      "auth-api",
      {
        userSourceId: member.userSourceId,
      },
    );
    return payload;
  },
});

/**
 * A reset signs out every session, but API tokens and connected apps keep working. When the member
 * has any, the app asks them once whether to revoke them all (src/server/ops/access-review.ts),
 * and the "password changed" email lists them, in case the reset wasn't theirs.
 */
async function afterPasswordReset(ctx: OpContext, member: TeamMemberRecord): Promise<void> {
  const { tokens, apps } = await accessItems(ctx, member.userSourceId);
  if (tokens.length || apps.length) markAccessReview(ctx.sqlite, member.userSourceId);
  if (!member.email || !isEmailConfigured(ctx.db)) return;
  const base = emailLinkBase(ctx.env, ctx.request, false);
  const access = [
    ...tokens.map((t) => `- API token "${t.name}" (${t.tokenPrefix}…)`),
    ...apps.map(
      (a) => `- Connected app "${a.clientName}"${a.redirectHost ? ` (${a.redirectHost})` : ""}`,
    ),
  ];
  const body = `Hi ${member.firstName || "there"},\n\nThe password for your ${APP_NAME} account was just reset, and every signed-in browser was signed out.\n\n${
    access.length
      ? `These still have access to your account:\n\n${access.join("\n")}\n\nIf you didn't reset your password, or you don't recognise one of them, revoke them under AI Assistants${base ? ` (${base}/settings/mcp)` : ""}.`
      : "No API tokens or connected apps have access to your account."
  }\n\nIf you didn't reset your password, reset it again now and tell the account owner.\n\n${APP_NAME}`;
  const toEmail = member.email;
  runAfterResponse(ctx.services, "Password changed email", () =>
    sendEmail(ctx.db, {
      entityType: "auth_password_changed",
      entitySourceId: member.userSourceId,
      toEmail,
      subject: `Your ${APP_NAME} password was changed`,
      body,
      attachPdf: false,
    }),
  );
}

// ---------------------------------------------------------------------------
// Signed-in user: change password, edit own profile
// ---------------------------------------------------------------------------

export const ChangePasswordInput = z.object({
  currentPassword: z.unknown().optional(),
  newPassword: z.unknown().optional(),
  password: z.unknown().optional(),
});

/** POST /api/auth/change-password { currentPassword, newPassword }. Signs out the user's other sessions. */
export const changePassword = defineOp({
  access: "session",
  input: ChangePasswordInput,
  run: async (ctx, input) => {
    const auth = ctx.session!;
    const { sqlite } = ctx;
    const identity = ctx.services.identity;
    if (!durableRateLimit(sqlite, `change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN).allowed)
      throw new OpError(429, "Too many attempts. Try again later.");
    const current = typeof input.currentPassword === "string" ? input.currentPassword : "";
    if (
      (await identity.hasCredential(auth.userSourceId)) &&
      !(await identity.verifyPassword(auth.userSourceId, current))
    ) {
      throw new OpError(400, "Current password is incorrect");
    }
    const policy = validatePasswordPolicy(input.newPassword ?? input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    await identity.setPassword(auth.userSourceId, policy.password, {
      revokeSessions: true,
      keepToken: auth.token,
    });
    markHasPassword(sqlite, auth.userSourceId);
    ctx.services.recordEvent("auth.change_password", "auth-api", {
      userSourceId: auth.userSourceId,
    });
    return { ok: true as const };
  },
});

/** j***@example.com: enough for the owner of the old address to recognise it, not the whole address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** Emails the previous sign-in address when it changes, so a takeover doesn't go unnoticed. */
function notifyEmailChanged(ctx: OpContext, before: TeamMemberRecord, newEmail: string): void {
  const toEmail = before.email;
  if (!toEmail || !isEmailConfigured(ctx.db)) return;
  const body = `Hi ${before.firstName || "there"},\n\nThe sign-in email for your ${APP_NAME} account was changed to ${maskEmail(newEmail)}. You'll no longer get account emails at this address.\n\nIf you didn't make this change, tell the account owner right away: they can change it back and reset your password.\n\n${APP_NAME}`;
  runAfterResponse(ctx.services, "Email changed notice", () =>
    sendEmail(ctx.db, {
      entityType: "auth_email_changed",
      entitySourceId: before.userSourceId,
      toEmail,
      subject: `Your ${APP_NAME} sign-in email was changed`,
      body,
      attachPdf: false,
    }),
  );
}

const optText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Fields a signed-in user may change on their own profile. Unknown keys are dropped. */
export const ProfileUpdateInput = z.object({
  firstName: optText(100),
  lastName: optText(100),
  phone: optText(40),
  timezone: optText(64),
  language: optText(35),
  username: optText(60),
  jobTitle: optText(100),
  email: optText(254),
  currentPassword: z.string().max(1024).nullable().optional(),
  newPassword: z.string().max(1024).nullable().optional(),
  password: z.string().max(1024).nullable().optional(),
});

const PROFILE_FIELDS = [
  "firstName",
  "lastName",
  "phone",
  "timezone",
  "language",
  "username",
  "jobTitle",
] as const;

/** POST/PUT /api/auth/profile. Changing the email or password needs the current password. */
export const updateProfile = defineOp({
  access: "session",
  input: ProfileUpdateInput,
  run: async (ctx, body) => {
    const auth = ctx.session!;
    const { db, sqlite } = ctx;
    const me = auth.member;
    const updates: Record<string, unknown> = {};
    for (const key of PROFILE_FIELDS) if (body[key] !== undefined) updates[key] = body[key];
    if (
      typeof updates.timezone === "string" &&
      updates.timezone &&
      !isValidTimezone(updates.timezone)
    ) {
      throw new OpError(400, "Unknown timezone");
    }

    const wantsEmailChange =
      Boolean(body.email?.trim()) && body.email!.trim().toLowerCase() !== me.email.toLowerCase();
    const newPassword = body.newPassword ?? body.password;
    const wantsPasswordChange = typeof newPassword === "string" && newPassword.length > 0;

    if (wantsEmailChange || wantsPasswordChange) {
      if (!durableRateLimit(sqlite, `change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN).allowed)
        throw new OpError(429, "Too many attempts. Try again later.");
      if (
        !(await ctx.services.identity.verifyPassword(auth.userSourceId, body.currentPassword ?? ""))
      ) {
        throw new OpError(400, "Enter your current password to change your email or password");
      }
    }
    if (wantsEmailChange) updates.email = body.email!.trim().toLowerCase();
    // Check the new password before saving anything, so a rejected password doesn't half-apply the update.
    const policy = wantsPasswordChange ? validatePasswordPolicy(newPassword) : null;
    if (policy && !policy.ok) throw new OpError(400, policy.error);

    let updated: TeamMemberRecord;
    try {
      updated = updateTeamMemberRecord(db, auth.userSourceId, updates);
    } catch (err) {
      // Validation (email taken) shows its message; anything else is logged and hidden.
      if (err instanceof TeamMemberError) throw new OpError(400, err.message);
      throw err;
    }
    if (policy?.ok) {
      await ctx.services.identity.setPassword(auth.userSourceId, policy.password, {
        revokeSessions: true,
        keepToken: auth.token,
      });
      markHasPassword(sqlite, auth.userSourceId);
    }
    if (wantsEmailChange && updated.email !== me.email) notifyEmailChanged(ctx, me, updated.email);
    ctx.services.recordEvent("auth.profile.update", "auth-api", {
      userSourceId: auth.userSourceId,
      fields: Object.keys(updates),
    });
    const user = toSessionUser(ctx.services, updated);
    return { ok: true as const, user, data: user };
  },
});

// ---------------------------------------------------------------------------
// Admin: set a password with the ADMIN_SEED_TOKEN (locked-out owner, no email configured)
// ---------------------------------------------------------------------------

export const AdminSetPasswordInput = z.object({
  identifier: z.string().trim().toLowerCase().min(1).max(254),
  password: z.string().max(1024),
});

/**
 * POST /api/admin/set-password { identifier, password } with `Authorization: Bearer <ADMIN_SEED_TOKEN>`.
 * Sets the password, activates an invited member and signs the user out everywhere.
 * `pnpm run auth:set-password` (src/scripts/set-password.ts) calls this endpoint.
 */
export const adminSetPassword = defineOp({
  access: "admin",
  input: AdminSetPasswordInput,
  run: async (ctx, input) => {
    const member = findLoginMember(ctx.db, input.identifier);
    if (!member) throw new OpError(404, `No user found for "${input.identifier}".`);
    const policy = validatePasswordPolicy(input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    await ctx.services.identity.setPassword(member.userSourceId, policy.password, {
      revokeSessions: true,
    });
    markHasPassword(ctx.sqlite, member.userSourceId);
    if (member.status === "Invited") activateInvitedMember(ctx.db, member.userSourceId);
    ctx.services.recordEvent("auth.admin_set_password", "admin-api", {
      userSourceId: member.userSourceId,
    });
    return {
      ok: true as const,
      email: member.email,
      status: getTeamMemberByUserId(ctx.db, member.userSourceId)?.status ?? member.status,
    };
  },
});

// ---------------------------------------------------------------------------
// Personal access tokens (API / MCP bearer tokens)
// ---------------------------------------------------------------------------

/** GET /api/auth/tokens: lists the signed-in user's active personal access tokens (never raw secrets). */
export const listTokens = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    return {
      data: await ctx.services.identity.listApiTokens(auth.userSourceId),
      // The MCP server's address for AI Assistants: APP_URL when set, so the page shows the
      // install's real address even when it's opened through another one (a tunnel, localhost).
      // Another business has its own MCP endpoint (#290).
      mcpUrl: ctx.env.appUrl
        ? `${ctx.env.appUrl.replace(/\/$/, "")}/api/mcp${mcpSuffix(ctx)}`
        : null,
      mcpPath: `/api/mcp${mcpSuffix(ctx)}`,
    };
  },
});

export const CreateApiTokenInput = z.object({
  name: z.string().trim().min(1, "Token name is required").max(100),
  readOnly: z.boolean().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

/** POST /api/auth/tokens: mints a new personal access token for the signed-in user (secret shown once). */
export const createToken = defineOp({
  access: "session",
  input: CreateApiTokenInput,
  run: async (ctx, input) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be created from a signed-in session");
    const created = await ctx.services.identity.createApiToken(auth.userSourceId, {
      name: input.name,
      readOnly: input.readOnly ?? false,
      expiresInDays: input.expiresInDays ?? null,
    });
    ctx.setStatus(201);
    ctx.services.recordEvent("auth.token.create", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: created.record.id,
      readOnly: created.record.readOnly,
    });
    return { ok: true as const, token: created.token, data: created.record };
  },
});

export const RevokeApiTokenInput = z.object({
  id: z.string().trim().min(1).max(100),
});

/** DELETE /api/auth/tokens/:tokenId: revokes one of the signed-in user's personal access tokens. */
export const revokeToken = defineOp({
  access: "session",
  input: RevokeApiTokenInput,
  run: async (ctx, { id }) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be revoked from a signed-in session");
    const revoked = await ctx.services.identity.revokeApiToken(auth.userSourceId, id);
    if (!revoked) throw new OpError(404, "Token not found");
    ctx.services.recordEvent("auth.token.revoke", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: id,
    });
    return { ok: true as const };
  },
});
