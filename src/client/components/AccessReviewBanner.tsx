/**
 * After a password reset: lists the API tokens and connected apps that still have access to the
 * account (a reset only signs out browsers) and offers to revoke them all. Shown once, until the
 * member chooses (src/server/ops/access-review.ts).
 */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { apiGet, apiSend } from "../lib/api";
import { useToast } from "./toast";

type AccessReview = {
  pending: boolean;
  since: string | null;
  tokens: Array<{ id: string; name: string; tokenPrefix: string; readOnly: boolean }>;
  apps: Array<{ id: string; clientName: string; redirectHost: string; readOnly: boolean }>;
  oidcLinks?: Array<{
    issuer: string;
    subject: string;
    email?: string;
    providerName?: string | null;
    linkedAt: string;
  }>;
};

export function AccessReviewBanner() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { data } = useQuery({
    queryKey: ["access-review"],
    queryFn: () => apiGet<AccessReview>("/api/auth/access-review"),
    staleTime: Infinity,
    retry: false,
  });
  if (!data?.pending) return null;

  const hasOidcLinks = (data.oidcLinks?.length ?? 0) > 0;
  const resolve = async (revokeAll: boolean) => {
    setBusy(true);
    try {
      await apiSend("/api/auth/access-review", "POST", { revokeAll });
      toast(
        revokeAll
          ? hasOidcLinks
            ? "Revoked every API token, connected app, and linked SSO account."
            : "Revoked every API token and connected app."
          : "Kept your existing access.",
        "success",
      );
      queryClient.setQueryData(["access-review"], { ...data, pending: false });
      void queryClient.invalidateQueries({ queryKey: ["auth-tokens"] });
      void queryClient.invalidateQueries({ queryKey: ["connected-apps"] });
      void queryClient.invalidateQueries({ queryKey: ["oidc-link"] });
    } catch (err) {
      toast(`Couldn't update access: ${(err as Error).message}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="update-banner access-review-banner" role="alert">
      <ShieldAlert size={16} aria-hidden="true" />
      <div className="access-review-body">
        <strong>Your password was changed and other sessions were signed out.</strong> These still
        have access to your account. If you don&apos;t recognise one, or you didn&apos;t make this
        change, revoke them.
        <ul>
          {data.tokens.map((t) => (
            <li key={`t-${t.id}`}>
              API token <strong>{t.name}</strong> ({t.tokenPrefix}…)
              {t.readOnly ? ", read-only" : ""}
            </li>
          ))}
          {data.apps.map((a) => (
            <li key={`a-${a.id}`}>
              Connected app <strong>{a.clientName}</strong>
              {a.redirectHost ? ` (${a.redirectHost})` : ""}
              {a.readOnly ? ", read-only" : ""}
            </li>
          ))}
          {(data.oidcLinks ?? []).map((l) => (
            <li key={`o-${l.issuer}-${l.subject}`}>
              Single Sign-On <strong>{l.providerName || l.issuer}</strong> ({l.issuer})
            </li>
          ))}
        </ul>
        <div className="access-review-actions">
          <button
            type="button"
            className="btn danger sm"
            disabled={busy}
            onClick={() => void resolve(true)}
          >
            Revoke all
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            onClick={() => void resolve(false)}
          >
            Keep them
          </button>
        </div>
      </div>
    </div>
  );
}
