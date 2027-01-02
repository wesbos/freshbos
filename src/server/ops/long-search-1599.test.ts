/**
 * #1599: a search longer than 48 characters failed with "LIKE or GLOB pattern too complex", because
 * Durable Object SQLite caps LIKE patterns at 50 bytes (the two `%` count). Searches now use
 * instr(), so long queries, accented ones (more bytes than characters) included, find the record.
 * The test app's Durable Object stand-in refuses long LIKE patterns the same way.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

// 63 characters, and an accented one under 48 characters but over 50 bytes.
const LONG = "Acme Industrial Supplies and Equipment Rentals of North America";
const ACCENTED = "Éléphant Économique Événements Étés Déjà Vu Été";

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const post = async (path: string, body: Record<string, unknown>) => {
    const r = await app.request("POST", path, body);
    if (r.status >= 300) throw new Error(`${path} ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.data as { sourceId: string } & Record<string, unknown>;
  };
  const get = async (path: string) => {
    const r = await app.request("GET", path);
    if (r.status >= 300) throw new Error(`${path} ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.data;
  };
  return { app, post, get };
}

const ids = (rows: Array<{ sourceId: string }>) => rows.map((r) => r.sourceId);
const q = (s: string) => encodeURIComponent(s);

describe("long searches (#1599)", () => {
  it("the test database refuses a LIKE pattern over 50 bytes, as Durable Object SQLite does", async () => {
    const { app } = await setup();
    expect(LONG.length).toBeGreaterThanOrEqual(63);
    expect(ACCENTED.length).toBeLessThan(48);
    expect(Buffer.byteLength(`%${ACCENTED}%`)).toBeGreaterThan(50);
    expect(() => app.sqlite.prepare("SELECT 1 AS x WHERE 'a' LIKE ?").get(`%${LONG}%`)).toThrow(
      /LIKE or GLOB pattern too complex/,
    );
    // Short patterns still work, in any ASCII case, with an escape.
    expect(
      app.sqlite.prepare("SELECT 'Acme 50%' LIKE ? ESCAPE '!' AS x").get("%acme 50!%"),
    ).toEqual({ x: 1 });
  });

  it("GET /api/clients/pick?q= finds a client by a long or accented name, in any case", async () => {
    const { post, get } = await setup();
    const long = await post("/api/resources/clients", { organization: LONG });
    const accented = await post("/api/resources/clients", { organization: ACCENTED });
    await post("/api/resources/clients", { organization: "Other Co" });
    expect(ids(await get(`/api/clients/pick?q=${q(LONG)}`))).toEqual([long.sourceId]);
    expect(ids(await get(`/api/clients/pick?q=${q(LONG.toUpperCase())}`))).toEqual([long.sourceId]);
    expect(ids(await get(`/api/clients/pick?q=${q(ACCENTED)}`))).toEqual([accented.sourceId]);
    // %, _ are plain characters.
    expect(await get(`/api/clients/pick?q=${q("%")}`)).toEqual([]);
    expect(await get(`/api/clients/pick?q=${q(`${LONG} and more`)}`)).toEqual([]);
  });

  it("GET /api/expenses?q=, ?vendor= and ?category= find an expense by long text", async () => {
    const { post, get } = await setup();
    const category = await post("/api/resources/expenseCategories", { category: LONG });
    await post("/api/expenses", {
      vendor: LONG,
      notes: `Notes: ${ACCENTED}`,
      categorySourceId: category.sourceId,
      amount: "25.00",
      currencyCode: "USD",
      date: "2026-01-01",
    });
    await post("/api/expenses", {
      vendor: "Example Coffee",
      amount: "5.00",
      currencyCode: "USD",
      date: "2026-01-02",
    });
    for (const path of [
      `/api/expenses?q=${q(LONG)}`,
      `/api/expenses?q=${q(LONG.toLowerCase())}`,
      `/api/expenses?q=${q(ACCENTED)}`,
      `/api/expenses?vendor=${q(LONG)}`,
      `/api/expenses?vendor=${q(LONG.slice(1))}`,
      `/api/expenses?category=${q(LONG.slice(1))}`,
    ])
      expect(
        (await get(path)).map((e: { vendor: string }) => e.vendor),
        path,
      ).toEqual([LONG]);
    expect(await get(`/api/expenses?q=${q("50%")}`)).toEqual([]);
  });

  it("the Banking transactions list and the owed-invoice picker take long searches", async () => {
    const { app, post, get } = await setup();
    app.sqlite
      .prepare(
        `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, description, merchant, amount, currency_code, status, raw_json)
         VALUES (?, 'conn-a', '2026-01-01', ?, ?, '10', 'USD', 'unmatched', '{}')`,
      )
      .run("tx-long", ACCENTED, LONG);
    app.sqlite
      .prepare(
        `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, description, merchant, amount, currency_code, status, raw_json)
         VALUES ('tx-other', 'conn-a', '2026-01-02', 'Card', 'Shop', '5', 'USD', 'unmatched', '{}')`,
      )
      .run();
    for (const s of [LONG, LONG.toUpperCase(), ACCENTED]) {
      const found = await get(`/api/banking/transactions/list?connection=conn-a&q=${q(s)}`);
      expect(ids(found.rows), s).toEqual(["tx-long"]);
    }

    const client = await post("/api/resources/clients", { organization: LONG });
    const invoice = await post("/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const { rows } = await get(`/api/invoices/list?owed=1&q=${q(LONG)}`);
    expect(ids(rows)).toEqual([invoice.sourceId]);
  });
});
