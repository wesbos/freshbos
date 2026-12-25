import {
  assertConfigWritable,
  getProfile,
  loadConfig,
  resolveProfileName,
  updateConfig,
} from "../config";
import type { CliProfile } from "../config";
import { encodePathSegment, hasControlChars, shellQuote, urlOrigin } from "../security";
import type { CommandContext, CommandDef, CommandGroup } from "../types";
import { CliError, ExitCode } from "../types";
import { endpointCommand, requireArg } from "./crud";

async function readSecretFromInput(
  ctx: CommandContext,
  opts: { stdinFlag: string; promptLabel: string },
): Promise<string | undefined> {
  if (ctx.options[opts.stdinFlag] === true) {
    const text = (await ctx.io.stdinText()).replace(/\r?\n$/, "");
    if (!text) {
      throw new CliError(`Expected secret on stdin (--${opts.stdinFlag})`, ExitCode.USAGE);
    }
    return text;
  }
  if (ctx.io.isStdinTty && ctx.io.promptSecret) {
    const val = await ctx.io.promptSecret(opts.promptLabel);
    if (val) return val;
  }
  return undefined;
}

async function verifySecondFactor(
  ctx: CommandContext,
  businessHeader: Record<string, string>,
): Promise<Record<string, unknown>> {
  const challengeCookie = ctx.client.lastSetCookie;
  const entered =
    (ctx.options.otp as string | undefined) ??
    (ctx.io.isStdinTty ? await ctx.io.promptSecret?.("Two-factor code: ") : undefined);
  const code = entered?.replaceAll(/\s/g, "");
  if (!code || !challengeCookie) {
    throw new CliError(
      "This account uses two-factor sign-in. Run the command again with --otp <code>, or create a token in the web app and pipe it to `bosbooks config set token -`. The saved profile was not changed.",
      ExitCode.AUTH,
    );
  }
  const method = /^\d{6}$/.test(code) ? "verify-totp" : "verify-backup-code";
  return ctx.client.requestJson("POST", `/api/auth/two-factor/${method}`, {
    body: { code },
    headers: { Cookie: challengeCookie, ...businessHeader },
    skipAuth: true,
  });
}

function showNewToken(create: CommandDef): CommandDef {
  return {
    ...create,
    async run(ctx) {
      const result = await create.run(ctx);
      if (!result || ctx.global.dryRun) return result;
      const { token, data, ...rest } = result.data as Record<string, unknown>;
      return { data: { ...rest, token, ...(data as object) }, idField: "token" };
    },
  };
}

export const authGroup: CommandGroup = {
  name: "auth",
  summary:
    "Authenticate, manage personal access tokens, sessions, connected apps and account profile",
  commands: [
    {
      name: "login",
      summary: "Sign in with email/username and password and save session cookie to local profile",
      options: [
        { name: "identifier", alias: "u", type: "string", description: "Email or username" },
        {
          name: "password",
          type: "string",
          description: "Password (prefer --password-stdin, interactive TTY prompt, or --data @-)",
        },
        {
          name: "password-stdin",
          type: "boolean",
          description: "Read password from stdin (keeps secrets out of argv and shell history)",
        },
        {
          name: "save",
          type: "boolean",
          default: true,
          description: "Save returned session cookie or minted token to the active CLI profile",
        },
        {
          name: "mint-token",
          type: "string",
          description:
            "Also mint a personal access token with this name and log out the temporary session (recommended for scripts)",
        },
        {
          name: "otp",
          type: "string",
          description: "Two-factor code or backup code, for accounts with two-factor sign-in",
        },
      ],
      endpoints: [{ method: "POST", path: "/api/auth/login" }],
      mutating: true,
      async run(ctx) {
        const extra: Record<string, unknown> = {};
        if (ctx.explicitOptions.has("identifier")) extra.identifier = ctx.options.identifier;
        if (ctx.explicitOptions.has("password")) extra.password = ctx.options.password;
        const body = await ctx.resolveBody(extra);
        const shouldSave = ctx.options.save !== false;
        if (shouldSave && !ctx.global.dryRun) assertConfigWritable(ctx.configPath);

        if (body.password === undefined) {
          const secret = await readSecretFromInput(ctx, {
            stdinFlag: "password-stdin",
            promptLabel: "Password: ",
          });
          if (secret !== undefined) body.password = secret;
        }

        const data = await ctx.client.requestJson<Record<string, unknown>>(
          "POST",
          "/api/auth/login",
          { body, skipAuth: true },
        );

        if (ctx.global.dryRun) return { data };

        const switchBusiness =
          typeof data.switchBusiness === "string" ? data.switchBusiness : undefined;
        if (switchBusiness && hasControlChars(switchBusiness)) {
          throw new CliError(
            "Sign-in failed: the server sent an invalid business id. The saved profile was not changed.",
            ExitCode.ERROR,
          );
        }
        const business = switchBusiness || ctx.client.business;
        const businessHeader: Record<string, string> = business
          ? { "X-BosBooks-Business": business }
          : {};
        let verified: Record<string, unknown> | undefined;
        if (data.twoFactorRequired === true) {
          verified = await verifySecondFactor(ctx, businessHeader);
        }
        const signedIn = verified
          ? verified.twoFactorRequired !== true && Boolean(verified.user)
          : data.authenticated === true || Boolean(switchBusiness);
        if (!signedIn || !ctx.client.lastSetCookie) {
          throw new CliError(
            "Sign-in failed: the server did not start a session. The saved profile was not changed.",
            ExitCode.ERROR,
          );
        }

        const mintName = ctx.options["mint-token"] as string | undefined;
        const tempCookie = ctx.client.lastSetCookie;
        const sessionHeaders = { Cookie: tempCookie, ...businessHeader };
        const signOut = () =>
          ctx.client
            .requestJson("POST", "/api/auth/logout", {
              body: {},
              headers: sessionHeaders,
              skipAuth: true,
            })
            .catch((err: unknown) => {
              ctx.io.stderr(
                `Warning: could not sign out the temporary session, so it is still active: ${(err as Error).message}\n`,
              );
            });
        let mintedToken: string | undefined;

        // Mint PAT even when --no-save is passed, and ALWAYS log out the temp session in `finally`.
        if (mintName) {
          try {
            const minted = await ctx.client.requestJson<Record<string, unknown>>(
              "POST",
              "/api/auth/tokens",
              {
                body: { name: mintName },
                headers: sessionHeaders,
                skipAuth: true,
              },
            );
            mintedToken =
              (minted.token as string | undefined) ??
              ((minted.data as Record<string, unknown> | undefined)?.token as string | undefined);
          } finally {
            await signOut();
          }
          if (typeof mintedToken !== "string" || !mintedToken) {
            throw new CliError(
              "The server did not return a token. The saved profile was not changed.",
              ExitCode.ERROR,
            );
          }
        } else if (!shouldSave) {
          await signOut();
        }

        let profileName = ctx.global.profile || ctx.env.BOSBOOKS_PROFILE || "default";
        const saveProfile = () =>
          updateConfig(ctx.configPath, (cfg) => {
            const resolved = resolveProfileName(cfg, ctx.global, ctx.env);
            const existing = getProfile(cfg, resolved);
            const oldOrigin = urlOrigin(existing.url);
            const newOrigin = urlOrigin(ctx.client.baseUrl);
            const prof: CliProfile = { ...existing, url: ctx.client.baseUrl };
            if (existing.url && oldOrigin !== newOrigin) {
              delete prof.token;
              delete prof.cookie;
              delete prof.business;
            }
            if (mintedToken) {
              prof.token = mintedToken;
              delete prof.cookie;
            } else {
              prof.cookie = tempCookie;
              delete prof.token;
            }
            if (business) prof.business = business;
            cfg.profiles[resolved] = prof;
            return resolved;
          });
        if (shouldSave) {
          try {
            profileName = saveProfile();
          } catch (err) {
            if (!mintedToken) {
              await signOut();
              throw err;
            }
            throw new CliError(
              `The token "${mintName}" was created but could not be saved, so revoke it: ${(err as Error).message}`,
              err instanceof CliError ? err.exitCode : ExitCode.ERROR,
            );
          }
        }

        const user = data.user ?? verified?.user;
        const userObj =
          user && typeof user === "object" ? (user as Record<string, unknown>) : undefined;
        const businessObj =
          data.business && typeof data.business === "object"
            ? (data.business as Record<string, unknown>)
            : undefined;

        return {
          data: {
            ok: data.ok ?? true,
            profile: profileName,
            url: ctx.client.baseUrl,
            authMethod: mintedToken ? "bearer" : shouldSave ? "cookie" : "none",
            saved: shouldSave,
            ...(mintName ? { tokenName: mintName } : {}),
            ...(mintedToken && !shouldSave ? { token: mintedToken } : {}),
            ...(typeof userObj?.email === "string" ? { user: userObj.email } : {}),
            ...(typeof data.role === "string" ? { role: data.role } : {}),
            ...(typeof businessObj?.name === "string" ? { business: businessObj.name } : {}),
            ...(business ? { businessId: business } : {}),
          },
          idField: "token",
        };
      },
    },
    {
      name: "logout",
      summary: "Sign out the current session cookie and clear it (saved tokens stay valid)",
      endpoints: [{ method: "POST", path: "/api/auth/logout" }],
      mutating: true,
      async run(ctx) {
        const { baseUrl, cookie, token } = ctx.client;
        if (cookie) {
          const data = await ctx.client.requestJson("POST", "/api/auth/logout", {
            body: {},
            headers: { Cookie: cookie },
            skipAuth: true,
          });
          if (ctx.global.dryRun) return { data };
        }

        const origin = urlOrigin(baseUrl);
        const cfg = loadConfig(ctx.configPath);
        const profileName = resolveProfileName(cfg, ctx.global, ctx.env);
        const profile = getProfile(cfg, profileName);
        const isProfileOrigin = origin !== null && urlOrigin(profile.url) === origin;
        if (cookie && isProfileOrigin && profile.cookie === cookie) {
          updateConfig(ctx.configPath, (current) => {
            if (getProfile(current, profileName).cookie === cookie) {
              delete current.profiles[profileName]!.cookie;
            }
          });
        }

        const tokenSaved = Boolean(isProfileOrigin && profile.token);
        const notes: string[] = [];
        if (!cookie) notes.push("There was no session cookie for this server to sign out.");
        if (tokenSaved) {
          notes.push(
            `The token saved in profile "${profileName}" is still saved and still works: sign-out does not revoke it. To remove it from this computer, run \`bosbooks config unset token --profile ${shellQuote(profileName)}\`.`,
          );
        } else if (token) {
          notes.push("Sign-out does not revoke the token from --token or BOSBOOKS_TOKEN.");
        }
        if (tokenSaved || token) {
          notes.push(
            "To revoke a token, sign in with `bosbooks auth login`, then run `bosbooks auth tokens list` and `bosbooks auth tokens revoke <tokenId>`.",
          );
        }
        return {
          data: {
            ok: true,
            signedOut: Boolean(cookie),
            profile: profileName,
            tokenSaved,
            ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
          },
        };
      },
    },
    endpointCommand({
      name: "session",
      summary: "Inspect the authenticated user, role and current business (whoami)",
      method: "GET",
      path: "/api/auth/session",
    }),
    endpointCommand({
      name: "whoami",
      summary: "Alias for auth session",
      method: "GET",
      path: "/api/auth/session",
    }),
    endpointCommand({
      name: "change-password",
      summary: "Change the signed-in user's password",
      method: "POST",
      path: "/api/auth/change-password",
      options: [
        { name: "current-password", type: "string", description: "Current password" },
        {
          name: "new-password",
          type: "string",
          description: "New password (prefer --new-password-stdin or --data @-)",
        },
        {
          name: "new-password-stdin",
          type: "boolean",
          description: "Read new password from stdin",
        },
      ],
      bodyMap: {
        "current-password": "currentPassword",
        "new-password": "newPassword",
      },
      async bodyTransform(ctx, body) {
        if (body.newPassword === undefined && ctx.options["new-password-stdin"] === true) {
          body.newPassword = await readSecretFromInput(ctx, {
            stdinFlag: "new-password-stdin",
            promptLabel: "New password: ",
          });
        }
        return body;
      },
    }),
    endpointCommand({
      name: "forgot-password",
      summary: "Request a password reset email",
      method: "POST",
      path: "/api/auth/forgot-password",
      options: [{ name: "email", type: "string", description: "Account email address" }],
      bodyMap: { email: "email" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "reset-password-check",
      summary: "Check whether a password reset token is valid",
      method: "GET",
      path: "/api/auth/reset-password",
      options: [{ name: "reset-token", type: "string", description: "Reset token from email" }],
      queryMap: { "reset-token": "token" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "reset-password",
      summary: "Complete a password reset using a token",
      method: "POST",
      path: "/api/auth/reset-password",
      options: [
        { name: "reset-token", type: "string", description: "Reset token" },
        {
          name: "password",
          type: "string",
          description: "New password (prefer --password-stdin or --data @-)",
        },
        { name: "password-stdin", type: "boolean", description: "Read new password from stdin" },
      ],
      bodyMap: { "reset-token": "token", password: "password" },
      skipAuth: true,
      async bodyTransform(ctx, body) {
        if (body.password === undefined && ctx.options["password-stdin"] === true) {
          body.password = await readSecretFromInput(ctx, {
            stdinFlag: "password-stdin",
            promptLabel: "New password: ",
          });
        }
        return body;
      },
    }),
    endpointCommand({
      name: "magic-link",
      summary: "Send a one-time magic sign-in link to an email",
      method: "POST",
      path: "/api/auth/magic-link",
      options: [{ name: "email", type: "string", description: "Account email address" }],
      bodyMap: { email: "email" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "verify-token",
      summary: "Verify a magic-link sign-in token",
      method: "POST",
      path: "/api/auth/verify-token",
      options: [{ name: "magic-token", type: "string", description: "Magic link token" }],
      bodyMap: { "magic-token": "token" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "verify-email",
      summary: "Confirm an email verification token",
      method: "POST",
      path: "/api/auth/verify-email",
      options: [{ name: "verify-token", type: "string", description: "Email verification token" }],
      bodyMap: { "verify-token": "token" },
      skipAuth: true,
    }),
    endpointCommand({
      name: "send-verify-email",
      summary: "Resend the email verification link",
      method: "POST",
      path: "/api/auth/verify-email/send",
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "profile-update",
      summary: "Update the signed-in user's profile (PUT /api/auth/profile)",
      method: "PUT",
      path: "/api/auth/profile",
      options: [
        { name: "first-name", type: "string", description: "First name" },
        { name: "last-name", type: "string", description: "Last name" },
        { name: "phone", type: "string", description: "Phone number", clearable: true },
        { name: "timezone", type: "string", description: "IANA time zone (e.g. Europe/London)" },
        { name: "language", type: "string", description: "Language code (e.g. en-GB)" },
        { name: "username", type: "string", description: "Username" },
        { name: "job-title", type: "string", description: "Job title", clearable: true },
        {
          name: "email",
          type: "string",
          description: "Email address (requires --current-password)",
        },
        { name: "current-password", type: "string", description: "Current password" },
        { name: "new-password", type: "string", description: "New password" },
      ],
      bodyMap: {
        "first-name": "firstName",
        "last-name": "lastName",
        phone: "phone",
        timezone: "timezone",
        language: "language",
        username: "username",
        "job-title": "jobTitle",
        email: "email",
        "current-password": "currentPassword",
        "new-password": "newPassword",
      },
    }),
    endpointCommand({
      name: "profile-post",
      summary: "Submit a profile change action (POST /api/auth/profile)",
      method: "POST",
      path: "/api/auth/profile",
      options: [
        { name: "first-name", type: "string", description: "First name" },
        { name: "last-name", type: "string", description: "Last name" },
        { name: "phone", type: "string", description: "Phone number" },
        { name: "timezone", type: "string", description: "IANA time zone" },
        { name: "email", type: "string", description: "Email address" },
        { name: "current-password", type: "string", description: "Current password" },
        { name: "new-password", type: "string", description: "New password" },
      ],
      bodyMap: {
        "first-name": "firstName",
        "last-name": "lastName",
        phone: "phone",
        timezone: "timezone",
        email: "email",
        "current-password": "currentPassword",
        "new-password": "newPassword",
      },
    }),
    endpointCommand({
      name: "access-review",
      summary: "Check pending periodic access review status",
      method: "GET",
      path: "/api/auth/access-review",
    }),
    endpointCommand({
      name: "access-review-confirm",
      summary: "Confirm completion of the periodic access review",
      method: "POST",
      path: "/api/auth/access-review",
      options: [
        {
          name: "revoke-all",
          type: "boolean",
          description:
            "Revoke all personal access tokens, OAuth apps and OIDC links (default: false)",
        },
      ],
      bodyMap: { "revoke-all": "revokeAll" },
      bodyTransform(_ctx, body) {
        if (body.revokeAll === undefined) body.revokeAll = false;
        return body;
      },
    }),
  ],
  subgroups: [
    {
      name: "tokens",
      summary: "Manage personal access tokens for scripts and AI agents",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List personal access tokens",
          method: "GET",
          path: "/api/auth/tokens",
          columns: [
            "id",
            "name",
            "tokenPrefix",
            "readOnly",
            "expiresAt",
            "lastUsedAt",
            "createdAt",
          ],
        }),
        showNewToken(
          endpointCommand({
            name: "create",
            summary: "Create a personal access token and print it (it is shown only once)",
            method: "POST",
            path: "/api/auth/tokens",
            options: [
              { name: "name", type: "string", description: "Token label" },
              {
                name: "read-only",
                type: "boolean",
                description: "Restrict token to read-only access",
              },
              { name: "expires-in-days", type: "number", description: "Token lifetime in days" },
            ],
            bodyMap: {
              name: "name",
              "read-only": "readOnly",
              "expires-in-days": "expiresInDays",
            },
          }),
        ),
        endpointCommand({
          name: "revoke",
          summary: "Revoke a personal access token by ID",
          method: "DELETE",
          path: "/api/auth/tokens/:tokenId",
          args: [{ name: "tokenId", description: "Token ID", required: true }],
        }),
      ],
    },
    {
      name: "connected-apps",
      summary: "Manage OAuth / MCP connected apps",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List connected OAuth / MCP apps",
          method: "GET",
          path: "/api/auth/connected-apps",
          columns: ["grantId", "clientName", "scopes", "createdAt", "lastUsedAt"],
        }),
        endpointCommand({
          name: "revoke",
          summary: "Disconnect an OAuth / MCP app grant",
          method: "DELETE",
          path: "/api/auth/connected-apps/:grantId",
          args: [{ name: "grantId", description: "Grant ID", required: true }],
        }),
      ],
    },
    {
      name: "oidc",
      summary: "Inspect and manage OIDC single sign-on links",
      commands: [
        endpointCommand({
          name: "status",
          summary: "Check whether OIDC SSO is enabled",
          method: "GET",
          path: "/api/auth/oidc/status",
          skipAuth: true,
        }),
        endpointCommand({
          name: "links",
          summary: "List OIDC identities linked to the signed-in user",
          method: "GET",
          path: "/api/auth/oidc/link",
        }),
        endpointCommand({
          name: "link",
          summary: "Start linking an OIDC identity",
          method: "POST",
          path: "/api/auth/oidc/link",
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "unlink",
          summary: "Unlink an OIDC identity from the signed-in user",
          method: "DELETE",
          path: "/api/auth/oidc/link",
        }),
      ],
    },
    {
      name: "push",
      summary: "Manage Web Push notification subscriptions",
      commands: [
        endpointCommand({
          name: "list",
          summary: "List push notification subscriptions",
          method: "GET",
          path: "/api/auth/push",
        }),
        endpointCommand({
          name: "subscribe",
          summary: "Register a push subscription",
          method: "POST",
          path: "/api/auth/push",
        }),
        endpointCommand({
          name: "unsubscribe",
          summary: "Delete a push subscription",
          method: "DELETE",
          path: "/api/auth/push/:subscriptionId",
          args: [{ name: "subscriptionId", description: "Subscription ID", required: true }],
          resolvePath: (ctx) =>
            `/api/auth/push/${encodePathSegment(requireArg(ctx, "subscriptionId"), "subscriptionId")}`,
        }),
        endpointCommand({
          name: "test",
          summary: "Send a test push notification",
          method: "POST",
          path: "/api/auth/push/test",
          sendEmptyObject: true,
        }),
      ],
    },
  ],
};
