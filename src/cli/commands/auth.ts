import { loadConfig, resolveProfileName, saveConfig } from "../config";
import type { CliProfile } from "../config";
import type { CommandGroup } from "../types";
import { endpointCommand, requireArg } from "./crud";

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
        { name: "password", type: "string", description: "Password (or pass via --data / stdin)" },
        {
          name: "save",
          type: "boolean",
          default: true,
          description: "Save returned session cookie to the active CLI profile",
        },
        {
          name: "mint-token",
          type: "string",
          description:
            "Also mint and save a personal access token with this name (recommended for scripts)",
        },
      ],
      endpoints: [{ method: "POST", path: "/api/auth/login" }],
      mutating: true,
      async run(ctx) {
        const body = await ctx.resolveBody({
          ...(ctx.options.identifier ? { identifier: ctx.options.identifier } : {}),
          ...(ctx.options.password ? { password: ctx.options.password } : {}),
        });
        const data = await ctx.client.requestJson<Record<string, unknown>>(
          "POST",
          "/api/auth/login",
          { body, skipAuth: true },
        );
        if (!ctx.global.dryRun && ctx.options.save !== false && ctx.client.lastSetCookie) {
          const cfg = loadConfig(ctx.configPath);
          const profileName = resolveProfileName(cfg, ctx.global);
          const prof: CliProfile = {
            ...(cfg.profiles[profileName] ?? {}),
            url: ctx.client.baseUrl,
            cookie: ctx.client.lastSetCookie,
          };
          const mintName = ctx.options["mint-token"] as string | undefined;
          if (mintName) {
            const minted = await ctx.client.requestJson<Record<string, unknown>>(
              "POST",
              "/api/auth/tokens",
              {
                body: { name: mintName },
                headers: { Cookie: ctx.client.lastSetCookie },
                skipAuth: true,
              },
            );
            const rawToken =
              (minted.token as string | undefined) ??
              ((minted.data as Record<string, unknown> | undefined)?.token as string | undefined);
            if (rawToken) {
              prof.token = rawToken;
              delete prof.cookie;
            }
          }
          cfg.profiles[profileName] = prof;
          saveConfig(ctx.configPath, cfg);
        }
        return { data };
      },
    },
    {
      name: "logout",
      summary: "Sign out of the current session and clear saved cookie",
      endpoints: [{ method: "POST", path: "/api/auth/logout" }],
      mutating: true,
      async run(ctx) {
        const data = await ctx.client.requestJson("POST", "/api/auth/logout", { body: {} });
        if (!ctx.global.dryRun) {
          const cfg = loadConfig(ctx.configPath);
          const profileName = resolveProfileName(cfg, ctx.global);
          if (cfg.profiles[profileName]) {
            delete cfg.profiles[profileName]!.cookie;
            saveConfig(ctx.configPath, cfg);
          }
        }
        return { data };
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
        { name: "new-password", type: "string", description: "New password" },
      ],
      bodyMap: {
        "current-password": "currentPassword",
        "new-password": "newPassword",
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
        { name: "password", type: "string", description: "New password" },
      ],
      bodyMap: { "reset-token": "token", password: "password" },
      skipAuth: true,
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
      summary: "Update the signed-in user's name, email or password (PUT /api/auth/profile)",
      method: "PUT",
      path: "/api/auth/profile",
      options: [
        { name: "name", type: "string", description: "Display name" },
        { name: "email", type: "string", description: "Email address" },
      ],
      bodyMap: { name: "name", email: "email" },
    }),
    endpointCommand({
      name: "profile-post",
      summary: "Submit a profile change action (POST /api/auth/profile)",
      method: "POST",
      path: "/api/auth/profile",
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
      sendEmptyObject: true,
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
          columns: ["id", "name", "prefix", "readOnly", "expiresAt", "lastUsedAt", "createdAt"],
        }),
        endpointCommand({
          name: "create",
          summary: "Create a new personal access token",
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
            `/api/auth/push/${encodeURIComponent(requireArg(ctx, "subscriptionId"))}`,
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
