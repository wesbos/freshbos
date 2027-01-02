import type { Route } from "@playwright/test";
import { api, create, expect, test, uniq } from "./helpers";

/**
 * The expense panel keeps what was typed when the saved record loads or reloads (#1598): while the
 * full record is still loading after the panel opens, and while a save is finishing.
 */

test("typing before the expense finishes loading is kept (#1598)", async ({ page }) => {
  const vendor = uniq("Acme Office Supply");
  const { sourceId } = await create(page, "expenses", {
    vendor,
    amount: "123.45",
    currencyCode: "USD",
    date: "2026-03-05",
    notes: "Stored note",
  });
  const detailPath = `/api/expenses/${sourceId}`;
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let delivered!: () => void;
  const deliveredPromise = new Promise<void>((done) => (delivered = done));
  let held = false;
  await page.route(
    (url) => url.pathname === detailPath,
    async (route: Route) => {
      if (held || route.request().method() !== "GET") return route.fallback();
      held = true;
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
      delivered();
    },
  );

  await page.goto(`/expenses/${sourceId}`);
  const dialog = page.getByRole("dialog");
  const amount = dialog.getByLabel("Total Amount");
  await amount.fill("99.10");
  await dialog.getByLabel("Description / Notes").fill("Typed while loading");

  release();
  await deliveredPromise;
  await expect(dialog.getByLabel("Merchant / Vendor")).toHaveValue(vendor);
  await page.waitForTimeout(300);
  await expect(amount).toHaveValue(/^\$?99\.10$/);
  await expect(dialog.getByLabel("Description / Notes")).toHaveValue("Typed while loading");
});

test("typing while a save finishes is kept (#1598)", async ({ page }) => {
  const vendor = uniq("Acme Desk Co");
  const { sourceId } = await create(page, "expenses", {
    vendor,
    amount: "123.45",
    currencyCode: "USD",
    date: "2026-03-05",
  });
  const detailPath = `/api/expenses/${sourceId}`;
  await page.goto(`/expenses/${sourceId}`);
  const dialog = page.getByRole("dialog");
  const amount = dialog.getByLabel("Total Amount");
  const notes = dialog.getByLabel("Description / Notes");
  await expect(amount).toHaveValue(/123\.45/);

  // Slow the save down, as a distant server would.
  await page.route(
    (url) => url.pathname === detailPath,
    async (route: Route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      await new Promise((done) => setTimeout(done, 800));
      await route.fallback();
    },
  );
  await notes.fill("Desk");
  const saved = page.waitForResponse(
    (r) => new URL(r.url()).pathname === detailPath && r.request().method() === "PUT",
  );
  const reloaded = page.waitForResponse(
    (r) => new URL(r.url()).pathname === detailPath && r.request().method() === "GET",
  );
  await dialog.getByRole("button", { name: "Save Changes" }).click();
  // Typed while the save is on its way.
  await amount.fill("99.10");
  await notes.fill("Desk for January");
  await saved;
  await reloaded;
  await expect(page.getByText("Expense updated")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(amount).toHaveValue(/^\$?99\.10$/);
  await expect(notes).toHaveValue("Desk for January");

  // The save stored what was sent, and the unsaved edits are still there to save next.
  const stored = await api(page, "GET", detailPath);
  expect(String(stored.data.expense.notes)).toBe("Desk");
  expect(Number(stored.data.expense.amount)).toBe(123.45);
});

test("an edit from a failed save survives the next reload (#1598)", async ({ page }) => {
  const { sourceId } = await create(page, "expenses", {
    vendor: uniq("Acme Furniture"),
    amount: "123.45",
    currencyCode: "USD",
    date: "2026-03-05",
    notes: "Stored note",
  });
  const detailPath = `/api/expenses/${sourceId}`;
  await page.goto(`/expenses/${sourceId}`);
  const dialog = page.getByRole("dialog");
  const notes = dialog.getByLabel("Description / Notes");
  await expect(notes).toHaveValue("Stored note");

  // The save fails.
  await page.route(
    (url) => url.pathname === detailPath,
    (route: Route) =>
      route.request().method() === "PUT"
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "Service unavailable" }),
          })
        : route.fallback(),
  );
  await notes.fill("Desk for January");
  await dialog.getByRole("button", { name: "Save Changes" }).click();
  await expect(page.getByText("Service unavailable")).toBeVisible();

  // Attaching a receipt reloads the expense. The unsaved note stays.
  const reloaded = page.waitForResponse(
    (r) => new URL(r.url()).pathname === detailPath && r.request().method() === "GET",
  );
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: Buffer.concat([
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
      Buffer.from(crypto.randomUUID()),
    ]),
  });
  await reloaded;
  await expect(page.getByText("Attached receipt.png")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(notes).toHaveValue("Desk for January");
});
