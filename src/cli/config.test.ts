import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { loadConfig, resolveConnection, saveConfig } from "./config";
import type { GlobalOptions } from "./types";

function baseGlobal(overrides: Partial<GlobalOptions> = {}): GlobalOptions {
  return {
    includeRaw: false,
    dryRun: false,
    quiet: false,
    set: [],
    help: false,
    version: false,
    verbose: false,
    noColor: true,
    ...overrides,
  };
}

describe("CLI profile configuration and precedence", () => {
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
});
