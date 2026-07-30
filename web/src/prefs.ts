// In-memory cache over the server's per-user prefs (/api/prefs), hydrated
// once per page as part of the boot gate. Owners (tokens.ts, sidebarWidths.ts,
// …) keep their synchronous getStored*/persist* API and read/write through
// this cache — pre-hydration reads return undefined and the owner's default
// applies (the accepted boot flash). Writes are cache-first with a
// fire-and-forget POST: prefs are cosmetic, so a failed write keeps the
// cached value and warns instead of reverting (contrast sign-offs, which are
// review evidence and revert loudly).
//
// Hydration also runs the one-time localStorage seed (Q-S1 = A): any key the
// server is missing but localStorage still holds is parsed from its legacy
// format, POSTed, and its localStorage copy deleted — current selections
// survive the move. A key whose seed POST fails keeps its copy so the next
// boot retries.

import { getJson, postJson } from "./apiClient";

interface SeedSource {
  legacyKey: string;
  /** Legacy localStorage format → real pref value; undefined = unparseable, skip. */
  parse: (raw: string) => unknown;
}

const parseBool = (raw: string): boolean | undefined =>
  raw === "true" ? true : raw === "false" ? false : undefined;

const parseNumber = (raw: string): number | undefined => {
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
};

const parseBoolMap = (raw: string): Record<string, boolean> | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return undefined;
  }
};

const parseStringArray = (raw: string): string[] | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return undefined;
  }
};

const SEED_SOURCES: Record<string, SeedSource> = {
  "theme": { legacyKey: "shippable:theme", parse: (raw) => raw },
  "sidebar-width": { legacyKey: "shippable:sidebar-width", parse: parseNumber },
  "inspector-width": { legacyKey: "shippable:inspector-width", parse: parseNumber },
  "ligatures": { legacyKey: "shippable:ligatures", parse: parseBool },
  "inline-comments": { legacyKey: "shippable:inline-comments", parse: parseBool },
  "show-inspector": { legacyKey: "shippable:show-inspector", parse: parseBool },
  "hide-non-active-comments": {
    legacyKey: "shippable:hide-non-active-comments",
    parse: parseBool,
  },
  "liveReload": { legacyKey: "shippable:liveReload:v1", parse: parseBoolMap },
  "githubTrustedHosts": {
    legacyKey: "shippable:githubTrustedHosts:v1",
    parse: parseStringArray,
  },
};

let cache: Record<string, unknown> = {};
let hydration: Promise<void> | null = null;

/** Synchronous cache read. Undefined before hydration or for an unset key —
 *  the owner's default applies. Owners validate the type themselves. */
export function getPref(key: string): unknown {
  return cache[key];
}

/** Cache-first write-through. The cached value sticks even when the POST
 *  fails; the next successful write converges the server. */
export function setPref(key: string, value: unknown): void {
  cache = { ...cache, [key]: value };
  void postJson<{ ok: true }>("/api/prefs", { key, value }).catch((err: unknown) => {
    console.warn("[shippable] pref write failed:", err);
  });
}

/** Hydrate the cache from the server, once per page. Safe to call from
 *  several boot paths — concurrent and repeat calls share one hydration.
 *  A failed GET resolves (prefs must never block boot) but leaves the
 *  promise unset so a later call can retry. */
export function hydratePrefs(): Promise<void> {
  hydration ??= doHydrate();
  return hydration;
}

async function doHydrate(): Promise<void> {
  let server: Record<string, unknown>;
  try {
    ({ prefs: server } = await getJson<{ prefs: Record<string, unknown> }>("/api/prefs"));
  } catch (err) {
    console.warn("[shippable] prefs hydration failed:", err);
    hydration = null;
    return;
  }
  cache = { ...server };

  await Promise.all(
    Object.entries(SEED_SOURCES).map(async ([key, { legacyKey, parse }]) => {
      let raw: string | null;
      try {
        raw = localStorage.getItem(legacyKey);
      } catch {
        return;
      }
      if (raw === null) return;
      if (key in server) {
        removeLegacy(legacyKey);
        return;
      }
      const value = parse(raw);
      if (value === undefined) return;
      cache = { ...cache, [key]: value };
      try {
        await postJson<{ ok: true }>("/api/prefs", { key, value });
        removeLegacy(legacyKey);
      } catch (err) {
        // Keep the localStorage copy — the next boot's hydration retries.
        console.warn("[shippable] pref seed failed:", err);
      }
    }),
  );
}

function removeLegacy(legacyKey: string): void {
  try {
    localStorage.removeItem(legacyKey);
  } catch {
    // ignore — a surviving copy only means a redundant seed check next boot
  }
}

/** Test-only: drop the cache and hydration latch. */
export function resetPrefsForTests(): void {
  cache = {};
  hydration = null;
}
