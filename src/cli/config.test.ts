import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { loadConfig, resolveConnection, saveConfig } from "./config";
import type { GlobalOptions } from "./types";
import { CliError, ExitCode } from "./types";

function baseGlobal(overrides: Partial<GlobalOptions> = {}): GlobalOptions {
  return {
    tokenStdin: false,
    includeRaw: false,
    dryRun: false,
    quiet: false,
    set: [],
    retry: true,
    allowInsecureHttp: false,
    help: false,
    version: false,
    verbose: false,
    noColor: true,
    ...overrides,
  };
}

describe("CLI profile configuration, origin-binding and integrity", () => {
  it("resolves flags > BOSBOOKS_* env > FRESHBOS_* env > saved profile", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-cfg-"));
    try {
      const cfgPath = path.join(dir, "config.json");
      saveConfig(cfgPath, {
        version: 1,
        activeProfile: "work",
        profiles: {
          work: {
            url: "https://books.example.com/",
            token: "saved-token",
            business: "biz-saved",
            format: "table",
          },
        },
      });

      expect(loadConfig(cfgPath).activeProfile).toBe("work");
      if (process.platform !== "win32") {
        expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      }

      const fromProfile = resolveConnection(cfgPath, baseGlobal(), {});
      expect(fromProfile).toMatchObject({
        profileName: "work",
        url: "https://books.example.com",
        token: "saved-token",
        business: "biz-saved",
        format: "table",
      });

      const fromLegacyEnv = resolveConnection(cfgPath, baseGlobal(), {
        FRESHBOS_URL: "https://legacy.example.com/",
        FRESHBOS_TOKEN: "legacy-tok",
      });
      expect(fromLegacyEnv.url).toBe("https://legacy.example.com");
      expect(fromLegacyEnv.token).toBe("legacy-tok");

      const blankEnv = resolveConnection(cfgPath, baseGlobal(), {
        BOSBOOKS_URL: " ",
        BOSBOOKS_TOKEN: "",
        BOSBOOKS_BUSINESS: " ",
        BOSBOOKS_PROFILE: "",
        BOSBOOKS_FORMAT: "",
        FRESHBOS_FORMAT: "csv",
      });
      expect(blankEnv).toEqual({ ...fromProfile, format: "csv" });

      const fromFlags = resolveConnection(
        cfgPath,
        baseGlobal({ url: "https://flag.example.com/", token: "flag-tok", format: "csv" }),
        { BOSBOOKS_URL: "https://env.example.com", BOSBOOKS_TOKEN: "env-tok" },
      );
      expect(fromFlags).toMatchObject({
        url: "https://flag.example.com",
        token: "flag-tok",
        format: "csv",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds saved profile credentials strictly to the profile origin", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-origin-"));
    try {
      const cfgPath = path.join(dir, "config.json");
      saveConfig(cfgPath, {
        version: 1,
        activeProfile: "default",
        profiles: {
          default: {
            url: "https://books.example.com",
            token: "secret-prod-token",
            cookie: "bosbooks_session=prod-cookie",
            business: "biz-1",
          },
        },
      });

      // Overriding --url to a different host MUST NOT carry over the saved profile token/cookie.
      const crossOrigin = resolveConnection(
        cfgPath,
        baseGlobal({ url: "https://evil.example.net" }),
        {},
      );
      expect(crossOrigin.url).toBe("https://evil.example.net");
      expect(crossOrigin.token).toBeUndefined();
      expect(crossOrigin.cookie).toBeUndefined();
      expect(crossOrigin.business).toBeUndefined();

      // Same origin still receives saved credentials.
      const sameOrigin = resolveConnection(
        cfgPath,
        baseGlobal({ url: "https://books.example.com/subpath" }),
        {},
      );
      expect(sameOrigin.token).toBe("secret-prod-token");
      expect(sameOrigin.cookie).toBe("bosbooks_session=prod-cookie");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws on corrupted config JSON instead of silently wiping it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-corrupt-"));
    try {
      const cfgPath = path.join(dir, "config.json");
      writeFileSync(cfgPath, '{"version": 1, "profiles": { "prod": { "token": "keep-me", } }}');
      expect(() => loadConfig(cfgPath)).toThrow(CliError);
      try {
        loadConfig(cfgPath);
      } catch (err) {
        expect((err as Error).message).toContain(cfgPath);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns when a config file containing secrets has overly broad permissions", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-perm-"));
    try {
      const cfgPath = path.join(dir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          version: 1,
          activeProfile: "default",
          profiles: { default: { url: "https://books.example.com", token: "secret" } },
        }),
      );
      chmodSync(cfgPath, 0o644);
      const warnings: string[] = [];
      loadConfig(cfgPath, { onWarn: (m) => warnings.push(m) });
      expect(warnings.some((w) => w.includes("chmod 600"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects prototype-polluting profile names", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-cli-proto-"));
    try {
      const cfgPath = path.join(dir, "config.json");
      for (const bad of ["__proto__", "constructor", "prototype"]) {
        expect(() => resolveConnection(cfgPath, baseGlobal({ profile: bad }), {})).toThrow(
          expect.objectContaining({ exitCode: ExitCode.USAGE }),
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
