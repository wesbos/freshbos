import type { Page } from "@playwright/test";
import { expect, test, uniq } from "./helpers";
import { newLogin } from "./business-helpers";

/**
 * Passkeys in the Your account window and in the public demo (#1516). Adding, signing in with,
 * renaming and removing one in My Account is covered by passkeys.spec.ts.
 */
async function openAccountWindow(page: Page) {
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Your account" }).click();
  return page.getByRole("dialog", { name: "Your account" });
}

test("a passkey is added, renamed and removed in the Your account window", async ({
  page,
  browser,
}) => {
  const person = await newLogin(page, browser, { role: "employee" });
  try {
    const me = person.page;
    const cdp = await person.context.newCDPSession(me);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    await me.goto("/");
    const account = await openAccountWindow(me);
    await expect(account.getByText("No passkeys yet.")).toBeVisible();
    const name = uniq("Work laptop");
    await account.getByLabel("New passkey name").fill(name);
    await account.getByRole("button", { name: "Add a passkey" }).click();

    const confirm = me.getByRole("dialog", { name: "Add a passkey" });
    const proceed = confirm.getByRole("button", { name: "Continue" });
    await expect(proceed).toBeDisabled();
    await confirm.getByLabel("Your password").fill(person.password);
    await proceed.click();
    await expect(me.getByText("Passkey added")).toBeVisible();
    await expect(confirm).toBeHidden();
    // The second dialog is gone and the window under it is still there.
    await expect(account).toBeVisible();
    await expect(account.getByText(name)).toBeVisible();

    const renamed = uniq("Phone");
    await account.getByRole("button", { name: "Rename", exact: true }).click();
    await account.getByLabel("Passkey name", { exact: true }).fill(renamed);
    await account.getByRole("button", { name: "Save", exact: true }).click();
    await expect(account.getByText(renamed)).toBeVisible();

    // newLogin's dialog handler accepts the confirmation.
    await account.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(me.getByText("Passkey removed")).toBeVisible();
    await expect(account.getByText("No passkeys yet.")).toBeVisible();
  } finally {
    await person.context.close();
  }
});

const DEMO_PLACES = {
  "My Account": async (page: Page) => {
    await page.goto("/account");
    return page.getByRole("main");
  },
  "the Your account window": async (page: Page) => {
    await page.goto("/settings");
    return openAccountWindow(page);
  },
};

for (const [place, open] of Object.entries(DEMO_PLACES)) {
  test(`${place} says passkeys aren't available in the demo, without asking`, async ({ page }) => {
    const passkeyCalls: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/auth/passkey/")) passkeyCalls.push(pathname);
    });
    // The real session, marked as a demo visitor's.
    await page.route(
      (url) => url.pathname === "/api/auth/session",
      async (route) => {
        const response = await route.fetch();
        const session = await response.json();
        await route.fulfill({
          response,
          json: { ...session, demo: { expiresAt: Date.now() + 3_600_000 } },
        });
      },
    );

    const area = await open(page);
    await expect(area.getByText("Passkeys aren't available in the demo.")).toBeVisible();
    await expect(area.getByRole("button", { name: "Add a passkey" })).toHaveCount(0);
    await expect(area.getByLabel("New passkey name")).toHaveCount(0);
    expect(passkeyCalls).toEqual([]);
    // A session check may still be on its way through the route as the test ends.
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
}
