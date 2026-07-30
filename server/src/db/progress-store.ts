import { getDb } from "./index.ts";

// Data-access layer for the `read_lines` + `sign_offs` + `reviewed_changesets`
// tables. All three are keyed by user_id first — review progress is
// per-reviewer, never shared. Ranges arrive already merged/sorted by the
// caller; this store stores them verbatim, no server-side merging.

export type Range = [number, number];

export interface ReadLineFile {
  path: string;
  newRanges: Range[];
  oldRanges: Range[];
}

export interface ProgressSnapshot {
  readLines: ReadLineFile[];
  fileSignOffs: string[];
  reviewedTokens: string[];
}

interface ReadLineRow {
  path: string;
  ranges_json: string;
}

/**
 * Replaces the read-line ranges for each given file. A file whose new AND old
 * ranges are both empty has its row deleted instead of stored — "nothing read"
 * has no row, not an empty one.
 */
export function replaceReadLines(
  userId: string,
  changesetId: string,
  files: ReadLineFile[],
  now: string = new Date().toISOString(),
): void {
  const db = getDb();
  const upsert = db.prepare(
    `INSERT OR REPLACE INTO read_lines (user_id, changeset_id, path, ranges_json, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const del = db.prepare(
    "DELETE FROM read_lines WHERE user_id = ? AND changeset_id = ? AND path = ?",
  );

  db.transaction(() => {
    for (const file of files) {
      if (file.newRanges.length === 0 && file.oldRanges.length === 0) {
        del.run(userId, changesetId, file.path);
        continue;
      }
      upsert.run(
        userId,
        changesetId,
        file.path,
        JSON.stringify({ new: file.newRanges, old: file.oldRanges }),
        now,
      );
    }
  });
}

/** All review progress for a user on a changeset. */
export function getProgress(userId: string, changesetId: string): ProgressSnapshot {
  const db = getDb();

  const readLineRows = db
    .prepare("SELECT path, ranges_json FROM read_lines WHERE user_id = ? AND changeset_id = ?")
    .all(userId, changesetId) as ReadLineRow[];
  const fileSignOffRows = db
    .prepare("SELECT path FROM sign_offs WHERE user_id = ? AND changeset_id = ?")
    .all(userId, changesetId) as { path: string }[];
  const reviewedTokenRows = db
    .prepare("SELECT review_token FROM reviewed_changesets WHERE user_id = ? AND changeset_id = ?")
    .all(userId, changesetId) as { review_token: string }[];

  return {
    readLines: readLineRows.map((row) => {
      const ranges = JSON.parse(row.ranges_json) as { new: Range[]; old: Range[] };
      return { path: row.path, newRanges: ranges.new, oldRanges: ranges.old };
    }),
    fileSignOffs: fileSignOffRows.map((row) => row.path),
    reviewedTokens: reviewedTokenRows.map((row) => row.review_token),
  };
}

/** Signs off (or un-signs) a single file. Idempotent both ways. */
export function setFileSignOff(
  userId: string,
  changesetId: string,
  path: string,
  signedOff: boolean,
  now: string = new Date().toISOString(),
): void {
  const db = getDb();
  if (signedOff) {
    db.prepare(
      `INSERT OR REPLACE INTO sign_offs (user_id, changeset_id, path, signed_at)
       VALUES (?, ?, ?, ?)`,
    ).run(userId, changesetId, path, now);
  } else {
    db.prepare(
      "DELETE FROM sign_offs WHERE user_id = ? AND changeset_id = ? AND path = ?",
    ).run(userId, changesetId, path);
  }
}

/**
 * Signs off (or un-signs) a changeset under a specific review token. Toggling
 * off deletes only that token's row — other tokens' sign-offs are untouched.
 */
export function setChangesetSignOff(
  userId: string,
  changesetId: string,
  reviewToken: string,
  signedOff: boolean,
  now: string = new Date().toISOString(),
): void {
  const db = getDb();
  if (signedOff) {
    db.prepare(
      `INSERT OR REPLACE INTO reviewed_changesets (user_id, changeset_id, review_token, signed_at)
       VALUES (?, ?, ?, ?)`,
    ).run(userId, changesetId, reviewToken, now);
  } else {
    db.prepare(
      "DELETE FROM reviewed_changesets WHERE user_id = ? AND changeset_id = ? AND review_token = ?",
    ).run(userId, changesetId, reviewToken);
  }
}

/**
 * Copies read_lines + sign_offs rows (all users) from `sourceChangesetId` to
 * `childChangesetId`, for exactly the named paths — preserving ranges_json /
 * updated_at / signed_at verbatim. Never touches reviewed_changesets: a
 * sign-off attests to a specific reviewed diff, and doesn't carry forward to
 * a child changeset with different content.
 *
 * Runs no transaction of its own — callers invoke this inside an existing
 * transaction (see adapter.ts's transaction()), same as changeset-store.ts.
 */
export function copyForwardProgress(
  childChangesetId: string,
  sourceChangesetId: string,
  paths: string[],
): void {
  if (paths.length === 0) return;

  const db = getDb();
  const placeholders = paths.map(() => "?").join(", ");

  db.prepare(
    `INSERT OR REPLACE INTO read_lines (user_id, changeset_id, path, ranges_json, updated_at)
     SELECT user_id, ?, path, ranges_json, updated_at
     FROM read_lines
     WHERE changeset_id = ? AND path IN (${placeholders})`,
  ).run(childChangesetId, sourceChangesetId, ...paths);

  db.prepare(
    `INSERT OR REPLACE INTO sign_offs (user_id, changeset_id, path, signed_at)
     SELECT user_id, ?, path, signed_at
     FROM sign_offs
     WHERE changeset_id = ? AND path IN (${placeholders})`,
  ).run(childChangesetId, sourceChangesetId, ...paths);
}

/**
 * Carry one file where at least some hunk content survived at new positions
 * (a rebase, or an edit touching only part of the file): each user's
 * read_lines row is pushed through `remapRanges` into the child's
 * coordinates — the caller built the remap from the matched hunks, so lines
 * in changed hunks drop out. A row that remaps to nothing is skipped —
 * "nothing read" has no row. The sign_offs row copies only with
 * `carrySignOff` (whole-file content identity); a partially-changed file
 * must be re-ticked. Same transaction contract as copyForwardProgress.
 */
export function copyForwardRemappedFile(
  childChangesetId: string,
  sourceChangesetId: string,
  path: string,
  carrySignOff: boolean,
  remapRanges: (ranges: {
    newRanges: Range[];
    oldRanges: Range[];
  }) => { newRanges: Range[]; oldRanges: Range[] },
): void {
  const db = getDb();

  if (carrySignOff) {
    db.prepare(
      `INSERT OR REPLACE INTO sign_offs (user_id, changeset_id, path, signed_at)
       SELECT user_id, ?, path, signed_at
       FROM sign_offs
       WHERE changeset_id = ? AND path = ?`,
    ).run(childChangesetId, sourceChangesetId, path);
  }

  const rows = db
    .prepare(
      "SELECT user_id, ranges_json, updated_at FROM read_lines WHERE changeset_id = ? AND path = ?",
    )
    .all(sourceChangesetId, path) as Array<{
    user_id: string;
    ranges_json: string;
    updated_at: string;
  }>;
  const insert = db.prepare(
    `INSERT OR REPLACE INTO read_lines (user_id, changeset_id, path, ranges_json, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const stored = JSON.parse(row.ranges_json) as { new: Range[]; old: Range[] };
    const remapped = remapRanges({ newRanges: stored.new, oldRanges: stored.old });
    if (remapped.newRanges.length === 0 && remapped.oldRanges.length === 0) continue;
    insert.run(
      row.user_id,
      childChangesetId,
      path,
      JSON.stringify({ new: remapped.newRanges, old: remapped.oldRanges }),
      row.updated_at,
    );
  }
}
