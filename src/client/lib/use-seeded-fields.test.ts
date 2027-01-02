import { describe, expect, it } from "vite-plus/test";
import { reseedFields } from "./use-seeded-fields";

const saved = { vendor: "Acme Inc.", amount: "123.45", notes: "", isPersonal: false };

describe("reseedFields (#1598)", () => {
  it("fills in untouched fields when the full record loads", () => {
    const fromRow = { ...saved, notes: "" };
    const loaded = { ...saved, notes: "Desk" };
    expect(reseedFields(fromRow, fromRow, loaded, null)).toEqual(loaded);
  });

  it("keeps what was typed before the full record loaded", () => {
    const fromRow = { ...saved };
    const typed = { ...saved, amount: "99.10" };
    const loaded = { ...saved, notes: "Desk" };
    expect(reseedFields(typed, fromRow, loaded, null)).toEqual({
      ...saved,
      amount: "99.10",
      notes: "Desk",
    });
  });

  it("keeps what was typed while a save was finishing", () => {
    // Saved vendor "Acme Tools"; typed notes during the save; the saved record comes back.
    const baseline = { ...saved };
    const sent = { ...saved, vendor: "Acme Tools" };
    const current = { ...sent, notes: "Desk for January" };
    const returned = { ...sent };
    expect(reseedFields(current, baseline, returned, sent)).toEqual(current);
  });

  it("keeps an amount typed during a save of other fields", () => {
    const sent = { ...saved, notes: "Desk" };
    const current = { ...sent, amount: "99.10" };
    expect(reseedFields(current, saved, { ...sent }, sent)).toEqual(current);
  });

  it("shows the stored form of a saved value that is unchanged since the save", () => {
    const sent = { ...saved, amount: "99.1" };
    const returned = { ...saved, amount: "99.10" };
    expect(reseedFields(sent, saved, returned, sent).amount).toBe("99.10");
  });

  it("returns the same object when nothing changes", () => {
    const current = { ...saved };
    expect(reseedFields(current, saved, { ...saved }, null)).toBe(current);
  });
});
