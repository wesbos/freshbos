/**
 * Follow-up to #1599: SQLite's lower() folds A–Z only, so instr(lower(text), lower(q)) missed
 * "CAFÉ" in "Café Example" (É stays É). Searches now also try the query lowercased in JavaScript,
 * so an accented search typed in capitals matches, and "Étoile" still finds "Étoile". ("étoile"
 * can't find "Étoile": SQLite can't lowercase the stored É, and v0.8.67's LIKE couldn't either.)
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const CAFE = "Café Example";
const ETOILE = "Étoile Studio";
/** [query, the name it must find] */
const CASES: Array<[string, string]> = [
  ["CAFÉ", CAFE],
  ["café", CAFE],
  ["Étoile", ETOILE],
  ["ÉTOILE", ETOILE],
];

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

const q = (s: string) => encodeURIComponent(s);

describe("accented searches in any case (#1599 follow-up)", () => {
  it("GET /api/clients/pick?q= finds Café Example by CAFÉ and Étoile Studio by Étoile", async () => {
    const { post, get } = await setup();
    const byName: Record<string, string> = {};
    for (const name of [CAFE, ETOILE, "Other Co"])
      byName[name] = (await post("/api/resources/clients", { organization: name })).sourceId;
    for (const [s, name] of CASES)
      expect(
        (await get(`/api/clients/pick?q=${q(s)}`)).map((c: { sourceId: string }) => c.sourceId),
        s,
      ).toEqual([byName[name]]);
  });

  it("GET /api/expenses?q=, ?vendor= and ?category= match accented text in any case", async () => {
    const { post, get } = await setup();
    for (const name of [CAFE, ETOILE]) {
      const category = await post("/api/resources/expenseCategories", { category: name });
      await post("/api/expenses", {
        vendor: name,
        categorySourceId: category.sourceId,
        amount: "25.00",
        currencyCode: "USD",
        date: "2026-01-01",
      });
    }
    await post("/api/expenses", {
      vendor: "Example Coffee",
      amount: "5.00",
      currencyCode: "USD",
      date: "2026-01-02",
    });
    for (const [s, name] of CASES)
      for (const param of ["q", "vendor", "category"]) {
        const path = `/api/expenses?${param}=${q(s)}`;
        expect(
          (await get(path)).map((e: { vendor: string }) => e.vendor),
          path,
        ).toEqual([name]);
      }
  });

  it("the Banking transactions list and the owed-invoice picker match accented text in any case", async () => {
    const { app, post, get } = await setup();
    const insert = app.sqlite.prepare(
      `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, description, merchant, amount, currency_code, status, raw_json)
       VALUES (?, 'conn-a', '2026-01-01', 'Card', ?, '10', 'USD', 'unmatched', '{}')`,
    );
    insert.run("tx-cafe", CAFE);
    insert.run("tx-etoile", ETOILE);
    insert.run("tx-other", "Shop");
    const txOf: Record<string, string> = { [CAFE]: "tx-cafe", [ETOILE]: "tx-etoile" };
    const invoiceOf: Record<string, string> = {};
    for (const name of [CAFE, ETOILE]) {
      const client = await post("/api/resources/clients", { organization: name });
      invoiceOf[name] = (
        await post("/api/resources/invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          lines: [{ name: "Work", qty: 1, unitCost: 100 }],
        })
      ).sourceId;
    }
    for (const [s, name] of CASES) {
      const tx = await get(`/api/banking/transactions/list?connection=conn-a&q=${q(s)}`);
      expect(
        tx.rows.map((r: { sourceId: string }) => r.sourceId),
        `banking ${s}`,
      ).toEqual([txOf[name]]);
      expect(tx.total, `banking total ${s}`).toBe(1);
      const inv = await get(`/api/invoices/list?owed=1&q=${q(s)}`);
      expect(
        inv.rows.map((r: { sourceId: string }) => r.sourceId),
        `owed ${s}`,
      ).toEqual([invoiceOf[name]]);
    }
  });
});
