import { getDb } from "./index.ts";

// Data-access layer for the `changesets` + `diff_files` tables. One
// `changesets` row per worktree ingest (immutable, first write wins); one
// `diff_files` row per diffed file, keyed by (changeset_id, path).

/** Public shape — camelCase, source_json parsed. */
export interface StoredChangeset {
  id: string;
  parentChangesetId: string | null;
  sourceType: "worktree";
  source: Record<string, unknown>;
  ingestedAt: string;
}

/** Public shape — camelCase, file_json parsed. */
export interface StoredDiffFile {
  changesetId: string;
  path: string;
  status: string;
  file: Record<string, unknown>;
}

/** Raw DB row shape (snake_case). */
interface ChangesetRow {
  id: string;
  parent_changeset_id: string | null;
  source_type: string;
  source_json: string;
  ingested_at: string;
}

interface DiffFileRow {
  changeset_id: string;
  path: string;
  status: string;
  file_json: string;
}

function rowToChangeset(row: ChangesetRow): StoredChangeset {
  return {
    id: row.id,
    parentChangesetId: row.parent_changeset_id,
    sourceType: row.source_type as "worktree",
    source: JSON.parse(row.source_json) as Record<string, unknown>,
    ingestedAt: row.ingested_at,
  };
}

function rowToDiffFile(row: DiffFileRow): StoredDiffFile {
  return {
    changesetId: row.changeset_id,
    path: row.path,
    status: row.status,
    file: JSON.parse(row.file_json) as Record<string, unknown>,
  };
}

/**
 * Insert a changeset and its diff files. Transactional; `INSERT OR IGNORE` on
 * the changeset row. Returns true when the row (and its files) were inserted,
 * false when the id already existed — in which case diff_files are NOT
 * touched (first write wins, even with a different parent).
 *
 * `onInserted`, if given, runs inside the same transaction right after the
 * files are inserted, and only on the newly-inserted path — never on the
 * already-existed path. Lets callers (carry-forward at ingest) make an
 * additional write atomic with the insert without nesting a transaction.
 */
export function insertChangeset(
  cs: {
    id: string;
    parentChangesetId: string | null;
    sourceType: "worktree";
    source: Record<string, unknown>;
    ingestedAt: string;
  },
  files: Array<{ path: string; status: string; file: Record<string, unknown> }>,
  onInserted?: () => void,
): boolean {
  const db = getDb();
  return db.transaction((): boolean => {
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO changesets
          (id, parent_changeset_id, source_type, source_json, ingested_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        cs.id,
        cs.parentChangesetId,
        cs.sourceType,
        JSON.stringify(cs.source),
        cs.ingestedAt,
      );

    const insertFile = db.prepare(
      `INSERT INTO diff_files (changeset_id, path, status, file_json)
       VALUES (?, ?, ?, ?)`,
    );

    if (result.changes === 0) {
      // Same id re-ingested — a branch-view id only churns when HEAD moves,
      // so mid-review edits land here. Refresh the stored diff snapshot so a
      // future carry-forward compares against what the reviewer last saw,
      // not the first load. The changeset row and any progress rows (incl.
      // first-write-wins carry copies) stay untouched.
      db.prepare("DELETE FROM diff_files WHERE changeset_id = ?").run(cs.id);
      for (const f of files) {
        insertFile.run(cs.id, f.path, f.status, JSON.stringify(f.file));
      }
      return false;
    }

    for (const f of files) {
      insertFile.run(cs.id, f.path, f.status, JSON.stringify(f.file));
    }
    onInserted?.();
    return true;
  });
}

/** Look up a changeset by id. Returns undefined if not found. */
export function getChangeset(id: string): StoredChangeset | undefined {
  const row = getDb()
    .prepare(
      "SELECT id, parent_changeset_id, source_type, source_json, ingested_at FROM changesets WHERE id = ?",
    )
    .get(id) as ChangesetRow | undefined;
  return row ? rowToChangeset(row) : undefined;
}

/** All diff files for a changeset, in insertion order. */
export function listDiffFiles(changesetId: string): StoredDiffFile[] {
  const rows = getDb()
    .prepare(
      "SELECT changeset_id, path, status, file_json FROM diff_files WHERE changeset_id = ? ORDER BY rowid",
    )
    .all(changesetId) as DiffFileRow[];
  return rows.map(rowToDiffFile);
}

/** Just the paths, for checks that need to know what the changeset holds. */
export function listDiffFilePaths(changesetId: string): string[] {
  const rows = getDb()
    .prepare("SELECT path FROM diff_files WHERE changeset_id = ?")
    .all(changesetId) as Array<{ path: string }>;
  return rows.map((row) => row.path);
}

/**
 * Raw (path, file_json) pairs for a changeset — file_json as the stored TEXT,
 * no JSON.parse/re-stringify round-trip. Carry-forward needs byte-equality
 * against a freshly-serialized child file, and re-serializing a parsed value
 * risks key-order drift creating a false "changed".
 */
export function listDiffFileJson(
  changesetId: string,
): Array<{ path: string; fileJson: string }> {
  const rows = getDb()
    .prepare("SELECT path, file_json FROM diff_files WHERE changeset_id = ?")
    .all(changesetId) as Array<{ path: string; file_json: string }>;
  return rows.map((row) => ({ path: row.path, fileJson: row.file_json }));
}

/**
 * The most recently ingested changeset (by `ingested_at`) whose source_json
 * has the given workdir and branch. Used as the carry-forward fallback
 * source when no parent survives to the child (fresh load, or a parent
 * dropped by the branch-switch guard).
 */
export function findLatestChangesetByWorkdirAndBranch(
  workdir: string,
  branch: string,
): StoredChangeset | undefined {
  const row = getDb()
    .prepare(
      `SELECT id, parent_changeset_id, source_type, source_json, ingested_at
       FROM changesets
       WHERE json_extract(source_json, '$.workdir') = ?
         AND json_extract(source_json, '$.branch') = ?
       ORDER BY ingested_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(workdir, branch) as ChangesetRow | undefined;
  return row ? rowToChangeset(row) : undefined;
}
