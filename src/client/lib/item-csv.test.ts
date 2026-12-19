import { describe, expect, it } from "vite-plus/test";
import { parseCsv } from "./csv";
import { planItemImport, unknownItemCsvHeaders } from "./item-csv";

const plan = (csv: string, existingNames: string[] = []) =>
  planItemImport(parseCsv(csv), { existingNames, defaultCurrency: "USD", locale: "en-US" });

describe("planItemImport (#685)", () => {
  it("reads columns by header name, in any order", () => {
    const p = plan(
      'Rate,Name,Description,SKU,Stock,Currency\n10,Acme Widget,desc,SKU1,,usd\n"1,234.50",Acme Big,"has ""quotes""",SKU2,4,USD\n',
    );
    expect(p.problems).toEqual([]);
    expect(p.items).toEqual([
      {
        name: "Acme Widget",
        description: "desc",
        sku: "SKU1",
        stock: null,
        rate: "10.00",
        currency: "USD",
      },
      {
        name: "Acme Big",
        description: 'has "quotes"',
        sku: "SKU2",
        stock: "4",
        rate: "1234.50",
        currency: "USD",
      },
    ]);
  });

  it("keeps a quoted multi-line description in one item", () => {
    const p = plan('Name,Description\nAcme Multi,"line one\nline two"\n');
    expect(p.items).toHaveLength(1);
    expect(p.items[0].description).toBe("line one\nline two");
  });

  it("reads Export Items' own headers back", () => {
    const p = plan(
      "name,description,sku,current_stock,rate,currency,taxes\nAcme Bolt,,B1,3,2.50,CAD,\n",
    );
    expect(p.items[0]).toMatchObject({
      name: "Acme Bolt",
      stock: "3",
      rate: "2.50",
      currency: "CAD",
    });
    expect(unknownItemCsvHeaders(["name", "taxes"])).toEqual(["taxes"]);
  });

  it("refuses bad rows instead of importing them as $0 or 'Imported Item'", () => {
    const p = plan(
      "Name,Rate,Stock,Currency\nAcme Bad,abc,,USD\nAcme Neg,-15,,USD\n,5,,USD\nAcme Yen,1.5,,JPY\nAcme Stock,1,2.5,USD\nAcme Cur,1,,XYZ\n",
    );
    expect(p.items).toEqual([]);
    expect(p.problems).toHaveLength(6);
    expect(p.problems[0]).toMatch(/^Line 2: rate "abc" is not a number/);
    expect(p.problems[1]).toMatch(/^Line 3: .*negative/);
    expect(p.problems[2]).toMatch(/^Line 4: needs a name/);
    expect(p.problems[3]).toMatch(/^Line 5: .*whole numbers/);
    expect(p.problems[4]).toMatch(/^Line 6: stock/);
    expect(p.problems[5]).toMatch(/^Line 7: .*currency code/);
  });

  it("needs a Name column", () => {
    expect(plan("Title2,Rate\nx,1\n").problems[0]).toMatch(/needs a "Name" column/);
  });

  it("skips items that already exist or repeat in the file", () => {
    const p = plan("Name,Rate\nAcme Widget,1\nacme widget,2\nAcme New,3\nAcme New,4\n", [
      "ACME WIDGET",
    ]);
    expect(p.items.map((i) => i.name)).toEqual(["Acme New"]);
    expect(p.duplicates).toBe(3);
  });
});
