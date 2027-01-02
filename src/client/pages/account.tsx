/**
 * My Account (#290): what belongs to you, whichever business you're in: your name, email, password,
 * passkeys and two-factor sign-in, your API tokens and connected apps, and your businesses (leave one, or
 * answer an invitation). Everything else under Settings belongs to the business.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ConfirmAuthModal } from "../components/confirm-auth-modal";
import { PasskeySettings, useOidcLink } from "../components/passkey-settings";
import { ProfileSection } from "./settings";
import { apiSend, errorMessage } from "../lib/api";
import { takeOidcError } from "../lib/oidc-error";
import { useBusinessActions, useMyBusinesses } from "../lib/businesses";
import type { DeletedBusiness } from "../lib/businesses";
import { Modal } from "../components/form-bits";
import { formatDate } from "../lib/format";

export function AccountPage() {
  const qc = useQueryClient();
  const businesses = useMyBusinesses();
  const actions = useBusinessActions();
  const [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState(false);
  const [linking, setLinking] = useState(false);
  const [linkConfirmOpen, setLinkConfirmOpen] = useState(false);
  const [restoring, setRestoring] = useState<DeletedBusiness | null>(null);
  const oidcLink = useOidcLink();
  // The link from "Confirm your email address" (needed to join another business), and OIDC linking feedback.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oidcFlag = params.get("oidc");
    const oidcErr = params.has("oidcError") ? takeOidcError() : null;
    if (oidcFlag === "linked") {
      setVerified("Your SSO account is now linked.");
      window.history.replaceState(null, "", "/account");
      void qc.invalidateQueries({ queryKey: ["oidc-link"] });
      return;
    }
    if (oidcErr) {
      setError(oidcErr);
      window.history.replaceState(null, "", "/account");
      return;
    }
    const token = params.get("verify");
    if (!token) return;
    window.history.replaceState(null, "", "/account");
    // The same link confirms a new sign-in email (My Account): the change happens now.
    apiSend<{ emailChanged?: boolean; email?: string }>("/api/auth/verify-email", "POST", { token })
      .then((res) => {
        if (res?.emailChanged) {
          setVerified(`Your sign-in email is now ${res.email}.`);
          void qc.invalidateQueries();
        } else setVerified("Your email address is confirmed. You can accept invitations now.");
      })
      .catch((err) => setError(errorMessage(err)));
  }, [qc]);
  const run = (fn: () => Promise<void>) => () => {
    setError(null);
    fn().catch((err) => setError(errorMessage(err)));
  };
  return (
    <div style={{ display: "grid", gap: 20, maxWidth: 820 }}>
      <div>
        <h1 style={{ margin: 0, fontSize: 22 }}>My Account</h1>
        <p className="muted" style={{ margin: "2px 0 0", fontSize: 13.5 }}>
          Your sign-in, for every business you belong to.
        </p>
      </div>
      {verified ? (
        <div className="notice" role="status">
          {verified}
        </div>
      ) : null}
      <ProfileSection hasPassword={oidcLink.data?.hasPassword ?? true} />
      <PasskeySettings hasPassword={oidcLink.data?.hasPassword ?? true} />
      {oidcLink.data && (oidcLink.data.enabled || oidcLink.data.link) ? (
        <section className="card" style={{ padding: 20, display: "grid", gap: 10 }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>Single Sign-On</h2>
          {oidcLink.data.link ? (
            <>
              <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
                Linked to <strong>{oidcLink.data.providerName || oidcLink.data.link.issuer}</strong>{" "}
                ({oidcLink.data.link.issuer}).
              </p>
              {!oidcLink.data.hasPassword ? (
                <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                  Set a password above before unlinking SSO, so you don&apos;t lock yourself out.
                </p>
              ) : null}
              <button
                type="button"
                className="btn btn-secondary"
                style={{ justifySelf: "start" }}
                disabled={!oidcLink.data.hasPassword || unlinking}
                onClick={async () => {
                  if (
                    !window.confirm(
                      "Unlink your SSO account? You can still sign in with your password.",
                    )
                  )
                    return;
                  setUnlinking(true);
                  setError(null);
                  try {
                    await apiSend("/api/auth/oidc/link", "DELETE");
                    setVerified("Your SSO account was unlinked.");
                    await qc.invalidateQueries({ queryKey: ["oidc-link"] });
                  } catch (err) {
                    setError(errorMessage(err));
                  } finally {
                    setUnlinking(false);
                  }
                }}
              >
                {unlinking ? "Unlinking…" : "Unlink"}
              </button>
            </>
          ) : (
            <>
              <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
                Link your {oidcLink.data.providerName || "SSO"} identity to sign in without a
                password.
              </p>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ justifySelf: "start" }}
                disabled={linking}
                onClick={async () => {
                  setError(null);
                  if (oidcLink.data.hasPassword || oidcLink.data.twoFactorRequired) {
                    setLinkConfirmOpen(true);
                    return;
                  }
                  setLinking(true);
                  try {
                    const res = await apiSend<{ authorizeUrl: string }>(
                      "/api/auth/oidc/link",
                      "POST",
                      {},
                    );
                    window.location.assign(res.authorizeUrl);
                  } catch (err) {
                    setError(errorMessage(err));
                    setLinking(false);
                  }
                }}
              >
                {linking ? "Redirecting…" : `Link ${oidcLink.data.providerName || "SSO"}`}
              </button>
              {linkConfirmOpen ? (
                <ConfirmAuthModal
                  title={`Link ${oidcLink.data.providerName || "SSO"}`}
                  description={`Confirm it's you before linking ${oidcLink.data.providerName || "SSO"} to your account.`}
                  confirmLabel="Continue"
                  busyLabel="Redirecting…"
                  needsPassword={oidcLink.data.hasPassword}
                  needsCode={Boolean(oidcLink.data.twoFactorRequired)}
                  onClose={() => setLinkConfirmOpen(false)}
                  onConfirm={async (auth) => {
                    const res = await apiSend<{ authorizeUrl: string }>(
                      "/api/auth/oidc/link",
                      "POST",
                      auth,
                    );
                    window.location.assign(res.authorizeUrl);
                  }}
                />
              ) : null}
            </>
          )}
        </section>
      ) : null}
      <section className="card" style={{ padding: 20, display: "grid", gap: 10 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>API tokens and connected apps</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Each token and connected app works in one business.
        </p>
        <Link to="/settings/mcp" className="btn btn-secondary" style={{ justifySelf: "start" }}>
          AI Assistants &amp; MCP
        </Link>
      </section>
      <section className="card" style={{ padding: 20, display: "grid", gap: 10 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Your businesses</h2>
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
        {(businesses.data?.data ?? []).map((b) => (
          <div
            key={b.businessId}
            style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{b.name || "Untitled business"}</div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                {b.status === "invited" ? "Invited" : b.roleLabel || "Member"}
                {b.current ? " · this business" : ""}
              </div>
            </div>
            <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
              {b.status === "invited" ? (
                <>
                  <button type="button" className="btn sm" onClick={run(() => actions.accept(b))}>
                    Accept
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={run(() => actions.decline(b))}
                  >
                    Decline
                  </button>
                </>
              ) : (
                <>
                  {!b.current ? (
                    <button type="button" className="btn sm" onClick={() => actions.open(b)}>
                      Open
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={run(async () => {
                      if (
                        !window.confirm(
                          `Leave ${b.name || "this business"}? You'll need a new invitation to join again.`,
                        )
                      )
                        return;
                      await actions.leave(b);
                      if (b.current) window.location.assign("/account");
                    })}
                  >
                    Leave
                  </button>
                </>
              )}
            </span>
          </div>
        ))}
      </section>
      {businesses.data?.deleted.length ? (
        <section className="card" style={{ padding: 20, display: "grid", gap: 10 }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>Deleted businesses</h2>
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            Nobody can open them and they do nothing. Their records are kept until you restore them.
          </p>
          {businesses.data.deleted.map((b) => (
            <div
              key={b.businessId}
              style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>{b.name || "Untitled business"}</div>
                <div className="muted" style={{ fontSize: 12.5 }}>
                  Deleted {formatDate(b.deletedAt)}
                </div>
              </div>
              <button
                type="button"
                className="btn sm"
                style={{ marginLeft: "auto" }}
                onClick={() => setRestoring(b)}
              >
                Restore
              </button>
            </div>
          ))}
        </section>
      ) : null}
      {restoring ? (
        <Modal
          title={`Restore ${restoring.name || "Untitled business"}`}
          onClose={() => setRestoring(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRestoring(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={run(async () => {
                  const business = restoring;
                  setRestoring(null);
                  await actions.restore(business);
                  setVerified(`${business.name || "The business"} is restored.`);
                })}
              >
                Restore business
              </button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5 }}>
            It comes back as it was, for everyone who belongs to it. Recurring invoices, reminders
            and automatic charges continue from today. Nothing is billed for the time it was
            deleted.
          </p>
        </Modal>
      ) : null}
    </div>
  );
}
