import { getProfile, loadConfig, redactProfile, resolveProfileName, saveConfig } from "../config";
import type { CliProfile } from "../config";
import { urlOrigin, validateProfileName, validateServerUrl } from "../security";
import type { CommandGroup, OutputFormat } from "../types";
import { CliError, ExitCode } from "../types";
import { requireArg } from "./crud";

const ALLOWED_KEYS = new Set(["url", "token", "cookie", "business", "format"]);
const ALLOWED_FORMATS = new Set<OutputFormat>(["table", "json", "jsonl", "csv", "ids", "raw"]);

export const configGroup: CommandGroup = {
  name: "config",
  aliases: ["profile"],
  summary: "Manage local BosBooks CLI profiles, server URLs and credentials",
  commands: [
    {
      name: "path",
      summary: "Print the local CLI config file path",
      async run(ctx) {
        return { data: { path: ctx.configPath }, message: ctx.configPath };
      },
    },
    {
      name: "list",
      summary: "List configured CLI profiles (tokens and cookies redacted)",
      defaultColumns: ["profile", "active", "url", "tokenSet", "cookieSet", "business", "format"],
      async run(ctx) {
        const cfg = loadConfig(ctx.configPath);
        const rows = Object.entries(cfg.profiles).map(([name, prof]) => ({
          profile: name,
          active: name === cfg.activeProfile,
          ...redactProfile(prof),
        }));
        return { data: { activeProfile: cfg.activeProfile, data: rows } };
      },
    },
    {
      name: "get",
      summary: "Show the active or named CLI profile (secrets redacted)",
      args: [{ name: "key", description: "Optional key: url, token, cookie, business, format" }],
      async run(ctx) {
        const cfg = loadConfig(ctx.configPath);
        const name = resolveProfileName(cfg, ctx.global, ctx.env);
        const prof = getProfile(cfg, name);
        const key = typeof ctx.args.key === "string" ? ctx.args.key : undefined;
        if (key) {
          if (!ALLOWED_KEYS.has(key)) {
            throw new CliError(
              `Unknown config key "${key}". Expected one of: ${[...ALLOWED_KEYS].join(", ")}`,
              ExitCode.USAGE,
            );
          }
          const val =
            key === "token"
              ? prof.token
                ? "[SET]"
                : null
              : key === "cookie"
                ? prof.cookie
                  ? "[SET]"
                  : null
                : ((prof as Record<string, unknown>)[key] ?? null);
          return { data: { profile: name, key, value: val } };
        }
        return { data: { profile: name, ...redactProfile(prof) } };
      },
    },
    {
      name: "set",
      summary: "Set a value on the active or --profile CLI profile",
      args: [
        {
          name: "key",
          description: "Config key: url, token, cookie, business, format",
          required: true,
        },
        {
          name: "value",
          description:
            'Value to store ("-" reads secret from stdin for token/cookie; empty string "" clears the key)',
          required: true,
        },
      ],
      mutating: true,
      async run(ctx) {
        const key = requireArg(ctx, "key");
        const rawArg = ctx.args.value;
        if (typeof rawArg !== "string") {
          throw new CliError("Missing required argument <value>", ExitCode.USAGE);
        }
        if (!ALLOWED_KEYS.has(key)) {
          throw new CliError(
            `Unknown config key "${key}". Expected one of: ${[...ALLOWED_KEYS].join(", ")}`,
            ExitCode.USAGE,
          );
        }

        let value = rawArg;
        // Support reading secrets from stdin with `config set token -` or `config set cookie -` (SEC-05).
        if ((key === "token" || key === "cookie") && value === "-") {
          value = (await ctx.io.stdinText()).trim();
          if (!value) {
            throw new CliError(`No ${key} provided on stdin`, ExitCode.USAGE);
          }
        }

        const cfg = loadConfig(ctx.configPath);
        const name = resolveProfileName(cfg, ctx.global, ctx.env);
        const prof: CliProfile = { ...getProfile(cfg, name) };

        // Passing "" clears the key (F-32).
        if (value.trim() === "") {
          delete (prof as Record<string, unknown>)[key];
          if (key === "url") {
            delete prof.token;
            delete prof.cookie;
          }
        } else {
          const trimmed = value.trim();
          if (key === "format" && !ALLOWED_FORMATS.has(trimmed as OutputFormat)) {
            throw new CliError(
              `Invalid format "${trimmed}". Expected one of: ${[...ALLOWED_FORMATS].join(", ")}`,
              ExitCode.USAGE,
            );
          }
          if (key === "url") {
            validateServerUrl(trimmed, { allowInsecureHttp: ctx.global.allowInsecureHttp });
            const oldOrigin = urlOrigin(prof.url);
            const newOrigin = urlOrigin(trimmed);
            // Clear saved credentials whenever the profile's URL origin changes (SEC-02).
            if (oldOrigin && newOrigin && oldOrigin !== newOrigin) {
              delete prof.token;
              delete prof.cookie;
            }
          }
          const cleaned = key === "url" ? trimmed.replace(/\/+$/, "") : trimmed;
          (prof as Record<string, string | undefined>)[key] = cleaned;
        }

        cfg.profiles[name] = prof;
        if (!ctx.global.dryRun) saveConfig(ctx.configPath, cfg);
        return {
          data: {
            ok: true,
            dryRun: ctx.global.dryRun || undefined,
            profile: name,
            ...redactProfile(prof),
          },
        };
      },
    },
    {
      name: "unset",
      summary: "Remove a key from the active or --profile CLI profile",
      args: [{ name: "key", description: "Config key to remove", required: true }],
      mutating: true,
      async run(ctx) {
        const key = requireArg(ctx, "key");
        if (!ALLOWED_KEYS.has(key)) {
          throw new CliError(`Unknown config key "${key}"`, ExitCode.USAGE);
        }
        const cfg = loadConfig(ctx.configPath);
        const name = resolveProfileName(cfg, ctx.global, ctx.env);
        const prof: CliProfile = { ...getProfile(cfg, name) };
        delete (prof as Record<string, unknown>)[key];
        cfg.profiles[name] = prof;
        if (!ctx.global.dryRun) saveConfig(ctx.configPath, cfg);
        return { data: { ok: true, profile: name, ...redactProfile(prof) } };
      },
    },
    {
      name: "use",
      summary: "Switch the active CLI profile",
      args: [{ name: "name", description: "Profile name", required: true }],
      mutating: true,
      async run(ctx) {
        const name = validateProfileName(requireArg(ctx, "name"));
        const cfg = loadConfig(ctx.configPath);
        cfg.activeProfile = name;
        if (!Object.hasOwn(cfg.profiles, name)) cfg.profiles[name] = {};
        if (!ctx.global.dryRun) saveConfig(ctx.configPath, cfg);
        return { data: { ok: true, activeProfile: name } };
      },
    },
    {
      name: "delete",
      summary: "Delete a saved CLI profile",
      args: [{ name: "name", description: "Profile name", required: true }],
      mutating: true,
      async run(ctx) {
        const name = validateProfileName(requireArg(ctx, "name"));
        const cfg = loadConfig(ctx.configPath);
        delete cfg.profiles[name];
        if (cfg.activeProfile === name) cfg.activeProfile = "default";
        if (!ctx.global.dryRun) saveConfig(ctx.configPath, cfg);
        return { data: { ok: true, deleted: name, activeProfile: cfg.activeProfile } };
      },
    },
  ],
};
