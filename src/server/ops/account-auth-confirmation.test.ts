// Confirmation and session checks across owner role changes, email transport updates,
// password changes, pending token cleanup, and two-factor setting changes. Fictional data only.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createUserToken } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import { readSettings } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];

type SentMail = {
  key: string;
  to: string[];
  subject: string;
  text: string;
};
let sent: SentMail[] = [];

afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
  vi.unstubAllGlobals();
  sent = [];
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

function fakeResend(opts: { failKeys?: string[] } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "https://api.resend.com/emails") {
        throw new Error(`Unexpected fetch URL: ${String(url)}`);
      }
      const key = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      if (opts.failKeys?.includes(key)) {
        return new Response(JSON.stringify({ message: "provider unavailable" }), { status: 500 });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      sent.push({
        key,
        to: body.to,
        subject: body.subject,
        text: body.text,
      });
      return new Response(JSON.stringify({ id: `m${sent.length}` }), { status: 200 });
    }),
  );
}

async function flushBackground() {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function setUp(
  envOverrides: Parameters<typeof createTestApp>[0] = {},
  options: Parameters<typeof createTestApp>[1] = {},
): Promise<TestApp> {
  const t = createTestApp(envOverrides, options);
  apps.push(t);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return t;
}

async function createPat(t: TestApp): Promise<Record<string, string>> {
  const res = await t.request("POST", "/api/auth/tokens", { name: "Automation" });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return { Authorization: `Bearer ${res.json.token as string}`, Cookie: "" };
}

async function enableTwoFactor(t: TestApp) {
  const enabled = await t.request(
    "POST",
    "/api/auth/two-factor/enable",
    { password: TEST_OWNER.password },
    ip(),
  );
  expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
  const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
  const verified = await t.request(
    "POST",
    "/api/auth/two-factor/verify-totp",
    { code: totp(secret) },
    ip(),
  );
  expect(verified.status, JSON.stringify(verified.json)).toBe(200);
  return { secret, backupCodes: enabled.json.backupCodes as string[] };
}

function ownerUserId(t: TestApp): string {
  const row = t.directory.sqlite
    .prepare("SELECT id FROM auth_user WHERE email = ?")
    .get(TEST_OWNER.email) as { id: string };
  return row.id;
}

describe("Owner role invites, promotions, and invite resends", () => {
  it("requires browser confirmation for inviting, promoting, or resending to an owner", async () => {
    const t = await setUp();
    const bearer = await createPat(t);

    // Inviting a non-owner does not need password confirmation.
    const adminInvite = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Admin",
      email: "casey@example.com",
      role: "admin",
    });
    expect(adminInvite.status, JSON.stringify(adminInvite.json)).toBe(201);
    const adminSourceId = adminInvite.json.data.sourceId as string;

    // Inviting an owner: refused via API token (even with password), refused without password,
    // refused with wrong password, accepted with browser session + password.
    const tokenOwnerInvite = await t.request(
      "POST",
      "/api/team-members",
      {
        firstName: "Jordan",
        lastName: "Owner",
        email: "jordan@example.com",
        role: "owner",
        password: TEST_OWNER.password,
      },
      bearer,
    );
    expect(tokenOwnerInvite.status).toBe(403);
    expect(tokenOwnerInvite.json.error).toMatch(/browser/i);

    const noPassInvite = await t.request("POST", "/api/team-members", {
      firstName: "Jordan",
      lastName: "Owner",
      email: "jordan@example.com",
      role: "owner",
    });
    expect(noPassInvite.status).toBe(403);
    expect(noPassInvite.json.reauth).toBe("password");

    const wrongPassInvite = await t.request("POST", "/api/team-members", {
      firstName: "Jordan",
      lastName: "Owner",
      email: "jordan@example.com",
      role: "owner",
      password: "wrong-password-1",
    });
    expect(wrongPassInvite.status).toBe(403);

    const okInvite = await t.request("POST", "/api/team-members", {
      firstName: "Jordan",
      lastName: "Owner",
      email: "jordan@example.com",
      role: "owner",
      password: TEST_OWNER.password,
    });
    expect(okInvite.status, JSON.stringify(okInvite.json)).toBe(201);
    expect(okInvite.json.data).not.toHaveProperty("password");
    const pendingOwnerSourceId = okInvite.json.data.sourceId as string;

    // Resending invite to a pending owner requires fresh owner confirmation.
    const tokenResend = await t.request(
      "POST",
      `/api/team-members/${pendingOwnerSourceId}/invite`,
      { password: TEST_OWNER.password },
      bearer,
    );
    expect(tokenResend.status).toBe(403);

    const bareResend = await t.request(
      "POST",
      `/api/team-members/${pendingOwnerSourceId}/invite`,
      {},
    );
    expect(bareResend.status).toBe(403);
    expect(bareResend.json.reauth).toBe("password");

    const okResend = await t.request("POST", `/api/team-members/${pendingOwnerSourceId}/invite`, {
      password: TEST_OWNER.password,
    });
    expect(okResend.status, JSON.stringify(okResend.json)).toBe(200);

    // Promoting an existing admin via PUT /api/team-members/:id requires confirmation.
    const tokenPromote = await t.request(
      "PUT",
      `/api/team-members/${adminSourceId}`,
      { role: "owner", password: TEST_OWNER.password },
      bearer,
    );
    expect(tokenPromote.status).toBe(403);

    const barePromote = await t.request("PUT", `/api/team-members/${adminSourceId}`, {
      role: "owner",
    });
    expect(barePromote.status).toBe(403);
    expect(barePromote.json.reauth).toBe("password");

    // Promoting via PUT /api/team-members/:id/permissions also requires confirmation.
    const barePermPromote = await t.request(
      "PUT",
      `/api/team-members/${adminSourceId}/permissions`,
      { role: "owner" },
    );
    expect(barePermPromote.status).toBe(403);
    expect(barePermPromote.json.reauth).toBe("password");

    const okPermPromote = await t.request("PUT", `/api/team-members/${adminSourceId}/permissions`, {
      role: "owner",
      password: TEST_OWNER.password,
    });
    expect(okPermPromote.status, JSON.stringify(okPermPromote.json)).toBe(200);
    expect(okPermPromote.json.data.role).toBe("owner");
    expect(okPermPromote.json.data).not.toHaveProperty("password");
  });

  it("also requires a two-factor code when 2FA is enabled", async () => {
    const t = await setUp();
    const { secret, backupCodes } = await enableTwoFactor(t);

    const noCode = await t.request(
      "POST",
      "/api/team-members",
      {
        firstName: "Morgan",
        lastName: "Owner",
        email: "morgan@example.com",
        role: "owner",
        password: TEST_OWNER.password,
      },
      ip(),
    );
    expect(noCode.status).toBe(403);
    expect(noCode.json.reauth).toBe("twoFactor");
    expect(noCode.json.twoFactorRequired).toBe(true);

    const wrongCode = await t.request(
      "POST",
      "/api/team-members",
      {
        firstName: "Morgan",
        lastName: "Owner",
        email: "morgan@example.com",
        role: "owner",
        password: TEST_OWNER.password,
        code: "000000",
      },
      ip(),
    );
    expect(wrongCode.status).toBe(403);

    const withTotp = await t.request(
      "POST",
      "/api/team-members",
      {
        firstName: "Morgan",
        lastName: "Owner",
        email: "morgan@example.com",
        role: "owner",
        password: TEST_OWNER.password,
        code: totp(secret),
      },
      ip(),
    );
    expect(withTotp.status, JSON.stringify(withTotp.json)).toBe(201);
    const morganId = withTotp.json.data.sourceId as string;

    const withBackup = await t.request(
      "POST",
      `/api/team-members/${morganId}/invite`,
      { password: TEST_OWNER.password, code: backupCodes[0] },
      ip(),
    );
    expect(withBackup.status, JSON.stringify(withBackup.json)).toBe(200);
  });
});

describe("Email transport settings confirmation and previous-transport notice", () => {
  it("requires fresh owner auth, refuses API tokens, and notifies owners via the previous transport", async () => {
    fakeResend();
    const t = await setUp();
    const bearer = await createPat(t);

    // Non-transport fields save without password.
    const sigOnly = await t.request("PUT", "/api/settings/emails", {
      emailSignature: "Thanks,\nAcme Studio",
      replyToEmail: "hello@example.com",
    });
    expect(sigOnly.status, JSON.stringify(sigOnly.json)).toBe(200);

    // Transport change refused via API token, refused without password, refused with wrong password.
    const viaToken = await t.request(
      "PUT",
      "/api/settings/emails",
      {
        provider: "resend",
        apiKey: "re_initial_key",
        smtpFrom: "billing@example.com",
        password: TEST_OWNER.password,
      },
      bearer,
    );
    expect(viaToken.status).toBe(403);

    const noPass = await t.request("PUT", "/api/settings/emails", {
      provider: "resend",
      apiKey: "re_initial_key",
      smtpFrom: "billing@example.com",
    });
    expect(noPass.status).toBe(403);
    expect(noPass.json.reauth).toBe("password");

    const wrongPass = await t.request("PUT", "/api/settings/emails", {
      provider: "resend",
      apiKey: "re_initial_key",
      smtpFrom: "billing@example.com",
      password: "not-the-password",
    });
    expect(wrongPass.status).toBe(403);

    // First transport save succeeds with owner password and does not persist password/code.
    const firstSave = await t.request("PUT", "/api/settings/emails", {
      provider: "resend",
      apiKey: "re_old_key",
      smtpFrom: "old@example.com",
      password: TEST_OWNER.password,
    });
    expect(firstSave.status, JSON.stringify(firstSave.json)).toBe(200);
    const saved = readSettings(t.db).emails as Record<string, unknown>;
    expect(saved.apiKey).toBe("re_old_key");
    expect(saved).not.toHaveProperty("password");
    expect(saved).not.toHaveProperty("code");

    // Non-transport save with blank masked secret fields still needs no password.
    const formResave = await t.request("PUT", "/api/settings/emails", {
      provider: "resend",
      apiKey: "",
      smtpPass: "",
      smtpFrom: "old@example.com",
      emailSignature: "Best regards",
    });
    expect(formResave.status, JSON.stringify(formResave.json)).toBe(200);
    await flushBackground();
    expect(sent).toHaveLength(0);

    // Switching to a new API key sends a notice to the owner using the PREVIOUS key.
    const rotated = await t.request("PUT", "/api/settings/emails", {
      provider: "resend",
      apiKey: "re_new_key",
      smtpFrom: "new@example.com",
      password: TEST_OWNER.password,
    });
    expect(rotated.status, JSON.stringify(rotated.json)).toBe(200);
    await flushBackground();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      key: "re_old_key",
      to: [TEST_OWNER.email],
    });
    expect(sent[0]!.subject).toMatch(/email settings/i);
    expect(sent[0]!.text).toMatch(/email settings/i);
  });

  it("still saves when the previous email transport fails to deliver the notice", async () => {
    fakeResend({ failKeys: ["re_broken_old"] });
    const t = await setUp();
    const { secret } = await enableTwoFactor(t);

    const first = await t.request(
      "PUT",
      "/api/settings/emails",
      {
        provider: "resend",
        apiKey: "re_broken_old",
        smtpFrom: "old@example.com",
        password: TEST_OWNER.password,
        code: totp(secret),
      },
      ip(),
    );
    expect(first.status, JSON.stringify(first.json)).toBe(200);

    // Missing 2FA code is refused.
    const missingCode = await t.request(
      "PUT",
      "/api/settings/emails",
      {
        provider: "resend",
        apiKey: "re_working_new",
        smtpFrom: "new@example.com",
        password: TEST_OWNER.password,
      },
      ip(),
    );
    expect(missingCode.status).toBe(403);
    expect(missingCode.json.reauth).toBe("twoFactor");

    // With 2FA code, saving succeeds even though the old key returns 500.
    const updated = await t.request(
      "PUT",
      "/api/settings/emails",
      {
        provider: "resend",
        apiKey: "re_working_new",
        smtpFrom: "new@example.com",
        password: TEST_OWNER.password,
        code: totp(secret),
      },
      ip(),
    );
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);
    await flushBackground();
    expect((readSettings(t.db).emails as Record<string, unknown>).apiKey).toBe("re_working_new");
  });
});

describe("change-password session and passwordless account checks", () => {
  it("refuses API tokens on change-password and profile email/password updates", async () => {
    const t = await setUp();
    const bearer = await createPat(t);

    const cp = await t.request(
      "POST",
      "/api/auth/change-password",
      { currentPassword: TEST_OWNER.password, newPassword: "new-password-456" },
      bearer,
    );
    expect(cp.status).toBe(403);
    expect(cp.json.error).toMatch(/browser/i);

    const profileEmail = await t.request(
      "PUT",
      "/api/auth/profile",
      { email: "changed@example.com", currentPassword: TEST_OWNER.password },
      bearer,
    );
    expect(profileEmail.status).toBe(403);

    const profilePass = await t.request(
      "PUT",
      "/api/auth/profile",
      { currentPassword: TEST_OWNER.password, newPassword: "new-password-456" },
      bearer,
    );
    expect(profilePass.status).toBe(403);
  });

  it("refuses connected OAuth app tokens on change-password", async () => {
    const t = await setUp();
    // Register a public OAuth client and exchange an authorization code for a Bearer token.
    const reg = await t.request("POST", "/api/auth/oauth2/register", {
      client_name: "Test Client",
      redirect_uris: ["https://client.example.com/cb"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "mcp:read mcp:write",
    });
    expect(reg.status, JSON.stringify(reg.json)).toBe(201);
    const clientId = reg.json.client_id as string;

    const verifier = "v".repeat(48);
    const challenge = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const azUrl = new URL("https://books.example.com/api/auth/oauth2/authorize");
    azUrl.searchParams.set("response_type", "code");
    azUrl.searchParams.set("client_id", clientId);
    azUrl.searchParams.set("redirect_uri", "https://client.example.com/cb");
    azUrl.searchParams.set("scope", "mcp:read mcp:write");
    azUrl.searchParams.set("code_challenge", challenge);
    azUrl.searchParams.set("code_challenge_method", "S256");
    azUrl.searchParams.set("state", "s1");
    azUrl.searchParams.set("resource", "https://books.example.com/api/mcp");

    const az = await t.app.request(azUrl.toString(), {
      headers: { Cookie: t.getCookie(), ...ip() },
    });
    expect(az.status).toBe(302);
    const consentQuery = new URL(
      az.headers.get("location")!,
      "https://books.example.com",
    ).search.slice(1);
    const consent = await t.request(
      "POST",
      "/api/auth/oauth2/consent",
      { accept: true, scope: "mcp:read mcp:write", oauth_query: consentQuery },
      ip(),
    );
    expect(consent.status, JSON.stringify(consent.json)).toBe(200);
    const code = new URL(consent.json.url as string).searchParams.get("code")!;

    const tokRes = await t.app.request("https://books.example.com/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...ip() },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://client.example.com/cb",
        code_verifier: verifier,
        client_id: clientId,
        resource: "https://books.example.com/api/mcp",
      }),
    });
    expect(tokRes.status).toBe(200);
    const accessToken = ((await tokRes.json()) as { access_token: string }).access_token;

    const cp = await t.request(
      "POST",
      "/api/auth/change-password",
      { currentPassword: TEST_OWNER.password, newPassword: "new-password-456" },
      { Authorization: `Bearer ${accessToken}`, Cookie: "" },
    );
    expect([401, 403]).toContain(cp.status);
    // Original password still works.
    const stillOld = await t.request(
      "POST",
      "/api/auth/login",
      { email: TEST_OWNER.email, password: TEST_OWNER.password },
      ip(),
    );
    expect(stillOld.status).toBe(200);
  });

  it("requires a recent sign-in for setting a first password on a passwordless login", async () => {
    const t = await setUp();
    const uid = ownerUserId(t);
    // Simulate a passwordless account (e.g. SSO-provisioned) by removing its credential row.
    t.directory.sqlite
      .prepare("DELETE FROM auth_account WHERE user_id = ? AND provider_id = 'credential'")
      .run(uid);

    // Backdate the session to 15 minutes ago: setting a first password without current password is refused.
    t.directory.sqlite
      .prepare("UPDATE auth_session SET created_at = ? WHERE user_id = ?")
      .run(Date.now() - 15 * 60 * 1000, uid);

    const stale = await t.request(
      "POST",
      "/api/auth/change-password",
      { newPassword: "first-password-789" },
      ip(),
    );
    expect(stale.status).toBe(403);
    expect(stale.json.reauth).toBe("recentSignIn");

    // A fresh sign-in (within 10 minutes) is allowed to set the first password.
    t.directory.sqlite
      .prepare("UPDATE auth_session SET created_at = ? WHERE user_id = ?")
      .run(Date.now() - 60 * 1000, uid);

    const recent = await t.request(
      "POST",
      "/api/auth/change-password",
      { newPassword: "first-password-789" },
      ip(),
    );
    expect(recent.status, JSON.stringify(recent.json)).toBe(200);
  });
});

describe("Password updates cancel pending email-change and reset tokens", () => {
  async function startEmailChange(t: TestApp, nextEmail: string): Promise<string> {
    sent = [];
    const res = await t.request("PUT", "/api/auth/profile", {
      email: nextEmail,
      currentPassword: TEST_OWNER.password,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.pendingEmail).toBe(nextEmail);
    const row = t.directory.sqlite
      .prepare("SELECT token_hash FROM email_change_tokens WHERE user_id = ?")
      .get(ownerUserId(t)) as { token_hash: string } | undefined;
    expect(row).toBeDefined();
    const mail = sent.find((m) => m.to.includes(nextEmail));
    expect(mail).toBeDefined();
    const match = mail!.text.match(/verify=([A-Za-z0-9_-]+)/);
    expect(match).toBeTruthy();
    return match![1]!;
  }

  it("cancels pending email-change and unused reset tokens when changing password", async () => {
    fakeResend();
    const t = await setUp({
      vars: {
        EMAIL_PROVIDER: "resend",
        EMAIL_API_KEY: "re_install",
        EMAIL_FROM: "books@example.com",
      },
    });
    const emailToken = await startEmailChange(t, "new-owner@example.com");
    const resetIssued = createUserToken(t.directory.sqlite, ownerUserId(t), "reset");

    const changed = await t.request(
      "POST",
      "/api/auth/change-password",
      { currentPassword: TEST_OWNER.password, newPassword: "updated-password-1" },
      ip(),
    );
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);

    // Earlier email-change token is now rejected and leaves sign-in email untouched.
    const verifyRes = await t.request("POST", "/api/auth/verify-email", { token: emailToken });
    expect(verifyRes.status).toBe(400);
    const sess = await t.request("GET", "/api/auth/session");
    expect(sess.json.user.email).toBe(TEST_OWNER.email);

    // Earlier reset token is also rejected.
    t.setCookie("");
    const resetRes = await t.request("POST", "/api/auth/reset-password", {
      token: resetIssued.token,
      password: "another-password-2",
    });
    expect(resetRes.status).toBe(400);
  });

  it("cancels pending email-change tokens on password reset and admin set-password", async () => {
    fakeResend();
    const ADMIN_TOKEN = "test-admin-secret-token-value";
    const t = await setUp(
      {
        vars: {
          EMAIL_PROVIDER: "resend",
          EMAIL_API_KEY: "re_install",
          EMAIL_FROM: "books@example.com",
        },
      },
      { adminToken: ADMIN_TOKEN },
    );

    // 1. Password reset cancels earlier email-change link.
    const emailToken1 = await startEmailChange(t, "pending-1@example.com");
    const reset1 = createUserToken(t.directory.sqlite, ownerUserId(t), "reset");
    const ownerCookie = t.getCookie();
    t.setCookie("");
    const didReset = await t.request("POST", "/api/auth/reset-password", {
      token: reset1.token,
      password: TEST_OWNER.password,
    });
    expect(didReset.status, JSON.stringify(didReset.json)).toBe(200);

    const verify1 = await t.request("POST", "/api/auth/verify-email", { token: emailToken1 });
    expect(verify1.status).toBe(400);
    expect(
      (
        t.directory.sqlite
          .prepare("SELECT email FROM auth_user WHERE id = ?")
          .get(ownerUserId(t)) as { email: string }
      ).email,
    ).toBe(TEST_OWNER.email);

    // 2. Admin set-password cancels earlier email-change link.
    t.setCookie(ownerCookie);
    const loginRes = await t.request(
      "POST",
      "/api/auth/login",
      { email: TEST_OWNER.email, password: TEST_OWNER.password },
      ip(),
    );
    expect(loginRes.status).toBe(200);
    const emailToken2 = await startEmailChange(t, "pending-2@example.com");
    const adminSet = await t.request(
      "POST",
      "/api/admin/set-password",
      { identifier: TEST_OWNER.email, password: "admin-reset-password-3" },
      { Authorization: `Bearer ${ADMIN_TOKEN}`, Cookie: "" },
    );
    expect(adminSet.status, JSON.stringify(adminSet.json)).toBe(200);

    const verify2 = await t.request("POST", "/api/auth/verify-email", { token: emailToken2 });
    expect(verify2.status).toBe(400);
    expect(
      (
        t.directory.sqlite
          .prepare("SELECT email FROM auth_user WHERE id = ?")
          .get(ownerUserId(t)) as { email: string }
      ).email,
    ).toBe(TEST_OWNER.email);
  });
});

describe("Two-factor disable and backup code regeneration require a current code", () => {
  it("refuses missing or wrong codes, preserves backup codes on wrong password, and accepts TOTP or backup code", async () => {
    const t = await setUp();
    const { secret, backupCodes } = await enableTwoFactor(t);

    // Missing code on generate-backup-codes and disable -> 403.
    const regenNoCode = await t.request(
      "POST",
      "/api/auth/two-factor/generate-backup-codes",
      { password: TEST_OWNER.password },
      ip(),
    );
    expect(regenNoCode.status).toBe(403);
    expect(regenNoCode.json.error).toMatch(/authenticator app|backup code/i);

    const disableNoCode = await t.request(
      "POST",
      "/api/auth/two-factor/disable",
      { password: TEST_OWNER.password },
      ip(),
    );
    expect(disableNoCode.status).toBe(403);
    expect(disableNoCode.json.error).toMatch(/authenticator app|backup code/i);

    // Invalid code -> 403.
    const disableWrongCode = await t.request(
      "POST",
      "/api/auth/two-factor/disable",
      { password: TEST_OWNER.password, code: "000000" },
      ip(),
    );
    expect(disableWrongCode.status).toBe(403);

    // Wrong password with valid backup code -> 400 and does NOT consume the backup code.
    const wrongPassWithBackup = await t.request(
      "POST",
      "/api/auth/two-factor/generate-backup-codes",
      { password: "wrong-password-1", code: backupCodes[0] },
      ip(),
    );
    expect(wrongPassWithBackup.status).toBe(400);

    // The same backup code still works with the right password to regenerate backup codes.
    const regenWithBackup = await t.request(
      "POST",
      "/api/auth/two-factor/generate-backup-codes",
      { password: TEST_OWNER.password, code: backupCodes[0] },
      ip(),
    );
    expect(regenWithBackup.status, JSON.stringify(regenWithBackup.json)).toBe(200);
    const nextBackupCodes = regenWithBackup.json.backupCodes as string[];
    expect(nextBackupCodes.length).toBeGreaterThan(0);

    // The old backup code no longer works.
    const reuseOldBackup = await t.request(
      "POST",
      "/api/auth/two-factor/disable",
      { password: TEST_OWNER.password, code: backupCodes[0] },
      ip(),
    );
    expect(reuseOldBackup.status).toBe(403);

    // Valid TOTP code works to regenerate again, and one of the new backup codes works to disable.
    const regenWithTotp = await t.request(
      "POST",
      "/api/auth/two-factor/generate-backup-codes",
      { password: TEST_OWNER.password, code: totp(secret) },
      ip(),
    );
    expect(regenWithTotp.status, JSON.stringify(regenWithTotp.json)).toBe(200);
    const finalBackupCodes = regenWithTotp.json.backupCodes as string[];

    const disableWithBackup = await t.request(
      "POST",
      "/api/auth/two-factor/disable",
      { password: TEST_OWNER.password, code: finalBackupCodes[0] },
      ip(),
    );
    expect(disableWithBackup.status, JSON.stringify(disableWithBackup.json)).toBe(200);

    // Confirm 2FA is now off.
    const session = await t.request("GET", "/api/auth/get-session");
    expect(session.json.user.twoFactorEnabled).toBeFalsy();
  });
});
