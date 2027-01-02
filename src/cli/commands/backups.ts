import { LONG_OPERATION_TIMEOUT_MS } from "../client";
import { encodePathKey } from "../security";
import type { CommandGroup } from "../types";
import { CliError, ExitCode } from "../types";
import { endpointCommand, liftIntoRecord, requireArg } from "./crud";

export const backupsGroup: CommandGroup = {
  name: "backups",
  aliases: ["backup"],
  summary:
    "Download encrypted backups, manage restore points and configure off-site Google Drive/S3 backups",
  commands: [
    endpointCommand({
      name: "list",
      summary: "List backup status and local restore points",
      method: "GET",
      path: "/api/backups",
    }),
    liftIntoRecord(
      endpointCommand({
        name: "authorize",
        summary: "Authorize a sensitive backup download/restore grant with fresh owner auth",
        method: "POST",
        path: "/api/backups/authorize",
        options: [
          {
            name: "purpose",
            type: "string",
            choices: ["download", "restore"],
            description: "What the grant is for (default: download)",
          },
          {
            name: "password",
            type: "string",
            description: "Owner password for re-authentication (prefer --password-stdin)",
          },
          {
            name: "password-stdin",
            type: "boolean",
            description: "Read owner password from stdin",
          },
          {
            name: "otp",
            type: "string",
            description: "Two-factor code or backup code, for accounts with two-factor sign-in",
          },
        ],
        bodyMap: { purpose: "purpose", password: "password", otp: "code" },
        async bodyTransform(ctx, body) {
          if (body.purpose === undefined) body.purpose = "download";
          if (body.password === undefined && ctx.options["password-stdin"] === true) {
            const pw = (await ctx.io.stdinText()).replace(/\r?\n$/, "");
            if (!pw)
              throw new CliError("Expected password on stdin (--password-stdin)", ExitCode.USAGE);
            body.password = pw;
          }
          return body;
        },
      }),
      { fields: ["grant", "expiresInSeconds"], idField: "grant" },
    ),
    endpointCommand({
      name: "download",
      summary: "Download a full backup archive",
      method: "GET",
      path: "/api/backups/download",
      options: [
        {
          name: "grant",
          type: "string",
          description: "Authorization grant from `backups authorize`",
        },
      ],
      queryMap: { grant: "grant" },
      queryTransform(_ctx, query) {
        if (typeof query.grant !== "string" || !query.grant.trim()) {
          throw new CliError(
            'Missing backup grant: run "bosbooks backups authorize" first, then pass --grant=<grant>',
            ExitCode.USAGE,
          );
        }
        return query;
      },
      binary: true,
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    endpointCommand({
      name: "restore",
      summary: "Execute a backup restore step (start, rows, commit or abort)",
      method: "POST",
      path: "/api/backups/restore",
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    endpointCommand({
      name: "restore-moment",
      summary: "Restore the database to a recent point-in-time moment",
      method: "POST",
      path: "/api/backups/restore-moment",
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    endpointCommand({
      name: "restore-point",
      summary: "Restore from a saved pre-restore restore point",
      method: "POST",
      path: "/api/backups/restore-points/restore",
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
  ],
  subgroups: [
    {
      name: "offsite",
      summary: "Configure, test, run and restore off-site backups",
      commands: [
        endpointCommand({
          name: "get",
          summary: "Get off-site backup configuration",
          method: "GET",
          path: "/api/backups/offsite",
        }),
        endpointCommand({
          name: "set",
          summary: "Update off-site backup configuration",
          method: "PUT",
          path: "/api/backups/offsite",
        }),
        endpointCommand({
          name: "health",
          summary: "Check off-site backup health and last run",
          method: "GET",
          path: "/api/backups/offsite/health",
        }),
        endpointCommand({
          name: "list",
          summary: "List remote off-site backup snapshots",
          method: "GET",
          path: "/api/backups/offsite/list",
        }),
        endpointCommand({
          name: "run",
          summary: "Run an off-site backup immediately",
          method: "POST",
          path: "/api/backups/offsite/run",
          sendEmptyObject: true,
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        }),
        endpointCommand({
          name: "test",
          summary: "Test off-site backup destination credentials (s3 or google_drive)",
          method: "POST",
          path: "/api/backups/offsite/test",
          readOnly: true,
          options: [
            {
              name: "provider",
              type: "string",
              choices: ["s3", "google_drive"],
              description: "Off-site provider (s3 or google_drive)",
            },
            { name: "endpoint", type: "string", description: "S3-compatible endpoint URL" },
            { name: "region", type: "string", description: "S3 region (e.g. auto, us-east-1)" },
            { name: "bucket", type: "string", description: "S3 bucket name" },
            { name: "path-prefix", type: "string", description: "Optional folder prefix" },
            { name: "access-key-id", type: "string", description: "S3 access key ID" },
            {
              name: "secret-access-key",
              type: "string",
              description:
                "S3 secret access key (omit or pass empty string to keep saved secret; prefer --data @-)",
            },
          ],
          bodyMap: {
            provider: "provider",
            endpoint: "endpoint",
            region: "region",
            bucket: "bucket",
            "path-prefix": "pathPrefix",
            "access-key-id": "accessKeyId",
            "secret-access-key": "secretAccessKey",
          },
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        }),
        endpointCommand({
          name: "restore",
          summary: "Restore from a remote off-site backup snapshot",
          method: "POST",
          path: "/api/backups/offsite/restore",
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        }),
        endpointCommand({
          name: "google-connect",
          summary: "Start Google Drive off-site backup OAuth connection",
          method: "POST",
          path: "/api/backups/offsite/google/connect",
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "google-disconnect",
          summary: "Disconnect Google Drive off-site backups",
          method: "POST",
          path: "/api/backups/offsite/google/disconnect",
          sendEmptyObject: true,
        }),
      ],
    },
  ],
};

export const importGroup: CommandGroup = {
  name: "import",
  summary: "Manage in-app FreshBooks account import",
  commands: [],
  subgroups: [
    {
      name: "freshbooks",
      summary: "Connect and run FreshBooks migration import",
      commands: [
        endpointCommand({
          name: "status",
          summary: "Get FreshBooks import status and progress",
          method: "GET",
          path: "/api/import/freshbooks",
        }),
        endpointCommand({
          name: "connect",
          summary: "Save FreshBooks OAuth credentials and get authorization URL",
          method: "POST",
          path: "/api/import/freshbooks/connect",
        }),
        endpointCommand({
          name: "business",
          summary: "Select which FreshBooks business to import",
          method: "POST",
          path: "/api/import/freshbooks/business",
        }),
        endpointCommand({
          name: "start",
          summary: "Start importing data and files from FreshBooks",
          method: "POST",
          path: "/api/import/freshbooks/start",
          sendEmptyObject: true,
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        }),
        endpointCommand({
          name: "retry",
          summary: "Retry a failed FreshBooks import step",
          method: "POST",
          path: "/api/import/freshbooks/retry",
          sendEmptyObject: true,
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        }),
        endpointCommand({
          name: "cancel",
          summary: "Cancel an in-progress FreshBooks import",
          method: "POST",
          path: "/api/import/freshbooks/cancel",
          sendEmptyObject: true,
        }),
        endpointCommand({
          name: "disconnect",
          summary: "Disconnect FreshBooks import credentials",
          method: "POST",
          path: "/api/import/freshbooks/disconnect",
          sendEmptyObject: true,
        }),
      ],
    },
  ],
};

export const demoGroup: CommandGroup = {
  name: "demo",
  summary: "Control demo mode and inspect the simulated demo email outbox",
  commands: [
    endpointCommand({
      name: "status",
      summary: "Check whether demo mode is active",
      method: "GET",
      path: "/api/demo/status",
      skipAuth: true,
    }),
    endpointCommand({
      name: "start",
      summary: "Start a demo session",
      method: "POST",
      path: "/api/demo/start",
      skipAuth: true,
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "end",
      summary: "End the current demo session",
      method: "POST",
      path: "/api/demo/end",
      sendEmptyObject: true,
    }),
    endpointCommand({
      name: "outbox",
      summary: "List captured emails in the demo outbox",
      method: "GET",
      path: "/api/demo/outbox",
    }),
  ],
};

export const adminGroup: CommandGroup = {
  name: "admin",
  summary:
    "Operator admin endpoints (ADMIN_SEED_TOKEN): status, export, restore, seed-sql, seed-r2, set-password",
  commands: [
    endpointCommand({
      name: "status",
      summary: "Get Durable Object database status and schema version",
      method: "GET",
      path: "/api/admin/status",
    }),
    endpointCommand({
      name: "export",
      summary: "Export full database snapshot (GET /api/admin/export)",
      method: "GET",
      path: "/api/admin/export",
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    endpointCommand({
      name: "export-post",
      summary: "Run a parameterized admin export (POST /api/admin/export)",
      method: "POST",
      path: "/api/admin/export",
      readOnly: true,
      sendEmptyObject: true,
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    endpointCommand({
      name: "export-file",
      summary: "Download a stored file by key via admin export",
      method: "GET",
      path: "/api/admin/export-file",
      options: [{ name: "key", type: "string", description: "Storage object key", required: true }],
      queryMap: { key: "key" },
      binary: true,
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    endpointCommand({
      name: "restore",
      summary: "Run an admin database restore step",
      method: "POST",
      path: "/api/admin/restore",
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    endpointCommand({
      name: "seed-sql",
      summary: "Apply SQL seed statements to the Durable Object",
      method: "POST",
      path: "/api/admin/seed-sql",
      timeoutMs: LONG_OPERATION_TIMEOUT_MS,
    }),
    {
      name: "seed-r2",
      summary: "Upload a raw file directly to R2 / Durable Object storage under <key>",
      args: [
        { name: "key", description: "Target R2 object key", required: true },
        { name: "file", description: "Local file path", required: true },
      ],
      options: [
        { name: "content-type", type: "string", description: "Optional MIME Content-Type" },
      ],
      endpoints: [{ method: "PUT", path: "/api/admin/seed-r2/$" }],
      mutating: true,
      takesBody: false,
      async run(ctx) {
        const key = requireArg(ctx, "key");
        const filePath = requireArg(ctx, "file");
        const encoded = encodePathKey(key);
        const data = await ctx.client.uploadRaw("PUT", `/api/admin/seed-r2/${encoded}`, filePath, {
          contentType: ctx.options["content-type"] as string | undefined,
        });
        return { data };
      },
    },
    endpointCommand({
      name: "set-password",
      summary: "Reset a user's password via admin token",
      method: "POST",
      path: "/api/admin/set-password",
      options: [
        { name: "identifier", type: "string", description: "User email or username" },
        {
          name: "email",
          type: "string",
          description: "Alias for --identifier (user email address)",
        },
        {
          name: "password",
          type: "string",
          description: "New password (prefer --password-stdin or --data @-)",
        },
        { name: "password-stdin", type: "boolean", description: "Read new password from stdin" },
      ],
      bodyMap: { identifier: "identifier", email: "identifier", password: "password" },
      async bodyTransform(ctx, body) {
        if (body.password === undefined && ctx.options["password-stdin"] === true) {
          const pw = (await ctx.io.stdinText()).replace(/\r?\n$/, "");
          if (!pw)
            throw new CliError("Expected password on stdin (--password-stdin)", ExitCode.USAGE);
          body.password = pw;
        }
        return body;
      },
    }),
  ],
};
