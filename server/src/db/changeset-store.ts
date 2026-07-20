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
    if (result.changes === 0) return false;

    const insertFile = db.prepare(
      `INSERT INTO diff_files (changeset_id, path, status, file_json)
       VALUES (?, ?, ?, ?)`,
    );
    for (const f of files) {
      insertFile.run(cs.id, f.path, f.status, JSON.stringify(f.file));
    }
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
