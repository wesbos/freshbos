/**
 * Passkeys in My Account (#1495) and "Your account" (#1516): add one (with a name), see them,
 * rename one, remove one. Adding asks for the account password again (and the two-factor code, when
 * that's on). Uses Better Auth's passkey endpoints (/api/auth/passkey/*, src/client/lib/passkey.ts).
 * The public demo has no passkeys, so there it only says so.
 */
import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { formatDate } from "../lib/format";
import { addPasskey, passkeyErrorMessage, passkeysSupported } from "../lib/passkey";
import type { Passkey } from "../lib/passkey";
import { useSession } from "../lib/session";
import { ConfirmAuthModal } from "./confirm-auth-modal";
import { useToast } from "./toast";
import { LoadError, Loading } from "./ui";

const PASSKEYS_KEY = ["passkeys"] as const;
const NAME_MAX = 100;

/** How you sign in: whether you have a password, and your SSO link. */
export function useOidcLink() {
  return useQuery({
    queryKey: ["oidc-link"],
    queryFn: () =>
      apiGet<{
        enabled: boolean;
        providerName: string | null;
        hasPassword: boolean;
        twoFactorRequired?: boolean;
        link: { issuer: string; subject: string; linkedAt: string } | null;
      }>("/api/auth/oidc/link"),
  });
}

type PasskeySettingsProps = {
  hasPassword: boolean;
  /** Laid out as a section of the "Your account" window rather than a card on a page. */
  inModal?: boolean;
};

function PasskeySection({ inModal, children }: { inModal?: boolean; children: ReactNode }) {
  return inModal ? (
    <div className="modal-body" style={{ borderTop: "1px solid var(--border)" }}>
      <h4 className="modal-section-title">Passkeys</h4>
      {children}
    </div>
  ) : (
    <section className="card" style={{ padding: 20, display: "grid", gap: 10 }}>
      <h2 style={{ margin: 0, fontSize: 16 }}>Passkeys</h2>
      {children}
    </section>
  );
}

export function PasskeySettings(props: PasskeySettingsProps) {
  const demo = useSession().state?.demo;
  // Decided before the passkey list is mounted, so the demo never asks for it.
  if (demo)
    return (
      <PasskeySection inModal={props.inModal}>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Passkeys aren't available in the demo.
        </p>
      </PasskeySection>
    );
  return <PasskeyManager {...props} />;
}

function PasskeyManager({ hasPassword, inModal }: PasskeySettingsProps) {
  const toast = useToast();
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: PASSKEYS_KEY,
    queryFn: () => apiGet<Passkey[]>("/api/auth/passkey/list-user-passkeys"),
  });
  const twoFactor = useQuery({
    queryKey: ["two-factor-status"],
    queryFn: () =>
      apiGet<{ user?: { twoFactorEnabled?: boolean | null } } | null>("/api/auth/get-session"),
  });
  const [name, setName] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Known only in the browser (after the first render, so server and browser render the same).
  const [supported, setSupported] = useState(true);
  useEffect(() => setSupported(passkeysSupported()), []);

  const refresh = () => qc.invalidateQueries({ queryKey: PASSKEYS_KEY });

  const add = async (auth: { password?: string; code?: string }) => {
    try {
      await addPasskey({ name: name.trim(), ...auth });
    } catch (err) {
      throw new Error(passkeyErrorMessage(err, "Couldn't add the passkey."));
    }
    setName("");
    setConfirming(false);
    await refresh();
    toast("Passkey added", "success");
  };

  const start = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) return setError("Give the passkey a name, like the device it's on.");
    if (hasPassword) return setConfirming(true);
    // A login without a password (SSO only): a recent sign-in stands in for it.
    setAdding(true);
    try {
      await add({});
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAdding(false);
    }
  };

  const rename = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    if (!editing.name.trim()) return setError("Enter a name.");
    setError(null);
    setBusy(editing.id);
    try {
      await apiSend("/api/auth/passkey/update-passkey", "POST", {
        id: editing.id,
        name: editing.name.trim(),
      });
      setEditing(null);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (passkey: Passkey) => {
    const label = passkey.name || "this passkey";
    if (
      !window.confirm(
        `Remove ${label}? You won't be able to sign in with it any more. Remove it from the device or password manager too.`,
      )
    )
      return;
    setError(null);
    setBusy(passkey.id);
    try {
      await apiSend("/api/auth/passkey/delete-passkey", "POST", { id: passkey.id });
      await refresh();
      toast("Passkey removed", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <PasskeySection inModal={inModal}>
      <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
        Sign in with your fingerprint, face or device PIN instead of your password. A passkey is
        strong on its own, so it doesn&apos;t ask for a two-factor code.
      </p>
      {error ? (
        <div className={inModal ? "auth-error" : "notice warn"} role="alert">
          {error}
        </div>
      ) : null}
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <LoadError what="your passkeys" onRetry={() => void list.refetch()} />
      ) : list.data.length ? (
        <div style={{ display: "grid", gap: 8 }}>
          {list.data.map((passkey) => (
            <div
              key={passkey.id}
              style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
            >
              {editing?.id === passkey.id ? (
                <form
                  onSubmit={rename}
                  style={{ display: "flex", gap: 6, flex: 1, flexWrap: "wrap" }}
                >
                  <input
                    className="input"
                    aria-label="Passkey name"
                    maxLength={NAME_MAX}
                    autoFocus
                    value={editing.name}
                    onChange={(e) => setEditing({ id: passkey.id, name: e.target.value })}
                    style={{ flex: 1, minWidth: 160 }}
                  />
                  <button type="submit" className="btn sm" disabled={busy === passkey.id}>
                    Save
                  </button>
                  <button type="button" className="btn ghost sm" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>{passkey.name || "Passkey"}</div>
                    <div className="muted" style={{ fontSize: 12.5 }}>
                      {passkey.createdAt ? `Added ${formatDate(passkey.createdAt)}` : "Added"}
                      {passkey.backedUp ? " · synced" : ""}
                    </div>
                  </div>
                  <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        setError(null);
                        setEditing({ id: passkey.id, name: passkey.name ?? "" });
                      }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={busy === passkey.id}
                      onClick={() => void remove(passkey)}
                    >
                      Remove
                    </button>
                  </span>
                </>
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          No passkeys yet.
        </p>
      )}
      {supported ? (
        <form onSubmit={start} noValidate style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            className="input"
            aria-label="New passkey name"
            placeholder="Name, like Work laptop"
            maxLength={NAME_MAX}
            value={name}
            onChange={(e) => setName(e.target.value)}
            style={{ flex: 1, minWidth: 180 }}
          />
          <button type="submit" className="btn btn-secondary" disabled={adding}>
            {adding ? "Adding…" : "Add a passkey"}
          </button>
        </form>
      ) : (
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          This browser can&apos;t create passkeys.
        </p>
      )}
      {confirming ? (
        <ConfirmAuthModal
          title="Add a passkey"
          description="Confirm it's you, then follow your browser's prompt to create the passkey."
          confirmLabel="Continue"
          busyLabel="Waiting for your passkey…"
          needsCode={Boolean(twoFactor.data?.user?.twoFactorEnabled)}
          onClose={() => setConfirming(false)}
          onConfirm={add}
        />
      ) : null}
    </PasskeySection>
  );
}
