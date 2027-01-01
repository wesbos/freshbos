import { createClient, createInvoice, expect, test } from "./helpers";

// An open row menu hangs over the rows below it. Their action pills, which take clicks even while
// hidden, must stay under it: otherwise picking an item could archive or edit another record.
test("an open row menu covers the action pills of the rows below it", async ({ page }) => {
  const client = await createClient(page);
  for (const amount of [11, 12, 13, 14, 15, 16]) {
    await createInvoice(page, client.sourceId, amount);
  }
  await page.goto(`/invoices?client=${client.sourceId}`);
  const rows = page
    .getByRole("row")
    .filter({ has: page.getByRole("checkbox", { name: /^Select row/ }) });
  await expect(rows).toHaveCount(6);

  await rows.first().hover();
  await rows.first().getByRole("button", { name: "More Actions" }).click();
  // The menu is rendered outside the table (#1593), so look for it on the page.
  const menu = page.getByRole("menu", { name: "More Actions" });
  await expect(menu).toBeVisible();

  // Everywhere down the middle of the menu, the menu itself is what the pointer meets.
  const covered = await menu.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const hits: string[] = [];
    for (let y = box.top + 2; y < Math.min(box.bottom, window.innerHeight) - 2; y += 4) {
      const hit = document.elementFromPoint(x, y);
      if (hit && !el.contains(hit)) hits.push(hit.closest("[title]")?.getAttribute("title") ?? "?");
    }
    return hits;
  });
  expect(covered).toEqual([]);

  // So moving down it never hovers another row: no other row shows its pill.
  for (const item of await menu.getByRole("menuitem").all()) {
    await item.hover();
    for (const row of (await rows.all()).slice(1)) {
      await expect(row.locator(".ui-row-hover-pill")).toHaveCSS("opacity", "0");
    }
  }
});

// A list filtered down to one row is too short to hold the row's menu: it must still show whole,
// on top of the page rather than cut off by the list (#1593), and every item must take a click.
test("a one-row list shows its row menu whole, and its items take clicks", async ({ page }) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 42);

  const expectWholeMenu = async () => {
    const menu = page.getByRole("menu", { name: "More Actions" });
    await expect(menu).toBeVisible();
    const items = menu.getByRole("menuitem");
    expect(await items.count()).toBeGreaterThan(1);
    const blocked = await items.evaluateAll((els) =>
      els.flatMap((el) => {
        const r = el.getBoundingClientRect();
        const inView =
          r.top >= 0 &&
          r.left >= 0 &&
          r.bottom <= window.innerHeight &&
          r.right <= window.innerWidth;
        // What the pointer meets in the middle of the item: the item, not the list's edge or a cell.
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return inView && hit && el.contains(hit) ? [] : [el.textContent?.trim() ?? "?"];
      }),
    );
    expect(blocked).toEqual([]);
    return menu;
  };
  const rowsOf = () =>
    page.getByRole("row").filter({ has: page.getByRole("checkbox", { name: /^Select row/ }) });

  // Invoices filtered to one client: its last item, Delete, is the one the list used to hide.
  await page.goto(`/invoices?client=${client.sourceId}`);
  await expect(rowsOf()).toHaveCount(1);
  await rowsOf().hover();
  await rowsOf().getByRole("button", { name: "More Actions" }).click();
  const menu = await expectWholeMenu();
  await menu.getByRole("menuitem", { name: "Delete" }).click();
  await expect(rowsOf()).toHaveCount(0);

  // Clients searched down to one.
  await page.goto(`/clients?q=${encodeURIComponent(client.organization)}`);
  await expect(rowsOf()).toHaveCount(1);
  await rowsOf().hover();
  await rowsOf().getByRole("button", { name: "More Actions" }).click();
  await (await expectWholeMenu()).getByRole("menuitem", { name: "Invoice", exact: true }).click();
  await expect(page).toHaveURL(/\/invoices\/new\?.*clientId=/);
});

// With no room below its row, the menu opens upward, and it stays with its button on scroll.
test("a row menu at the bottom of the screen opens upward", async ({ page }) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 43);
  await page.goto(`/invoices?client=${client.sourceId}`);
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("checkbox", { name: /^Select row/ }) });
  await expect(row).toHaveCount(1);
  const box = (await row.boundingBox())!;
  await page.setViewportSize({ width: 1280, height: Math.ceil(box.y + box.height + 20) });
  await row.hover();
  const more = row.getByRole("button", { name: "More Actions" });
  await more.click();
  const menu = page.getByRole("menu", { name: "More Actions" });
  await expect(menu).toBeVisible();
  const menuBox = (await menu.boundingBox())!;
  const moreBox = (await more.boundingBox())!;
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(moreBox.y);
  expect(menuBox.y).toBeGreaterThanOrEqual(0);

  // Scrolled: the menu moves with its button, or closes once the button is off the screen.
  await page.mouse.wheel(0, 60);
  await expect
    .poll(async () => {
      const m = await menu.boundingBox();
      const t = await more.boundingBox();
      return !m || !t || t.y + t.height < 0 || Math.abs(m.y + m.height + 4 - t.y) < 2;
    })
    .toBe(true);
});
