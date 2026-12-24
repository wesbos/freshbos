import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { urlOrigin, validateProfileName } from "./security";
import type { GlobalOptions, OutputFormat } from "./types";
import { CliError, ExitCode } from "./types";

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

const DEFAULT_PROFILE = "default";
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.BOSBOOKS_CONFIG ?? env.FRESHBOS_CONFIG;
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim() ? xdg.trim() : path.join(homedir(), ".config");
  return path.join(base, "bosbooks", "config.json");
}

function emptyConfig(): CliConfigFile {
  return {
    version: 1,
    activeProfile: DEFAULT_PROFILE,
    profiles: Object.create(null) as Record<string, CliProfile>,
  };
}

export function loadConfig(
  configPath: string,
  opts?: { onWarn?: (msg: string) => void },
): CliConfigFile {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return emptyConfig();
    }
    throw new CliError(
      `Failed to read CLI config file "${configPath}": ${(err as Error).message}`,
      ExitCode.ERROR,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new CliError(
      `Corrupted CLI config file "${configPath}": ${(err as Error).message}. Fix or remove this file before continuing.`,
      ExitCode.ERROR,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError(
      `Invalid CLI config file "${configPath}": expected a JSON object.`,
      ExitCode.ERROR,
    );
  }

  const raw = parsed as Partial<CliConfigFile>;
  const profiles = Object.create(null) as Record<string, CliProfile>;
  let hasSecrets = false;
  if (raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)) {
    for (const [key, val] of Object.entries(raw.profiles)) {
      if (UNSAFE_KEYS.has(key) || !val || typeof val !== "object" || Array.isArray(val)) continue;
      const prof = val as CliProfile;
      profiles[key] = prof;
      if (prof.token || prof.cookie) hasSecrets = true;
    }
  }

  if (hasSecrets && process.platform !== "win32" && opts?.onWarn) {
    try {
      const mode = statSync(configPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        opts.onWarn(
          `Warning: CLI config file "${configPath}" has overly broad permissions (0${mode.toString(8)}); run: chmod 600 "${configPath}"`,
        );
      }
    } catch {
      // Ignore stat errors on non-standard filesystems.
    }
  }

  const activeRaw =
    typeof raw.activeProfile === "string" &&
    raw.activeProfile.trim() &&
    !UNSAFE_KEYS.has(raw.activeProfile.trim())
      ? raw.activeProfile.trim()
      : DEFAULT_PROFILE;

  return {
    version: 1,
    activeProfile: activeRaw,
    profiles,
  };
}

export function saveConfig(configPath: string, config: CliConfigFile): void {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      const dirMode = statSync(dir).mode & 0o777;
      if ((dirMode & 0o077) !== 0) {
        chmodSync(dir, 0o700);
      }
    } catch {
      // Ignore if parent dir is shared (e.g., /tmp) or not owned by current user.
    }
  }

  // Serialize a clean plain object so null-prototype maps stringify identically.
  const serializable: CliConfigFile = {
    version: 1,
    activeProfile: validateProfileName(config.activeProfile || DEFAULT_PROFILE),
    profiles: {},
  };
  for (const [k, v] of Object.entries(config.profiles)) {
    if (UNSAFE_KEYS.has(k)) continue;
    serializable.profiles[k] = v;
  }
  const payload = `${JSON.stringify(serializable, null, 2)}\n`;

  const tmpPath = path.join(
    dir,
    `.${path.basename(configPath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeSync(fd, payload, null, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }
    renameSync(tmpPath, configPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}

export function resolveProfileName(
  config: CliConfigFile,
  global: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    global.profile?.trim() ||
    env.BOSBOOKS_PROFILE?.trim() ||
    env.FRESHBOS_PROFILE?.trim() ||
    config.activeProfile ||
    DEFAULT_PROFILE;
  return validateProfileName(raw);
}

export function getProfile(config: CliConfigFile, name: string): CliProfile {
  validateProfileName(name);
  return Object.hasOwn(config.profiles, name) ? config.profiles[name]! : {};
}

export type ResolvedConnection = {
  profileName: string;
  url: string;
  token?: string;
  cookie?: string;
  business?: string;
  format?: OutputFormat;
  allowInsecureHttp: boolean;
  timeoutMs?: number;
};

const VALID_FORMATS = new Set<OutputFormat>(["table", "json", "jsonl", "csv", "ids", "raw"]);

function validFormat(v: string | undefined): OutputFormat | undefined {
  if (!v) return undefined;
  const lower = v.trim().toLowerCase() as OutputFormat;
  return VALID_FORMATS.has(lower) ? lower : undefined;
}

function parseTimeoutEnv(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0) {
    throw new CliError(
      `Invalid BOSBOOKS_TIMEOUT value "${raw}". Expected positive milliseconds.`,
      ExitCode.USAGE,
    );
  }
  return n;
}

export function resolveConnection(
  configPath: string,
  global: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { onWarn?: (msg: string) => void },
): ResolvedConnection {
  const cfg = loadConfig(configPath, opts);
  const profileName = resolveProfileName(cfg, global, env);
  const profile = getProfile(cfg, profileName);

  const rawUrl = global.url || env.BOSBOOKS_URL || env.FRESHBOS_URL || profile.url || "";
  const url = rawUrl.trim().replace(/\/+$/, "");

  // Bind saved profile credentials strictly to the profile's own origin (SEC-02).
  // If --url or BOSBOOKS_URL points to a different origin, never leak saved profile tokens/cookies there.
  const resolvedOrigin = urlOrigin(url);
  const profileOrigin = urlOrigin(profile.url);
  const sameOriginAsProfile = Boolean(
    resolvedOrigin && profileOrigin && resolvedOrigin === profileOrigin,
  );

  const explicitToken = global.token || env.BOSBOOKS_TOKEN || env.FRESHBOS_TOKEN || undefined;
  const explicitCookie = global.cookie || env.BOSBOOKS_COOKIE || env.FRESHBOS_COOKIE || undefined;

  const token = explicitToken ?? (sameOriginAsProfile ? profile.token : undefined);
  const cookie = explicitCookie ?? (sameOriginAsProfile ? profile.cookie : undefined);

  const business =
    global.business ||
    env.BOSBOOKS_BUSINESS ||
    env.FRESHBOS_BUSINESS ||
    (sameOriginAsProfile ? profile.business : undefined) ||
    undefined;

  const format =
    global.format ||
    validFormat(env.BOSBOOKS_FORMAT ?? env.FRESHBOS_FORMAT) ||
    validFormat(profile.format);

  const allowInsecureHttp =
    global.allowInsecureHttp ||
    env.BOSBOOKS_ALLOW_INSECURE_HTTP === "1" ||
    env.BOSBOOKS_ALLOW_INSECURE_HTTP === "true";

  const timeoutMs = global.timeout ?? parseTimeoutEnv(env.BOSBOOKS_TIMEOUT ?? env.FRESHBOS_TIMEOUT);

  return {
    profileName,
    url,
    token,
    cookie,
    business,
    format,
    allowInsecureHttp,
    timeoutMs,
  };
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
