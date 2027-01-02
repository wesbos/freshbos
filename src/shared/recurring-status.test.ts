import { describe, expect, it } from "vite-plus/test";
import { isActiveRecurringStatus } from "./recurring-status";

describe("isActiveRecurringStatus", () => {
  it("reads a missing, blank or padded Active status as Active", () => {
    for (const status of [undefined, null, "", "  ", "active", "Active", " active ", "ACTIVE "])
      expect(isActiveRecurringStatus(status), JSON.stringify(status)).toBe(true);
  });

  it("reads every other status as stopped", () => {
    for (const status of ["paused", "Paused", "disabled", "completed", "inactive", "actives"])
      expect(isActiveRecurringStatus(status), status).toBe(false);
  });
});
