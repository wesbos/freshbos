import type { Page } from "@playwright/test";
import { clientFromOwnAddress } from "./client-helpers";
import { createBusiness } from "./business-helpers";
import {
  api,
  create,
  createClient,
  expect,
  signInToPortal,
  simulatedEmailsSince,
  test,
  uniq,
} from "./helpers";

/**
 * Agreements: written and sent for e-signature, signed or declined by the client through the link
 * emailed to them, and an empty agreement that can't be sent.
 */

async function agreement(page: Page, sourceId: string) {
  return (await api(page, "GET", `/api/agreements/${sourceId}`)).data;
}

/**
 * The signing link emailed for the agreement titled `title`. The invite goes straight to the
 * (simulated) mailbox, so the link is read there; the title makes it this test's.
 */
async function signingLink(title: string, since: number): Promise<string> {
  let link: string | undefined;
  await expect
    .poll(() => {
      link = simulatedEmailsSince(since)
        .filter((text) => text.includes(`"${title}"`))
        .map((text) => /https?:\/\/\S+\/sign\/\S+/.exec(text)?.[0])
        .find(Boolean);
      return link;
    })
    .toBeTruthy();
  return link!;
}

test("an agreement is written, sent, and signed by the client through the emailed link", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const clientPath = `/api/resources/clients/${client.sourceId}`;
  await api(page, "PUT", clientPath, { poNumber: "PO-SIGN-1560" });
  const title = uniq("Website services agreement");

  await page.goto("/agreements/new");
  await expect(page.getByRole("heading", { name: "New agreement", level: 1 })).toBeVisible();
  await page.getByRole("textbox", { name: "Title" }).fill(title);
  const text = page.getByRole("textbox", { name: "Agreement text" });
  await text.click();
  await text.pressSequentially("The designer builds a five-page website for {{client.name}}.");
  await page.getByRole("combobox", { name: /^Client/ }).click();
  await page.getByRole("combobox", { name: "Search clients" }).fill(client.organization);
  await page.getByRole("option").filter({ hasText: client.organization }).first().click();
  await page.getByRole("button", { name: "Add the client's contacts" }).click();
  await expect(page.getByRole("textbox", { name: "Signer 1 email" })).toHaveValue(client.email);
  await expect(page.getByRole("textbox", { name: "PO Number" })).toHaveValue("PO-SIGN-1560");
  // The default changes elsewhere: what the sender was shown is still what gets sent.
  await api(page, "PUT", clientPath, { poNumber: "PO-CHANGED-1560" });

  const since = Date.now() - 1000;
  await page.getByRole("button", { name: "Save and send" }).click();
  await expect(page.getByText("Agreement sent for signature").first()).toBeVisible();
  await expect(page).toHaveURL(/\/agreements\/[^/]+$/);
  const sourceId = page.url().split("/").pop()!;
  expect((await agreement(page, sourceId)).status).toBe("sent");

  // The client opens the emailed link, signed out, and signs with their typed name.
  const link = await signingLink(title, since);
  const signer = await clientFromOwnAddress(browser);
  await signer.page.goto(link);
  const main = signer.page.getByRole("main");
  await expect(main).toContainText(title);
  // The merge field is filled in with the client's name.
  await expect(main).toContainText(`for ${client.organization}`);
  await expect(main).toContainText("PO-SIGN-1560");
  await expect(main).not.toContainText("PO-CHANGED-1560");
  const name = signer.page.getByRole("textbox", { name: "Type your full name" });
  await expect(name).not.toHaveValue("");
  await name.clear();
  await signer.page.getByRole("button", { name: "Sign", exact: true }).click();
  await expect(main.getByRole("alert")).toHaveText("Type your full name first.");
  await expect(name).toHaveValue("");
  await name.fill("Jane Client");
  await signer.page.getByRole("checkbox", { name: /legal equivalent of my handwritten/ }).check();
  await signer.page.getByRole("button", { name: "Sign", exact: true }).click();
  await expect(main).toContainText(/You signed this agreement on|Everyone signed this agreement/);
  await signer.context.close();

  // Everyone signed and no countersignature was asked for: it's complete.
  await expect.poll(async () => (await agreement(page, sourceId)).status).toBe("completed");
  await page.reload();
  await expect(page.getByRole("link", { name: "Download signed PDF" })).toBeVisible();
  await expect(page.getByRole("main")).toContainText("Jane Client");
  await expect(page.getByRole("main")).toContainText("PO-SIGN-1560");
  await expect(page.getByRole("main")).not.toContainText("PO-CHANGED-1560");
});

test("a new agreement's PO number follows the client and project until one is typed (#1560)", async ({
  page,
}) => {
  const client = await create(page, "clients", {
    organization: uniq("Acme PO"),
    poNumber: "PO-CLIENT-1",
  });
  const project = await create(page, "projects", {
    title: uniq("PO project"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    rate: "100",
    poNumber: "PO-PROJECT-1",
  });
  const pickProject = async (title: string) => {
    await page.getByRole("button", { name: /^Project / }).click();
    await page.getByRole("textbox", { name: "Search options" }).fill(title);
    await page.getByRole("option", { name: title, exact: true }).click();
  };

  await page.goto("/agreements/new");
  await page.getByRole("textbox", { name: "Title" }).fill(uniq("PO agreement"));
  const po = page.getByRole("textbox", { name: "PO Number" });
  await page.getByRole("combobox", { name: /^Client/ }).click();
  await page.getByRole("combobox", { name: "Search clients" }).fill(client.organization);
  await page.getByRole("option").filter({ hasText: client.organization }).click();
  await expect(po).toHaveValue("PO-CLIENT-1");
  await pickProject(project.title);
  await expect(po).toHaveValue("PO-PROJECT-1");
  await pickProject("None");
  await expect(po).toHaveValue("PO-CLIENT-1");

  await po.fill("PO-TYPED-1");
  await pickProject(project.title);
  await expect(po).toHaveValue("PO-TYPED-1");
  await pickProject("None");
  await expect(po).toHaveValue("PO-TYPED-1");

  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page).toHaveURL(/\/agreements\/(?!new$)[^/]+$/);
  const sourceId = page.url().split("/").pop()!;
  expect((await agreement(page, sourceId)).poNumber).toBe("PO-TYPED-1");

  // Cleared on the saved draft, it reopens blank rather than taking the client's default.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await po.clear();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page).toHaveURL(`/agreements/${sourceId}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(po).toHaveValue("");
});

test("a portal signer can clear and replace the name even when the agreement refreshes", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const { data: created } = await api(page, "POST", "/api/agreements", {
    title: uniq("Design agreement"),
    bodyHtml: "<p>Design a logo.</p>",
    clientSourceId: client.sourceId,
    signers: [{ name: "J. Client", email: client.email }],
  });
  await api(page, "POST", `/api/agreements/${created.sourceId}/send`, {});
  const { page: signer, context } = await clientFromOwnAddress(browser);
  await signInToPortal(signer, client.email);
  const path = `/portal/agreements/${created.sourceId}`;
  await signer.goto(path);
  const name = signer.getByRole("textbox", { name: "Type your full name" });
  await expect(name).toHaveValue("J. Client");
  await name.clear();
  const refresh = signer.waitForResponse(`**/api${path}`);
  await signer.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  });
  await refresh;
  await expect(name).toHaveValue("");
  await name.fill("Jane Client");
  await signer.getByRole("checkbox", { name: /legal equivalent of my handwritten/ }).check();
  await signer.getByRole("button", { name: "Sign", exact: true }).click();
  await expect(signer.getByRole("main")).toContainText("Everyone signed this agreement");
  expect((await agreement(page, created.sourceId)).signers[0].signature.text).toBe("Jane Client");
  await context.close();
});

test("an expired portal agreement returns to the same business's sign-in page", async ({
  page,
  browser,
}) => {
  const business = await createBusiness(page, uniq("Design studio"));
  const { page: signer, context } = await clientFromOwnAddress(browser);
  await signer.goto(`/portal/agreements/expired?business=${business}`);
  await expect(signer).toHaveURL(`/portal?business=${business}`);
  await expect(signer.getByLabel("Email")).toBeVisible();
  await context.close();
});

test("the client declines an agreement, with a reason", async ({ page, browser }) => {
  const client = await createClient(page);
  const title = uniq("Retainer agreement");
  const { data: created } = await api(page, "POST", "/api/agreements", {
    title,
    bodyHtml: "<p>A monthly retainer of ten hours.</p>",
    clientSourceId: client.sourceId,
    signers: [{ name: "Jane Client", email: client.email }],
  });
  const since = Date.now() - 1000;
  await api(page, "POST", `/api/agreements/${created.sourceId}/send`, {});

  const link = await signingLink(title, since);
  const signer = await clientFromOwnAddress(browser);
  await signer.page.goto(link);
  const main = signer.page.getByRole("main");
  await expect(main).toContainText("A monthly retainer of ten hours.");
  await signer.page.getByRole("button", { name: "Decline", exact: true }).click();
  await signer.page.getByLabel("Reason (optional)").fill("The hours don't fit our plans.");
  await signer.page.getByRole("button", { name: "Decline agreement" }).click();
  await expect(main).toContainText("You declined this agreement.");
  await expect(signer.page.getByRole("button", { name: "Sign", exact: true })).toHaveCount(0);
  await signer.context.close();

  await expect.poll(async () => (await agreement(page, created.sourceId)).status).toBe("declined");
  await page.goto(`/agreements/${created.sourceId}`);
  await expect(page.getByRole("main")).toContainText("The hours don't fit our plans.");
});

test("an agreement with no text can't be sent", async ({ page }) => {
  const client = await createClient(page);
  const title = uniq("Empty agreement");

  await page.goto("/agreements/new");
  await page.getByRole("textbox", { name: "Title" }).fill(title);
  await page.getByRole("button", { name: "Add signer" }).click();
  await page.getByRole("textbox", { name: "Signer 1 name" }).fill("Jane Client");
  await page.getByRole("textbox", { name: "Signer 1 email" }).fill(client.email);
  await page.getByRole("button", { name: "Save and send" }).click();
  // Saved as a draft, but not sent.
  await expect(
    page.getByText("Saved, but not sent: Write the agreement first.").first(),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/agreements\/[^/]+$/);
  const sourceId = page.url().split("/").pop()!;
  expect((await agreement(page, sourceId)).status).toBe("draft");

  // Send for signature on the draft is refused the same way.
  await page.getByRole("button", { name: "Send for signature" }).click();
  await expect(page.getByText(/Write the agreement first\./).last()).toBeVisible();
  expect((await agreement(page, sourceId)).status).toBe("draft");
  await api(page, "POST", `/api/agreements/${sourceId}/send`, {}, { expectStatus: 400 });
});

test("blank template names and agreement titles are refused, and deleted items can be restored (#1074, #1089)", async ({
  page,
}) => {
  let lastDialog = "";
  page.removeAllListeners("dialog");
  page.on("dialog", (d) => {
    lastDialog = d.message();
    void d.accept();
  });

  // Blank template name shows inline error, clears on input, and deleted template can be restored.
  const tplName = uniq("Standard NDA");
  await page.goto("/agreements");
  await page.getByRole("tab", { name: /Templates/ }).click();
  await page.getByRole("button", { name: "New template", exact: true }).click();
  await page.getByRole("button", { name: "Save template", exact: true }).click();
  const tplInput = page.getByRole("textbox", { name: "Template name" });
  await expect(tplInput).toHaveAttribute("aria-invalid", "true");
  await expect(tplInput).toHaveAccessibleDescription(/Enter a template name/);
  await tplInput.fill(tplName);
  await expect(tplInput).not.toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Save template", exact: true }).click();
  const tplRow = page.getByRole("row", { name: new RegExp(tplName) });
  await expect(tplRow).toBeVisible();

  await tplRow.click();
  lastDialog = "";
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(() => lastDialog).toContain("You can restore it later from Deleted templates.");
  await expect(tplRow).toHaveCount(0);
  await page.getByRole("button", { name: "View deleted templates", exact: true }).click();
  await expect(tplRow).toBeVisible();
  await tplRow.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(tplRow).toHaveCount(0);
  await page.getByRole("button", { name: "Back to active templates", exact: true }).click();
  await expect(tplRow).toBeVisible();

  // Blank agreement title shows inline error, clears on input, and deleted agreement can be restored.
  const agrTitle = uniq("Restorable draft agreement");
  await page.goto("/agreements/new");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  const titleInput = page.getByRole("textbox", { name: "Title" });
  await expect(titleInput).toHaveAttribute("aria-invalid", "true");
  await expect(titleInput).toHaveAccessibleDescription(/Enter an agreement title/);
  await titleInput.fill(agrTitle);
  await expect(titleInput).not.toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page).toHaveURL(/\/agreements\/[^/]+$/);

  lastDialog = "";
  await page.getByRole("button", { name: "Delete agreement", exact: true }).click();
  await expect
    .poll(() => lastDialog)
    .toContain("You can restore it later from Deleted agreements.");
  await expect(page).toHaveURL(/\/agreements$/);
  const agrRow = page.getByRole("row", { name: new RegExp(agrTitle) });
  await page.getByRole("button", { name: "View deleted agreements", exact: true }).click();
  await expect(agrRow).toBeVisible();
  await agrRow.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(agrRow).toHaveCount(0);
  await page.getByRole("button", { name: "Back to active agreements", exact: true }).click();
  await expect(agrRow).toBeVisible();
});
