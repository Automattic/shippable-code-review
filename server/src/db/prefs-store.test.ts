import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getDb, initDb, resetForTests } from "./index.ts";
import { getPrefs, setPref } from "./prefs-store.ts";

beforeEach(async () => {
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
});

afterEach(() => {
  resetForTests();
});

describe("getPrefs", () => {
  it("returns an empty object for a user with no prefs", () => {
    expect(getPrefs("u1")).toEqual({});
  });
});

describe("setPref", () => {
  it("round-trips a pref value as the raw JSON string", () => {
    setPref("u1", "theme", '"dark"');
    expect(getPrefs("u1")).toEqual({ theme: '"dark"' });
  });

  it("stamps updated_at with the current time", () => {
    const before = Date.now();
    setPref("u1", "theme", '"dark"');

    const row = getDb()
      .prepare("SELECT updated_at FROM prefs WHERE user_id = ? AND key = ?")
      .get("u1", "theme") as { updated_at: string };
    expect(new Date(row.updated_at).getTime()).toBeGreaterThanOrEqual(before);
  });

  it("overwrites an existing value for the same key", () => {
    setPref("u1", "theme", '"dark"', "2026-01-01T00:00:00.000Z");
    setPref("u1", "theme", '"light"', "2026-01-02T00:00:00.000Z");

    expect(getPrefs("u1")).toEqual({ theme: '"light"' });
    const row = getDb()
      .prepare("SELECT updated_at FROM prefs WHERE user_id = ? AND key = ?")
      .get("u1", "theme") as { updated_at: string };
    expect(row.updated_at).toBe("2026-01-02T00:00:00.000Z");
  });

  it("deletes the row when valueJson is null", () => {
    setPref("u1", "theme", '"dark"');
    setPref("u1", "theme", null);
    expect(getPrefs("u1")).toEqual({});
  });

  it("deleting a pref that was never set is a no-op, not an error", () => {
    expect(() => setPref("u1", "never-set", null)).not.toThrow();
    expect(getPrefs("u1")).toEqual({});
  });

  it("keeps multiple keys independent for the same user", () => {
    setPref("u1", "theme", '"dark"');
    setPref("u1", "density", '"compact"');

    expect(getPrefs("u1")).toEqual({ theme: '"dark"', density: '"compact"' });
  });

  it("keeps prefs isolated per user", () => {
    setPref("u1", "theme", '"dark"');
    setPref("u2", "theme", '"light"');

    expect(getPrefs("u1")).toEqual({ theme: '"dark"' });
    expect(getPrefs("u2")).toEqual({ theme: '"light"' });
  });
});
