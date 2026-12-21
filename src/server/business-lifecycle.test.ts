/**
 * Stage 5 of #290: Business archive, 30-day soft-delete & hard purge (DO + strictly-scoped R2),
 * restore, and per-business /recovery targeting.
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { files } from "../db/schema";
import { schemaStatus } from "../db/migrations";
import { enterRecovery, MIGRATION_HOLD_KEY } from "./backups/recovery";
import type { HoldStore, MigrationHold } from "./backups/recovery";
import { configurePitr, recordRestorePoint } from "./backups/restore-points";
import { purgeBusinessR2Objects, purgeExpiredBusinesses } from "./directory/purge";
import type { PurgeableR2Bucket } from "./directory/purge";
import { BUSINESS_SOFT_DELETE_MS } from "./directory/service";
import { documentLogoKey } from "./services/document-logo";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(async () => {
  while (apps.length) apps.pop()!.close();
  const { invalidateBusinessRoute } = await import("./business-routing");
  invalidateBusinessRoute();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

function totp(base32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32.replaceAll("=", "").toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

function fakeR2Bucket(initialKeys: string[] = []): PurgeableR2Bucket & { keys: Set<string> } {
  const keys = new Set(initialKeys);
  return {
    keys,
    async list(options) {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const all = [...keys].filter((k) => k.startsWith(prefix)).sort();
      const start = options?.cursor ? Number(options.cursor) : 0;
      const slice = all.slice(start, start + limit);
      const next = start + slice.length;
      return {
        objects: slice.map((key) => ({ key })),
        truncated: next < all.length,
        cursor: next < all.length ? String(next) : undefined,
      };
    },
    async delete(toDelete) {
      for (const k of Array.isArray(toDelete) ? toDelete : [toDelete]) keys.delete(k);
    },
  };
}

async function setupTwoBusinessesOwnedBySameOwner(
  envOverrides: Parameters<typeof createTestApp>[0] = {},
) {
  const acme = createTestApp(envOverrides);
  apps.push(acme);
  const setup = await acme.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    ip(),
  );
  expect(setup.status, JSON.stringify(setup.json)).toBe(200);
  const created = await acme.request(
    "POST",
    "/api/businesses",
    { name: "Beta Studio", country: "CA", currency: "CAD", timezone: "America/Toronto" },
    ip(),
  );
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const betaId = created.json.businessId as string;
  const list = (await acme.request("GET", "/api/businesses")).json;
  const acmeId = list.data.find((b: { primary: boolean }) => b.primary).businessId as string;
  const betaBackend = acme.world.backends.get(`business:${betaId}`)!;
  return { acme, acmeId, betaId, betaBackend };
}

async function inviteMember(
  acme: App,
  businessId: string,
  {
    email,
    role,
    password = "member-password-123",
  }: { email: string; role: "admin" | "contractor"; password?: string },
) {
  const ownerCookie = acme.getCookie();
  const inv = await acme.request(
    "POST",
    "/api/team-members",
    { firstName: "Sam", lastName: "Member", email, role },
    { "x-freshbos-business": businessId, ...ip() },
  );
  expect(inv.status, JSON.stringify(inv.json)).toBe(201);
  const token = new URL(inv.json.inviteUrl).searchParams.get("reset");
  acme.setCookie("");
  const accepted = await acme.request(
    "POST",
    "/api/auth/reset-password",
    { token, password },
    { "x-freshbos-business": businessId, ...ip() },
  );
  expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
  const memberCookie = acme.getCookie();
  acme.setCookie(ownerCookie);
  return { cookie: memberCookie, password };
}

describe("business archive & restore (#290 stage 5)", { timeout: 30_000 }, () => {
  it("enforces owner-only, password/2FA, exact business name, and refuses sole active business", async () => {
    const solo = createTestApp();
    apps.push(solo);
    await solo.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }, ip());
    const soloId = (await solo.request("GET", "/api/businesses")).json.current as string;

    // Cannot archive or delete the only active business on the install.
    const soleArchive = await solo.request(
      "POST",
      `/api/businesses/${soloId}/archive`,
      { confirmName: TEST_BUSINESS.name, password: TEST_OWNER.password },
      ip(),
    );
    expect(soleArchive.status).toBe(400);
    expect(soleArchive.json.error).toMatch(/only active business/i);

    const soleDelete = await solo.request(
      "POST",
      `/api/businesses/${soloId}/delete`,
      { confirmName: TEST_BUSINESS.name, password: TEST_OWNER.password },
      ip(),
    );
    expect(soleDelete.status).toBe(400);
    expect(soleDelete.json.error).toMatch(/only active business/i);

    const { acme, betaId } = await setupTwoBusinessesOwnedBySameOwner();

    // Wrong business name -> 400.
    const wrongName = await acme.request(
      "POST",
      `/api/businesses/${betaId}/archive`,
      { confirmName: "Wrong Studio", password: TEST_OWNER.password },
      ip(),
    );
    expect(wrongName.status).toBe(400);
    expect(wrongName.json.error).toMatch(/exact business name/i);

    // Wrong password -> 403.
    const wrongPw = await acme.request(
      "POST",
      `/api/businesses/${betaId}/archive`,
      { confirmName: "Beta Studio", password: "not-the-password" },
      ip(),
    );
    expect(wrongPw.status).toBe(403);
    expect(wrongPw.json.reauth).toBe("password");

    // Non-owner (admin) -> 403 for both archive and delete.
    const admin = await inviteMember(acme, betaId, {
      email: "admin-beta@example.com",
      role: "admin",
    });
    const adminArchive = await acme.request(
      "POST",
      `/api/businesses/${betaId}/archive`,
      { confirmName: "Beta Studio", password: admin.password },
      { Cookie: admin.cookie, ...ip() },
    );
    expect(adminArchive.status).toBe(403);

    const adminDelete = await acme.request(
      "POST",
      `/api/businesses/${betaId}/delete`,
      { confirmName: "Beta Studio", password: admin.password },
      { Cookie: admin.cookie, ...ip() },
    );
    expect(adminDelete.status).toBe(403);

    // Personal access token -> 403.
    const pat = (
      await acme.request(
        "POST",
        "/api/auth/tokens",
        { name: "Automation" },
        { "x-freshbos-business": betaId },
      )
    ).json.token as string;
    const patArchive = await acme.request(
      "POST",
      `/api/businesses/${betaId}/archive`,
      { confirmName: "Beta Studio", password: TEST_OWNER.password },
      { Authorization: `Bearer ${pat}`, Cookie: "", ...ip() },
    );
    expect(patArchive.status).toBe(403);

    // Enable 2FA on owner: missing or wrong 2FA code -> 403 twoFactorRequired; valid code succeeds.
    const enabled = await acme.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      ip(),
    );
    expect(enabled.status).toBe(200);
    const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
    expect(
      (await acme.request("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) }, ip()))
        .status,
    ).toBe(200);

    const noCode = await acme.request(
      "POST",
      `/api/businesses/${betaId}/archive`,
      { confirmName: "Beta Studio", password: TEST_OWNER.password },
      ip(),
    );
    expect(noCode.status).toBe(403);
    expect(noCode.json.twoFactorRequired).toBe(true);

    const withCode = await acme.request(
      "POST",
      `/api/businesses/${betaId}/archive`,
      { confirmName: "Beta Studio", password: TEST_OWNER.password, code: totp(secret) },
      ip(),
    );
    expect(withCode.status, JSON.stringify(withCode.json)).toBe(200);
    expect(withCode.json.status).toBe("archived");
  });

  it("hides an archived business from active switcher, blocks its API, and allows owner restore", async () => {
    const { acme, acmeId, betaId, betaBackend } = await setupTwoBusinessesOwnedBySameOwner();

    // Create a client in Beta before archiving.
    const createdClient = await acme.request(
      "POST",
      "/api/resources/clients",
      { organization: "Beta Client Co" },
      { "x-freshbos-business": betaId },
    );
    expect(createdClient.status).toBe(201);

    // Archive Beta.
    const archived = await acme.request(
      "POST",
      `/api/businesses/${betaId}/archive`,
      { confirmName: "Beta Studio", password: TEST_OWNER.password },
      ip(),
    );
    expect(archived.status, JSON.stringify(archived.json)).toBe(200);
    expect(archived.json).toMatchObject({
      ok: true,
      businessId: betaId,
      status: "archived",
      nextBusinessId: acmeId,
    });
    expect(betaBackend.alarmsCancelled).toBe(1);

    // Hidden from active list, shown in `archived` for owner.
    const list = (await acme.request("GET", "/api/businesses")).json;
    expect(list.data.map((b: { businessId: string }) => b.businessId)).toEqual([acmeId]);
    expect(list.archived).toHaveLength(1);
    expect(list.archived[0]).toMatchObject({
      businessId: betaId,
      name: "Beta Studio",
      businessStatus: "archived",
    });

    // API calls targeting the archived business are rejected; Acme keeps working.
    const blocked = await acme.request("GET", "/api/resources/clients", undefined, {
      "x-freshbos-business": betaId,
    });
    expect([403, 404]).toContain(blocked.status);
    expect((await acme.request("GET", "/api/resources/clients")).status).toBe(200);

    // Non-owner in Acme cannot restore Beta.
    const contractor = await inviteMember(acme, acmeId, {
      email: "contractor-acme@example.com",
      role: "contractor",
    });
    const deniedRestore = await acme.request(
      "POST",
      `/api/businesses/${betaId}/restore`,
      {},
      { Cookie: contractor.cookie, ...ip() },
    );
    expect(deniedRestore.status).toBe(403);

    // Owner restores Beta -> back in active list, alarms resumed, data intact.
    const restored = await acme.request("POST", `/api/businesses/${betaId}/restore`, {}, ip());
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(restored.json).toMatchObject({
      ok: true,
      businessId: betaId,
      status: "active",
      previousStatus: "archived",
    });
    expect(betaBackend.alarmsResumed).toBe(1);

    const afterList = (await acme.request("GET", "/api/businesses")).json;
    expect(afterList.data.map((b: { businessId: string }) => b.businessId)).toContain(betaId);
    expect(afterList.archived).toEqual([]);

    const betaClients = await acme.request("GET", "/api/resources/clients", undefined, {
      "x-freshbos-business": betaId,
    });
    expect(betaClients.status).toBe(200);
    expect(JSON.stringify(betaClients.json)).toContain("Beta Client Co");
  });
});

describe(
  "business 30-day soft-delete, restore, and hard purge (#290 stage 5)",
  { timeout: 30_000 },
  () => {
    it("revokes tokens/MCP/single-business sessions on soft-delete, allows restore within 30d, and purges after 30d", async () => {
      const { acme, acmeId, betaId, betaBackend } = await setupTwoBusinessesOwnedBySameOwner();

      // Create PATs in both Acme and Beta.
      const acmePat = (await acme.request("POST", "/api/auth/tokens", { name: "Acme script" })).json
        .token as string;
      const betaPat = (
        await acme.request(
          "POST",
          "/api/auth/tokens",
          { name: "Beta script" },
          { "x-freshbos-business": betaId },
        )
      ).json.token as string;

      // Seed an MCP grant in both businesses for the owner.
      const ownerUserId = (
        acme.directory.sqlite
          .prepare("SELECT id FROM auth_user WHERE email = ?")
          .get(TEST_OWNER.email) as { id: string }
      ).id;
      const now = Date.now();
      acme.directory.sqlite
        .prepare(
          "INSERT INTO oauth_client (id, client_id, user_id, created_at, redirect_uris) VALUES ('oc1', 'assistant', ?, ?, '[]')",
        )
        .run(ownerUserId, now);
      acme.directory.sqlite
        .prepare(
          "INSERT INTO oauth_consent (id, client_id, user_id, scopes, created_at) VALUES ('con1', 'assistant', ?, 'openid', ?)",
        )
        .run(ownerUserId, now);
      for (const biz of [acmeId, betaId]) {
        acme.directory.sqlite
          .prepare(
            "INSERT INTO mcp_grants (user_id, client_id, business_id, created_at) VALUES (?, 'assistant', ?, ?)",
          )
          .run(ownerUserId, biz, new Date().toISOString());
      }

      // Invite a contractor who belongs ONLY to Beta.
      const betaOnly = await inviteMember(acme, betaId, {
        email: "only-beta@example.com",
        role: "contractor",
      });
      expect(
        (
          await acme.request("GET", "/api/auth/session", undefined, {
            Cookie: betaOnly.cookie,
            "x-freshbos-business": betaId,
          })
        ).json.authenticated,
      ).toBe(true);

      // Soft-delete Beta.
      const deleted = await acme.request(
        "POST",
        `/api/businesses/${betaId}/delete`,
        { confirmName: "Beta Studio", password: TEST_OWNER.password },
        ip(),
      );
      expect(deleted.status, JSON.stringify(deleted.json)).toBe(200);
      expect(deleted.json).toMatchObject({ ok: true, businessId: betaId, status: "deleted" });
      expect(Date.parse(deleted.json.purgeAfter) - Date.parse(deleted.json.deletedAt)).toBe(
        BUSINESS_SOFT_DELETE_MS,
      );
      expect(betaBackend.alarmsCancelled).toBe(1);

      // Beta PAT is revoked; Acme PAT still works.
      expect(
        (
          await acme.request("GET", "/api/resources/clients", undefined, {
            Authorization: `Bearer ${acmePat}`,
            Cookie: "",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await acme.request("GET", "/api/resources/clients", undefined, {
            Authorization: `Bearer ${betaPat}`,
            Cookie: "",
            "x-freshbos-business": betaId,
          })
        ).status,
      ).toBe(404);
      const revokedRow = acme.directory.sqlite
        .prepare("SELECT revoked_at FROM auth_api_tokens WHERE business_id = ?")
        .get(betaId) as { revoked_at: string | null };
      expect(revokedRow.revoked_at).toBeTruthy();

      // Beta MCP grant is removed; Acme MCP grant stays intact!
      const grants = acme.directory.sqlite
        .prepare("SELECT business_id FROM mcp_grants WHERE user_id = ?")
        .all(ownerUserId) as Array<{ business_id: string }>;
      expect(grants.map((g) => g.business_id)).toEqual([acmeId]);

      // Beta-only contractor's session was revoked; owner's session in Acme still works.
      expect(
        (await acme.request("GET", "/api/auth/session", undefined, { Cookie: betaOnly.cookie }))
          .json.authenticated,
      ).toBe(false);
      expect((await acme.request("GET", "/api/auth/session")).json.authenticated).toBe(true);

      // Appears in `deleted` for owner and can be restored within 30 days.
      const list = (await acme.request("GET", "/api/businesses")).json;
      expect(list.deleted).toHaveLength(1);
      expect(list.deleted[0].businessId).toBe(betaId);

      const restored = await acme.request("POST", `/api/businesses/${betaId}/restore`, {}, ip());
      expect(restored.status).toBe(200);
      expect(restored.json.previousStatus).toBe("deleted");
      expect((await acme.request("GET", "/api/businesses")).json.deleted).toEqual([]);

      // Soft-delete Beta again and simulate 30 days passing.
      const deletedAgain = await acme.request(
        "POST",
        `/api/businesses/${betaId}/delete`,
        { confirmName: "Beta Studio", password: TEST_OWNER.password },
        ip(),
      );
      expect(deletedAgain.status).toBe(200);

      // Before 30 days: not due for purge.
      expect(acme.directory.service.listBusinessesDueForPurge()).toEqual([]);

      // Fast-forward purge_after into the past -> restore is refused with 410.
      const past = new Date(Date.now() - 60_000).toISOString();
      acme.directory.sqlite
        .prepare("UPDATE businesses SET purge_after = ? WHERE id = ?")
        .run(past, betaId);
      const expiredRestore = await acme.request(
        "POST",
        `/api/businesses/${betaId}/restore`,
        {},
        ip(),
      );
      expect(expiredRestore.status).toBe(410);

      // Shared R2 bucket holds objects for Acme (top-level), Beta (b/<betaId>/), and Gamma (b/<gammaId>/).
      const gammaId = "biz_1234567890";
      const bucket = fakeR2Bucket([
        "uploads/acme-receipt.pdf",
        "logos/acme-logo.png",
        MIGRATION_HOLD_KEY,
        `b/${betaId}/uploads/beta-receipt.pdf`,
        `b/${betaId}/logos/beta-logo.png`,
        `b/${betaId}/${MIGRATION_HOLD_KEY}`,
        `b/${gammaId}/uploads/gamma-receipt.pdf`,
      ]);

      const purgedDos: string[] = [];
      const sweep = await purgeExpiredBusinesses({
        listDue: () => acme.directory.service.listBusinessesDueForPurge(),
        purgeDatabase: async (biz) => {
          await purgeBusinessR2Objects(bucket, {
            businessId: biz.businessId,
            isPrimary: biz.doName === "primary",
          });
          purgedDos.push(biz.doName);
        },
        completePurge: (id) => acme.directory.service.completeBusinessPurge(id),
      });

      expect(sweep.purged).toEqual([betaId]);
      expect(sweep.failed).toEqual([]);
      expect(purgedDos).toEqual([`business:${betaId}`]);

      // ONLY Beta's R2 keys were deleted; Acme's and Gamma's remain untouched!
      expect([...bucket.keys].sort()).toEqual([
        MIGRATION_HOLD_KEY,
        `b/${gammaId}/uploads/gamma-receipt.pdf`,
        "logos/acme-logo.png",
        "uploads/acme-receipt.pdf",
      ]);

      // Beta is gone from directory; Beta-only user was cleaned up; shared owner still exists in Acme!
      expect(
        acme.directory.sqlite.prepare("SELECT 1 FROM businesses WHERE id = ?").get(betaId),
      ).toBeUndefined();
      expect(
        acme.directory.sqlite
          .prepare("SELECT 1 FROM auth_user WHERE email = 'only-beta@example.com'")
          .get(),
      ).toBeUndefined();
      expect((await acme.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
    });

    it("purging business #1 (primary) deletes only business #1's own R2 keys and never b/ prefixes", async () => {
      const { acme, acmeId, betaId } = await setupTwoBusinessesOwnedBySameOwner();

      // Record files and a logo in business #1's database.
      acme.db
        .insert(files)
        .values([
          {
            sourceId: "f1",
            originalFilename: "receipt.pdf",
            localPath: "uploads/primary-receipt.pdf",
            mediaType: "application/pdf",
            storageStatus: "stored",
            rawJson: {},
          },
          {
            sourceId: "f2",
            originalFilename: "logo.png",
            localPath: "logos/primary-logo.png",
            mediaType: "image/png",
            storageStatus: "stored",
            rawJson: {},
          },
        ])
        .run();
      const downscaledLogoKey = await documentLogoKey("logos/primary-logo.png");

      const bucket = fakeR2Bucket([
        "uploads/primary-receipt.pdf",
        "logos/primary-logo.png",
        downscaledLogoKey,
        MIGRATION_HOLD_KEY,
        `b/${betaId}/uploads/beta-receipt.pdf`,
        `b/${betaId}/logos/beta-logo.png`,
        `b/${betaId}/${MIGRATION_HOLD_KEY}`,
      ]);

      // Soft-delete business #1 (primary) while Beta is active.
      const delPrimary = await acme.request(
        "POST",
        `/api/businesses/${acmeId}/delete`,
        { confirmName: TEST_BUSINESS.name, password: TEST_OWNER.password },
        ip(),
      );
      expect(delPrimary.status, JSON.stringify(delPrimary.json)).toBe(200);

      // Expire the 30-day window and purge business #1.
      acme.directory.sqlite
        .prepare("UPDATE businesses SET purge_after = ? WHERE id = ?")
        .run(new Date(Date.now() - 60_000).toISOString(), acmeId);

      const sweep = await purgeExpiredBusinesses({
        listDue: () => acme.directory.service.listBusinessesDueForPurge(),
        purgeDatabase: async (biz) => {
          await purgeBusinessR2Objects(bucket, {
            businessId: biz.businessId,
            isPrimary: biz.doName === "primary",
            sqlite: acme.sqlite,
          });
        },
        completePurge: (id) => acme.directory.service.completeBusinessPurge(id),
      });
      expect(sweep.purged).toEqual([acmeId]);

      // Business #1's keys are gone; EVERY b/<betaId>/ key is untouched!
      expect([...bucket.keys].sort()).toEqual([
        `b/${betaId}/${MIGRATION_HOLD_KEY}`,
        `b/${betaId}/logos/beta-logo.png`,
        `b/${betaId}/uploads/beta-receipt.pdf`,
      ]);

      // Bare requests (no header, no cookie) fall back to Beta and never re-enter first-run setup!
      const setupStatus = await acme.request("GET", "/api/setup/status", undefined, { Cookie: "" });
      expect(setupStatus.status).toBe(200);
      expect(setupStatus.json.needsSetup).toBe(false);

      const session = await acme.request("GET", "/api/auth/session");
      expect(session.status).toBe(200);
      expect(session.json.authenticated).toBe(true);
      expect(session.json.businessId).toBe(betaId);
    });
  },
);

describe("per-business /recovery (#290 stage 5)", { timeout: 30_000 }, () => {
  function holdStore(): HoldStore & { value: MigrationHold | null } {
    const store = {
      value: null as MigrationHold | null,
      get: async () => store.value,
      put: async (h: MigrationHold) => {
        store.value = h;
      },
      delete: async () => {
        store.value = null;
      },
    };
    return store;
  }

  it("inspects and recovers one business without affecting another", async () => {
    const setupToken = "setup-token-multi-biz-test";
    const acme = createTestApp({ setupToken });
    apps.push(acme);
    await acme.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }, ip());
    const globex = createSecondBusiness(acme, "Globex Ltd.", { setupToken });
    apps.push(globex);
    await globex.request(
      "POST",
      "/api/setup",
      {
        business: { ...TEST_BUSINESS, name: "Globex Ltd." },
        owner: { ...TEST_OWNER, email: "owner@globex.example.com" },
      },
      ip(),
    );
    const globexId = globex.businessId!;

    // Put ONLY Globex in recovery mode with a pending migration and restore point.
    const pitr = {
      getCurrentBookmark: vi.fn(async () => "globex-current"),
      onNextSessionRestoreBookmark: vi.fn(async () => "globex-undo"),
    };
    configurePitr(globex.sqlite, pitr);
    const { latest } = schemaStatus(globex.sqlite);
    globex.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(latest);
    recordRestorePoint(globex.sqlite, {
      bookmark: "globex-before-update",
      kind: "update",
      schemaFrom: latest - 1,
      schemaTo: latest,
      appVersion: "1.0.0",
      note: null,
      createdAt: new Date().toISOString(),
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    globex.backend.recovery = enterRecovery(globex.sqlite, new Error("globex migration failed"), {
      appVersion: "1.0.0",
      setupToken,
    });
    errSpy.mockRestore();
    warnSpy.mockRestore();
    const globexHold = holdStore();
    globex.backend.hold = globexHold;

    // Primary (Acme) is healthy; reports multiBusiness: true without leaking Globex's name/error.
    const primaryStatus = await acme.request("GET", "/api/recovery", undefined, { Cookie: "" });
    expect(primaryStatus.status).toBe(200);
    expect(primaryStatus.json).toMatchObject({ recovery: false, multiBusiness: true });
    expect(JSON.stringify(primaryStatus.json)).not.toContain("Globex");

    // Targeting Globex via ?business=<id> shows it's in recovery.
    const globexStatus = await acme.request(
      "GET",
      `/api/recovery?business=${globexId}`,
      undefined,
      { Cookie: "" },
    );
    expect(globexStatus.status).toBe(200);
    expect(globexStatus.json).toMatchObject({ recovery: true, businessId: globexId });

    // Listing businesses requires SETUP_TOKEN.
    const badList = await acme.request(
      "POST",
      "/api/recovery",
      { action: "list", code: "wrong" },
      { Cookie: "", ...ip() },
    );
    expect(badList.status).toBe(403);

    const listed = await acme.request(
      "POST",
      "/api/recovery",
      { action: "list", code: setupToken },
      { Cookie: "", ...ip() },
    );
    expect(listed.status).toBe(200);
    expect(listed.json.businesses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: TEST_BUSINESS.name, primary: true, recovery: false }),
        expect.objectContaining({ businessId: globexId, name: "Globex Ltd.", recovery: true }),
      ]),
    );

    // Restoring Globex restores ONLY Globex and leaves Acme running untouched.
    const restored = await acme.request(
      "POST",
      `/api/recovery?business=${globexId}`,
      { action: "restore", code: setupToken },
      { Cookie: "", ...ip() },
    );
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(restored.json.businessName).toBe("Globex Ltd.");
    expect(pitr.onNextSessionRestoreBookmark).toHaveBeenCalledWith("globex-before-update");
    expect(globexHold.value).not.toBeNull();
    expect(globex.backend.restarts).toBe(1);
    expect(acme.backend.restarts ?? 0).toBe(0);

    // Acme continues serving requests normally the whole time.
    expect((await acme.request("GET", "/api/resources/clients")).status).toBe(200);
  });
});
