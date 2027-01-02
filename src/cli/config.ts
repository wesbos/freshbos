import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  formatSafeJsonParseError,
  parseTimeoutMs,
  redactUrl,
  urlOrigin,
  validateProfileName,
} from "./security";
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

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return [env[`BOSBOOKS_${key}`], env[`FRESHBOS_${key}`]].find((value) => value?.trim());
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = envValue(env, "CONFIG");
  if (explicit) return path.resolve(explicit.trim());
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
    // Never include JSON.parse's quoted snippet (which could echo saved tokens).
    throw new CliError(
      `${formatSafeJsonParseError(err, `CLI config file "${configPath}"`)}. Fix or remove this file before continuing.`,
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
  if (
    raw.profiles !== undefined &&
    (!raw.profiles || typeof raw.profiles !== "object" || Array.isArray(raw.profiles))
  ) {
    throw new CliError(
      `Invalid CLI config file "${configPath}": "profiles" must be a JSON object.`,
      ExitCode.ERROR,
    );
  }

  const profiles = Object.create(null) as Record<string, CliProfile>;
  let hasSecrets = false;
  if (raw.profiles) {
    for (const [key, val] of Object.entries(raw.profiles)) {
      if (UNSAFE_KEYS.has(key)) continue;
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new CliError(
          `Invalid CLI config file "${configPath}": profile "${key}" must be a JSON object.`,
          ExitCode.ERROR,
        );
      }
      for (const field of ["url", "token", "cookie", "business", "format"]) {
        const value = (val as Record<string, unknown>)[field];
        if (value !== undefined && value !== null && typeof value !== "string") {
          throw new CliError(
            `Invalid CLI config file "${configPath}": "${field}" in profile "${key}" must be a string.`,
            ExitCode.ERROR,
          );
        }
      }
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

function resolveTargetConfigPath(configPath: string): string {
  try {
    if (lstatSync(configPath).isSymbolicLink()) {
      return realpathSync(configPath);
    }
  } catch {
    // Path does not exist yet or cannot be lstat'd; use configPath directly.
  }
  return configPath;
}

export function assertConfigWritable(configPath: string): void {
  let dir = path.resolve(path.dirname(resolveTargetConfigPath(configPath)));
  while (!existsSync(dir)) dir = path.dirname(dir);
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch {
    throw new CliError(
      `Can't save to the CLI config file "${configPath}": the folder "${dir}" is not writable`,
      ExitCode.ERROR,
    );
  }
}

export function saveConfig(configPath: string, config: CliConfigFile): void {
  const targetPath = resolveTargetConfigPath(configPath);
  const dir = path.dirname(targetPath);
  // Only set mode 0700 on newly created directories; NEVER chmod an existing parent directory.
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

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
    `.${path.basename(targetPath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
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
    renameSync(tmpPath, targetPath);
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

const LOCK_STALE_MS = 10_000;
const LOCK_MAX_WAIT_MS = 3_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Atomically read, mutate, and write the CLI config file under a short-lived lockfile so
 * concurrent `config set` or `auth login` invocations never lose updates.
 */
export function updateConfig<T>(
  configPath: string,
  mutator: (cfg: CliConfigFile) => T,
  opts?: { dryRun?: boolean },
): T {
  const targetPath = resolveTargetConfigPath(configPath);
  const dir = path.dirname(targetPath);
  if (!opts?.dryRun && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  if (opts?.dryRun) {
    const cfg = loadConfig(targetPath);
    return mutator(cfg);
  }

  const lockPath = `${targetPath}.lock`;
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let lockFd: number | undefined;

  while (lockFd === undefined) {
    try {
      lockFd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      writeSync(lockFd, `${process.pid}\n`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;
      // Always enforce the deadline BEFORE attempting stale-lock cleanup so unremovable locks never hang.
      if (Date.now() >= deadline) {
        throw new CliError(
          `Timed out waiting for config lock "${lockPath}". Remove it if no other bosbooks command is running.`,
          ExitCode.CONFLICT,
        );
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared or could not be unlinked (e.g., directory/read-only); sleep and recheck deadline.
      }
      sleepSync(15);
    }
  }

  try {
    const cfg = loadConfig(targetPath);
    const result = mutator(cfg);
    saveConfig(targetPath, cfg);
    return result;
  } finally {
    try {
      closeSync(lockFd);
    } catch {
      // Ignore.
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // Ignore.
    }
  }
}

export function resolveProfileName(
  config: CliConfigFile,
  global: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    global.profile?.trim() || envValue(env, "PROFILE") || config.activeProfile || DEFAULT_PROFILE;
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
  if (!raw) return undefined;
  return parseTimeoutMs(raw, "BOSBOOKS_TIMEOUT");
}

export function allowsInsecureHttp(
  global: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    global.allowInsecureHttp ||
    env.BOSBOOKS_ALLOW_INSECURE_HTTP === "1" ||
    env.BOSBOOKS_ALLOW_INSECURE_HTTP === "true"
  );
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

  const rawUrl = global.url || envValue(env, "URL") || profile.url || "";
  const url = rawUrl.trim().replace(/\/+$/, "");

  // Bind saved profile credentials strictly to the profile's own origin.
  const resolvedOrigin = urlOrigin(url);
  const profileOrigin = urlOrigin(profile.url);
  const sameOriginAsProfile = Boolean(
    resolvedOrigin && profileOrigin && resolvedOrigin === profileOrigin,
  );

  const explicitToken = global.token || envValue(env, "TOKEN");
  const explicitCookie = global.cookie || envValue(env, "COOKIE");
  // When any explicit credential is supplied, do not mix in saved profile credentials.
  const hasExplicitAuth = Boolean(explicitToken || explicitCookie);

  const token =
    explicitToken ?? (!hasExplicitAuth && sameOriginAsProfile ? profile.token : undefined);
  const cookie =
    explicitCookie ?? (!hasExplicitAuth && sameOriginAsProfile ? profile.cookie : undefined);

  const business =
    global.business ||
    envValue(env, "BUSINESS") ||
    (sameOriginAsProfile ? profile.business : undefined) ||
    undefined;

  const format =
    global.format || validFormat(envValue(env, "FORMAT")) || validFormat(profile.format);

  const allowInsecureHttp = allowsInsecureHttp(global, env);

  const timeoutMs = global.timeout ?? parseTimeoutEnv(envValue(env, "TIMEOUT"));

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
    url: profile.url ? redactUrl(profile.url) : null,
    tokenSet: Boolean(profile.token),
    cookieSet: Boolean(profile.cookie),
    business: profile.business ?? null,
    format: profile.format ?? null,
  };
}
