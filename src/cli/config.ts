import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { GlobalOptions, OutputFormat } from "./types";

export type CliProfile = {
  url?: string;
  token?: string;
  cookie?: string;
  business?: string;
  format?: OutputFormat;
};

export type CliConfigFile = {
  version: 1;
  activeProfile: string;
  profiles: Record<string, CliProfile>;
};

const DEFAULT_CONFIG: CliConfigFile = {
  version: 1,
  activeProfile: "default",
  profiles: {},
};

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.BOSBOOKS_CONFIG ?? env.FRESHBOS_CONFIG;
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim() ? xdg.trim() : path.join(homedir(), ".config");
  return path.join(base, "bosbooks", "config.json");
}

export function loadConfig(configPath: string): CliConfigFile {
  if (!existsSync(configPath)) {
    return {
      version: 1,
      activeProfile: "default",
      profiles: {},
    };
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf-8")) as Partial<CliConfigFile>;
    return {
      version: 1,
      activeProfile:
        typeof raw.activeProfile === "string" && raw.activeProfile.trim()
          ? raw.activeProfile.trim()
          : DEFAULT_CONFIG.activeProfile,
      profiles:
        raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)
          ? (raw.profiles as Record<string, CliProfile>)
          : {},
    };
  } catch {
    return {
      version: 1,
      activeProfile: "default",
      profiles: {},
    };
  }
}

export function saveConfig(configPath: string, config: CliConfigFile): void {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(configPath, payload, { encoding: "utf-8", mode: 0o600 });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Windows or non-POSIX filesystems ignore POSIX mode bits.
  }
}

export function resolveProfileName(
  config: CliConfigFile,
  global: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    global.profile?.trim() ||
    env.BOSBOOKS_PROFILE?.trim() ||
    env.FRESHBOS_PROFILE?.trim() ||
    config.activeProfile ||
    "default"
  );
}

export type ResolvedConnection = {
  profileName: string;
  url: string;
  token?: string;
  cookie?: string;
  business?: string;
  format?: OutputFormat;
};

const VALID_FORMATS = new Set<OutputFormat>(["table", "json", "jsonl", "csv", "ids", "raw"]);

function validFormat(v: string | undefined): OutputFormat | undefined {
  if (!v) return undefined;
  const lower = v.trim().toLowerCase() as OutputFormat;
  return VALID_FORMATS.has(lower) ? lower : undefined;
}

export function resolveConnection(
  configPath: string,
  global: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConnection {
  const cfg = loadConfig(configPath);
  const profileName = resolveProfileName(cfg, global, env);
  const profile = cfg.profiles[profileName] ?? {};

  const rawUrl = global.url || env.BOSBOOKS_URL || env.FRESHBOS_URL || profile.url || "";
  const url = rawUrl.trim().replace(/\/+$/, "");

  const token =
    global.token || env.BOSBOOKS_TOKEN || env.FRESHBOS_TOKEN || profile.token || undefined;
  const cookie =
    global.cookie || env.BOSBOOKS_COOKIE || env.FRESHBOS_COOKIE || profile.cookie || undefined;
  const business =
    global.business ||
    env.BOSBOOKS_BUSINESS ||
    env.FRESHBOS_BUSINESS ||
    profile.business ||
    undefined;
  const format =
    global.format ||
    validFormat(env.BOSBOOKS_FORMAT ?? env.FRESHBOS_FORMAT) ||
    validFormat(profile.format);

  return { profileName, url, token, cookie, business, format };
}

export function redactProfile(profile: CliProfile): Record<string, unknown> {
  return {
    url: profile.url ?? null,
    tokenSet: Boolean(profile.token),
    cookieSet: Boolean(profile.cookie),
    business: profile.business ?? null,
    format: profile.format ?? null,
  };
}
