import { expect, test, uniq } from "./helpers";
import { newLogin } from "./business-helpers";

/**
 * Passkeys (#1495, docs/two-factor-and-passkeys.md): add one in My Account, sign in with it, rename
 * and remove it. Chrome's virtual authenticator (DevTools protocol) plays the phone or laptop.
 */
test("a passkey added in My Account signs in without the password", async ({ page, browser }) => {
  const person = await newLogin(page, browser, { role: "employee", businessId: "primary" });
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

    await me.goto("/account");
    const section = me.locator("section").filter({ hasText: "Passkeys" });
    await expect(section).toContainText("No passkeys yet.");
    const name = uniq("Work laptop");
    await section.getByLabel("New passkey name").fill(name);
    await section.getByRole("button", { name: "Add a passkey" }).click();
    const confirm = me.getByRole("dialog", { name: "Add a passkey" });
    await confirm.getByLabel("Your password").fill(person.password);
    await confirm.getByRole("button", { name: "Continue" }).click();
    await expect(me.getByText("Passkey added")).toBeVisible();
    await expect(section).toContainText(name);

    // Signed out, the passkey signs in with no password and no code.
    await person.context.clearCookies();
    await me.goto("/login");
    const menu = me.getByRole("button", { name: "Account menu" });
    await expect(me.getByRole("heading", { name: "Sign in" }).or(menu)).toBeVisible();
    // The browser may already have offered it in the email field's autofill.
    if (!(await menu.isVisible()))
      await me
        .getByRole("button", { name: "Sign in with a passkey" })
        .click({ timeout: 5_000 })
        .catch(() => {});
    await expect(menu).toBeVisible();

    // Rename it, then remove it (the confirmation is accepted by newLogin's dialog handler).
    await me.goto("/account");
    const renamed = uniq("Phone");
    await section.getByRole("button", { name: "Rename" }).click();
    await section.getByLabel("Passkey name", { exact: true }).fill(renamed);
    await section.getByRole("button", { name: "Save" }).click();
    await expect(section).toContainText(renamed);
    await section.getByRole("button", { name: "Remove" }).click();
    await expect(me.getByText("Passkey removed")).toBeVisible();
    await expect(section).toContainText("No passkeys yet.");
  } finally {
    await person.context.close();
  }
});

/**
 * A browser that says it can offer passkeys in the email field's autofill and then declines the
 * request (NotSupportedError) while the person is typing their password: nothing they asked for
 * failed, so nothing is shown and the cursor stays put. The same answer to the passkey button is
 * shown. The browser's answers are stand-ins; the sign-in itself is the real one.
 */
test("a browser declining passkey autofill doesn't interrupt typing a password", async ({
  page,
  browser,
}) => {
  const person = await newLogin(page, browser, { role: "admin" });
  try {
    const me = person.page;
    await person.context.clearCookies();
    await me.addInitScript(() => {
      const unsupported = () =>
        new DOMException("The operation is not supported.", "NotSupportedError");
      PublicKeyCredential.isConditionalMediationAvailable = async () => true;
      // Autofill (conditional) requests wait for the test to decline them; a requested one is
      // declined at once. Neither ever answers with a credential.
      navigator.credentials.get = (options) =>
        options?.mediation === "conditional"
          ? new Promise((_, reject) =>
              Object.assign(window, { declinePasskeyAutofill: () => reject(unsupported()) }),
            )
          : Promise.reject(unsupported());
    });
    await me.goto("/login");
    const form = me.locator("form").filter({ hasText: "Sign in" });
    const email = form.getByLabel("Email or username");
    const password = form.getByLabel("Password");
    const typed = person.password.slice(0, 8);

    // The page is waiting on autofill (or there'd be nothing to decline), and they're mid-password.
    await me.waitForFunction(() => "declinePasskeyAutofill" in window);
    await email.fill(person.email);
    await password.click();
    await password.pressSequentially(typed);
    await expect(password).toBeFocused();

    // Declined now; two frames later the page has handled it and drawn whatever it was going to.
    await me.evaluate(async () => {
      (window as unknown as { declinePasskeyAutofill: () => void }).declinePasskeyAutofill();
      await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
    });
    // The rest goes wherever the cursor is.
    await me.keyboard.type(person.password.slice(typed.length));
    await expect(password).toBeFocused();
    await expect(email).toHaveValue(person.email);
    await expect(password).toHaveValue(person.password);
    await expect(form.getByRole("alert")).toHaveCount(0);

    // Asked for with the button, the same refusal is shown.
    await form.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(form.getByRole("alert")).toHaveText("The operation is not supported.");

    // And what they typed signs them in.
    await form.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(me.getByRole("button", { name: "Account menu" })).toBeVisible();
  } finally {
    await person.context.close();
  }
});
