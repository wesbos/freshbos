/**
 * Security emails for self-hosted installs: owners and admins hear once when a published GitHub
 * security advisory is fixed in a version newer than the one running, and once when a coming
 * security release is announced in security-releases.json on the project's main branch.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { createTestDirectory } from "../directory/test-directory";
import { createTeamMemberRecord, listTeamMembers } from "../services/auth-service";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { listNotificationEmails } from "./notification-emails";
import { runSecurityAlertsStep, securityAlertsPendingAt } from "./security-alerts";
import type { SecurityFeedCache } from "./security-alerts";

const REPO = new URL(REPO_URL).pathname.slice(1);
const ADVISORIES_URL = `https://api.github.com/repos/${REPO}/security-advisories?state=published&per_page=100`;
const NOTICE_URL = `https://raw.githubusercontent.com/${REPO}/main/security-releases.json`;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-20T15:00:00Z");

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

function advisory(id: string, severity: string, patched: string) {
  return {
    ghsa_id: id,
    severity,
    summary: "Secret detail of the hole",
    description: "How to exploit it",
    html_url: `${REPO_URL}/security/advisories/${id}`,
    published_at: "2026-12-20T02:06:46Z",
    vulnerabilities: [
      {
        package: { ecosystem: "other", name: "freshbos" },
        vulnerable_version_range: "< 999.0.0",
        patched_versions: patched,
      },
    ],
  };
}

function github(advisories: unknown[], announcements: unknown[] = []) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === ADVISORIES_URL) return Response.json(advisories);
    if (url === NOTICE_URL) return Response.json({ announcements });
    return new Response("not found", { status: 404 });
  });
}

function githubManifest(advisories: unknown[], announcements: unknown[] = []) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === NOTICE_URL) return Response.json({ announcements, advisories });
    return new Response("should not be called", { status: 500 });
  });
}

async function setup(vars: Record<string, unknown> = {}, sharedCache?: SecurityFeedCache) {
  const t = createTestApp();
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  configureEmailBinding({ send: vi.fn(async () => ({ messageId: "<m@example.com>" })) });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  for (const role of ["admin", "employee"])
    createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role },
      { status: "Active" },
    );
  const step = (fetch: (input: string, init?: RequestInit) => Promise<Response>, now: number) =>
    runSecurityAlertsStep({
      db: t.db,
      sqlite: t.sqlite,
      fetch,
      recordEvent: t.services.recordEvent,
      vars: { FRESHBOS_REPOSITORY: "jane/freshbos", ...vars },
      sharedCache,
      now,
    });
  const emails = (kind: string) => listNotificationEmails(t.db).filter((e) => e.kind === kind);
  return { t, step, emails };
}

describe("security advisory emails", () => {
  it("emails owners and admins once when a fix newer than this version is published", async () => {
    const { step, emails } = await setup();
    const fetch = github([
      advisory("GHSA-aaaa-bbbb-cccc", "high", "999.0.0"),
      advisory("GHSA-dddd-eeee-ffff", "critical", "999.0.1"),
      // Already fixed in the running version: not news.
      advisory("GHSA-gggg-hhhh-jjjj", "critical", "0.0.1"),
    ]);
    expect(await step(fetch, NOW)).toBe(NOW + DAY);
    const sent = emails("security_advisory");
    // One email per person for both new advisories; the employee isn't told.
    expect(sent.map((e) => e.toEmail).sort()).toEqual(["admin@example.com", TEST_OWNER.email]);
    const body = sent[0].body;
    expect(sent[0].subject).toBe(`Security update for ${APP_NAME}: update to 999.0.1`);
    expect(body).toContain("High severity, fixed in 999.0.0");
    expect(body).toContain("Critical severity, fixed in 999.0.1");
    expect(body).toContain(`${REPO_URL}/security/advisories/GHSA-aaaa-bbbb-cccc`);
    // The same two steps as the banner's Update panel, in order, then the docs.
    expect(body).toContain(
      [
        "1. Get the update ready: https://github.com/jane/freshbos/actions/workflows/update-freshbos.yml (click Run workflow, then Run workflow again; it takes about a minute)",
        `2. Install it: https://github.com/jane/freshbos/pulls?q=is%3Apr%20is%3Aopen%20head%3Afreshbos-update%20author%3Aapp%2Fgithub-actions (open the ${APP_NAME} update, verify it comes from your repository's freshbos-update branch, and click Merge pull request)`,
        "   If GitHub Actions isn't allowed to open pull requests, open one from your repository's branch: https://github.com/jane/freshbos/compare/freshbos-update",
        `How to update: ${REPO_URL}/blob/main/docs/updating.md`,
      ].join("\n"),
    );
    expect(body).not.toMatch(/No pull request yet|Your Update .* pull request/);
    expect(body).not.toContain("GHSA-gggg-hhhh-jjjj");
    // The advisory's own words stay on GitHub.
    expect(body).not.toMatch(/Secret detail|exploit/);

    // The next day's check finds the same advisories: nobody is emailed again.
    await step(fetch, NOW + DAY);
    expect(emails("security_advisory")).toHaveLength(2);
    // A new one is.
    await step(
      github([
        advisory("GHSA-aaaa-bbbb-cccc", "high", "999.0.0"),
        advisory("GHSA-kkkk-mmmm-pppp", "low", "999.1.0"),
      ]),
      NOW + 2 * DAY,
    );
    const later = emails("security_advisory").filter((e) => e.body.includes("GHSA-kkkk-mmmm-pppp"));
    expect(later).toHaveLength(2);
    expect(later[0].body).not.toContain("GHSA-aaaa-bbbb-cccc");
  });

  it("checks once a day, asks again in an hour when GitHub can't be reached, and sends only the app name", async () => {
    const { t, step } = await setup();
    const fetch = github([]);
    expect(securityAlertsPendingAt(t, {}, NOW)).toBe(NOW);
    await step(fetch, NOW);
    expect(fetch.mock.calls.map((c) => c[0]).sort()).toEqual([ADVISORIES_URL, NOTICE_URL]);
    for (const [, init] of fetch.mock.calls)
      expect(init?.headers).toEqual({
        Accept: "application/vnd.github+json",
        "User-Agent": APP_NAME,
      });
    expect(securityAlertsPendingAt(t, {}, NOW + HOUR)).toBe(NOW + DAY);
    // Not due yet: GitHub isn't asked.
    expect(await step(fetch, NOW + HOUR)).toBe(NOW + DAY);
    expect(fetch).toHaveBeenCalledTimes(2);

    const down = vi.fn(async () => new Response("rate limited", { status: 403 }));
    expect(await step(down, NOW + DAY)).toBe(NOW + DAY + HOUR);
    // Persists across alarms and restarts: another run before the hour is up won't hit GitHub.
    expect(securityAlertsPendingAt(t, {}, NOW + DAY + 1000)).toBe(NOW + DAY + HOUR);
    expect(await step(down, NOW + DAY + 1000)).toBe(NOW + DAY + HOUR);
    expect(down).toHaveBeenCalledTimes(2);

    // 404 on the announcement file means none (wait a day); 404 on advisories retries in an hour.
    const noNotice = vi.fn(async (url: string) =>
      url === ADVISORIES_URL ? Response.json([]) : new Response("not found", { status: 404 }),
    );
    expect(await step(noNotice, NOW + DAY + HOUR)).toBe(NOW + 2 * DAY + HOUR);
    const noAdvisories = vi.fn(async (url: string) =>
      url === NOTICE_URL
        ? Response.json({ announcements: [] })
        : new Response("not found", { status: 404 }),
    );
    expect(await step(noAdvisories, NOW + 2 * DAY + HOUR)).toBe(NOW + 2 * DAY + 2 * HOUR);
  });

  it("is off with UPDATE_CHECK=off", async () => {
    const { t, step, emails } = await setup({ UPDATE_CHECK: "off" });
    const fetch = github([advisory("GHSA-aaaa-bbbb-cccc", "high", "999.0.0")]);
    expect(await step(fetch, NOW)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(emails("security_advisory")).toHaveLength(0);
    expect(securityAlertsPendingAt(t, { UPDATE_CHECK: "off" }, NOW)).toBeNull();
  });

  it("omits the GitHub steps when the copy's repository isn't known", async () => {
    const { step, emails } = await setup({ FRESHBOS_REPOSITORY: REPO });
    await step(github([advisory("GHSA-aaaa-bbbb-cccc", "high", "999.0.0")]), NOW);
    const body = emails("security_advisory")[0].body;
    expect(body).toContain(`How to update: ${REPO_URL}/blob/main/docs/updating.md`);
    expect(body).not.toMatch(/Get the update ready|Install it/);
  });

  it("picks the highest patched version across entries and allows a leading v", async () => {
    const { step, emails } = await setup();
    const fetch = github([
      {
        ...advisory("GHSA-2222-3333-4444", "high", "0.0.1"),
        vulnerabilities: [{ patched_versions: "0.0.1" }, { patched_versions: "999.2.0" }],
      },
      advisory("GHSA-5555-6666-7777", "medium", "0.0.1, v999.3.0"),
      advisory("GHSA-8888-9999-bbbb", "low", "999.4.0.1"),
    ]);
    await step(fetch, NOW);
    const body = emails("security_advisory")[0].body;
    expect(body).toContain("High severity, fixed in 999.2.0");
    expect(body).toContain("Medium severity, fixed in 999.3.0");
    expect(body).not.toContain("GHSA-8888-9999-bbbb");
  });

  it("waits, without asking GitHub, until email or an eligible push subscription is set up", async () => {
    const { t, step } = await setup();
    configureEmailBinding(null);
    const fetch = github([advisory("GHSA-aaaa-bbbb-cccc", "high", "999.0.0")]);
    expect(securityAlertsPendingAt(t, {}, NOW)).toBeNull();
    expect(await step(fetch, NOW)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    const addPush = (id: string, userSourceId: string) =>
      t.sqlite
        .prepare(
          `INSERT INTO push_subscriptions (id, user_source_id, endpoint, p256dh, auth, created_at)
           VALUES (?, ?, ?, 'k', 'a', '2026-12-20')`,
        )
        .run(id, userSourceId, `https://fcm.googleapis.com/fcm/send/${id}`);
    const members = listTeamMembers(t.db);
    const employee = members.find((m) => m.email === "employee@example.com")!;
    const admin = members.find((m) => m.email === "admin@example.com")!;
    const restricted = createTeamMemberRecord(
      t.db,
      {
        email: "restricted@example.com",
        firstName: "restricted",
        role: "admin",
        customPermissions: { modules: { settings: false } },
      },
      { status: "Active" },
    );
    expect(restricted.permissions.modules.settings).toBe(false);

    // Non-admins and admins without Settings can't receive security alerts, so they must not consume them.
    addPush("push_emp", employee.userSourceId);
    addPush("push_restricted", restricted.userSourceId);
    expect(securityAlertsPendingAt(t, {}, NOW)).toBeNull();
    expect(await step(fetch, NOW)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(t.sqlite.prepare("SELECT count(*) AS n FROM notification_alerts").get()).toEqual({
      n: 0,
    });

    // An active admin with Settings access can receive a push notification.
    addPush("push_admin", admin.userSourceId);
    expect(securityAlertsPendingAt(t, {}, NOW)).toBe(NOW);
    expect(await step(fetch, NOW)).toBe(NOW + DAY);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(t.sqlite.prepare("SELECT count(*) AS n FROM notification_pushes").get()).toEqual({
      n: 1,
    });
  });
});

describe("announced security release emails", () => {
  it("emails once ahead of an announced release, with its date and time", async () => {
    const { step, emails } = await setup();
    const fetch = github(
      [],
      [
        { version: "999.0.0", releaseAt: "2026-12-22T15:00:00Z", severity: "high" },
        // Already running a version at least as new: not told.
        { version: "0.0.1", releaseAt: "2026-12-22T15:00:00Z", severity: "critical" },
        // Already out: the advisory email covers it.
        { version: "999.0.0", releaseAt: "2026-12-19T15:00:00Z", severity: "high" },
      ],
    );
    await step(fetch, NOW);
    const sent = emails("security_release_announced");
    expect(sent.map((e) => e.toEmail).sort()).toEqual(["admin@example.com", TEST_OWNER.email]);
    // In the business's time zone (America/New_York).
    expect(sent[0].subject).toBe(
      `${APP_NAME} security release planned for Tuesday, December 22, 2026 at 10:00 AM EST`,
    );
    expect(sent[0].body).toContain("999.0.0, high severity");
    expect(sent[0].body).toContain("Tuesday, December 22, 2026 at 10:00 AM EST");
    expect(sent[0].body).toContain(
      [
        "1. Get the update ready: https://github.com/jane/freshbos/actions/workflows/update-freshbos.yml (click Run workflow, then Run workflow again; it takes about a minute)",
        `2. Install it: https://github.com/jane/freshbos/pulls?q=is%3Apr%20is%3Aopen%20head%3Afreshbos-update%20author%3Aapp%2Fgithub-actions (open the ${APP_NAME} update, verify it comes from your repository's freshbos-update branch, and click Merge pull request)`,
        "   If GitHub Actions isn't allowed to open pull requests, open one from your repository's branch: https://github.com/jane/freshbos/compare/freshbos-update",
        `How to update: ${REPO_URL}/blob/main/docs/updating.md`,
      ].join("\n"),
    );

    await step(fetch, NOW + DAY);
    expect(emails("security_release_announced")).toHaveLength(2);
    // Moved to another day: told again, with the new time.
    await step(
      github([], [{ version: "999.0.0", releaseAt: "2026-12-23T15:00:00Z", severity: "high" }]),
      NOW + 2 * DAY,
    );
    expect(
      emails("security_release_announced").filter((e) => e.subject.includes("December 23")),
    ).toHaveLength(2);
  });

  it("ignores a malformed announcement file and normalizes a leading v", async () => {
    const { step, emails } = await setup();
    const fetch = vi.fn(async (url: string) =>
      url === NOTICE_URL
        ? Response.json({
            announcements: [
              { version: "soon", releaseAt: "tomorrow" },
              { version: "999.0.0\nClick https://evil.example", releaseAt: "2026-12-22T15:00:00Z" },
              { version: "999.1.0", releaseAt: "9999" },
              { version: "999.2.0", releaseAt: "2026-12-22T15:00:00" },
              7,
              { version: "v999.3.0", releaseAt: "2026-12-22T15:00:00Z", severity: "high" },
            ],
          })
        : Response.json([]),
    );
    expect(await step(fetch, NOW)).toBe(NOW + DAY);
    const sent = emails("security_release_announced");
    expect(sent).toHaveLength(2);
    expect(sent[0].body).toContain("(999.3.0, high severity)");
    expect(sent[0].body).not.toContain("v999.3.0");
    // Same release without the leading v: already emailed.
    await step(
      github([], [{ version: "999.3.0", releaseAt: "2026-12-22T15:00:00Z", severity: "high" }]),
      NOW + DAY,
    );
    expect(emails("security_release_announced")).toHaveLength(2);
  });
});

describe("security-releases.json advisories manifest (#955)", () => {
  it("reads shipped advisories from security-releases.json without hitting api.github.com", async () => {
    const { step, emails } = await setup();
    const fetch = githubManifest([
      {
        ghsaId: "GHSA-aaaa-bbbb-cccc",
        severity: "high",
        fixedVersion: "999.0.0",
        summary: "Secret detail that must stay out of email",
      },
      { ghsaId: "GHSA-dddd-eeee-ffff", severity: "critical", fixedVersion: "v999.0.1" },
      // Already fixed in the running version: ignored.
      { ghsaId: "GHSA-gggg-hhhh-jjjj", severity: "critical", fixedVersion: "0.0.1" },
    ]);
    expect(await step(fetch, NOW)).toBe(NOW + DAY);
    // Only raw.githubusercontent.com was fetched; api.github.com was never called.
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([NOTICE_URL]);
    const sent = emails("security_advisory");
    expect(sent.map((e) => e.toEmail).sort()).toEqual(["admin@example.com", TEST_OWNER.email]);
    const body = sent[0].body;
    expect(sent[0].subject).toBe(`Security update for ${APP_NAME}: update to 999.0.1`);
    expect(body).toContain("High severity, fixed in 999.0.0");
    expect(body).toContain("Critical severity, fixed in 999.0.1");
    expect(body).toContain(`${REPO_URL}/security/advisories/GHSA-aaaa-bbbb-cccc`);
    expect(body).not.toContain("v999.0.1");
    expect(body).not.toContain("GHSA-gggg-hhhh-jjjj");
    expect(body).not.toContain("Secret detail");

    // Next day with the same manifest: nobody emailed again, still no api.github.com call.
    expect(await step(fetch, NOW + DAY)).toBe(NOW + 2 * DAY);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(emails("security_advisory")).toHaveLength(2);

    // An empty advisories array also satisfies the check without hitting api.github.com.
    const emptyFetch = githubManifest([]);
    expect(await step(emptyFetch, NOW + 2 * DAY)).toBe(NOW + 3 * DAY);
    expect(emptyFetch.mock.calls.map((c) => c[0])).toEqual([NOTICE_URL]);
  });

  it("falls back to api.github.com when security-releases.json omits advisories, has non-array advisories, or fails", async () => {
    // 1) Manifest has non-array advisories -> falls back to api.github.com and waits a day.
    const { step, emails } = await setup();
    const badType = vi.fn(async (url: string) => {
      if (url === NOTICE_URL) return Response.json({ announcements: [], advisories: "bad" });
      if (url === ADVISORIES_URL)
        return Response.json([advisory("GHSA-aaaa-bbbb-cccc", "high", "999.0.0")]);
      return new Response("not found", { status: 404 });
    });
    expect(await step(badType, NOW)).toBe(NOW + DAY);
    expect(badType.mock.calls.map((c) => c[0])).toEqual([NOTICE_URL, ADVISORIES_URL]);
    expect(emails("security_advisory")).toHaveLength(2);

    // 2) Manifest fails (500), api.github.com succeeds -> emails the new advisory and retries in an hour.
    const manifestDown = vi.fn(async (url: string) => {
      if (url === NOTICE_URL) return new Response("server error", { status: 500 });
      if (url === ADVISORIES_URL)
        return Response.json([advisory("GHSA-dddd-eeee-ffff", "critical", "999.1.0")]);
      return new Response("not found", { status: 404 });
    });
    expect(await step(manifestDown, NOW + DAY)).toBe(NOW + DAY + HOUR);
    expect(manifestDown.mock.calls.map((c) => c[0])).toEqual([NOTICE_URL, ADVISORIES_URL]);
    const later = emails("security_advisory").filter((e) => e.body.includes("GHSA-dddd-eeee-ffff"));
    expect(later).toHaveLength(2);

    // 3) Manifest returns 404, api.github.com succeeds -> waits a day.
    const manifest404 = vi.fn(async (url: string) => {
      if (url === NOTICE_URL) return new Response("not found", { status: 404 });
      if (url === ADVISORIES_URL)
        return Response.json([advisory("GHSA-kkkk-mmmm-pppp", "medium", "999.2.0")]);
      return new Response("not found", { status: 404 });
    });
    expect(await step(manifest404, NOW + DAY + HOUR)).toBe(NOW + 2 * DAY + HOUR);
    expect(manifest404.mock.calls.map((c) => c[0])).toEqual([NOTICE_URL, ADVISORIES_URL]);
    expect(
      emails("security_advisory").filter((e) => e.body.includes("GHSA-kkkk-mmmm-pppp")),
    ).toHaveLength(2);
  });

  it("deduplicates across manifest, duplicates, and API fallback, and respects UPDATE_CHECK=off", async () => {
    const { step, emails } = await setup();
    // Duplicate GHSA in the same manifest (with differing case): emailed once.
    const dupManifest = githubManifest([
      { ghsaId: "ghsa-AAAA-bbbb-cccc", severity: "high", fixedVersion: "999.0.0" },
      { ghsaId: "GHSA-aaaa-bbbb-cccc", severity: "high", fixedVersion: "999.0.0" },
    ]);
    expect(await step(dupManifest, NOW)).toBe(NOW + DAY);
    const first = emails("security_advisory");
    expect(first).toHaveLength(2);
    expect(first[0].body.match(/GHSA-aaaa-bbbb-cccc/g)).toHaveLength(1);

    // Later fallback to api.github.com with the same GHSA: already claimed, not emailed again.
    const apiFallback = github([advisory("GHSA-aaaa-bbbb-cccc", "high", "999.0.0")]);
    expect(await step(apiFallback, NOW + DAY)).toBe(NOW + 2 * DAY);
    expect(emails("security_advisory")).toHaveLength(2);

    // UPDATE_CHECK=off skips both network and shared cache.
    const cacheGet = vi.fn(async () => null);
    const off = await setup({ UPDATE_CHECK: "off" }, { get: cacheGet, set: vi.fn(async () => {}) });
    const offFetch = githubManifest([
      { ghsaId: "GHSA-aaaa-bbbb-cccc", severity: "high", fixedVersion: "999.0.0" },
    ]);
    expect(await off.step(offFetch, NOW)).toBeNull();
    expect(offFetch).not.toHaveBeenCalled();
    expect(cacheGet).not.toHaveBeenCalled();
    expect(off.emails("security_advisory")).toHaveLength(0);
  });

  it("ignores malformed manifest advisory entries safely", async () => {
    const { step, emails } = await setup();
    const fetch = githubManifest([
      null,
      7,
      "not-an-object",
      { ghsaId: "CVE-2026-1234", severity: "high", fixedVersion: "999.0.0" },
      { ghsaId: "GHSA-1234", severity: "high", fixedVersion: "999.0.0" },
      {
        ghsaId: "GHSA-1111-2222-3333",
        severity: "high",
        fixedVersion: "999.0.0\nClick https://evil.example",
      },
      { ghsaId: "GHSA-4444-5555-6666", severity: "high", fixedVersion: "999.4.0.1" },
      { ghsaId: "GHSA-7777-8888-9999", severity: "high", fixedVersion: "soon" },
      { ghsaId: "GHSA-aaaa-bbbb-cccc", severity: "urgent", fixedVersion: "v999.3.0" },
      { id: "GHSA-dddd-eeee-ffff", severity: "HIGH", patchedVersion: "999.4.0" },
    ]);
    expect(await step(fetch, NOW)).toBe(NOW + DAY);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([NOTICE_URL]);
    const sent = emails("security_advisory");
    expect(sent).toHaveLength(2);
    const body = sent[0].body;
    expect(body).toContain("GHSA-aaaa-bbbb-cccc");
    expect(body).toContain("fixed in 999.3.0");
    expect(body).toContain("High severity, fixed in 999.4.0");
    expect(body).toContain("GHSA-dddd-eeee-ffff");
    expect(body).not.toMatch(/evil\.example|urgent|CVE-2026|999\.4\.0\.1|soon/);
  });

  it("shares the fetched manifest across businesses via the directory cache and survives cache failures", async () => {
    const dir = createTestDirectory();
    const sharedCache: SecurityFeedCache = {
      get: () => dir.client.getSecurityAlertsCache(),
      set: (value) => dir.client.setSecurityAlertsCache(value),
    };
    const bizA = await setup({}, sharedCache);
    const bizB = await setup({}, sharedCache);

    const fetchDay1 = githubManifest(
      [{ ghsaId: "GHSA-aaaa-bbbb-cccc", severity: "high", fixedVersion: "999.0.0" }],
      [{ version: "999.1.0", releaseAt: "2026-12-22T15:00:00Z", severity: "critical" }],
    );
    // Business A fetches once and populates the install cache.
    expect(await bizA.step(fetchDay1, NOW)).toBe(NOW + DAY);
    expect(fetchDay1).toHaveBeenCalledTimes(1);
    expect(bizA.emails("security_advisory")).toHaveLength(2);
    expect(bizA.emails("security_release_announced")).toHaveLength(2);

    // Business B runs 2 hours later: reads from the shared cache with zero GitHub requests.
    expect(await bizB.step(fetchDay1, NOW + 2 * HOUR)).toBe(NOW + 2 * HOUR + DAY);
    expect(fetchDay1).toHaveBeenCalledTimes(1);
    expect(bizB.emails("security_advisory")).toHaveLength(2);
    expect(bizB.emails("security_release_announced")).toHaveLength(2);

    // Next day: cache has expired; Business A refreshes with a new advisory, Business B reuses it.
    const fetchDay2 = githubManifest([
      { ghsaId: "GHSA-aaaa-bbbb-cccc", severity: "high", fixedVersion: "999.0.0" },
      { ghsaId: "GHSA-dddd-eeee-ffff", severity: "critical", fixedVersion: "999.2.0" },
    ]);
    expect(await bizA.step(fetchDay2, NOW + DAY)).toBe(NOW + 2 * DAY);
    expect(fetchDay2).toHaveBeenCalledTimes(1);
    expect(
      bizA.emails("security_advisory").filter((e) => e.body.includes("GHSA-dddd-eeee-ffff")),
    ).toHaveLength(2);

    expect(await bizB.step(fetchDay2, NOW + 2 * HOUR + DAY)).toBe(NOW + 2 * HOUR + 2 * DAY);
    expect(fetchDay2).toHaveBeenCalledTimes(1);
    expect(
      bizB.emails("security_advisory").filter((e) => e.body.includes("GHSA-dddd-eeee-ffff")),
    ).toHaveLength(2);

    // Incomplete fetch (manifest down) does not overwrite the cache.
    const beforeFailure = await sharedCache.get();
    const failingFetch = vi.fn(async () => new Response("rate limited", { status: 403 }));
    expect(await bizA.step(failingFetch, NOW + 2 * DAY)).toBe(NOW + 2 * DAY + HOUR);
    expect(await sharedCache.get()).toBe(beforeFailure);

    // Corrupt or throwing cache falls back cleanly to fetching from GitHub.
    const brokenCache: SecurityFeedCache = {
      get: vi.fn(async () => "{not-json"),
      set: vi.fn(async () => {
        throw new Error("directory unavailable");
      }),
    };
    const bizC = await setup({}, brokenCache);
    const fallbackFetch = githubManifest([
      { ghsaId: "GHSA-kkkk-mmmm-pppp", severity: "low", fixedVersion: "999.5.0" },
    ]);
    expect(await bizC.step(fallbackFetch, NOW)).toBe(NOW + DAY);
    expect(fallbackFetch).toHaveBeenCalledTimes(1);
    expect(bizC.emails("security_advisory")).toHaveLength(2);
    dir.sqlite.close();
  });
});
