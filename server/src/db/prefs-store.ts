import { getDb } from "./index.ts";

// Data-access layer for the `prefs` table. One row per (user, key); value_json
// is stored and returned as the raw JSON string — this store doesn't parse it,
// callers do.

/** All prefs for a user, keyed by pref key, values as raw JSON strings. */
export function getPrefs(userId: string): Record<string, string> {
  const rows = getDb()
    .prepare("SELECT key, value_json FROM prefs WHERE user_id = ?")
    .all(userId) as { key: string; value_json: string }[];
  return Object.fromEntries(rows.map((row) => [row.key, row.value_json]));
}

/** Sets a pref value. `valueJson === null` deletes the row instead. */
export function setPref(
  userId: string,
  key: string,
  valueJson: string | null,
  now: string = new Date().toISOString(),
): void {
  const db = getDb();
  if (valueJson === null) {
    db.prepare("DELETE FROM prefs WHERE user_id = ? AND key = ?").run(userId, key);
    return;
  }
  db.prepare(
    `INSERT OR REPLACE INTO prefs (user_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(userId, key, valueJson, now);
}
