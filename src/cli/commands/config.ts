import {
  allowsInsecureHttp,
  getProfile,
  loadConfig,
  redactProfile,
  resolveProfileName,
  updateConfig,
} from "../config";
import type { CliProfile } from "../config";
import { redactUrl, urlOrigin, validateProfileName, validateServerUrl } from "../security";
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
              `Unknown config key "${key.split("=")[0]}". Expected one of: ${[...ALLOWED_KEYS].join(", ")}`,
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
                : key === "url"
                  ? prof.url
                    ? redactUrl(prof.url)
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
            `Unknown config key "${key.split("=")[0]}". Expected one of: ${[...ALLOWED_KEYS].join(", ")}`,
            ExitCode.USAGE,
          );
        }

        let value = rawArg;
        if ((key === "token" || key === "cookie") && value === "-") {
          value = (await ctx.io.stdinText()).trim();
          if (!value) {
            throw new CliError(`No ${key} provided on stdin`, ExitCode.USAGE);
          }
        }

        if (value.trim() !== "") {
          const trimmed = value.trim();
          if (key === "format" && !ALLOWED_FORMATS.has(trimmed as OutputFormat)) {
            throw new CliError(
              `Invalid format "${trimmed}". Expected one of: ${[...ALLOWED_FORMATS].join(", ")}`,
              ExitCode.USAGE,
            );
          }
          if (key === "url") {
            validateServerUrl(trimmed, {
              allowInsecureHttp: allowsInsecureHttp(ctx.global, ctx.env),
            });
          }
        }

        const out = updateConfig(
          ctx.configPath,
          (cfg) => {
            const name = resolveProfileName(cfg, ctx.global, ctx.env);
            const prof: CliProfile = { ...getProfile(cfg, name) };

            if (value.trim() === "") {
              delete (prof as Record<string, unknown>)[key];
              if (key === "url") {
                delete prof.token;
                delete prof.cookie;
                delete prof.business;
              }
            } else {
              const trimmed = value.trim();
              if (key === "url") {
                const oldOrigin = urlOrigin(prof.url);
                const newOrigin = urlOrigin(trimmed);
                if (prof.url && oldOrigin !== newOrigin) {
                  delete prof.token;
                  delete prof.cookie;
                  delete prof.business;
                }
              }
              const cleaned = key === "url" ? trimmed.replace(/\/+$/, "") : trimmed;
              (prof as Record<string, string | undefined>)[key] = cleaned;
            }
            cfg.profiles[name] = prof;
            return { name, prof };
          },
          { dryRun: ctx.global.dryRun },
        );

        return {
          data: {
            ok: true,
            dryRun: ctx.global.dryRun || undefined,
            profile: out.name,
            ...redactProfile(out.prof),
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
          throw new CliError(`Unknown config key "${key.split("=")[0]}"`, ExitCode.USAGE);
        }
        const out = updateConfig(
          ctx.configPath,
          (cfg) => {
            const name = resolveProfileName(cfg, ctx.global, ctx.env);
            const prof: CliProfile = { ...getProfile(cfg, name) };
            delete (prof as Record<string, unknown>)[key];
            // Unsetting url also clears saved credentials and business so a subsequent `set url B` never leaks them to B.
            if (key === "url") {
              delete prof.token;
              delete prof.cookie;
              delete prof.business;
            }
            cfg.profiles[name] = prof;
            return { name, prof };
          },
          { dryRun: ctx.global.dryRun },
        );
        return { data: { ok: true, profile: out.name, ...redactProfile(out.prof) } };
      },
    },
    {
      name: "use",
      summary: "Switch the active CLI profile",
      args: [{ name: "name", description: "Profile name", required: true }],
      mutating: true,
      async run(ctx) {
        const name = validateProfileName(requireArg(ctx, "name"));
        updateConfig(
          ctx.configPath,
          (cfg) => {
            cfg.activeProfile = name;
            if (!Object.hasOwn(cfg.profiles, name)) cfg.profiles[name] = {};
          },
          { dryRun: ctx.global.dryRun },
        );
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
        const activeProfile = updateConfig(
          ctx.configPath,
          (cfg) => {
            delete cfg.profiles[name];
            if (cfg.activeProfile === name) cfg.activeProfile = "default";
            return cfg.activeProfile;
          },
          { dryRun: ctx.global.dryRun },
        );
        return { data: { ok: true, deleted: name, activeProfile } };
      },
    },
  ],
};
