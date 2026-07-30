// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPref, hydratePrefs, resetPrefsForTests, setPref } from "./prefs";

const getJson = vi.fn();
const postJson = vi.fn();
vi.mock("./apiClient", () => ({
  getJson: (...args: unknown[]) => getJson(...args),
  postJson: (...args: unknown[]) => postJson(...args),
}));

beforeEach(() => {
  getJson.mockReset().mockResolvedValue({ prefs: {} });
  postJson.mockReset().mockResolvedValue({ ok: true });
  resetPrefsForTests();
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("getPref / setPref", () => {
  it("returns undefined before hydration — owners fall back to their defaults", () => {
    expect(getPref("theme")).toBeUndefined();
  });

  it("setPref is cache-first: the value reads back immediately and POSTs once", () => {
    setPref("ligatures", false);
    expect(getPref("ligatures")).toBe(false);
    expect(postJson).toHaveBeenCalledExactlyOnceWith("/api/prefs", {
      key: "ligatures",
      value: false,
    });
  });

  it("keeps the cache value and warns when the POST fails — prefs are not review evidence", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    postJson.mockRejectedValueOnce(new Error("down"));

    setPref("theme", "dollhouse");
    await Promise.resolve();
    await Promise.resolve();

    expect(getPref("theme")).toBe("dollhouse");
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("hydratePrefs", () => {
  it("populates the cache from GET /api/prefs", async () => {
    getJson.mockResolvedValue({ prefs: { theme: "light", "sidebar-width": 400 } });

    await hydratePrefs();

    expect(getJson).toHaveBeenCalledExactlyOnceWith("/api/prefs");
    expect(getPref("theme")).toBe("light");
    expect(getPref("sidebar-width")).toBe(400);
  });

  it("is idempotent — a second call reuses the first hydration", async () => {
    await hydratePrefs();
    await hydratePrefs();
    expect(getJson).toHaveBeenCalledOnce();
  });

  it("leaves the cache empty and warns when the GET fails, allowing a later retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    getJson.mockRejectedValueOnce(new Error("down"));

    await hydratePrefs();
    expect(getPref("theme")).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();

    getJson.mockResolvedValue({ prefs: { theme: "light" } });
    await hydratePrefs();
    expect(getPref("theme")).toBe("light");
  });
});

describe("hydratePrefs — one-time localStorage seed (Q-S1 = A)", () => {
  it("POSTs each legacy value the server is missing, parsed to its real type, and deletes the copies", async () => {
    localStorage.setItem("shippable:theme", "dollhouse");
    localStorage.setItem("shippable:sidebar-width", "400");
    localStorage.setItem("shippable:ligatures", "false");
    localStorage.setItem("shippable:liveReload:v1", JSON.stringify({ "/wt": false }));
    localStorage.setItem(
      "shippable:githubTrustedHosts:v1",
      JSON.stringify(["ghe.example.com"]),
    );

    await hydratePrefs();

    const posted = new Map(
      postJson.mock.calls.map(([, body]) => {
        const b = body as { key: string; value: unknown };
        return [b.key, b.value];
      }),
    );
    expect(posted.get("theme")).toBe("dollhouse");
    expect(posted.get("sidebar-width")).toBe(400);
    expect(posted.get("ligatures")).toBe(false);
    expect(posted.get("liveReload")).toEqual({ "/wt": false });
    expect(posted.get("githubTrustedHosts")).toEqual(["ghe.example.com"]);

    // Seeded values serve reads immediately.
    expect(getPref("theme")).toBe("dollhouse");
    expect(getPref("sidebar-width")).toBe(400);

    // The localStorage copies are gone.
    expect(localStorage.getItem("shippable:theme")).toBeNull();
    expect(localStorage.getItem("shippable:sidebar-width")).toBeNull();
    expect(localStorage.getItem("shippable:ligatures")).toBeNull();
    expect(localStorage.getItem("shippable:liveReload:v1")).toBeNull();
    expect(localStorage.getItem("shippable:githubTrustedHosts:v1")).toBeNull();
  });

  it("server-held keys win over localStorage: no POST, local copy still deleted", async () => {
    localStorage.setItem("shippable:theme", "dollhouse");
    getJson.mockResolvedValue({ prefs: { theme: "light" } });

    await hydratePrefs();

    expect(postJson).not.toHaveBeenCalled();
    expect(getPref("theme")).toBe("light");
    expect(localStorage.getItem("shippable:theme")).toBeNull();
  });

  it("keeps the localStorage copy when its seed POST fails, so the next boot retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem("shippable:theme", "dollhouse");
    postJson.mockRejectedValueOnce(new Error("down"));

    await hydratePrefs();

    expect(localStorage.getItem("shippable:theme")).toBe("dollhouse");
    expect(warn).toHaveBeenCalled();
  });

  it("skips legacy values that don't parse (garbage widths, malformed JSON)", async () => {
    localStorage.setItem("shippable:sidebar-width", "not-a-number");
    localStorage.setItem("shippable:liveReload:v1", "{ not json");

    await hydratePrefs();

    expect(postJson).not.toHaveBeenCalled();
    expect(getPref("sidebar-width")).toBeUndefined();
    expect(getPref("liveReload")).toBeUndefined();
  });
});
