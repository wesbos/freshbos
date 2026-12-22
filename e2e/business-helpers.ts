/**
 * Helpers for the multi-business specs (businesses.spec.ts, account.spec.ts): API calls aimed at
 * one business, new logins made by invitation, a business made through the API, the business
 * switcher, emails from the local outbox, and an axe check.
 */
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Browser, BrowserContext, Page, TestInfo } from "@playwright/test";
import { OWNER, api, expect, simulatedEmailsSince, uniq } from "./helpers";

type Requester = Page | APIRequestContext;
const requestOf = (r: Requester): APIRequestContext => ("request" in r ? r.request : r);

function originOf(r: Requester): string {
  if ("url" in r && typeof r.url === "function") {
    const url = r.url();
    if (url.startsWith("http")) return new URL(url).origin;
  }
  return process.env.E2E_BASE_URL || `http://localhost:${process.env.E2E_PORT ?? 4391}`;
}

/**
 * Calls the API in one business (`X-Freshbos-Business`, as each tab sends), whatever business the
 * context's cookie remembers. Like helpers.ts api(), writes send a matching Origin.
 */
export async function apiIn<T = any>(
  r: Requester,
  businessId: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  { expectStatus, headers = {} }: { expectStatus?: number; headers?: Record<string, string> } = {},
): Promise<T> {
  const res = await requestOf(r).fetch(path, {
    method,
    data: body,
    headers: {
      "X-Freshbos-Business": businessId,
      ...(method === "GET" ? {} : { Origin: originOf(r) }),
      ...headers,
    },
    failOnStatusCode: false,
  });
  const text = await res.text();
  if (expectStatus !== undefined) {
    expect(res.status(), `${method} ${path} in ${businessId}: ${text.slice(0, 300)}`).toBe(
      expectStatus,
    );
  } else if (res.status() >= 400) {
    throw new Error(
      `${method} ${path} in ${businessId} failed with ${res.status()}: ${text.slice(0, 500)}`,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

export type MyBusiness = {
  businessId: string;
  name: string;
  primary: boolean;
  status: "active" | "invited";
  roleLabel: string | null;
  current: boolean;
};

/** The signed-in person's businesses and invitations (GET /api/businesses). */
export async function myBusinesses(r: Requester, businessId?: string) {
  const res = await requestOf(r).get("/api/businesses", {
    headers: businessId ? { "X-Freshbos-Business": businessId } : {},
  });
  expect(res.status()).toBe(200);
  return (await res.json()) as { data: MyBusiness[]; canCreate: boolean };
}

/** Business #1's id (every login made by newLogin() belongs to it). */
export async function primaryBusinessId(r: Requester): Promise<string> {
  const { data } = await myBusinesses(r);
  const primary = data.find((b) => b.primary);
  expect(primary, "business #1 in GET /api/businesses").toBeTruthy();
  return primary!.businessId;
}

/**
 * Creates a business through the API (US, USD, UTC), with the signed-in owner as its owner, asked
 * from `from` (a business they belong to; business #1 when not given).
 */
export async function createBusiness(r: Requester, name: string, from?: string): Promise<string> {
  const res = await requestOf(r).post("/api/businesses", {
    data: { name, country: "US", currency: "USD", timezone: "UTC" },
    headers: { Origin: originOf(r), ...(from ? { "X-Freshbos-Business": from } : {}) },
    failOnStatusCode: false,
  });
  const text = await res.text();
  expect(res.status(), `POST /api/businesses: ${text.slice(0, 300)}`).toBe(201);
  return (JSON.parse(text) as { businessId: string }).businessId;
}

/** A unique, fictional first name (letters only), so a test can find its own emails. */
export function firstName(prefix: string): string {
  const letters = Array.from({ length: 6 }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26)),
  ).join("");
  return `${prefix}${letters}`;
}

/** A unique, fictional email address. */
export function email(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
}

export type Login = {
  page: Page;
  context: BrowserContext;
  email: string;
  password: string;
  firstName: string;
  /** The business they were invited into. */
  home: { id: string; name: string };
};

/**
 * A new person: invited by `inviter` (a signed-in owner) with `role`, who sets a password from the
 * invite link in a fresh browser and signs in. Their own context, so their business cookie never
 * touches another test's.
 *
 * They join `businessId`, "primary" (business #1), or by default a new business of their own made
 * by `inviter` (their "home"): each business limits password sets per address to 20 in 15
 * minutes, so most specs keep their invites out of business #1.
 */
export async function newLogin(
  inviter: Page,
  browser: Browser,
  {
    role,
    name = firstName("Morgan"),
    businessId,
    inviterPassword = OWNER.password,
  }: {
    role: "owner" | "admin" | "manager" | "employee" | "contractor" | "accountant";
    name?: string;
    businessId?: string | "primary";
    inviterPassword?: string;
  },
): Promise<Login & { invite: { inviteUrl?: string; emailSent?: boolean } }> {
  const address = email(role);
  const password = `e2e-${role}-password-1`;
  const body = {
    firstName: name,
    lastName: "Tester",
    email: address,
    role,
    ...(role === "owner" ? { password: inviterPassword } : {}),
  };
  let home: { id: string; name: string };
  if (businessId === "primary") {
    const primary = (await myBusinesses(inviter)).data.find((b) => b.primary)!;
    home = { id: primary.businessId, name: primary.name };
  } else if (businessId) {
    home = { id: businessId, name: "" };
  } else {
    const homeName = uniq("Home Office");
    home = { id: await createBusiness(inviter, homeName), name: homeName };
  }
  const invite =
    businessId === "primary"
      ? await api(inviter, "POST", "/api/team-members", body)
      : await apiIn(inviter, home.id, "POST", "/api/team-members", body);
  expect(invite.inviteUrl, "the invite link").toContain("/login?reset=");
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  page.on("dialog", (d) => void d.accept());
  await page.goto(invite.inviteUrl);
  await expect(page.getByRole("heading", { name: "Set your password" })).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Set password" }).click();
  // Signed in straight away, or sent to the sign-in form.
  const signIn = page.getByRole("heading", { name: "Sign in" });
  const menu = page.getByRole("button", { name: "Account menu" });
  await expect(signIn.or(menu)).toBeVisible();
  if (await signIn.isVisible()) {
    await page.getByLabel("Email or username").fill(address);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await expect(menu).toBeVisible();
  return { page, context, email: address, password, firstName: name, home, invite };
}

/** The business switcher's button (top of the sidebar): the tab's business and your role there. */
export function switcher(page: Page) {
  return page.locator("button.biz-switcher");
}

/** Opens the business menu and returns it. */
export async function openSwitcher(page: Page) {
  const button = switcher(page);
  await expect(button).toBeVisible();
  const menu = page.getByRole("menu").filter({ hasText: "My Account" });
  // The sidebar can re-render as the session loads, closing the menu: retry until it's open.
  await expect(async () => {
    if (!(await menu.isVisible())) await button.click();
    await expect(menu).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  return menu;
}

/** Switches the tab to `name` with the business menu, and waits for the business to load. */
export async function switchTo(page: Page, name: string) {
  const menu = await openSwitcher(page);
  await menu.getByRole("menuitem").filter({ hasText: name }).click();
  await expect(switcher(page)).toContainText(name);
}

/**
 * The first email in the local outbox (helpers.ts simulatedEmailsSince) since `since` that
 * `match` accepts, waited for. Emails carry no recipient there, so match on something unique to
 * the test, such as its person's first name.
 */
export async function waitForEmail(since: number, match: (text: string) => boolean) {
  let found: string | undefined;
  await expect
    .poll(
      () => {
        found = simulatedEmailsSince(since).find(match);
        return Boolean(found);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  return found!;
}

/** The first link in `text` whose path starts with `path`. */
export function linkIn(text: string, path: string): string {
  const link = text.match(/https?:\/\/\S+/g)?.find((url) => url.includes(path));
  expect(link, `a ${path} link in:\n${text}`).toBeTruthy();
  return link!;
}

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FAILING_IMPACTS = new Set(["serious", "critical"]);

/**
 * As in a11y.spec.ts: any serious or critical WCAG 2.2 A/AA violation fails. `include` checks only
 * that part of the page (a menu, say, rather than the links it covers while it's open).
 */
export async function expectNoSeriousViolations(
  page: Page,
  label: string,
  testInfo: TestInfo,
  include?: string,
) {
  const builder = new AxeBuilder({ page }).withTags(TAGS);
  const results = await (include ? builder.include(include) : builder).analyze();
  const describe = (v: (typeof results.violations)[number]) =>
    `${v.impact} ${v.id}: ${v.help}\n${v.nodes
      .slice(0, 5)
      .map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").join(" ") ?? ""}`)
      .join("\n")}`;
  const failing = results.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? ""));
  const other = results.violations.filter((v) => !FAILING_IMPACTS.has(v.impact ?? ""));
  if (other.length)
    await testInfo.attach(`axe ${label} (moderate)`, {
      body: other.map(describe).join("\n"),
      contentType: "text/plain",
    });
  expect.soft(failing.map(describe), `${label} (${page.url()})`).toEqual([]);
}
