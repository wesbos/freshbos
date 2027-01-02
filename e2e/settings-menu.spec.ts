import type { Browser, Locator, Page } from "@playwright/test";
import { OWNER_STATE, api, create, expect, test, uniq } from "./helpers";

/** Invites a team member (as the owner), accepts the invite in a fresh browser and signs them in. */
async function signInAs(
  owner: Page,
  browser: Browser,
  role: "employee" | "manager" | "admin",
  customPermissions?: { modules?: Record<string, boolean> },
) {
  const email = `${role}-${Math.random().toString(36).slice(2, 10)}@example.com`;
  const password = `e2e-${role}-password-1`;
  const invite = await api(owner, "POST", "/api/team-members", {
    firstName: role === "employee" ? "Emma" : role === "admin" ? "Ada" : "Morgan",
    lastName: "Member",
    email,
    role,
    ...(customPermissions ? { customPermissions } : {}),
  });
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  page.on("dialog", (d) => void d.accept());
  await page.goto(invite.inviteUrl);
  await expect(page.getByRole("heading", { name: "Set your password" })).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Set password" }).click();
  const signIn = page.getByRole("heading", { name: "Sign in" });
  const menu = page.getByRole("button", { name: "Account menu" });
  await expect(signIn.or(menu)).toBeVisible();
  if (await signIn.isVisible()) {
    await page.getByLabel("Email or username").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await expect(menu).toBeVisible();
  return { page, context };
}

async function boxOf(loc: Locator) {
  await expect(loc).toBeVisible();
  const box = await loc.boundingBox();
  expect(box, "element should have a bounding box").not.toBeNull();
  return box!;
}

async function expectSrOnly(loc: Locator) {
  await expect(loc).toHaveClass(/\bsr-only\b/);
  const style = await loc.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      position: cs.position,
      width: el.getBoundingClientRect().width,
      height: el.getBoundingClientRect().height,
      overflow: cs.overflow,
    };
  });
  expect(style.position).toBe("absolute");
  expect(style.width).toBeLessThanOrEqual(2);
  expect(style.height).toBeLessThanOrEqual(2);
  expect(style.overflow).toBe("hidden");
}

const STANDALONE_PAGES = [
  { path: "/settings/import", label: "Import from FreshBooks" },
  { path: "/settings/ai", label: "AI Categorization" },
  { path: "/settings/mcp", label: "AI Assistants & MCP" },
  { path: "/settings/webhooks", label: "Webhooks" },
  { path: "/settings/backups", label: "Backups" },
] as const;

test("owner sees the settings menu with the current page marked on all five standalone pages, profile, and OIDC", async ({
  page,
}) => {
  const pages = [
    ...STANDALONE_PAGES,
    { path: "/settings/oidc", label: "Single Sign-On (OIDC)" },
    { path: "/settings/profile", label: "Account Profile & Security" },
  ];
  for (const item of pages) {
    await page.goto(item.path);
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await expect(nav, `menu on ${item.path}`).toBeVisible();
    await expect(
      nav.locator('button[aria-current="page"]'),
      `current entry on ${item.path}`,
    ).toHaveText(item.label);
    await expect(page.locator("button.back-link", { hasText: "Settings" })).toBeVisible();
    await expect(nav.getByRole("button", { name: "Webhooks", exact: true })).toBeVisible();
    await expect(
      nav.getByRole("button", { name: "Single Sign-On (OIDC)", exact: true }),
    ).toBeVisible();
    await expect(nav.getByRole("button", { name: "Backups", exact: true })).toBeVisible();
  }
});

test("admin sees Webhooks but not Single Sign-On or Backups in the settings menu", async ({
  page,
  browser,
}) => {
  const { page: admin, context } = await signInAs(page, browser, "admin");
  try {
    for (const item of STANDALONE_PAGES.slice(0, 4)) {
      await admin.goto(item.path);
      const nav = admin.getByRole("navigation", { name: "Settings sections" });
      await expect(nav, `menu on ${item.path}`).toBeVisible();
      await expect(nav.locator('button[aria-current="page"]')).toHaveText(item.label);
      await expect(nav.getByRole("button", { name: "Webhooks", exact: true })).toBeVisible();
      await expect(
        nav.getByRole("button", { name: "Single Sign-On (OIDC)", exact: true }),
      ).toHaveCount(0);
      await expect(nav.getByRole("button", { name: "Backups", exact: true })).toHaveCount(0);
    }
    await admin.goto("/settings/backups");
    const nav = admin.getByRole("navigation", { name: "Settings sections" });
    await expect(nav).toBeVisible();
    await expect(nav.locator('button[aria-current="page"]')).toHaveCount(0);
    await expect(nav.getByRole("button", { name: "Backups", exact: true })).toHaveCount(0);
    await expect(admin.getByText(/Only the account owner can back up and restore/i)).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a non-admin with Settings access sees no Webhooks, Single Sign-On, or Backups in the menu", async ({
  page,
  browser,
}) => {
  const { page: manager, context } = await signInAs(page, browser, "manager", {
    modules: { settings: true },
  });
  try {
    for (const item of STANDALONE_PAGES.slice(0, 3)) {
      await manager.goto(item.path);
      const nav = manager.getByRole("navigation", { name: "Settings sections" });
      await expect(nav, `menu on ${item.path}`).toBeVisible();
      await expect(nav.locator('button[aria-current="page"]')).toHaveText(item.label);
      await expect(nav.getByRole("button", { name: "Webhooks", exact: true })).toHaveCount(0);
      await expect(
        nav.getByRole("button", { name: "Single Sign-On (OIDC)", exact: true }),
      ).toHaveCount(0);
      await expect(nav.getByRole("button", { name: "Backups", exact: true })).toHaveCount(0);
    }
    for (const denied of [
      { path: "/settings/webhooks", text: /Only owners and admins can manage webhooks/i },
      { path: "/settings/backups", text: /Only the account owner can back up and restore/i },
    ]) {
      await manager.goto(denied.path);
      const nav = manager.getByRole("navigation", { name: "Settings sections" });
      await expect(nav, `menu on ${denied.path}`).toBeVisible();
      await expect(nav.locator('button[aria-current="page"]')).toHaveCount(0);
      await expect(nav.getByRole("button", { name: "Webhooks", exact: true })).toHaveCount(0);
      await expect(
        nav.getByRole("button", { name: "Single Sign-On (OIDC)", exact: true }),
      ).toHaveCount(0);
      await expect(nav.getByRole("button", { name: "Backups", exact: true })).toHaveCount(0);
      await expect(manager.getByText(denied.text)).toBeVisible();
    }
  } finally {
    await context.close();
  }
});

test("a member without Settings access sees no menu on /settings/mcp", async ({
  page,
  browser,
}) => {
  const { page: employee, context } = await signInAs(page, browser, "employee");
  try {
    await employee.goto("/settings/mcp");
    await expect(employee.getByRole("heading", { name: "AI Assistants & MCP" })).toBeVisible();
    await expect(employee.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
    await expect(employee.locator("button.back-link", { hasText: "Settings" })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("at 390 px /settings/backups menu scrolls sideways to show Backups without scrolling the window", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/backups");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav, "menu on /settings/backups").toBeVisible();
  await expect(nav.locator('button[aria-current="page"]')).toHaveText("Backups");
  await expect
    .poll(() =>
      nav.evaluate((el) => {
        const cur = el.querySelector<HTMLElement>('[aria-current="page"]');
        if (!cur) return { ok: false, scrollLeft: el.scrollLeft, windowY: window.scrollY };
        const nr = el.getBoundingClientRect();
        const ar = cur.getBoundingClientRect();
        return {
          ok: ar.left >= nr.left - 1 && ar.right <= nr.right + 1,
          scrollLeft: el.scrollLeft,
          windowY: window.scrollY,
        };
      }),
    )
    .toMatchObject({ ok: true, windowY: 0 });
  expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual({
    x: 0,
    y: 0,
  });
  expect(await nav.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
});

test("at 390 px /settings/time-tracking menu scrolls sideways to show Time Tracking without scrolling the window", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/time-tracking");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav, "menu on /settings/time-tracking").toBeVisible();
  await expect(nav.locator('button[aria-current="page"]')).toHaveText("Time Tracking");
  await expect
    .poll(() =>
      nav.evaluate((el) => {
        const cur = el.querySelector<HTMLElement>('[aria-current="page"]');
        if (!cur) return { ok: false, scrollLeft: el.scrollLeft, windowY: window.scrollY };
        const nr = el.getBoundingClientRect();
        const ar = cur.getBoundingClientRect();
        return {
          ok: ar.left >= nr.left - 1 && ar.right <= nr.right + 1,
          scrollLeft: el.scrollLeft,
          windowY: window.scrollY,
        };
      }),
    )
    .toMatchObject({ ok: true, windowY: 0 });
  expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual({
    x: 0,
    y: 0,
  });
  expect(await nav.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
});

// Beside the menu these tables have less room than they need in a tablet or half-screen window.
test("at 1024 px the AI Categorization tables stay inside their cards", async ({ page }) => {
  const vendor = "EXAMPLE.COM*OFFICESUPPLIES";
  await page.route("**/api/expenses/ai/status", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        threshold: 85,
        pending: 0,
        counts: { applied: 0, suggested: 1, accepted: 0, rejected: 0, none: 0, failed: 0 },
        providers: [],
        problem: null,
      },
    }),
  );
  await page.route("**/api/expenses/ai/suggestions?*", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            expenseSourceId: "1",
            vendor,
            amount: "1234.56",
            currencyCode: "USD",
            date: "2026-12-01",
            probability: 0.6,
            status: "suggested",
          },
        ],
      },
    }),
  );
  await page.route("**/api/expenses/ai/test", (route) =>
    route.fulfill({
      json: {
        model: "example-model",
        sampled: 1,
        correct: 0,
        accuracy: 0,
        wouldAutoApply: 0,
        correctWhenAutoApplied: 0,
        averageMs: 100,
        items: [
          {
            vendor,
            actual: "Telecommunications",
            predicted: "Entertainment",
            probability: 0.6,
            correct: false,
          },
        ],
      },
    }),
  );
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/settings/ai");
  await page.getByRole("button", { name: "Test on 20 expenses" }).click();
  await expect(page.getByRole("cell", { name: "Telecommunications" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Skip" })).toBeVisible();
  for (const heading of ["Test on your data", "Review suggestions"]) {
    const card = page
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: heading }) });
    const last = card.getByRole("table").locator("tbody td").last();
    await last.scrollIntoViewIfNeeded();
    const cardBox = await boxOf(card);
    const lastBox = await boxOf(last);
    expect
      .soft(lastBox.x + lastBox.width, `${heading}: the last column can be reached in the card`)
      .toBeLessThanOrEqual(cardBox.x + cardBox.width);
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
    "the page doesn't scroll sideways",
  ).toBeLessThanOrEqual(0);
});

test("all Copy buttons on /settings/mcp share one size and keep it when showing Copied", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/settings/mcp");
  await page.getByRole("tab", { name: "Claude Code" }).click();
  await expect(page.locator("#mcp-tab-panel pre")).toBeVisible();

  const urlCopy = page
    .locator(":not(pre) > code", { hasText: "/api/mcp" })
    .locator("xpath=following-sibling::button")
    .first();
  const snippetCopy = page
    .locator("#mcp-tab-panel pre")
    .locator("xpath=following-sibling::button")
    .first();
  const promptCopy = page.getByRole("button", { name: /^Copy prompt:/ }).first();

  const beforeUrl = await boxOf(urlCopy);
  const beforeSnippet = await boxOf(snippetCopy);
  const beforePrompt = await boxOf(promptCopy);

  expect
    .soft(Math.abs(beforeUrl.width - beforeSnippet.width), "url vs snippet width")
    .toBeLessThanOrEqual(0.5);
  expect
    .soft(Math.abs(beforeUrl.height - beforeSnippet.height), "url vs snippet height")
    .toBeLessThanOrEqual(0.5);
  expect
    .soft(Math.abs(beforeUrl.width - beforePrompt.width), "url vs prompt width")
    .toBeLessThanOrEqual(0.5);
  expect
    .soft(Math.abs(beforeUrl.height - beforePrompt.height), "url vs prompt height")
    .toBeLessThanOrEqual(0.5);

  for (const [label, btn, before] of [
    ["url", urlCopy, beforeUrl],
    ["snippet", snippetCopy, beforeSnippet],
    ["prompt", promptCopy, beforePrompt],
  ] as const) {
    await btn.click();
    await expect(btn, `${label} switches to Copied`).toContainText("Copied");
    const after = await boxOf(btn);
    expect
      .soft(Math.abs(after.width - before.width), `${label} width stays fixed`)
      .toBeLessThanOrEqual(0.5);
    expect
      .soft(Math.abs(after.height - before.height), `${label} height stays fixed`)
      .toBeLessThanOrEqual(0.5);
  }
});

test("off-site backup destination buttons keep one size whichever is selected", async ({
  page,
}) => {
  await page.goto("/settings/backups");
  const group = page.getByRole("radiogroup", { name: "Backup destination" });
  const s3 = group.getByRole("radio", { name: "S3-compatible bucket" });
  const drive = group.getByRole("radio", { name: "Google Drive" });
  await expect(group).toBeVisible();

  const s3Before = await boxOf(s3);
  const driveBefore = await boxOf(drive);
  expect(Math.abs(s3Before.width - driveBefore.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(s3Before.height - driveBefore.height)).toBeLessThanOrEqual(0.5);

  await drive.click();
  await expect(drive).toHaveAttribute("aria-checked", "true");
  const s3After = await boxOf(s3);
  const driveAfter = await boxOf(drive);
  expect(Math.abs(s3After.width - driveAfter.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(s3After.height - driveAfter.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(driveAfter.width - driveBefore.width)).toBeLessThanOrEqual(0.5);
});

test("Select All and Clear match size and selection counts are sr-only on Settings and New Project", async ({
  page,
}) => {
  const s1 = await create(page, "services", { name: uniq("Design") });
  const s2 = await create(page, "services", { name: uniq("Build") });
  expect(s1.sourceId).toBeTruthy();
  expect(s2.sourceId).toBeTruthy();

  await page.goto("/settings/time-tracking");
  const selectAll = page.getByRole("button", { name: "Select All", exact: true });
  const clear = page.getByRole("button", { name: "Clear", exact: true });
  const selectAllBox = await boxOf(selectAll);
  const clearBox = await boxOf(clear);
  expect
    .soft(Math.abs(selectAllBox.width - clearBox.width), "Select All vs Clear width")
    .toBeLessThanOrEqual(0.5);
  expect
    .soft(Math.abs(selectAllBox.height - clearBox.height), "Select All vs Clear height")
    .toBeLessThanOrEqual(0.5);

  const count = page
    .getByRole("group", { name: "Default services for new projects" })
    .locator('[aria-live="polite"]');
  await expect(count).toHaveText("None selected");
  await expectSrOnly(count);

  await selectAll.click();
  await expect(count).toHaveText(/^\d+ selected$/);
  await expectSrOnly(count);
});

test("New Project hides None selected visually", async ({ page }) => {
  await create(page, "services", { name: uniq("Project svc") });
  await page.goto("/projects/new");
  const projectCount = page
    .getByRole("group", { name: "Services", exact: true })
    .locator('[aria-live="polite"]');
  await expect(projectCount).toHaveText("None selected");
  await expectSrOnly(projectCount);
});

test("Default Hourly Rate heading on /settings/time-tracking has the same spacing as Time Rounding", async ({
  page,
}) => {
  await page.goto("/settings/time-tracking");
  await expect(page.getByRole("heading", { name: "Default Hourly Rate" })).toBeVisible();
  const gaps = await page.evaluate(() => {
    const h2 = (text: string) =>
      [...document.querySelectorAll("h2")].find((el) => el.textContent?.trim() === text);
    const rounding = h2("Time Rounding");
    const rate = h2("Default Hourly Rate");
    if (!rounding || !rate) return null;
    const roundGrid = rounding.nextElementSibling?.nextElementSibling;
    const weekGrid = rounding.previousElementSibling;
    return {
      beforeRounding: weekGrid
        ? rounding.getBoundingClientRect().top - weekGrid.getBoundingClientRect().bottom
        : 0,
      beforeRate: roundGrid
        ? rate.getBoundingClientRect().top - roundGrid.getBoundingClientRect().bottom
        : 0,
    };
  });
  expect(gaps).not.toBeNull();
  expect(gaps!.beforeRate).toBeGreaterThanOrEqual(gaps!.beforeRounding - 1);
});

// Section groups of the /settings cards. Color is only an extra cue beside the card titles.
const CARD_GROUPS = [
  ["Basic Information", "Tax and Financial Information", "Brand Appearance"],
  [
    "Online Payments",
    "Payment Options",
    "Reminders & Late Fees",
    "Invoices",
    "Recurring Templates",
  ],
  ["Email Customization", "Notifications"],
  ["Expenses", "Time Tracking", "Accounting"],
  ["Import from FreshBooks", "AI Categorization", "AI Assistants & MCP", "Webhooks", "Plugins"],
  ["Single Sign-On (OIDC)", "Backups"],
];

test("settings card icons have one color per section group, in light and dark", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/settings");
  const cards = page.locator(".settings-hub-grid").getByRole("link");

  /** Each card icon's rendered outline color, by card title. */
  const read = async () => {
    const colors: Record<string, string | undefined> = {};
    for (const title of CARD_GROUPS.flat()) {
      const icon = cards
        .filter({ has: page.getByRole("heading", { name: title, exact: true }) })
        .locator("svg");
      await expect(icon, title).toHaveAttribute("aria-hidden", "true");
      colors[title] = await icon.evaluate((svg) =>
        [...svg.querySelectorAll("*")]
          .map((el) => getComputedStyle(el).stroke)
          .find((stroke) => stroke !== "none"),
      );
      expect(colors[title], `${title} has an outline color`).toBeTruthy();
    }
    return colors;
  };

  const light = await read();
  await page.getByRole("button", { name: "Account menu" }).click();
  const darkTheme = page
    .getByRole("radiogroup", { name: "Color theme" })
    .getByRole("radio", { name: "Dark" });
  await darkTheme.click();
  await expect(darkTheme).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  const dark = await read();

  for (const [theme, colors] of Object.entries({ light, dark })) {
    for (const [first, ...rest] of CARD_GROUPS) {
      for (const title of rest) {
        expect.soft(colors[title], `${theme}: ${title} matches ${first}`).toBe(colors[first]);
      }
    }
    expect
      .soft(new Set(CARD_GROUPS.map(([first]) => colors[first])).size, `${theme}: group colors`)
      .toBe(CARD_GROUPS.length);
  }
  for (const title of CARD_GROUPS.flat()) {
    expect.soft(dark[title], `${title} changes with the theme`).not.toBe(light[title]);
  }
});

test("clicking another section in the settings menu keeps the unsaved-changes prompt", async ({
  browser,
}) => {
  const context = await browser.newContext({ storageState: OWNER_STATE });
  const page = await context.newPage();
  let promptMessage = "";
  page.on("dialog", (d) => {
    promptMessage = d.message();
    void d.dismiss();
  });
  try {
    await page.goto("/settings/invoices");
    await page.getByRole("button", { name: /^Payment terms/ }).click();
    await page.getByRole("option", { name: "Net 15" }).click();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await nav.getByRole("button", { name: "Time Tracking", exact: true }).click();
    await expect.poll(() => promptMessage).toContain("haven't been saved");
    await expect(page).toHaveURL(/\/settings\/invoices$/);
  } finally {
    await context.close();
  }
});
