/**
 * /recovery: shown when a business's database couldn't start after an update (recovery mode,
 * src/server/backups/recovery.ts). Supports `?business=<id>` and (with SETUP_TOKEN) a business
 * selector when multiple businesses exist on the install, so an operator can inspect and recover
 * one business without affecting the others.
 */
import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { APP_NAME, FEEDBACK_URL } from "../../shared/app-info";
import { ApiError, errorMessage } from "../lib/api";
import { tabBusiness } from "../lib/tab-business";
import { AuthLayout, FormError } from "./login";

type BusinessSummary = {
  businessId: string;
  name: string;
  primary: boolean;
  recovery: boolean;
};

type PublicStatus = {
  recovery: boolean;
  codeKind: "token" | "code" | null;
  docsUrl: string;
  businessId?: string | null;
  multiBusiness?: boolean;
  setupTokenSet?: boolean;
};

type Details = {
  ok: boolean;
  held: boolean;
  error: string;
  failedAt: string;
  appVersion: string;
  schemaFrom: number | null;
  schemaTo: number | null;
  /** False when start-up failed with the database up to date: not a failed update. */
  updateFailed: boolean;
  restorePoint: {
    id: number;
    createdAt: string;
    schemaFrom: number | null;
    schemaTo: number | null;
    restorable: boolean;
  } | null;
  pitrAvailable: boolean;
  docsUrl: string;
  businessId?: string | null;
  businessName?: string | null;
  businesses?: BusinessSummary[];
  message?: string;
};

const BUSINESS_ID_RE = /^biz_[a-f0-9]{10}$/;

function initialBusinessParam(): string | null {
  if (typeof window === "undefined") return null;
  const fromUrl = new URLSearchParams(window.location.search).get("business");
  if (fromUrl && BUSINESS_ID_RE.test(fromUrl)) return fromUrl;
  return tabBusiness();
}

function recoveryUrl(businessId: string | null): string {
  return businessId ? `/api/recovery?business=${encodeURIComponent(businessId)}` : "/api/recovery";
}

function recoveryHeaders(businessId: string | null, extra: Record<string, string> = {}) {
  return businessId ? { ...extra, "X-Freshbos-Business": businessId } : extra;
}

async function fetchStatus(businessId: string | null): Promise<PublicStatus> {
  const res = await fetch(recoveryUrl(businessId), {
    method: "GET",
    credentials: "same-origin",
    headers: recoveryHeaders(businessId),
  });
  const json = (await res.json().catch(() => ({}))) as PublicStatus & { error?: string };
  if (!res.ok) throw new ApiError(res.status, json.error ?? `Error ${res.status}`, json);
  return json;
}

async function post<T = Details>(
  businessId: string | null,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(recoveryUrl(businessId), {
    method: "POST",
    credentials: "same-origin",
    headers: recoveryHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(res.status, json.error ?? `Error ${res.status}`, json);
  return json;
}

export function RecoveryPage() {
  const [selectedBusinessId, setSelectedBusinessId] = useState<string | null>(() =>
    initialBusinessParam(),
  );
  const [status, setStatus] = useState<PublicStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [details, setDetails] = useState<Details | null>(null);
  const [businesses, setBusinesses] = useState<BusinessSummary[]>([]);
  const [manualBusinessId, setManualBusinessId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const loadForBusiness = useCallback((businessId: string | null) => {
    setLoadError(null);
    setError(null);
    setDone(null);
    setDetails(null);
    setStatus(null);
    fetchStatus(businessId)
      .then(setStatus)
      .catch((err) => setLoadError(errorMessage(err, "Couldn't reach the server.")));
  }, []);

  useEffect(() => {
    loadForBusiness(selectedBusinessId);
  }, [loadForBusiness, selectedBusinessId]);

  const selectBusiness = async (businessId: string) => {
    setSelectedBusinessId(businessId);
    if (typeof window !== "undefined") {
      const nextUrl = `/recovery?business=${encodeURIComponent(businessId)}`;
      window.history.replaceState(null, "", nextUrl);
    }
    const target = businesses.find((b) => b.businessId === businessId);
    if (target?.recovery && code.trim()) {
      setBusy(true);
      setError(null);
      setDone(null);
      try {
        const res = await post<Details>(businessId, { action: "status", code: code.trim() });
        setDetails(res);
        if (res.businesses) setBusinesses(res.businesses);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    }
  };

  const unlock = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await post<Details>(selectedBusinessId, {
        action: "status",
        code: code.trim(),
      });
      setDetails(res);
      if (res.businesses) setBusinesses(res.businesses);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const listAll = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ ok: true; businesses: BusinessSummary[] }>(selectedBusinessId, {
        action: "list",
        code: code.trim(),
      });
      setBusinesses(res.businesses);
      const broken = res.businesses.find((b) => b.recovery);
      if (broken) {
        setSelectedBusinessId(broken.businessId);
        if (typeof window !== "undefined") {
          window.history.replaceState(
            null,
            "",
            `/recovery?business=${encodeURIComponent(broken.businessId)}`,
          );
        }
        const brokenDetails = await post<Details>(broken.businessId, {
          action: "status",
          code: code.trim(),
        });
        setDetails(brokenDetails);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const openManualBusiness = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = manualBusinessId.trim();
    if (!BUSINESS_ID_RE.test(trimmed)) {
      setError("Enter a valid business ID (for example biz_0123456789).");
      return;
    }
    setSelectedBusinessId(trimmed);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `/recovery?business=${encodeURIComponent(trimmed)}`);
    }
  };

  const act = async (action: "restore" | "retry") => {
    const label = details?.businessName ? `${details.businessName}'s database` : "the database";
    const question =
      action === "restore"
        ? `Restore ${label} to the restore point from before the update? Anything entered since the update started is lost. Other businesses aren't affected.`
        : `Try the update again for ${label}? If it fails again you'll be back here.`;
    if (!window.confirm(question)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await post<Details>(selectedBusinessId, { action, code: code.trim() });
      setDone(result.message ?? "Done.");
      setDetails(result);
      if (result.businesses) setBusinesses(result.businesses);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const businessPicker =
    businesses.length > 1 ? (
      <div className="field" style={{ textAlign: "left" }}>
        <label htmlFor="recovery-business">Business</label>
        <select
          id="recovery-business"
          className="input"
          value={selectedBusinessId ?? businesses[0]?.businessId ?? ""}
          disabled={busy}
          onChange={(e) => void selectBusiness(e.target.value)}
        >
          {businesses.map((b) => (
            <option key={b.businessId} value={b.businessId}>
              {b.name || b.businessId}
              {b.primary ? " (Primary)" : ""}
              {b.recovery ? " — Needs recovery" : " — Running normally"}
            </option>
          ))}
        </select>
      </div>
    ) : null;

  if (loadError)
    return (
      <AuthLayout>
        <h1 className="auth-title">Recovery</h1>
        <FormError message={loadError} />
        {selectedBusinessId ? (
          <p className="auth-hint">
            <a
              href="/recovery"
              onClick={(e) => {
                e.preventDefault();
                setSelectedBusinessId(null);
                window.history.replaceState(null, "", "/recovery");
              }}
            >
              Check the primary business instead
            </a>
          </p>
        ) : null}
      </AuthLayout>
    );
  if (!status)
    return (
      <AuthLayout>
        <p className="muted">Loading…</p>
      </AuthLayout>
    );
  if (!status.recovery)
    return (
      <AuthLayout>
        <div className="auth-form">
          <h1 className="auth-title">Nothing to recover</h1>
          {businessPicker}
          <p className="auth-hint">
            {selectedBusinessId
              ? `This business (${selectedBusinessId}) is running normally.`
              : `${APP_NAME} is running normally.`}{" "}
            <a href="/">Go to {APP_NAME}</a>.
          </p>
          {status.multiBusiness && businesses.length === 0 ? (
            <>
              <hr style={{ border: "none", borderTop: "1px solid var(--border)", width: "100%" }} />
              {status.setupTokenSet ? (
                <form onSubmit={listAll} className="auth-form" noValidate>
                  <p className="auth-hint">
                    Need to recover another business on this install? Enter your{" "}
                    <code>SETUP_TOKEN</code> to check all businesses.
                  </p>
                  <FormError message={error} />
                  <div className="field">
                    <label htmlFor="recovery-list-token">SETUP_TOKEN</label>
                    <input
                      id="recovery-list-token"
                      className="input"
                      type="password"
                      autoComplete="off"
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                    />
                  </div>
                  <button
                    type="submit"
                    className="btn btn-secondary auth-submit"
                    disabled={busy || !code.trim()}
                  >
                    {busy ? "Checking…" : "Check all businesses"}
                  </button>
                </form>
              ) : (
                <form onSubmit={openManualBusiness} className="auth-form" noValidate>
                  <p className="auth-hint">
                    Need to recover another business? Enter its business ID (from the URL or logs).
                  </p>
                  <FormError message={error} />
                  <div className="field">
                    <label htmlFor="recovery-business-id">Business ID</label>
                    <input
                      id="recovery-business-id"
                      className="input"
                      placeholder="biz_0123456789"
                      value={manualBusinessId}
                      onChange={(e) => setManualBusinessId(e.target.value)}
                    />
                  </div>
                  <button
                    type="submit"
                    className="btn btn-secondary auth-submit"
                    disabled={!manualBusinessId.trim()}
                  >
                    Check business
                  </button>
                </form>
              )}
            </>
          ) : null}
        </div>
      </AuthLayout>
    );

  if (!details)
    return (
      <AuthLayout>
        <form onSubmit={unlock} className="auth-form" noValidate>
          <h1 className="auth-title">{APP_NAME} couldn't start after an update</h1>
          {businessPicker}
          <p className="auth-hint">
            {selectedBusinessId
              ? `Business ${selectedBusinessId}'s database couldn't be updated, so it is in recovery mode.`
              : `The database couldn't be updated, so ${APP_NAME} is in recovery mode.`}{" "}
            To see what went wrong and restore this business's database,{" "}
            {status.codeKind === "token" ? (
              <>
                enter the <code>SETUP_TOKEN</code> secret you set on the server.
              </>
            ) : (
              <>
                enter the one-time code printed in the Worker log (Cloudflare dashboard → your
                Worker → Logs, or <code>pnpm exec cf observability tail</code>).
              </>
            )}
          </p>
          <FormError message={error} />
          <div className="field">
            <label htmlFor="recovery-code">
              {status.codeKind === "token" ? "SETUP_TOKEN" : "One-time code"}
            </label>
            <input
              id="recovery-code"
              className="input"
              type="password"
              autoComplete="off"
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>
          <button type="submit" className="btn primary auth-submit" disabled={busy || !code}>
            {busy ? "Checking…" : "Continue"}
          </button>
          <p className="auth-hint">
            <a href={status.docsUrl} target="_blank" rel="noopener noreferrer">
              What to do when an update fails
            </a>
          </p>
        </form>
      </AuthLayout>
    );

  const point = details.restorePoint;
  const businessLabel = details.businessName || details.businessId || null;
  return (
    <AuthLayout wide>
      <div className="auth-form">
        <h1 className="auth-title">{businessLabel ? `Recovery — ${businessLabel}` : "Recovery"}</h1>
        {businessPicker}
        <FormError message={error} />
        {done ? (
          <div className="notice" role="status">
            {done}
          </div>
        ) : null}
        <p className="auth-hint" style={{ textAlign: "left" }}>
          {details.held
            ? `The database${businessLabel ? ` for ${businessLabel}` : ""} was restored to before the update. ${APP_NAME} ${details.appVersion} is held back from updating it again.`
            : !details.updateFailed
              ? `${APP_NAME} ${details.appVersion} couldn't start${businessLabel ? ` ${businessLabel}` : ""}. This isn't a failed update: the database is up to date${details.schemaTo !== null ? ` (version ${details.schemaTo})` : ""}, so there's no restore point to go back to. The error:`
              : `${APP_NAME} ${details.appVersion} couldn't update ${businessLabel ? `${businessLabel}'s` : "the"} database${details.schemaFrom !== null && details.schemaTo !== null ? ` from version ${details.schemaFrom} to ${details.schemaTo}` : ""}:`}
        </p>
        {details.held ? null : (
          <pre
            style={{
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              fontSize: 12.5,
              background: "var(--surface-subtle)",
              padding: 12,
              borderRadius: 6,
              margin: 0,
            }}
          >
            {details.error}
          </pre>
        )}

        {!details.held && !details.updateFailed ? (
          <>
            <h2 style={{ fontSize: 15, margin: "8px 0 0" }}>What to do</h2>
            <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13.5, lineHeight: 1.6 }}>
              <li>
                If this started after deploying a new version, roll the Worker back to the previous
                version: Cloudflare dashboard → Workers &amp; Pages → your Worker →{" "}
                <strong>Deployments</strong>. The database doesn't need restoring.
              </li>
              <li>
                Please{" "}
                <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
                  open an issue
                </a>{" "}
                with the error, without any of your data.
              </li>
            </ol>
          </>
        ) : (
          <>
            <h2 style={{ fontSize: 15, margin: "8px 0 0" }}>Go back to before the update</h2>
            <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13.5, lineHeight: 1.6 }}>
              <li>
                Restore {businessLabel ? `${businessLabel}'s` : "the"} database to the restore point
                saved before the update.
                {point ? (
                  <>
                    {" "}
                    It was saved {new Date(point.createdAt).toLocaleString()}
                    {point.restorable ? "." : ", more than 30 days ago, so it can't be restored."}
                  </>
                ) : details.held ? (
                  " Done."
                ) : (
                  " This update saved no restore point, so there's nothing to restore here (restore points need Cloudflare's point-in-time recovery). An earlier update's restore point isn't offered: it would undo more than this update. Roll the Worker back, then restore a backup file in Settings → Backups if you need to."
                )}
              </li>
              <li>
                Roll the Worker back to the version before the update: Cloudflare dashboard →
                Workers &amp; Pages → your Worker → <strong>Deployments</strong>. Data and code have
                to match: the older version can't use the database as the update left it.
              </li>
            </ol>
            {!details.held && point?.restorable ? (
              <button
                type="button"
                className="btn primary auth-submit"
                disabled={busy || !details.pitrAvailable}
                onClick={() => act("restore")}
              >
                {busy ? "Restoring…" : "Restore the database to before the update"}
              </button>
            ) : null}
            {details.held ? (
              <button
                type="button"
                className="btn auth-submit"
                disabled={busy}
                onClick={() => act("retry")}
              >
                Try the update again instead
              </button>
            ) : null}
          </>
        )}
        <p className="auth-hint">
          <a href={details.docsUrl} target="_blank" rel="noopener noreferrer">
            Read the recovery steps in the docs
          </a>
        </p>
      </div>
    </AuthLayout>
  );
}
