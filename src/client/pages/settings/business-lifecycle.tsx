/**
 * Archive and Delete controls in Settings → Basic Information (Owner only, #290 stage 5).
 * Both require a fresh password check (plus two-factor code when enabled) and typing the exact
 * business name to confirm. Delete also offers a clear "Download backup first" step.
 */
import { Link } from "@tanstack/react-router";
import { Archive, Download, Trash2 } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";
import { Modal } from "../../components/form-bits";
import { ApiError, errorMessage } from "../../lib/api";
import { useBusinessActions, useMyBusinesses } from "../../lib/businesses";
import { useSession } from "../../lib/session";

type Mode = "archive" | "delete";

export function BusinessLifecycleSection({ businessName }: { businessName: string }) {
  const session = useSession();
  const businesses = useMyBusinesses();
  const [mode, setMode] = useState<Mode | null>(null);

  if (session.state?.permissions.role !== "owner") return null;

  const currentId = businesses.data?.current ?? null;
  const activeBusinesses = (businesses.data?.data ?? []).filter((b) => b.status === "active");
  const hasAnotherActive = activeBusinesses.some((b) => b.businessId !== currentId);
  const displayName =
    businessName.trim() ||
    businesses.data?.data.find((b) => b.current)?.name.trim() ||
    "this business";

  return (
    <>
      <hr style={{ border: "none", borderTop: "1px solid var(--border)", margin: "4px 0" }} />
      <div style={{ display: "grid", gap: 14 }}>
        <div>
          <h2 style={{ fontSize: 16, fontWeight: 700, color: "var(--text)", margin: "0 0 4px" }}>
            Archive or delete business
          </h2>
          <p style={{ fontSize: 13, color: "var(--text-muted)", margin: 0 }}>
            Owner-only lifecycle actions for <strong>{displayName}</strong>.
            {!hasAnotherActive
              ? " Create another business before archiving or deleting your only active business."
              : ""}
          </p>
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            padding: 14,
            border: "1px solid var(--border)",
            borderRadius: 8,
          }}
        >
          <div style={{ minWidth: 0, flex: "1 1 260px" }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>Archive {displayName}</div>
            <p className="muted" style={{ margin: "2px 0 0", fontSize: 13 }}>
              Hides this business from the active switcher and pauses its API access and background
              tasks. All data is kept and an owner can restore it anytime from My Account.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={!currentId || !hasAnotherActive}
            onClick={() => setMode("archive")}
          >
            <Archive size={14} /> Archive business
          </button>
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            padding: 14,
            border: "1px solid var(--danger, #c62828)",
            borderRadius: 8,
          }}
        >
          <div style={{ minWidth: 0, flex: "1 1 260px" }}>
            <div style={{ fontWeight: 600, fontSize: 14, color: "var(--danger-text)" }}>
              Delete {displayName}
            </div>
            <p className="muted" style={{ margin: "2px 0 0", fontSize: 13 }}>
              Schedules this business for permanent deletion in 30 days. API tokens, connected apps
              and single-business sessions are revoked right away. Restore within 30 days from My
              Account; after 30 days its database and uploaded files are permanently purged.
            </p>
          </div>
          <button
            type="button"
            className="btn danger"
            disabled={!currentId || !hasAnotherActive}
            onClick={() => setMode("delete")}
          >
            <Trash2 size={14} /> Delete business
          </button>
        </div>
      </div>

      {mode && currentId ? (
        <LifecycleConfirmDialog
          mode={mode}
          businessId={currentId}
          businessName={displayName}
          onClose={() => setMode(null)}
        />
      ) : null}
    </>
  );
}

function LifecycleConfirmDialog({
  mode,
  businessId,
  businessName,
  onClose,
}: {
  mode: Mode;
  businessId: string;
  businessName: string;
  onClose: () => void;
}) {
  const actions = useBusinessActions();
  const [confirmName, setConfirmName] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDelete = mode === "delete";
  const title = isDelete ? `Delete ${businessName}` : `Archive ${businessName}`;
  const nameMatches = confirmName.trim() === businessName.trim();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const payload = {
      confirmName: confirmName.trim(),
      password,
      ...(needsCode && code.trim() ? { code: code.trim() } : {}),
    };
    try {
      if (isDelete) await actions.deleteBusiness(businessId, payload);
      else await actions.archive(businessId, payload);
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err, "That didn't work."));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={title}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="business-lifecycle-confirm"
            className={isDelete ? "btn danger" : "btn primary"}
            disabled={busy || !nameMatches || !password || (needsCode && !code.trim())}
          >
            {busy ? "Working…" : isDelete ? "Delete business" : "Archive business"}
          </button>
        </>
      }
    >
      <form
        id="business-lifecycle-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        {isDelete ? (
          <>
            <div
              style={{
                padding: 12,
                border: "1px solid var(--border)",
                borderRadius: 8,
                background: "var(--surface-subtle)",
                display: "grid",
                gap: 8,
              }}
            >
              <strong style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Download size={14} /> Download a backup first
              </strong>
              <span className="muted" style={{ fontSize: 13 }}>
                After 30 days, {businessName}'s database and uploaded files are permanently deleted
                and cannot be recovered. Keep a copy before deleting.
              </span>
              <div>
                <Link
                  to="/settings/backups"
                  className="btn btn-secondary sm"
                  onClick={() => onClose()}
                >
                  <Download size={13} /> Download backup first
                </Link>
              </div>
            </div>
            <p style={{ margin: 0, color: "var(--danger-text)" }}>
              <strong>{businessName}</strong> will be hidden immediately, its API tokens and
              connected apps will be revoked, and its background tasks will stop. You can restore it
              within 30 days from My Account; after 30 days it is permanently purged.
            </p>
          </>
        ) : (
          <p style={{ margin: 0 }}>
            <strong>{businessName}</strong> will be hidden from the business switcher, and its API
            access and background tasks will pause. All data stays intact, and an owner can restore
            it anytime from My Account.
          </p>
        )}

        <label style={{ display: "grid", gap: 4 }}>
          <span>
            Type <strong>{businessName}</strong> to confirm
          </span>
          <input
            className="input"
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
            placeholder={businessName}
            autoComplete="off"
            disabled={busy}
          />
        </label>

        <label style={{ display: "grid", gap: 4 }}>
          <span>Your password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>

        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : null}

        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
