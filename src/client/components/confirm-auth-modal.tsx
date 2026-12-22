/**
 * Password (and two-factor code, when enabled) confirmation modal for sensitive account, team,
 * email, payment, and SSO actions.
 */
import { useState } from "react";
import type { FormEvent } from "react";
import { ApiError, errorMessage } from "../lib/api";
import { Modal } from "./form-bits";

export function ConfirmAuthModal({
  title,
  description,
  confirmLabel = "Confirm",
  busyLabel = "Confirming…",
  needsPassword = true,
  needsCode: initialNeedsCode = false,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  confirmLabel?: string;
  busyLabel?: string;
  needsPassword?: boolean;
  needsCode?: boolean;
  onClose: () => void;
  onConfirm: (auth: { password: string; code?: string }) => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(initialNeedsCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onConfirm({
        password,
        ...(needsCode && code.trim() ? { code: code.trim() } : {}),
      });
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const disabled = busy || (needsPassword && !password) || (needsCode && !code.trim());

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
            form="fresh-auth-confirm"
            className="btn primary"
            disabled={disabled}
          >
            {busy ? busyLabel : confirmLabel}
          </button>
        </>
      }
    >
      <form
        id="fresh-auth-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        <p style={{ margin: 0 }}>{description}</p>
        {needsPassword ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Your password</span>
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
              autoFocus
            />
          </label>
        ) : null}
        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
              autoFocus={!needsPassword}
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
