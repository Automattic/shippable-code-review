import type { SqliteDb } from "./adapter.ts";

// The `interactions` table and a `schema_meta` version row. `runMigrations`
// applies ordered forward steps from the stored version up to `SCHEMA_HEAD`.

export const SCHEMA_HEAD = 15;

type Migration = (db: SqliteDb) => void;

// MIGRATIONS[n] takes the schema from version n to n+1.
const MIGRATIONS: Migration[] = [
  // v0 → v1: the interactions table.
  // Hot columns mirror required Interaction fields; optional/contextual fields
  // live in payload_json. changeset_id / worktree_path are storage-keying
  // columns; agent_queue_status drives the pending/delivered pull lifecycle.
  (db) => {
    db.exec(`
      CREATE TABLE interactions (
        id                 TEXT PRIMARY KEY,
        thread_key         TEXT,
        target             TEXT NOT NULL,
        intent             TEXT NOT NULL,
        author             TEXT NOT NULL,
        author_role        TEXT NOT NULL,
        body               TEXT NOT NULL,
        created_at         TEXT NOT NULL,
        changeset_id       TEXT,
        worktree_path      TEXT,
        agent_queue_status TEXT,
        payload_json       TEXT NOT NULL
      )
    `);
    db.exec(
      "CREATE INDEX idx_interactions_changeset ON interactions (changeset_id)"
    );
    db.exec(
      "CREATE INDEX idx_interactions_worktree ON interactions (worktree_path, agent_queue_status)"
    );
  },
  // v1 → v2: stats tracking. stat_dedup backs recordStatOnce — one row per
  // distinct (stat, dedup key). settings is a generic key/value store holding
  // the install id and the MC consent flag.
  (db) => {
    db.exec(`
      CREATE TABLE stat_dedup (
        name        TEXT NOT NULL,
        dedup_key   TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (name, dedup_key)
      )
    `);
    db.exec(`
      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
  },
  // v2 → v3: identity. One row per author (human or AI) seen by the server.
  // declared_json/observed_json are reserved for future identity signals —
  // no store reads or writes them yet.
  (db) => {
    db.exec(`
      CREATE TABLE users (
        id             TEXT PRIMARY KEY,
        role           TEXT NOT NULL,
        display_name   TEXT NOT NULL,
        declared_json  TEXT,
        observed_json  TEXT,
        last_seen_at   TEXT NOT NULL
      )
    `);
  },
  // v3 → v4: links interactions to their author's user row. Nullable —
  // existing rows have no author_id, and nothing queries by it yet, so no
  // index.
  (db) => {
    db.exec("ALTER TABLE interactions ADD COLUMN author_id TEXT");
  },
  // v4 → v5: durable changeset snapshots. One `changesets` row per worktree
  // ingest (immutable, first write wins); `diff_files` holds one row per
  // diffed file, keyed by (changeset_id, path) — no synthetic id. No FK on
  // parent_changeset_id, consistent with every other table here.
  (db) => {
    db.exec(`
      CREATE TABLE changesets (
        id                   TEXT PRIMARY KEY,
        parent_changeset_id  TEXT,
        source_type          TEXT NOT NULL,
        source_json          TEXT NOT NULL,
        ingested_at          TEXT NOT NULL
      )
    `);
    db.exec(`
      CREATE TABLE diff_files (
        changeset_id  TEXT NOT NULL,
        path          TEXT NOT NULL,
        status        TEXT NOT NULL,
        file_json     TEXT NOT NULL,
        PRIMARY KEY (changeset_id, path)
      )
    `);
  },
  // v5 → v6: per-user review progress and prefs, migrated out of browser
  // localStorage. read_lines/sign_offs/reviewed_changesets are all keyed by
  // user_id first — progress is per-reviewer, not shared. reviewed_changesets
  // includes review_token in its key because a changeset sign-off is scoped
  // to the review token it was signed under. No FK clauses, no new indexes —
  // consistent with every other table here.
  (db) => {
    db.exec(`
      CREATE TABLE read_lines (
        user_id      TEXT NOT NULL,
        changeset_id TEXT NOT NULL,
        path         TEXT NOT NULL,
        ranges_json  TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        PRIMARY KEY (user_id, changeset_id, path)
      )
    `);
    db.exec(`
      CREATE TABLE sign_offs (
        user_id      TEXT NOT NULL,
        changeset_id TEXT NOT NULL,
        path         TEXT NOT NULL,
        signed_at    TEXT NOT NULL,
        PRIMARY KEY (user_id, changeset_id, path)
      )
    `);
    db.exec(`
      CREATE TABLE reviewed_changesets (
        user_id      TEXT NOT NULL,
        changeset_id TEXT NOT NULL,
        review_token TEXT NOT NULL,
        signed_at    TEXT NOT NULL,
        PRIMARY KEY (user_id, changeset_id, review_token)
      )
    `);
    db.exec(`
      CREATE TABLE prefs (
        user_id      TEXT NOT NULL,
        key          TEXT NOT NULL,
        value_json   TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      )
    `);
  },
  // v6 → v7: the typed anchor that replaces thread_key as the positioning
  // field. Nullable and unindexed: this is the expand half of the cutover, so
  // both columns are written and thread_key is still what readers use. Existing
  // rows keep a null anchor until the migrate step backfills them.
  (db) => {
    db.exec("ALTER TABLE interactions ADD COLUMN anchor_json TEXT");
  },
  // v7 → v8: what the thread *is*, split out of the thread_key prefix that
  // carried it. Nullable and unindexed, same as anchor_json: the anchor says
  // where a thread sits, and this says whether it's an AI annotation, an AI
  // hunk summary, or a human comment — which no anchor can tell apart.
  // Existing rows stay null until the migrate step backfills them.
  (db) => {
    db.exec("ALTER TABLE interactions ADD COLUMN kind TEXT");
  },
  // v8 → v9: the v1 intent vocabulary (docs/plans/v1-incremental-migration.md,
  // intent-vocabulary decision). Data-only pass, ordered so each row is
  // remapped exactly once:
  //   - asks used as replies → respond (the neutral reply intent)
  //   - a reviewer's ack acknowledged a finding → accept; an agent's ack meant
  //     "saw it, no commitment either way" → respond, because turning it into
  //     accept would fabricate a verdict the agent never rendered
  //   - unack (the reviewer's ack retraction) → respond
  //   - remaining request heads → comment
  (db) => {
    db.exec(`
      UPDATE interactions SET intent = 'respond'
        WHERE target = 'reply'
          AND intent IN ('comment', 'question', 'request', 'blocker')
    `);
    db.exec(
      "UPDATE interactions SET intent = 'accept' WHERE intent = 'ack' AND author_role = 'user'"
    );
    db.exec(
      "UPDATE interactions SET intent = 'respond' WHERE intent IN ('ack', 'unack')"
    );
    db.exec("UPDATE interactions SET intent = 'comment' WHERE intent = 'request'");
  },
  // v9 → v10: the v1 role vocabulary (docs/plans/v1-incremental-migration.md
  // :169-173) and the two-identity author_id backfill. Data-only pass:
  //   - author_role user → human; agent → ai (the static-pipeline 'ai' rows
  //     were never persisted, so post-remap 'ai' means the dialogue agent)
  //   - human rows with no author_id take the latest-seen human user; rows
  //     that already carry one keep it
  //   - AI-authored rows all collapse to one canonical 'shippable-ai' user —
  //     MCP mints a fresh agent id per process, and for attribution those
  //     identities are one author
  //   - former agent rows gain synthesised checks ({result: "no", note:
  //     "migrated from pre-checks data"}) and a rationale where absent —
  //     "no", never "yes": a fabricated "yes" is what the evidence model
  //     forbids
  (db) => {
    // Checks synthesis first, while author_role still says 'agent'.
    const CHECK_KEYS = [
      "reproduced",
      "tests-run",
      "tests-pass",
      "traced-the-code",
      "confirmed-by-second-agent",
    ];
    const agentRows = db
      .prepare("SELECT id, payload_json FROM interactions WHERE author_role = 'agent'")
      .all() as Array<{ id: string; payload_json: string }>;
    const update = db.prepare("UPDATE interactions SET payload_json = ? WHERE id = ?");
    for (const row of agentRows) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        payload = {};
      }
      if (payload.checks === undefined) {
        payload.checks = Object.fromEntries(
          CHECK_KEYS.map((key) => [
            key,
            { result: "no", note: "migrated from pre-checks data" },
          ]),
        );
      }
      if (payload.rationale === undefined) payload.rationale = "migrated";
      update.run(JSON.stringify(payload), row.id);
    }

    db.exec("UPDATE interactions SET author_role = 'human' WHERE author_role = 'user'");
    db.exec("UPDATE interactions SET author_role = 'ai' WHERE author_role = 'agent'");

    const human = db
      .prepare("SELECT id FROM users WHERE role = 'human' ORDER BY last_seen_at DESC LIMIT 1")
      .get() as { id: string } | undefined;
    if (human) {
      db.prepare(
        "UPDATE interactions SET author_id = ? WHERE author_role = 'human' AND author_id IS NULL"
      ).run(human.id);
    }

    const hasAiRows = db
      .prepare("SELECT 1 FROM interactions WHERE author_role = 'ai' LIMIT 1")
      .get();
    if (hasAiRows) {
      db.prepare(
        `INSERT INTO users (id, role, display_name, last_seen_at)
         VALUES ('shippable-ai', 'ai', '', ?)
         ON CONFLICT(id) DO NOTHING`
      ).run(new Date().toISOString());
      db.exec(
        "UPDATE interactions SET author_id = 'shippable-ai' WHERE author_role = 'ai'"
      );
    }
  },
  // v10 → v11: re-point stored changeset ids at the extended derivation.
  // Dirty and range-over-dirty ids were minted from the raw `dirty:<hash>`
  // sha (`wt-dirty:123456`, `wt-range-<from7>-dirty:1-d`); each row's new id
  // is recomputed from source_json, which preserved the full identifier and
  // range inputs for exactly this pass. Interactions whose changeset has no
  // stored row (pre-step-4) stay unmigrated by explicit decision. The
  // derivation is inlined, not imported: a migration is a historical record
  // and must not drift with the live function.
  (db) => {
    const derive = (opts: {
      fromRef?: string;
      toRef?: string;
      includeDirty?: boolean;
      sha: string;
    }): string => {
      const { fromRef, toRef, includeDirty, sha } = opts;
      const dirtyHash = sha.startsWith("dirty:") ? sha.slice("dirty:".length) : null;
      if (fromRef && toRef) {
        const base = dirtyHash ?? sha;
        return `wt-range-${fromRef.slice(0, 7)}-${base.slice(0, 7)}${includeDirty ? "-d" : ""}`;
      }
      if (dirtyHash) return `wt-dirty-${dirtyHash.slice(0, 12)}`;
      return `wt-${sha.slice(0, 12)}`;
    };

    const rows = db
      .prepare("SELECT id, source_json FROM changesets")
      .all() as Array<{ id: string; source_json: string }>;
    const exists = db.prepare("SELECT 1 FROM changesets WHERE id = ?");
    for (const row of rows) {
      let source: Record<string, unknown>;
      try {
        source = JSON.parse(row.source_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const identifier = source.identifier;
      if (typeof identifier !== "string" || identifier === "") continue;
      const range =
        source.range && typeof source.range === "object"
          ? (source.range as { fromRef?: string; toRef?: string; includeDirty?: boolean })
          : {};
      const newId = derive({
        fromRef: typeof range.fromRef === "string" ? range.fromRef : undefined,
        toRef: typeof range.toRef === "string" ? range.toRef : undefined,
        includeDirty: range.includeDirty === true,
        sha: identifier,
      });
      if (newId === row.id) continue;
      if (exists.get(newId)) continue; // collision — leave the row as it is
      db.prepare("UPDATE changesets SET id = ? WHERE id = ?").run(newId, row.id);
      db.prepare(
        "UPDATE changesets SET parent_changeset_id = ? WHERE parent_changeset_id = ?"
      ).run(newId, row.id);
      for (const table of [
        "diff_files",
        "interactions",
        "read_lines",
        "sign_offs",
        "reviewed_changesets",
      ]) {
        db.prepare(
          `UPDATE ${table} SET changeset_id = ? WHERE changeset_id = ?`
        ).run(newId, row.id);
      }
    }
  },
  // v11 → v12: the durable agent queue (v1-architecture §7b; step-6 plan
  // docs/superpowers/plans/2026-08-31-migration-step6-queue.md). Expand half
  // of the step: the table lands and pending deliveries migrate into it;
  // `interactions.agent_queue_status` keeps being written until the contract
  // commit retires the old path. Two §7b amendments, decided at sign-off:
  // `changeset_id` and `requested_by` are nullable soft references — the
  // data provably holds interactions whose changesets have no row, and a
  // hard FK would make this a migration that can fail on real data.
  // Routing runs on channel_path; the ids are metadata.
  (db) => {
    // Idempotent forms throughout (IF NOT EXISTS / OR IGNORE): the v9-v11
    // data passes are re-runnable, and this step must not break that — a
    // rewind-and-replay (tests, or a version rollback recovery) crosses it.
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_queue (
        id            TEXT PRIMARY KEY,
        request_type  TEXT NOT NULL,        -- 'plan' | 'review' | 'interaction' | 'prompt'
        channel_path  TEXT NOT NULL,        -- worktree path (v1 channel)
        changeset_id  TEXT,                 -- soft reference; null when unknown
        status        TEXT NOT NULL,        -- 'pending' | 'in_progress' | 'done' | 'failed'
        requested_at  TEXT NOT NULL,
        requested_by  TEXT,                 -- soft reference to users.id
        claimed_at    TEXT,
        claimed_by    TEXT,                 -- soft reference to users.id
        completed_at  TEXT,
        payload_json  TEXT,                 -- type-specific parameters
        result_id     TEXT,                 -- soft pointer to plans.id (type='plan', step 7)
        error_msg     TEXT
      )
    `);
    db.exec(
      "CREATE INDEX IF NOT EXISTS agent_queue_pending ON agent_queue(channel_path, status, request_type, requested_at)"
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS agent_queue_by_changeset ON agent_queue(changeset_id, status)"
    );
    // Per-entity migrate, not start-empty: every undelivered comment becomes
    // a pending 'interaction' row. Deterministic 'q-seed-' ids make the seed
    // a no-op on re-run (OR IGNORE hits the primary key).
    db.exec(`
      INSERT OR IGNORE INTO agent_queue
        (id, request_type, channel_path, changeset_id, status, requested_at,
         requested_by, payload_json)
      SELECT
        'q-seed-' || id, 'interaction', worktree_path, changeset_id, 'pending',
        created_at, author_id, json_object('interactionId', id)
      FROM interactions
      WHERE agent_queue_status = 'pending' AND worktree_path IS NOT NULL
    `);
  },
  // v12 → v13: the plans table (v1-architecture §7; step-7 plan
  // docs/superpowers/plans/2026-09-02-migration-step7-ai-via-mcp.md).
  // Append-only, latest-wins — no UPDATE/DELETE path exists. Soft
  // references per the step-6 precedent: changeset_id is required but not
  // FK-enforced; generated_by is null for rule plans. Consciously starts
  // empty (release note): rule plans regenerate at the next ingest.
  // Idempotent forms — rewinds cross this step.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plans (
        id                TEXT PRIMARY KEY,
        changeset_id      TEXT NOT NULL,   -- soft reference to changesets.id
        source            TEXT NOT NULL,   -- 'rule' | 'ai'
        headline          TEXT NOT NULL,
        structure_json    TEXT NOT NULL,   -- StructureMap (§7)
        claims_json       TEXT NOT NULL,   -- Claim[]
        entry_points_json TEXT NOT NULL,   -- EntryPoint[] (≤3, truncated at write)
        generated_by      TEXT,            -- soft reference to users.id; null = rule
        created_at        TEXT NOT NULL
      )
    `);
    db.exec(
      "CREATE INDEX IF NOT EXISTS plans_by_changeset ON plans(changeset_id, created_at DESC)"
    );
  },
  // v13 → v14: the quiz (v1-architecture §12; step-9 plan
  // docs/superpowers/plans/2026-09-28-migration-step9-capabilities.md).
  // Questions ride the plan post, so they live on the plan row —
  // `questions_json` is NULL for rule plans and for AI plans posted without
  // the field, `[]` when the agent explicitly cleared the quiz. Answers are
  // per user in `quiz_responses`, keyed by the plan they answered (question
  // ids are only unique within one post); `plan_id`/`user_id` are soft
  // references per the step-6 precedent. Idempotent forms — rewinds cross
  // this step, and ALTER TABLE has no IF NOT EXISTS, so the column add is
  // guarded by a pragma lookup.
  (db) => {
    const cols = db.prepare("PRAGMA table_info(plans)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "questions_json")) {
      db.exec("ALTER TABLE plans ADD COLUMN questions_json TEXT");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS quiz_responses (
        plan_id      TEXT NOT NULL,   -- soft reference to plans.id
        question_id  TEXT NOT NULL,   -- Question.id within that plan
        user_id      TEXT NOT NULL,   -- soft reference to users.id
        answer       TEXT NOT NULL,
        self_eval    TEXT,            -- 'got_it' | 'expected_wrong' | 'missed' | NULL
        submitted_at TEXT NOT NULL,
        PRIMARY KEY (plan_id, question_id, user_id)
      )
    `);
  },
  // v14 → v15: the "the expected answer is wrong" bucket was first spelled
  // `claude_wrong`; the product is neutral to which AI posts the plan, so
  // the stored value follows `expectedAnswer`. Idempotent — a rewind finds
  // nothing left to rewrite.
  (db) => {
    db.exec("UPDATE quiz_responses SET self_eval = 'expected_wrong' WHERE self_eval = 'claude_wrong'");
  },
];

// Invariant: one migration function per schema version step.
if (MIGRATIONS.length !== SCHEMA_HEAD) {
  throw new Error(
    `MIGRATIONS.length (${MIGRATIONS.length}) must equal SCHEMA_HEAD (${SCHEMA_HEAD})`,
  );
}

/**
 * Returns the stored schema version. Returns 0 when `schema_meta` is absent
 * or holds no version row — i.e. a fresh, unmigrated database.
 */
export function getSchemaVersion(db: SqliteDb): number {
  // Only suppress "table missing"; all other errors (closed handle, corrupt DB,
  // etc.) must propagate so the caller sees the real cause.
  const tableExists = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'"
    )
    .get();
  if (!tableExists) return 0;
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  return row ? Number(row.value) : 0;
}

/**
 * Brings the database schema up to SCHEMA_HEAD. Each migration step runs in
 * its own transaction so a failure can't leave a half-applied schema.
 * Idempotent: a database already at head is left untouched.
 */
export function runMigrations(db: SqliteDb): void {
  // Ensure the version-tracking table exists before we read from it.
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT)"
  );

  const current = getSchemaVersion(db);
  for (let v = current; v < SCHEMA_HEAD; v++) {
    // Each step gets its own top-level transaction — never nested.
    db.transaction(() => {
      MIGRATIONS[v](db);
      db.prepare(
        `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(String(v + 1));
    });
  }
}
