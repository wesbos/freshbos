/**
 * The directory: who people are and which businesses they may open (#290). Runs in its own
 * Durable Object (./directory-do.ts, `idFromName("directory")`), on its own SQLite database
 * (./schema.ts). Runtime-agnostic, so tests run it in-process (src/server/test-utils.ts).
 *
 * It holds sign-in identity: Better Auth's users, passwords, sessions, two-factor secrets and OAuth
 * (connected apps, MCP tokens and their signing keys), personal access tokens, reset and invite
 * links, the businesses of the install and each person's memberships. What a person may do in a
 * business (role, module permissions, own-records scoping) stays in that business's Durable
 * Object, which calls the directory (./identity.ts) and runs a request only when both agree: the
 * directory lists an active membership, and the business holds an active member.
 *
 * Every method takes and returns plain data (Workers RPC copies it), and none calls back into a
 * business: the business Durable Object drives every exchange.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { authFor, authSecret, forgetAuthInstances, handleAuthRequest } from "../auth/handler";
import type { AuthStoreDeps, SerializedRequest, SerializedResponse } from "../auth/handler";
import { isMcpPath, originOf } from "../auth/mcp-http";
import { looksLikeJwt, verifyMcpAccessToken } from "../auth/mcp-token";
import { readSessionToken, signSessionToken } from "../auth/session-cookie";
import { randomToken, sha256Hex } from "../security/passwords";
import { parseSessionTokenFromHeaders } from "../services/auth-service";
import {
  API_TOKEN_PREFIX,
  consumeUserToken,
  createApiToken,
  createSession,
  createUserToken,
  getApiToken,
  getMeta,
  getSession,
  hasCredential,
  hasTwoFactor,
  listApiTokens,
  peekUserToken,
  purgeExpiredIdentityRows,
  revokeSession,
  revokeUserSessions,
  setCredentialHash,
  setMeta,
  upsertAuthUser,
  verifyPassword,
} from "../services/auth-store";
import type { ApiTokenRecord, IdentityProfile, TokenPurpose } from "../services/auth-store";
import { hashPassword } from "../security/passwords";
import { disconnectAppIn, listConnectedAppsIn } from "../ops/connected-apps";
import type { ConnectedApp } from "../ops/connected-apps";
import { IDENTITY_TABLES } from "./schema";
import type { IdentityTable } from "./schema";

/** Rows of identity tables, as copied between a business database and the directory. */
export type IdentityRows = Partial<Record<IdentityTable, Array<Record<string, unknown>>>>;

/** What a request presented, as the business Durable Object received it. */
export type CredentialMeta = {
  url: string;
  forwardedProto: string | null;
  authorization: string | null;
  cookie: string | null;
};

export type Principal = {
  userId: string;
  /** The session token, personal access token or OAuth access token presented. */
  token: string;
  readOnly?: boolean;
  apiTokenId?: string;
  apiTokenName?: string;
  oauthClientId?: string;
  oauthClientName?: string;
};

export type AuthenticateResult = {
  principal: Principal | null;
  /** A session the directory extended: re-send the cookie with this signed value. */
  refreshedCookie: string | null;
  /** A session or personal access token the directory doesn't know (see ./identity.ts fallback). */
  unknown: { kind: "session" | "apiToken"; token: string } | null;
  /** A valid credential of someone who isn't a member of this business (403, not 401). */
  notMember?: boolean;
};

export type RequestInfo = {
  url: string;
  forwardedProto: string | null;
  userAgent: string | null;
  clientIp: string;
  cookie: string | null;
  authorization: string | null;
};

export type AuthEvent = { type: string; source: string; payload: Record<string, unknown> };

const nowIso = () => new Date().toISOString();

/** Business ids are opaque: `biz_` and 10 random hex characters. */
function newBusinessId(): string {
  return `biz_${sha256Hex(randomToken(16)).slice(0, 10)}`;
}

function insertRow(sqlite: SqliteDatabase, table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  const quoted = columns.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ");
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO "${table}" (${quoted}) VALUES (${columns.map(() => "?").join(", ")})`,
    )
    .run(...columns.map((c) => row[c] as never));
}

export class DirectoryService {
  readonly db: DatabaseClient;
  readonly sqlite: SqliteDatabase;
  private readonly fetcher?: AuthStoreDeps["fetch"];

  constructor(deps: AuthStoreDeps) {
    this.db = deps.db;
    this.sqlite = deps.sqlite;
    this.fetcher = deps.fetch;
  }

  private get authDeps(): AuthStoreDeps {
    return { db: this.db, sqlite: this.sqlite, fetch: this.fetcher };
  }

  private secret(): string {
    return authSecret(this.authDeps);
  }

  // -------------------------------------------------------------------------
  // Businesses, memberships and the one-time copy of a business's sign-in data
  // -------------------------------------------------------------------------

  /**
   * The business that lives in the Durable Object named `doName`: registered on first contact.
   * `identityImportedAt` is null until its sign-in data has been copied in (importIdentity).
   */
  registerBusiness(
    doName: string,
    name: string,
  ): { businessId: string; identityImportedAt: string | null } {
    const existing = this.sqlite
      .prepare("SELECT id, name, identity_imported_at FROM businesses WHERE do_name = ?")
      .get(doName) as { id: string; name: string; identity_imported_at: string | null } | undefined;
    if (existing) {
      if (name && existing.name !== name)
        this.sqlite.prepare("UPDATE businesses SET name = ? WHERE id = ?").run(name, existing.id);
      return { businessId: existing.id, identityImportedAt: existing.identity_imported_at };
    }
    const id = newBusinessId();
    this.sqlite
      .prepare("INSERT INTO businesses (id, do_name, name, created_at) VALUES (?, ?, ?, ?)")
      .run(id, doName, name, nowIso());
    return { businessId: id, identityImportedAt: null };
  }

  /** The Durable Object name of an active business, or null when there's no such business. */
  resolveBusiness(businessId: string): { doName: string } | null {
    const row = this.sqlite
      .prepare("SELECT do_name, status FROM businesses WHERE id = ?")
      .get(businessId) as { do_name: string; status: string } | undefined;
    return row && row.status === "active" ? { doName: row.do_name } : null;
  }

  /**
   * A new business: its id, and the name of the Durable Object that will hold its books
   * (`business:<id>`). The business registers itself on its first start (registerBusiness).
   */
  createBusiness(name: string): { businessId: string; doName: string } {
    const id = newBusinessId();
    const doName = `business:${id}`;
    this.sqlite
      .prepare("INSERT INTO businesses (id, do_name, name, created_at) VALUES (?, ?, ?, ?)")
      .run(id, doName, name, nowIso());
    // Its MCP endpoint becomes a protected resource of the next Better Auth instance.
    forgetAuthInstances(this.authDeps);
    return { businessId: id, doName };
  }

  /**
   * Copies a page of a business's identity rows in, keeping every id. Rows already here are left
   * alone, so an interrupted copy can run again. Returns how many rows were added and skipped
   * (skipped: already here, or rejected by a constraint).
   */
  importIdentity(businessId: string, rows: IdentityRows): { added: number; skipped: number } {
    let added = 0;
    let skipped = 0;
    for (const table of IDENTITY_TABLES) {
      for (const source of rows[table] ?? []) {
        const row = table === "auth_api_tokens" ? { ...source, business_id: businessId } : source;
        const before = this.changes();
        try {
          insertRow(this.sqlite, table, row);
        } catch (err) {
          console.warn(
            `Directory: a ${table} row couldn't be copied:`,
            err instanceof Error ? err.message : err,
          );
        }
        if (this.changes() > before) added += 1;
        else skipped += 1;
      }
    }
    return { added, skipped };
  }

  private changes(): number {
    const row = this.sqlite.prepare("SELECT total_changes() AS n").get() as { n?: number };
    return Number(row?.n ?? 0);
  }

  /**
   * Ends the copy: the business's members become members here, and on the first copy of an install
   * Better Auth's secret comes along, so session cookies and connected apps' tokens stay valid.
   */
  finishIdentityImport(
    businessId: string,
    info: { memberIds: string[]; secret: string | null },
  ): { identityImportedAt: string } {
    const row = this.sqlite
      .prepare("SELECT identity_imported_at FROM businesses WHERE id = ?")
      .get(businessId) as { identity_imported_at: string | null } | undefined;
    if (!row) throw new Error("Unknown business");
    if (row.identity_imported_at) return { identityImportedAt: row.identity_imported_at };
    const otherImports = this.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM businesses WHERE identity_imported_at IS NOT NULL AND id != ?",
      )
      .get(businessId) as { n: number };
    if (info.secret && Number(otherImports.n) === 0) {
      setMeta(this.sqlite, "better_auth_secret", info.secret);
      forgetAuthInstances(this.authDeps);
    }
    this.addMembers(businessId, info.memberIds);
    const at = nowIso();
    this.sqlite
      .prepare("UPDATE businesses SET identity_imported_at = ? WHERE id = ?")
      .run(at, businessId);
    return { identityImportedAt: at };
  }

  private addMembers(businessId: string, userIds: string[]): void {
    for (const userId of userIds)
      this.sqlite
        .prepare(
          `INSERT INTO business_memberships (user_id, business_id, status, created_at) VALUES (?, ?, 'active', ?)
           ON CONFLICT(user_id, business_id) DO UPDATE SET status = 'active'`,
        )
        .run(userId, businessId, nowIso());
  }

  /**
   * A session or token made in the business after the copy (an old Worker version during the
   * deploy): its rows are copied in like the rest, with its member's membership.
   */
  importLateCredential(
    businessId: string,
    rows: IdentityRows,
    memberIds: string[],
  ): { added: number; skipped: number } {
    const result = this.importIdentity(businessId, rows);
    this.addMembers(businessId, memberIds);
    return result;
  }

  private isMember(businessId: string, userId: string): boolean {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    return row?.status === "active";
  }

  /** Creates or updates the person and makes them a member of the business. Returns their email. */
  ensureMember(businessId: string, userId: string, profile: IdentityProfile): string {
    const email = upsertAuthUser(this.sqlite, userId, profile);
    this.addMembers(businessId, [userId]);
    return email;
  }

  /**
   * The member left the business (deleted from its team): the membership goes, and with no other
   * membership left, the person's sign-in data goes too (sessions, password, two-factor, apps).
   */
  removeMember(businessId: string, userId: string): void {
    this.sqlite
      .prepare("DELETE FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .run(userId, businessId);
    this.revokeApiTokens(businessId, userId);
    this.sqlite.prepare("DELETE FROM auth_tokens WHERE user_source_id = ?").run(userId);
    const others = this.sqlite
      .prepare("SELECT COUNT(*) AS n FROM business_memberships WHERE user_id = ?")
      .get(userId) as { n: number };
    if (Number(others.n) > 0) return;
    for (const table of ["oauth_access_token", "oauth_refresh_token", "oauth_consent"])
      this.sqlite.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
    this.sqlite.prepare("UPDATE oauth_client SET user_id = NULL WHERE user_id = ?").run(userId);
    this.sqlite.prepare("DELETE FROM auth_user WHERE id = ?").run(userId);
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  /**
   * Who the request's credential (session cookie or bearer, personal access token, or on /api/mcp
   * an OAuth access token) belongs to, if they are an active member of `businessId`.
   */
  async authenticate(businessId: string, meta: CredentialMeta): Promise<AuthenticateResult> {
    const none: AuthenticateResult = { principal: null, refreshedCookie: null, unknown: null };
    const raw = parseSessionTokenFromHeaders({
      authorization: meta.authorization ?? undefined,
      cookie: meta.cookie ?? undefined,
    });
    if (!raw) return none;
    const viaBearer = (meta.authorization ?? "").toLowerCase().startsWith("bearer ");
    const pathname = new URL(meta.url).pathname;

    if (raw.startsWith(API_TOKEN_PREFIX)) {
      const apiToken = getApiToken(this.sqlite, raw);
      if (!apiToken) return { ...none, unknown: { kind: "apiToken", token: raw } };
      if (!this.apiTokenInBusiness(apiToken.id, businessId)) return { ...none, notMember: true };
      if (!this.isMember(businessId, apiToken.userSourceId)) return { ...none, notMember: true };
      return {
        ...none,
        principal: {
          userId: apiToken.userSourceId,
          token: raw,
          readOnly: apiToken.readOnly,
          apiTokenId: apiToken.id,
          apiTokenName: apiToken.name,
        },
      };
    }

    if (viaBearer && looksLikeJwt(raw)) {
      // OAuth access tokens only work on the MCP endpoint of the host they were issued for
      // (RFC 8707 audience): anywhere else they authenticate nobody.
      if (!isMcpPath(pathname)) return none;
      const grant = await verifyMcpAccessToken(
        this.authDeps,
        originOf(meta.url, meta.forwardedProto),
        raw,
        pathname,
      );
      if (!grant) return none;
      if (!this.isMember(businessId, grant.userSourceId)) return { ...none, notMember: true };
      const client = this.sqlite
        .prepare("SELECT name FROM oauth_client WHERE client_id = ?")
        .get(grant.clientId) as { name?: string | null } | undefined;
      return {
        ...none,
        principal: {
          userId: grant.userSourceId,
          token: raw,
          readOnly: grant.readOnly,
          oauthClientId: grant.clientId,
          oauthClientName: client?.name ?? undefined,
        },
      };
    }

    const token = readSessionToken(raw, this.secret());
    if (!token) return none;
    const session = getSession(this.sqlite, token);
    if (!session) return { ...none, unknown: { kind: "session", token } };
    if (!this.isMember(businessId, session.userSourceId)) return { ...none, notMember: true };
    return {
      principal: { userId: session.userSourceId, token },
      refreshedCookie:
        session.refreshed && !viaBearer ? signSessionToken(token, this.secret()) : null,
      unknown: null,
    };
  }

  private apiTokenInBusiness(id: string, businessId: string): boolean {
    const row = this.sqlite
      .prepare("SELECT business_id FROM auth_api_tokens WHERE id = ?")
      .get(id) as { business_id?: string } | undefined;
    return row?.business_id === businessId;
  }

  /** Starts a browser session for a member. Returns the token and the signed cookie value. */
  startSession(
    businessId: string,
    userId: string,
    profile: IdentityProfile,
    userAgent: string | null,
  ): { token: string; signed: string } {
    this.ensureMember(businessId, userId, profile);
    const { token } = createSession(this.sqlite, userId, userAgent);
    return { token, signed: signSessionToken(token, this.secret()) };
  }

  /**
   * Email and password sign-in through Better Auth (which runs two-factor). Without a password on
   * file the answer is a failure that takes as long as a wrong password.
   */
  async signIn(
    businessId: string,
    userId: string,
    profile: IdentityProfile,
    password: string,
    request: RequestInfo,
  ): Promise<{ ok: boolean; twoFactorRequired: boolean; cookies: string[] }> {
    const email = this.ensureMember(businessId, userId, profile);
    if (!hasCredential(this.sqlite, userId)) {
      verifyPassword(this.sqlite, "__none__", password);
      return { ok: false, twoFactorRequired: false, cookies: [] };
    }
    const origin = originOf(request.url, request.forwardedProto);
    const response = await authFor(this.authDeps, origin).handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "user-agent": request.userAgent ?? "",
          "cf-connecting-ip": request.clientIp,
        },
        body: JSON.stringify({ email, password, rememberMe: true }),
      }),
    );
    if (!response.ok) return { ok: false, twoFactorRequired: false, cookies: [] };
    const body = (await response.json().catch(() => ({}))) as { twoFactorRedirect?: boolean };
    return {
      ok: true,
      twoFactorRequired: Boolean(body.twoFactorRedirect),
      cookies: response.headers.getSetCookie(),
    };
  }

  /** Revokes the session a request presented (a signed cookie value or a bare bearer token). */
  logout(raw: string): void {
    const token = readSessionToken(raw, this.secret());
    if (token) revokeSession(this.sqlite, token);
  }

  verifyPassword(userId: string, password: string): boolean {
    return verifyPassword(this.sqlite, userId, password);
  }

  hasCredential(userId: string): boolean {
    return hasCredential(this.sqlite, userId);
  }

  hasTwoFactor(userId: string): boolean {
    return hasTwoFactor(this.sqlite, userId);
  }

  /** Which of these people have a password. */
  usersWithCredentials(userIds: string[]): string[] {
    return userIds.filter((id) => hasCredential(this.sqlite, id));
  }

  /** Sets a member's password. `revokeSessions`: sign them out everywhere, except `keepToken`. */
  setPassword(
    businessId: string,
    userId: string,
    profile: IdentityProfile,
    password: string,
    opts: { revokeSessions: boolean; keepToken?: string | null },
  ): void {
    this.ensureMember(businessId, userId, profile);
    setCredentialHash(this.sqlite, userId, hashPassword(password));
    if (opts.revokeSessions) revokeUserSessions(this.sqlite, userId, opts.keepToken ?? null);
  }

  revokeSessions(userId: string, exceptToken: string | null = null): void {
    revokeUserSessions(this.sqlite, userId, exceptToken);
  }

  createUserToken(userId: string, purpose: TokenPurpose): { token: string; expiresAt: string } {
    const { token, expiresAt } = createUserToken(this.sqlite, userId, purpose);
    return { token, expiresAt: expiresAt.toISOString() };
  }

  peekUserToken(token: string) {
    return peekUserToken(this.sqlite, token);
  }

  consumeUserToken(token: string) {
    return consumeUserToken(this.sqlite, token);
  }

  // -------------------------------------------------------------------------
  // Personal access tokens (one business each) and connected apps
  // -------------------------------------------------------------------------

  createApiToken(
    businessId: string,
    userId: string,
    opts: { name: string; readOnly?: boolean; expiresInDays?: number | null },
  ): { token: string; record: ApiTokenRecord } {
    return createApiToken(this.sqlite, userId, { ...opts, businessId });
  }

  listApiTokens(businessId: string, userId: string): ApiTokenRecord[] {
    return listApiTokens(this.sqlite, userId).filter((t) =>
      this.apiTokenInBusiness(t.id, businessId),
    );
  }

  revokeApiToken(businessId: string, userId: string, id: string): boolean {
    const live = this.sqlite
      .prepare(
        "SELECT 1 AS x FROM auth_api_tokens WHERE id = ? AND user_source_id = ? AND business_id = ? AND revoked_at IS NULL",
      )
      .get(id, userId, businessId);
    if (!live) return false;
    this.sqlite.prepare("UPDATE auth_api_tokens SET revoked_at = ? WHERE id = ?").run(nowIso(), id);
    return true;
  }

  revokeApiTokens(businessId: string, userId: string): void {
    this.sqlite
      .prepare(
        "UPDATE auth_api_tokens SET revoked_at = ? WHERE user_source_id = ? AND business_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), userId, businessId);
  }

  listConnectedApps(userId: string): ConnectedApp[] {
    return listConnectedAppsIn(this.sqlite, userId);
  }

  /** Disconnects the app of one of the member's consents. Returns its client id, or null. */
  disconnectConsent(userId: string, consentId: string): string | null {
    const consent = this.sqlite
      .prepare("SELECT client_id FROM oauth_consent WHERE id = ? AND user_id = ?")
      .get(consentId, userId) as { client_id?: string } | undefined;
    if (!consent?.client_id) return null;
    disconnectAppIn(this.sqlite, userId, consent.client_id);
    return consent.client_id;
  }

  /** Disconnects every app of the member. Returns how many. */
  disconnectAllApps(userId: string): number {
    const clientIds = this.sqlite
      .prepare("SELECT DISTINCT client_id FROM oauth_consent WHERE user_id = ?")
      .all(userId) as Array<{ client_id: string }>;
    for (const { client_id } of clientIds) disconnectAppIn(this.sqlite, userId, client_id);
    return clientIds.length;
  }

  // -------------------------------------------------------------------------
  // Better Auth over HTTP (two-factor, OAuth, discovery)
  // -------------------------------------------------------------------------

  /** Runs a Better Auth request. Returns its response and the audit events to record. */
  async authRequest(
    request: SerializedRequest,
  ): Promise<{ response: SerializedResponse; events: AuthEvent[] }> {
    const events: AuthEvent[] = [];
    const response = await handleAuthRequest(
      {
        ...this.authDeps,
        recordEvent: (type, source, payload) => events.push({ type, source, payload }),
      },
      request,
    );
    return { response, events };
  }

  /**
   * Checks a two-factor code for the signed-in session (re-confirming before a backup): an
   * authenticator code with `verify-totp`, otherwise a backup code, which uses it up.
   */
  async verifyTwoFactorCode(request: RequestInfo, code: string): Promise<boolean> {
    const origin = originOf(request.url, request.forwardedProto);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      origin,
      "user-agent": request.userAgent ?? "",
      "cf-connecting-ip": request.clientIp,
    };
    if (request.cookie) headers.cookie = request.cookie;
    if (request.authorization) headers.authorization = request.authorization;
    const totp = /^\d{6}$/.test(code);
    const response = await authFor(this.authDeps, origin).handler(
      new Request(`${origin}/api/auth/two-factor/${totp ? "verify-totp" : "verify-backup-code"}`, {
        method: "POST",
        headers,
        // The session already exists: a backup code must not start another one.
        body: JSON.stringify(totp ? { code } : { code, disableSession: true }),
      }),
    );
    return response.ok;
  }

  // -------------------------------------------------------------------------
  // Backups: a business's backup file carries its members' sign-in data
  // -------------------------------------------------------------------------

  /** The members' users, passwords, two-factor secrets and the business's access tokens. */
  exportMembers(businessId: string): IdentityRows {
    const ids = this.memberIds(businessId);
    const pick = (sql: string, ...params: unknown[]) =>
      this.sqlite.prepare(sql).all(...(params as never[])) as Array<Record<string, unknown>>;
    const rows: IdentityRows = { auth_user: [], auth_account: [], auth_two_factor: [] };
    for (const id of ids) {
      rows.auth_user!.push(...pick("SELECT * FROM auth_user WHERE id = ?", id));
      rows.auth_account!.push(...pick("SELECT * FROM auth_account WHERE user_id = ?", id));
      rows.auth_two_factor!.push(...pick("SELECT * FROM auth_two_factor WHERE user_id = ?", id));
    }
    rows.auth_api_tokens = pick(
      "SELECT * FROM auth_api_tokens WHERE business_id = ?",
      businessId,
    ).map(({ business_id: _b, ...row }) => row);
    return rows;
  }

  private memberIds(businessId: string): string[] {
    return (
      this.sqlite
        .prepare("SELECT user_id FROM business_memberships WHERE business_id = ?")
        .all(businessId) as Array<{ user_id: string }>
    ).map((r) => r.user_id);
  }

  /**
   * After a backup file was restored into the business: its members are the restored ones, signed
   * out (sessions and connected apps), with the passwords, two-factor secrets and access tokens of
   * the backup. Someone who also belongs to another business keeps their sign-in data.
   */
  replaceMembers(businessId: string, rows: IdentityRows, memberIds: string[]): void {
    const keep = new Set(memberIds);
    for (const id of this.memberIds(businessId)) {
      if (keep.has(id)) continue;
      this.removeMember(businessId, id);
    }
    const shared = (id: string) =>
      Number(
        (
          this.sqlite
            .prepare(
              "SELECT COUNT(*) AS n FROM business_memberships WHERE user_id = ? AND business_id != ?",
            )
            .get(id, businessId) as { n: number }
        ).n,
      ) > 0;
    const own = memberIds.filter((id) => !shared(id));
    for (const id of own) {
      this.sqlite.prepare("DELETE FROM auth_session WHERE user_id = ?").run(id);
      for (const table of ["oauth_access_token", "oauth_refresh_token", "oauth_consent"])
        this.sqlite.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
      this.sqlite.prepare("DELETE FROM auth_two_factor WHERE user_id = ?").run(id);
      this.sqlite.prepare("DELETE FROM auth_account WHERE user_id = ?").run(id);
      this.sqlite.prepare("DELETE FROM auth_tokens WHERE user_source_id = ?").run(id);
    }
    this.sqlite.prepare("DELETE FROM auth_api_tokens WHERE business_id = ?").run(businessId);
    const ownSet = new Set(own);
    const forOwn = (list: Array<Record<string, unknown>> | undefined, key: string) =>
      (list ?? []).filter((r) => ownSet.has(String(r[key])));
    for (const user of forOwn(rows.auth_user, "id")) {
      const exists = this.sqlite.prepare("SELECT 1 AS x FROM auth_user WHERE id = ?").get(user.id);
      if (!exists) insertRow(this.sqlite, "auth_user", user);
      else
        this.sqlite
          .prepare(
            "UPDATE auth_user SET name = ?, two_factor_enabled = ?, updated_at = ? WHERE id = ?",
          )
          .run(
            user.name as never,
            (user.two_factor_enabled ?? 0) as never,
            Date.now(),
            user.id as never,
          );
    }
    this.importIdentity(businessId, {
      auth_account: forOwn(rows.auth_account, "user_id"),
      auth_two_factor: forOwn(rows.auth_two_factor, "user_id"),
      auth_api_tokens: (rows.auth_api_tokens ?? []).filter((r) =>
        keep.has(String(r.user_source_id)),
      ),
    });
    this.addMembers(businessId, memberIds);
  }

  /** Expired sessions, links, verification values and counters. */
  prune(): void {
    purgeExpiredIdentityRows(this.sqlite);
  }

  /** Test hook: the raw token hash a personal access token is stored under. */
  static tokenHash(token: string): string {
    return sha256Hex(token);
  }

  /** The meta value `key` (tests and diagnostics). */
  meta(key: string): string | null {
    return getMeta(this.sqlite, key);
  }
}

/** The methods a business may call (Workers RPC: `FreshbosDirectoryDO.invoke`). */
export const DIRECTORY_METHODS = [
  "registerBusiness",
  "resolveBusiness",
  "createBusiness",
  "importIdentity",
  "finishIdentityImport",
  "importLateCredential",
  "ensureMember",
  "removeMember",
  "authenticate",
  "startSession",
  "signIn",
  "logout",
  "verifyPassword",
  "hasCredential",
  "hasTwoFactor",
  "usersWithCredentials",
  "setPassword",
  "revokeSessions",
  "createUserToken",
  "peekUserToken",
  "consumeUserToken",
  "createApiToken",
  "listApiTokens",
  "revokeApiToken",
  "revokeApiTokens",
  "listConnectedApps",
  "disconnectConsent",
  "disconnectAllApps",
  "authRequest",
  "verifyTwoFactorCode",
  "exportMembers",
  "replaceMembers",
] as const satisfies ReadonlyArray<keyof DirectoryService>;
export type DirectoryMethod = (typeof DIRECTORY_METHODS)[number];

/** The directory as a business sees it: every method async (an RPC). */
export type DirectoryClient = {
  [K in DirectoryMethod]: (
    ...args: Parameters<DirectoryService[K]>
  ) => Promise<Awaited<ReturnType<DirectoryService[K]>>>;
};

/** Runs one allowed method. Used by the Durable Object's `invoke` and the in-process client. */
export async function invokeDirectory(
  service: DirectoryService,
  method: string,
  args: unknown[],
): Promise<unknown> {
  if (!(DIRECTORY_METHODS as readonly string[]).includes(method))
    throw new Error(`Unknown directory method: ${method}`);
  const fn = service[method as DirectoryMethod] as (...a: unknown[]) => unknown;
  return fn.apply(service, args);
}

/** A DirectoryClient over `invoke(method, args)` (an RPC stub, or an in-process call). */
export function directoryClient(
  invoke: (method: DirectoryMethod, args: unknown[]) => Promise<unknown>,
): DirectoryClient {
  const client = {} as Record<string, unknown>;
  for (const method of DIRECTORY_METHODS)
    client[method] = (...args: unknown[]) => invoke(method, args);
  return client as DirectoryClient;
}

/** In-process client for tests: values are copied both ways, as Workers RPC does. */
export function localDirectoryClient(service: DirectoryService): DirectoryClient {
  const copy = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
  return directoryClient(async (method, args) =>
    copy(await invokeDirectory(service, method, copy(args))),
  );
}
