/**
 * One MCP connector per business (#652, #290): business #1 at /api/mcp, another business at
 * /api/mcp/<businessId>, each its own OAuth protected resource. A connected app's token works only
 * at the endpoint (business) it was approved for.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const { handleWellKnown } = await import("./auth/forward");

type App = ReturnType<typeof createTestApp>;
const ORIGIN = "https://books.example.com";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => `203.0.113.${(ipCounter++ % 250) + 1}`;

async function raw(app: App, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", ip());
  const res = await app.app.request(`${ORIGIN}${path}`, { ...init, headers });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, json, headers: res.headers };
}

async function setUp(app: App, email: string, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner: { ...TEST_OWNER, email } },
    { "cf-connecting-ip": ip() },
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

async function registerClaude(app: App): Promise<string> {
  const res = await raw(app, "/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.client_id as string;
}

/** Authorize + consent (as the app's signed-in member) + code exchange, for `resource`. */
async function connect(app: App, clientId: string, resource: string): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    scope: "mcp:read mcp:write offline_access",
    resource,
  });
  const az = await app.request("GET", `/api/auth/oauth2/authorize?${query}`);
  expect(az.status, JSON.stringify(az.json)).toBe(302);
  const location = new URL(az.headers.get("location")!, ORIGIN);
  const approved = await app.request("POST", "/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: location.search.slice(1),
  });
  expect(approved.status, JSON.stringify(approved.json)).toBe(200);
  const code = new URL(approved.json.url).searchParams.get("code")!;
  const tokens = await raw(app, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
      resource,
    }).toString(),
  });
  expect(tokens.status, JSON.stringify(tokens.json)).toBe(200);
  return tokens.json.access_token as string;
}

const toolsList = (app: App, path: string, token: string) =>
  raw(app, path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("an MCP connector per business", { timeout: 30_000 }, () => {
  it("binds each connected app's token to the business it was approved for", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    // Claude registered before the second business existed.
    const clientId = await registerClaude(acme);
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexPath = `/api/mcp/${globex.businessId}`;

    const acmeToken = await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexToken = await connect(globex, clientId, `${ORIGIN}${globexPath}`);

    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
    // Each token is for its own endpoint only.
    const crossed = await toolsList(acme, globexPath, acmeToken);
    expect(crossed.status).toBe(401);
    expect(crossed.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource${globexPath}"`,
    );
    expect((await toolsList(acme, "/api/mcp", globexToken)).status).toBe(401);

    // Each endpoint describes itself.
    const metadata = async (path: string) => {
      await acme.request("GET", "/api/auth/session");
      const res = await handleWellKnown(new Request(`${ORIGIN}${path}`))!;
      expect(res.status).toBe(200);
      return (await res.json()) as { resource: string };
    };
    expect((await metadata(`/.well-known/oauth-protected-resource${globexPath}`)).resource).toBe(
      `${ORIGIN}${globexPath}`,
    );
    expect((await metadata("/.well-known/oauth-protected-resource/api/mcp")).resource).toBe(
      `${ORIGIN}/api/mcp`,
    );
    // AI Assistants shows each business its own address.
    expect((await globex.request("GET", "/api/auth/tokens")).json.mcpPath).toBe(globexPath);

    // Disconnecting the app in Acme leaves Globex's connection alone.
    const acmeApp = (await acme.request("GET", "/api/auth/connected-apps")).json.data[0];
    expect((await acme.request("DELETE", `/api/auth/connected-apps/${acmeApp.id}`)).status).toBe(
      200,
    );
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(401);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
  });
});
