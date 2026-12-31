import type { Page } from "@playwright/test";
import { expect, test } from "./helpers";

// Import from FreshBooks on a phone: nothing sticks out of its card, whatever step the import is in.
// The steps after "Connect" need a FreshBooks account, so the status answer is filled in here.
test.use({ isMobile: true, hasTouch: true });

const at = "2026-01-15T15:04:05.000Z";
const redirectUri = "https://freshbos.acme-example.workers.dev/api/import/freshbooks/callback";
const longUrl =
  "https://api.freshbooks.com/accounting/account/xZbQ1a/invoice_profiles/invoice_profiles?include[]=lines";
const connection = {
  clientId: "a".repeat(64),
  clientSecretSet: true,
  redirectUri,
  connected: true,
  connectedAt: at,
  tokenExpiresAt: at,
  selectedBusinessId: "1",
  businesses: [
    {
      businessId: "1",
      businessUuid: "0f8fad5b-d9cb-469f-a165-70867728950e",
      accountId: "xZbQ1a",
      name: "Acme International Consulting",
      role: "owner",
      baseCurrency: "CAD",
    },
  ],
};
const job = (status: string) => ({
  id: "job",
  status,
  mode: "refresh",
  business: { id: "1", name: "Acme International Consulting" },
  step: { index: 5, total: 20, id: "invoices", label: "Invoices", page: 2 },
  progress: {
    resources: [
      {
        id: "invoices",
        label: "Invoices",
        status: "done",
        pages: 3,
        totalPages: 3,
        fetched: 250,
        imported: 240,
        skipped: 4,
        conflicts: 6,
        deleted: { count: 2, ids: ["1234567", "1234568"] },
        notImported: [
          { reason: "conflict", message: "Uses the same ID.", count: 6, ids: ["1234569"] },
        ],
      },
      {
        id: "recurring",
        label: "Recurring templates",
        status: "skipped",
        pages: 0,
        totalPages: null,
        fetched: 0,
        imported: 0,
        skipped: 0,
        error: `FreshBooks answered 403 for ${longUrl}`,
      },
    ],
    files: { total: 10, downloaded: 9, failed: 1 },
  },
  totals: { fetched: 250, imported: 240, skipped: 4 },
  errors: [{ at, step: "files", message: `Could not download ${longUrl}` }],
  lastError: status === "failed" ? `FreshBooks answered 401 for ${longUrl}` : null,
  attempts: 1,
  nextRunAt: status === "waiting" ? at : null,
  createdAt: at,
  updatedAt: at,
  finishedAt: null,
});

const encrypted = { enabled: true, required: true, canStore: true };
const states: Record<string, object> = {
  "a local install": { redirectUri: "http://localhost:5173/api/import/freshbooks/callback" },
  "a deployed install": { redirectUri, redirectUriIsHttps: true, encryption: encrypted },
  "no encryption key": { encryption: { enabled: false, required: true, canStore: false } },
  connected: { connection },
  running: { connection, job: job("running") },
  waiting: { connection, job: job("waiting") },
  failed: { connection, job: job("failed") },
  completed: { connection, job: job("completed") },
};

async function openImport(page: Page, status: object, query = "") {
  await page.route("**/api/import/freshbooks", (route) =>
    route.fulfill({
      json: {
        redirectUri,
        redirectUriIsHttps: false,
        encryption: { enabled: false, required: false, canStore: true },
        docs: { developerApps: "https://example.com", authentication: "https://example.com" },
        connection: null,
        job: null,
        ...status,
      },
    }),
  );
  await page.goto(`/settings/import${query}`);
  await expect(page.getByRole("heading", { name: "Create a FreshBooks app" })).toBeVisible();
  for (const summary of await page.getByRole("main").locator("details > summary").all())
    await summary.click();
}

/** What crosses the inner edge of its card or notice. A scroller's own contents don't count. */
function sticksOut(page: Page) {
  return page.evaluate(() => {
    const found: string[] = [];
    for (const box of document.querySelectorAll("main section.card, main .notice")) {
      const style = getComputedStyle(box);
      const edge = box.getBoundingClientRect().right - Number.parseFloat(style.paddingRight);
      const inScroller = (el: Element | null) => {
        for (let p = el; p && p !== box; p = p.parentElement)
          if (getComputedStyle(p).overflowX !== "visible") return true;
        return false;
      };
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (inScroller(node.parentElement)) continue;
        // A range measures the text itself, which can be wider than the element around it.
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects =
          node instanceof Element ? [node.getBoundingClientRect()] : range.getClientRects();
        const right = Math.max(0, ...[...rects].map((r) => r.right));
        if (right > edge + 1)
          found.push(`${node.nodeName} "${node.textContent?.trim().slice(0, 40)}"`);
      }
    }
    return found;
  });
}

for (const width of [320, 390]) {
  test(`the FreshBooks import page fits a ${width}px phone in every step`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    for (const [name, status] of Object.entries(states)) {
      await page.unrouteAll();
      await openImport(page, status, `?error=${encodeURIComponent(`Refused: ${redirectUri}`)}`);
      expect.soft(await sticksOut(page), `${name}: sticks out of its card`).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect.soft(overflow, `${name}: scrolls sideways`).toBeLessThanOrEqual(0);
    }
  });
}

test("a credit imported with unverified tax is warned about on a 320px phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await openImport(page, {
    connection,
    job: {
      ...job("completed"),
      progress: {
        resources: [
          {
            id: "creditNotes",
            label: "Credit notes",
            status: "done",
            pages: 1,
            totalPages: 1,
            fetched: 1,
            imported: 1,
            skipped: 0,
            unverifiedCreditTax: { count: 1, ids: ["95001"] },
          },
        ],
        files: { total: 0, downloaded: 0, failed: 0 },
      },
      totals: { fetched: 1, imported: 1, skipped: 0 },
      errors: [],
    },
  });
  const summary = page.getByRole("region", { name: "Import summary" });
  const warning = summary.locator(".notice.warn").filter({ hasText: "unverified tax" });
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("95001");
  await expect(warning).toContainText("Overwrite");
  await expect(summary).not.toContainText("nothing left out");
  expect(await sticksOut(page)).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
});

test("the redirect address is copied whole on a phone", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 320, height: 844 });
  await openImport(page, {});
  await expect(page.getByRole("textbox", { name: "Redirect URI" })).toHaveValue(redirectUri);
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(redirectUri);
});
