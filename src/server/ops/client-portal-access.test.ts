/**
 * Client portal sign-in and restricted-contact checks:
 * - Active team member emails cannot receive portal sign-in links, portal invites, or hold portal
 *   sessions, even if listed on a client or contact.
 * - Client or contact emails added or changed by a non-admin (e.g. a manager) are marked
 *   `portalRestricted` and cannot sign into the client portal.
 * - `portalRestricted` is preserved across ordinary owner/admin client saves (e.g. phone edits),
 *   contacts-array saves, ordinary contact edits, and client merges.
 * - Non-owner admins cannot lift `portalRestricted`; only an explicit owner action clears it.
 * Fictional data only.
 */
import { describe, expect, it } from "vite-plus/test";
import { storeSavedCard } from "../payments/saved-cards";
import { resetDurableRateLimit } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { createClientPortalSession } from "../services/client-portal-store";
import { writeSettingsSection } from "../settings-store";
import { setup } from "./client-portal-test-setup";

describe("client portal team-email and non-admin contact checks", () => {
  it("never sends portal links or accepts sessions for active team member emails", async () => {
    const s = await setup();
    const { t, sent, browser } = s;

    const manager = createTeamMemberRecord(
      t.db,
      { email: "morgan@example.com", firstName: "Morgan", role: "manager" },
      { status: "Active" },
    );
    const managerCookie = t.sessionCookie(manager.userSourceId);

    // Manager adds their own team email as a contact on Acme.
    t.setCookie(managerCookie);
    const added = await t.request("POST", "/api/resources/clientContacts", {
      clientSourceId: "c-acme",
      firstName: "Morgan",
      email: "morgan@example.com",
    });
    expect(added.status).toBe(201);

    // Requesting a portal sign-in link for a team email returns the generic answer and sends nothing.
    const b = browser();
    const beforeSent = sent.length;
    const req = await b.call("POST", "/api/portal/request-link", { email: "morgan@example.com" });
    expect(req.status).toBe(200);
    expect(sent.length).toBe(beforeSent);

    // Even if a portal session row existed for a team member's email, activeClientFor rejects it.
    const rawSession = createClientPortalSession(t.sqlite, "c-acme", "morgan@example.com", "test");
    b.cookie = `freshbos_client_portal=${encodeURIComponent(rawSession.token)}`;
    const sess = await b.call("GET", "/api/portal/session");
    expect(sess.status).toBe(200);
    expect(sess.json.authenticated).toBe(false);

    // An account holder in the portal cannot invite a business team member to the client team.
    const holder = await s.signIn("ap@acme.example.com");
    const teamInv = await holder.call("POST", "/api/portal/team", {
      email: "morgan@example.com",
      name: "Morgan",
    });
    expect(teamInv.status).toBe(400);

    // Staff portal-invite refuses when a client's email matches an active team member.
    t.setCookie(s.staffCookie);
    const teamClient = (
      await t.request("POST", "/api/resources/clients", {
        organization: "Internal Test",
        email: "morgan@example.com",
      })
    ).json.data;
    const inviteRes = await t.request("POST", `/api/clients/${teamClient.sourceId}/portal-invite`);
    expect(inviteRes.status).toBe(400);
  });

  it("blocks portal access for manager-added contacts and preserves portalRestricted across saves and merges until explicitly lifted by the owner", async () => {
    const s = await setup();
    const { t, sent, browser } = s;

    writeSettingsSection(t.db, "payments", { stripe: true });
    storeSavedCard(t.db, "c-acme", {
      customerId: "cus_acme",
      paymentMethodId: "pm_acme_saved",
      brand: "visa",
      last4: "4242",
      expMonth: 12,
      expYear: 2032,
    });

    const admin = createTeamMemberRecord(
      t.db,
      { email: "ada@example.com", firstName: "Ada", role: "admin" },
      { status: "Active" },
    );
    const manager = createTeamMemberRecord(
      t.db,
      { email: "morgan@example.com", firstName: "Morgan", role: "manager" },
      { status: "Active" },
    );
    const adminCookie = t.sessionCookie(admin.userSourceId);
    const managerCookie = t.sessionCookie(manager.userSourceId);

    const expectBlockedFromPortal = async (email: string, clientSourceId: string) => {
      resetDurableRateLimit(t.sqlite, `portal-link-email:${email.toLowerCase()}`);
      const b = browser();
      const before = sent.length;
      const req = await b.call("POST", "/api/portal/request-link", { email });
      expect(req.status).toBe(200);
      expect(sent.length).toBe(before);

      const rawSession = createClientPortalSession(t.sqlite, clientSourceId, email, "test");
      b.cookie = `freshbos_client_portal=${encodeURIComponent(rawSession.token)}`;
      const sess = await b.call("GET", "/api/portal/session");
      expect(sess.status).toBe(200);
      expect(sess.json.authenticated).toBe(false);
    };

    // Manager adds an outside email as a secondary contact on Acme.
    t.setCookie(managerCookie);
    const addedContact = await t.request("POST", "/api/resources/clientContacts", {
      clientSourceId: "c-acme",
      firstName: "Outside",
      email: "outside-contact@example.org",
    });
    expect(addedContact.status).toBe(201);
    const contactId = addedContact.json.data.sourceId as string;

    // Restricted contact cannot sign into the portal.
    await expectBlockedFromPortal("outside-contact@example.org", "c-acme");

    // 1. Owner saving a phone change on the client does NOT clear portalRestricted.
    t.setCookie(s.staffCookie);
    expect(
      (await t.request("PUT", "/api/resources/clients/c-acme", { phone: "555-0100" })).status,
    ).toBe(200);
    await expectBlockedFromPortal("outside-contact@example.org", "c-acme");

    // Ordinary owner contact edit without explicit lift also does NOT clear portalRestricted.
    expect(
      (
        await t.request("PUT", `/api/resources/clientContacts/${contactId}`, {
          firstName: "Renamed",
        })
      ).status,
    ).toBe(200);
    await expectBlockedFromPortal("outside-contact@example.org", "c-acme");

    // 2. Owner or admin saving the client with a contacts array does NOT clear portalRestricted.
    for (const cookie of [s.staffCookie, adminCookie]) {
      t.setCookie(cookie);
      const saved = await t.request("PUT", "/api/resources/clients/c-acme", {
        contacts: [
          { sourceId: "ct-1", firstName: "Sam", email: "Sam@Acme.example.com" },
          {
            sourceId: contactId,
            firstName: "Still Restricted",
            email: "outside-contact@example.org",
          },
        ],
      });
      expect(saved.status).toBe(200);
      await expectBlockedFromPortal("outside-contact@example.org", "c-acme");
    }

    // Even saving the contacts array without sourceId preserves portalRestricted by email match.
    t.setCookie(s.staffCookie);
    expect(
      (
        await t.request("PUT", "/api/resources/clients/c-acme", {
          contacts: [
            { sourceId: "ct-1", firstName: "Sam", email: "Sam@Acme.example.com" },
            { firstName: "No Id", email: "outside-contact@example.org" },
          ],
        })
      ).status,
    ).toBe(200);
    await expectBlockedFromPortal("outside-contact@example.org", "c-acme");

    // Fetch current contact id after contacts-array replacement.
    const acmeContacts = (await t.request("GET", "/api/resources/clients/c-acme")).json.data
      .contacts as Array<{ sourceId: string; email: string }>;
    const currentContactId = acmeContacts.find(
      (c) => c.email.toLowerCase() === "outside-contact@example.org",
    )!.sourceId;

    // 3. Merging clients does NOT clear portalRestricted (for both secondary contacts and dup primary email).
    t.setCookie(managerCookie);
    const mgrDup = (
      await t.request("POST", "/api/resources/clients", {
        organization: "Manager Added Dup",
        email: "dup-restricted@example.org",
      })
    ).json.data;
    expect(mgrDup.sourceId).toBeTruthy();

    t.setCookie(s.staffCookie);
    const mergeRes = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: mgrDup.sourceId,
    });
    expect(mergeRes.status).toBe(200);
    await expectBlockedFromPortal("outside-contact@example.org", "c-acme");
    await expectBlockedFromPortal("dup-restricted@example.org", "c-acme");

    // 4. Non-owner admin attempting the explicit lift is refused (403) and restriction stays intact.
    t.setCookie(adminCookie);
    expect(
      (
        await t.request("PUT", `/api/resources/clientContacts/${currentContactId}`, {
          portalRestricted: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await t.request("PUT", "/api/resources/clients/c-acme", {
          contacts: [
            {
              sourceId: currentContactId,
              firstName: "No Id",
              email: "outside-contact@example.org",
              portalRestricted: false,
            },
          ],
        })
      ).status,
    ).toBe(403);
    await expectBlockedFromPortal("outside-contact@example.org", "c-acme");

    // 5. Owner performing the explicit lift clears portalRestricted and allows portal access.
    t.setCookie(s.staffCookie);
    expect(
      (
        await t.request("PUT", `/api/resources/clientContacts/${currentContactId}`, {
          portalRestricted: false,
        })
      ).status,
    ).toBe(200);
    resetDurableRateLimit(t.sqlite, "portal-link-email:outside-contact@example.org");
    const liftedBrowser = await s.signIn("outside-contact@example.org");
    expect((await liftedBrowser.call("GET", "/api/portal/session")).json).toMatchObject({
      authenticated: true,
      canManageTeam: true,
    });
  });

  it("restricts primary client email changes by a manager and preserves existing owner contacts", async () => {
    const s = await setup();
    const { t, sent, browser } = s;

    const admin = createTeamMemberRecord(
      t.db,
      { email: "ada-primary@example.com", firstName: "Ada", role: "admin" },
      { status: "Active" },
    );
    const manager = createTeamMemberRecord(
      t.db,
      { email: "morgan-primary@example.com", firstName: "Morgan", role: "manager" },
      { status: "Active" },
    );
    const adminCookie = t.sessionCookie(admin.userSourceId);
    const managerCookie = t.sessionCookie(manager.userSourceId);

    // Manager updates Acme's primary email and Globex's phone only.
    t.setCookie(managerCookie);
    expect(
      (
        await t.request("PUT", "/api/resources/clients/c-acme", {
          email: "outside-primary@example.org",
        })
      ).status,
    ).toBe(200);
    expect(
      (await t.request("PUT", "/api/resources/clients/c-globex", { phone: "555-0199" })).status,
    ).toBe(200);

    // Globex's unchanged owner-created email keeps full portal access.
    const globexHolder = await s.signIn("billing@globex.example.com");
    expect((await globexHolder.call("GET", "/api/portal/session")).json).toMatchObject({
      authenticated: true,
      canManageTeam: true,
    });

    // Manager-changed primary email on Acme is blocked from portal sign-in.
    const before = sent.length;
    await browser().call("POST", "/api/portal/request-link", {
      email: "outside-primary@example.org",
    });
    expect(sent.length).toBe(before);

    // Owner changing Acme's phone does NOT clear portalRestricted on the primary email.
    t.setCookie(s.staffCookie);
    expect(
      (await t.request("PUT", "/api/resources/clients/c-acme", { phone: "555-0144" })).status,
    ).toBe(200);
    await browser().call("POST", "/api/portal/request-link", {
      email: "outside-primary@example.org",
    });
    expect(sent.length).toBe(before);

    // Non-owner admin cannot explicitly lift portalRestricted on the client.
    t.setCookie(adminCookie);
    expect(
      (await t.request("PUT", "/api/resources/clients/c-acme", { portalRestricted: false })).status,
    ).toBe(403);

    // Owner explicitly lifting portalRestricted restores portal access.
    t.setCookie(s.staffCookie);
    expect(
      (await t.request("PUT", "/api/resources/clients/c-acme", { portalRestricted: false })).status,
    ).toBe(200);
    resetDurableRateLimit(t.sqlite, "portal-link-email:outside-primary@example.org");
    const primaryBrowser = await s.signIn("outside-primary@example.org");
    expect((await primaryBrowser.call("GET", "/api/portal/session")).json).toMatchObject({
      authenticated: true,
      canManageTeam: true,
    });
  });
});
