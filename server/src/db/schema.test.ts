import { afterEach, describe, expect, it } from "vitest";

import { openDb, type SqliteDb } from "./adapter.ts";
import { SCHEMA_HEAD, getSchemaVersion, runMigrations } from "./schema.ts";

describe("schema migrations", () => {
  let db: SqliteDb;

  afterEach(() => {
    db?.close();
    db = undefined as unknown as SqliteDb;
  });

  describe("getSchemaVersion", () => {
    it("returns 0 on a fresh database with no schema_meta table", () => {
      db = openDb(":memory:");
      expect(getSchemaVersion(db)).toBe(0);
    });

    it("returns 0 when schema_meta exists but has no version row", () => {
      db = openDb(":memory:");
      db.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)");
      expect(getSchemaVersion(db)).toBe(0);
    });

    it("returns the stored version when a version row exists", () => {
      db = openDb(":memory:");
      db.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)");
      db.exec("INSERT INTO schema_meta VALUES ('schema_version', '1')");
      expect(getSchemaVersion(db)).toBe(1);
    });
  });

  describe("runMigrations", () => {
    it("creates interactions table on a fresh database", () => {
      db = openDb(":memory:");
      runMigrations(db);

      // Table must exist — querying it should not throw
      const rows = db.prepare("SELECT * FROM interactions LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("creates interactions table with all required columns", () => {
      db = openDb(":memory:");
      runMigrations(db);

      // Round-trip a full row to verify column names and nullability rules
      db.prepare(`
        INSERT INTO interactions
          (id, thread_key, target, intent, author, author_role, body, created_at,
           changeset_id, worktree_path, agent_queue_status, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "uuid-1",
        null,
        "line",
        "ask",
        "Alice",
        "user",
        "looks good",
        "2026-01-01T00:00:00.000Z",
        "cs-abc",
        null,
        null,
        "{}",
      );

      const row = db
        .prepare("SELECT * FROM interactions WHERE id = ?")
        .get("uuid-1") as Record<string, unknown>;

      expect(row).toMatchObject({
        id: "uuid-1",
        thread_key: null,
        target: "line",
        intent: "ask",
        author: "Alice",
        author_role: "user",
        body: "looks good",
        created_at: "2026-01-01T00:00:00.000Z",
        changeset_id: "cs-abc",
        worktree_path: null,
        agent_queue_status: null,
        payload_json: "{}",
      });
    });

    it("creates schema_meta table and sets version to SCHEMA_HEAD", () => {
      db = openDb(":memory:");
      runMigrations(db);
      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);
    });

    it("is idempotent — repeated calls leave the schema unchanged", () => {
      db = openDb(":memory:");
      runMigrations(db);

      // Insert a row so we can confirm repeated runs don't wipe the table
      db.prepare(
        "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("uuid-2", "block", "ask", "Bob", "user", "hello", "2026-01-01T00:00:00.000Z", "{}");

      expect(() => runMigrations(db)).not.toThrow();
      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);

      expect(() => runMigrations(db)).not.toThrow();
      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);

      // Row survives after all three runs
      const row = db.prepare("SELECT id FROM interactions WHERE id = ?").get("uuid-2");
      expect(row).toBeDefined();
    });

    it("creates the index on changeset_id", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'interactions'"
        )
        .all() as { name: string }[];

      const names = indexes.map((r) => r.name);
      expect(names).toContain("idx_interactions_changeset");
    });

    it("creates the composite index on (worktree_path, agent_queue_status)", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'interactions'"
        )
        .all() as { name: string }[];

      const names = indexes.map((r) => r.name);
      expect(names).toContain("idx_interactions_worktree");
    });
  });

  describe("schema v2", () => {
    it("creates the stat_dedup table", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(
        "INSERT INTO stat_dedup (name, dedup_key, recorded_at) VALUES (?, ?, ?)"
      ).run("review-started", "cs-abc", "2026-01-01T00:00:00.000Z");

      const row = db
        .prepare("SELECT * FROM stat_dedup WHERE name = ? AND dedup_key = ?")
        .get("review-started", "cs-abc") as Record<string, unknown>;
      expect(row).toMatchObject({
        name: "review-started",
        dedup_key: "cs-abc",
        recorded_at: "2026-01-01T00:00:00.000Z",
      });
    });

    it("makes (name, dedup_key) the stat_dedup primary key", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const insert = db.prepare(
        "INSERT OR IGNORE INTO stat_dedup (name, dedup_key, recorded_at) VALUES (?, ?, ?)"
      );
      insert.run("install-active", "id:2026-01-01", "2026-01-01T00:00:00.000Z");
      const second = insert.run(
        "install-active",
        "id:2026-01-01",
        "2026-01-01T01:00:00.000Z",
      );
      expect(second.changes).toBe(0);
    });

    it("creates the settings table", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
        "install_id",
        "uuid-xyz",
      );
      const row = db
        .prepare("SELECT value FROM settings WHERE key = ?")
        .get("install_id") as { value: string };
      expect(row.value).toBe("uuid-xyz");
    });
  });

  describe("SCHEMA_HEAD", () => {
    it("is 15", () => {
      expect(SCHEMA_HEAD).toBe(15);
    });
  });

  describe("schema v3 - users table", () => {
    it("creates the users table on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const rows = db.prepare("SELECT * FROM users LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("requires id/role/display_name/last_seen_at but allows null declared_json/observed_json", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(`
        INSERT INTO users (id, role, display_name, declared_json, observed_json, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run("u1", "human", "", null, null, "2026-01-01T00:00:00.000Z");

      const row = db
        .prepare("SELECT * FROM users WHERE id = ?")
        .get("u1") as Record<string, unknown>;
      expect(row).toMatchObject({
        id: "u1",
        role: "human",
        display_name: "",
        declared_json: null,
        observed_json: null,
        last_seen_at: "2026-01-01T00:00:00.000Z",
      });
    });
  });

  describe("schema v4 - interactions.author_id", () => {
    it("adds a nullable author_id column that round-trips a value", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(`
        INSERT INTO interactions
          (id, target, intent, author, author_role, body, created_at, payload_json, author_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run("ix-au", "line", "ask", "Alice", "user", "hi", "2026-01-01T00:00:00.000Z", "{}", "u1");

      const row = db
        .prepare("SELECT author_id FROM interactions WHERE id = ?")
        .get("ix-au") as { author_id: string };
      expect(row.author_id).toBe("u1");
    });

    it("leaves author_id null when omitted on insert", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(
        "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("ix-noau", "line", "ask", "Bob", "user", "hi", "2026-01-01T00:00:00.000Z", "{}");

      const row = db
        .prepare("SELECT author_id FROM interactions WHERE id = ?")
        .get("ix-noau") as { author_id: string | null };
      expect(row.author_id).toBeNull();
    });
  });

  describe("schema v7 - interactions.anchor_json", () => {
    it("adds a nullable anchor_json column that round-trips a serialised anchor", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const anchor = JSON.stringify({
        type: "block",
        file: "foo.ts",
        lo: 11,
        hi: 11,
        origin: { type: "committed", sha: "abc1230000000000" },
      });
      db.prepare(`
        INSERT INTO interactions
          (id, target, intent, author, author_role, body, created_at, payload_json, anchor_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run("ix-an", "line", "ask", "Alice", "user", "hi", "2026-01-01T00:00:00.000Z", "{}", anchor);

      const row = db
        .prepare("SELECT anchor_json FROM interactions WHERE id = ?")
        .get("ix-an") as { anchor_json: string };
      expect(JSON.parse(row.anchor_json)).toEqual({
        type: "block",
        file: "foo.ts",
        lo: 11,
        hi: 11,
        origin: { type: "committed", sha: "abc1230000000000" },
      });
    });

    // Expand phase: threadKey is still the field everything reads. A row
    // written by an older client must stay legal, not merely survive.
    it("leaves anchor_json null when omitted on insert", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(
        "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("ix-noan", "line", "ask", "Bob", "hi", "user", "2026-01-01T00:00:00.000Z", "{}");

      const row = db
        .prepare("SELECT anchor_json FROM interactions WHERE id = ?")
        .get("ix-noan") as { anchor_json: string | null };
      expect(row.anchor_json).toBeNull();
    });

    it("backfills existing rows with a null anchor rather than dropping them", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.prepare(
        "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json, thread_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("ix-old", "line", "ask", "Carol", "user", "older row", "2026-01-01T00:00:00.000Z", "{}", "user:h1:0:c1");

      const row = db
        .prepare("SELECT thread_key, anchor_json FROM interactions WHERE id = ?")
        .get("ix-old") as { thread_key: string; anchor_json: string | null };
      expect(row.thread_key).toBe("user:h1:0:c1");
      expect(row.anchor_json).toBeNull();
    });
  });

  describe("schema v8 - interactions.kind", () => {
    it("adds a nullable kind column that round-trips a thread kind", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(`
        INSERT INTO interactions
          (id, target, intent, author, author_role, body, created_at, payload_json, kind)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run("ix-k", "line", "ask", "Alice", "ai", "hi", "2026-01-01T00:00:00.000Z", "{}", "annotation");

      const row = db
        .prepare("SELECT kind FROM interactions WHERE id = ?")
        .get("ix-k") as { kind: string };
      expect(row.kind).toBe("annotation");
    });

    // The reason the column exists: identical anchors, different kinds.
    it("distinguishes two rows that share an anchor", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const anchor = JSON.stringify({ type: "block", file: "foo.ts", lo: 11, hi: 11 });
      for (const [id, kind] of [["ix-note", "annotation"], ["ix-cmt", "comment"]]) {
        db.prepare(`
          INSERT INTO interactions
            (id, target, intent, author, author_role, body, created_at, payload_json, anchor_json, kind)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, "line", "ask", "A", "user", "b", "2026-01-01T00:00:00.000Z", "{}", anchor, kind);
      }

      const rows = db
        .prepare("SELECT id, kind FROM interactions ORDER BY id")
        .all() as { id: string; kind: string }[];
      expect(rows).toEqual([
        { id: "ix-cmt", kind: "comment" },
        { id: "ix-note", kind: "annotation" },
      ]);
    });

    it("backfills existing rows with a null kind rather than dropping them", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.prepare(
        "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json, thread_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("ix-oldk", "line", "ask", "Carol", "user", "older row", "2026-01-01T00:00:00.000Z", "{}", "note:h1:0");

      const row = db
        .prepare("SELECT thread_key, kind FROM interactions WHERE id = ?")
        .get("ix-oldk") as { thread_key: string; kind: string | null };
      expect(row.thread_key).toBe("note:h1:0");
      expect(row.kind).toBeNull();
    });
  });

  describe("schema v9 - intent remap", () => {
    // Builds a database at head, plants legacy-vocabulary rows, then rewinds
    // the version to 8 and re-runs migrations so the v9 data pass runs over
    // them. Safe because v9 is a pure data pass — no DDL to collide with.
    function remigrate(rows: Array<{ id: string; target: string; intent: string; role: string }>) {
      db = openDb(":memory:");
      runMigrations(db);
      for (const r of rows) {
        db.prepare(
          "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(r.id, r.target, r.intent, "A", r.role, "b", "2026-01-01T00:00:00.000Z", "{}");
      }
      db.exec("UPDATE schema_meta SET value = '8' WHERE key = 'schema_version'");
      runMigrations(db);
      const out = new Map<string, string>();
      for (const row of db.prepare("SELECT id, intent FROM interactions").all() as Array<{ id: string; intent: string }>) {
        out.set(row.id, row.intent);
      }
      return out;
    }

    it("remaps asks that were used as replies to respond", () => {
      const intents = remigrate([
        { id: "r-comment", target: "reply", intent: "comment", role: "user" },
        { id: "r-question", target: "reply", intent: "question", role: "user" },
        { id: "r-request", target: "reply", intent: "request", role: "agent" },
        { id: "r-blocker", target: "reply", intent: "blocker", role: "user" },
      ]);
      expect(intents.get("r-comment")).toBe("respond");
      expect(intents.get("r-question")).toBe("respond");
      expect(intents.get("r-request")).toBe("respond");
      expect(intents.get("r-blocker")).toBe("respond");
    });

    it("remaps a reviewer's ack to accept", () => {
      const intents = remigrate([
        { id: "u-ack", target: "reply", intent: "ack", role: "user" },
      ]);
      expect(intents.get("u-ack")).toBe("accept");
    });

    // An agent's ack meant "saw it, no commitment either way" — turning that
    // into accept would fabricate a verdict the agent never rendered.
    it("remaps an agent's ack to respond, not accept", () => {
      const intents = remigrate([
        { id: "a-ack", target: "reply", intent: "ack", role: "agent" },
        { id: "ai-ack", target: "reply", intent: "ack", role: "ai" },
      ]);
      expect(intents.get("a-ack")).toBe("respond");
      expect(intents.get("ai-ack")).toBe("respond");
    });

    it("remaps unack to respond", () => {
      const intents = remigrate([
        { id: "u-unack", target: "reply", intent: "unack", role: "user" },
      ]);
      expect(intents.get("u-unack")).toBe("respond");
    });

    it("remaps request heads to comment", () => {
      const intents = remigrate([
        { id: "h-request", target: "line", intent: "request", role: "agent" },
        { id: "h-request-b", target: "block", intent: "request", role: "user" },
      ]);
      expect(intents.get("h-request")).toBe("comment");
      expect(intents.get("h-request-b")).toBe("comment");
    });

    it("leaves already-valid rows untouched", () => {
      const intents = remigrate([
        { id: "h-comment", target: "line", intent: "comment", role: "user" },
        { id: "h-question", target: "block", intent: "question", role: "ai" },
        { id: "h-blocker", target: "line", intent: "blocker", role: "ai" },
        { id: "r-accept", target: "reply", intent: "accept", role: "agent" },
        { id: "r-reject", target: "reply", intent: "reject", role: "agent" },
        { id: "r-respond", target: "reply", intent: "respond", role: "user" },
      ]);
      expect(intents.get("h-comment")).toBe("comment");
      expect(intents.get("h-question")).toBe("question");
      expect(intents.get("h-blocker")).toBe("blocker");
      expect(intents.get("r-accept")).toBe("accept");
      expect(intents.get("r-reject")).toBe("reject");
      expect(intents.get("r-respond")).toBe("respond");
    });
  });

  describe("schema v10 - role remap + author_id backfill", () => {
    // Same rewind pattern as v9: build at head, plant legacy rows, rewind the
    // version to 9, re-run migrations so the v10 data pass runs over them.
    function remigrate(opts: {
      users?: Array<{ id: string; role: string; lastSeenAt: string }>;
      rows: Array<{
        id: string;
        role: string;
        authorId?: string | null;
        payload?: Record<string, unknown>;
      }>;
    }) {
      db = openDb(":memory:");
      runMigrations(db);
      for (const u of opts.users ?? []) {
        db.prepare(
          "INSERT INTO users (id, role, display_name, last_seen_at) VALUES (?, ?, '', ?)"
        ).run(u.id, u.role, u.lastSeenAt);
      }
      for (const r of opts.rows) {
        db.prepare(
          "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, author_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(
          r.id, "line", "comment", "A", r.role, "b",
          "2026-01-01T00:00:00.000Z", r.authorId ?? null,
          JSON.stringify(r.payload ?? {}),
        );
      }
      db.exec("UPDATE schema_meta SET value = '9' WHERE key = 'schema_version'");
      runMigrations(db);
      const out = new Map<
        string,
        { role: string; authorId: string | null; payload: Record<string, unknown> }
      >();
      const rows = db
        .prepare("SELECT id, author_role, author_id, payload_json FROM interactions")
        .all() as Array<{ id: string; author_role: string; author_id: string | null; payload_json: string }>;
      for (const row of rows) {
        out.set(row.id, {
          role: row.author_role,
          authorId: row.author_id,
          payload: JSON.parse(row.payload_json),
        });
      }
      return out;
    }

    it("remaps author_role user → human and agent → ai; ai stays ai", () => {
      const rows = remigrate({
        rows: [
          { id: "r-user", role: "user" },
          { id: "r-agent", role: "agent" },
          { id: "r-ai", role: "ai" },
        ],
      });
      expect(rows.get("r-user")?.role).toBe("human");
      expect(rows.get("r-agent")?.role).toBe("ai");
      expect(rows.get("r-ai")?.role).toBe("ai");
    });

    it("backfills null author_id on human rows with the latest-seen human user", () => {
      const rows = remigrate({
        users: [
          { id: "u-old", role: "human", lastSeenAt: "2026-01-01T00:00:00.000Z" },
          { id: "u-new", role: "human", lastSeenAt: "2026-06-01T00:00:00.000Z" },
        ],
        rows: [{ id: "r1", role: "user", authorId: null }],
      });
      expect(rows.get("r1")?.authorId).toBe("u-new");
    });

    it("leaves a human row's existing author_id alone", () => {
      const rows = remigrate({
        users: [{ id: "u1", role: "human", lastSeenAt: "2026-01-01T00:00:00.000Z" }],
        rows: [{ id: "r1", role: "user", authorId: "u-original" }],
      });
      expect(rows.get("r1")?.authorId).toBe("u-original");
    });

    it("leaves human author_id null when no human users row exists", () => {
      const rows = remigrate({
        rows: [{ id: "r1", role: "user", authorId: null }],
      });
      expect(rows.get("r1")?.authorId).toBeNull();
    });

    // MCP mints a fresh agent id per process; for attribution the AI rows
    // collapse to one canonical identity rather than waiting for step 6's GC.
    it("collapses every AI-authored row to the canonical AI user", () => {
      const rows = remigrate({
        users: [
          { id: "agent-proc-1", role: "ai", lastSeenAt: "2026-01-01T00:00:00.000Z" },
          { id: "agent-proc-2", role: "ai", lastSeenAt: "2026-02-01T00:00:00.000Z" },
        ],
        rows: [
          { id: "r1", role: "agent", authorId: "agent-proc-1" },
          { id: "r2", role: "agent", authorId: null },
          { id: "r3", role: "ai", authorId: "agent-proc-2" },
        ],
      });
      expect(rows.get("r1")?.authorId).toBe("shippable-ai");
      expect(rows.get("r2")?.authorId).toBe("shippable-ai");
      expect(rows.get("r3")?.authorId).toBe("shippable-ai");
    });

    it("creates the canonical AI users row when AI-authored rows exist", () => {
      remigrate({ rows: [{ id: "r1", role: "agent" }] });
      const u = db
        .prepare("SELECT id, role FROM users WHERE id = 'shippable-ai'")
        .get() as { id: string; role: string } | undefined;
      expect(u).toEqual({ id: "shippable-ai", role: "ai" });
    });

    it("creates no canonical AI row when nothing is AI-authored", () => {
      remigrate({ rows: [{ id: "r1", role: "user" }] });
      const u = db.prepare("SELECT id FROM users WHERE id = 'shippable-ai'").get();
      expect(u).toBeUndefined();
    });

    // Pre-checks agent rows can't satisfy the complete-Checks requirement the
    // v1 shape puts on AI rows. Synthesised as "no", never "yes" — a
    // fabricated "yes" is exactly what the evidence model forbids.
    it("synthesises complete checks and a rationale on former agent rows", () => {
      const rows = remigrate({ rows: [{ id: "r1", role: "agent" }] });
      const payload = rows.get("r1")?.payload as {
        checks: Record<string, { result: string; note: string }>;
        rationale: string;
      };
      expect(Object.keys(payload.checks).sort()).toEqual([
        "confirmed-by-second-agent",
        "reproduced",
        "tests-pass",
        "tests-run",
        "traced-the-code",
      ]);
      for (const check of Object.values(payload.checks)) {
        expect(check).toEqual({ result: "no", note: "migrated from pre-checks data" });
      }
      expect(payload.rationale).toBe("migrated");
    });

    it("keeps an agent row's own rationale and other payload fields", () => {
      const rows = remigrate({
        rows: [
          {
            id: "r1",
            role: "agent",
            payload: { rationale: "it leaks", parentId: "p1" },
          },
        ],
      });
      const payload = rows.get("r1")?.payload as Record<string, unknown>;
      expect(payload.rationale).toBe("it leaks");
      expect(payload.parentId).toBe("p1");
      expect(payload.checks).toBeDefined();
    });

    it("does not synthesise checks on human rows", () => {
      const rows = remigrate({ rows: [{ id: "r1", role: "user" }] });
      expect(rows.get("r1")?.payload.checks).toBeUndefined();
    });
  });

  describe("schema v11 - changeset-id remap to the extended derivation", () => {
    // Same rewind pattern as v9/v10: build at head, plant rows whose ids were
    // minted under the degenerate dirty forms, rewind to 10, re-run.
    function remigrate(seed: {
      changesets: Array<{ id: string; parentId?: string | null; source: unknown }>;
      interactions?: Array<{ id: string; changesetId: string }>;
      diffFiles?: Array<{ changesetId: string; path: string }>;
      progress?: Array<{ table: "read_lines" | "sign_offs"; changesetId: string; path: string }>;
      reviewed?: Array<{ changesetId: string; token: string }>;
    }) {
      db = openDb(":memory:");
      runMigrations(db);
      for (const c of seed.changesets) {
        db.prepare(
          "INSERT INTO changesets (id, parent_changeset_id, source_type, source_json, ingested_at) VALUES (?, ?, 'worktree', ?, '2026-01-01T00:00:00.000Z')"
        ).run(c.id, c.parentId ?? null, JSON.stringify(c.source));
      }
      for (const ix of seed.interactions ?? []) {
        db.prepare(
          "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, changeset_id, payload_json) VALUES (?, 'line', 'comment', 'A', 'human', 'b', '2026-01-01T00:00:00.000Z', ?, '{}')"
        ).run(ix.id, ix.changesetId);
      }
      for (const f of seed.diffFiles ?? []) {
        db.prepare(
          "INSERT INTO diff_files (changeset_id, path, status, file_json) VALUES (?, ?, 'modified', '{}')"
        ).run(f.changesetId, f.path);
      }
      for (const p of seed.progress ?? []) {
        db.prepare(
          `INSERT INTO ${p.table} (user_id, changeset_id, path, ${p.table === "read_lines" ? "ranges_json, updated_at" : "signed_at"}) VALUES (?, ?, ?, ${p.table === "read_lines" ? "'[]', ?" : "?"})`
        ).run("u1", p.changesetId, p.path, "2026-01-01T00:00:00.000Z");
      }
      for (const r of seed.reviewed ?? []) {
        db.prepare(
          "INSERT INTO reviewed_changesets (user_id, changeset_id, review_token, signed_at) VALUES ('u1', ?, ?, '2026-01-01T00:00:00.000Z')"
        ).run(r.changesetId, r.token);
      }
      db.exec("UPDATE schema_meta SET value = '10' WHERE key = 'schema_version'");
      runMigrations(db);
    }

    const DIRTY_SOURCE = {
      workdir: "/wt/a",
      branch: "feat/x",
      identifier: "dirty:1234567890abcdef",
      dirty: true,
    };

    it("remaps a degenerate dirty id to wt-dirty-<hash12>", () => {
      remigrate({ changesets: [{ id: "wt-dirty:123456", source: DIRTY_SOURCE }] });
      const ids = (db.prepare("SELECT id FROM changesets").all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual(["wt-dirty-1234567890ab"]);
    });

    it("remaps a range-over-dirty id to wt-range-<from7>-<hash7>-d", () => {
      remigrate({
        changesets: [{
          id: "wt-range-0123456-dirty:1-d",
          source: {
            ...DIRTY_SOURCE,
            range: { fromRef: "0123456789abcdef", toRef: "HEAD", includeDirty: true },
          },
        }],
      });
      const ids = (db.prepare("SELECT id FROM changesets").all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual(["wt-range-0123456-1234567-d"]);
    });

    it("re-points every referencing table", () => {
      remigrate({
        changesets: [
          { id: "wt-dirty:123456", source: DIRTY_SOURCE },
          { id: "wt-aaaaaaaaaaaa", parentId: "wt-dirty:123456", source: { workdir: "/wt/a", branch: "feat/x", identifier: "aaaaaaaaaaaaaaaa", dirty: false } },
        ],
        interactions: [{ id: "ix1", changesetId: "wt-dirty:123456" }],
        diffFiles: [{ changesetId: "wt-dirty:123456", path: "src/a.ts" }],
        progress: [
          { table: "read_lines", changesetId: "wt-dirty:123456", path: "src/a.ts" },
          { table: "sign_offs", changesetId: "wt-dirty:123456", path: "src/a.ts" },
        ],
        reviewed: [{ changesetId: "wt-dirty:123456", token: "t1" }],
      });
      const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown>;
      expect(one("SELECT changeset_id FROM interactions").changeset_id).toBe("wt-dirty-1234567890ab");
      expect(one("SELECT changeset_id FROM diff_files").changeset_id).toBe("wt-dirty-1234567890ab");
      expect(one("SELECT changeset_id FROM read_lines").changeset_id).toBe("wt-dirty-1234567890ab");
      expect(one("SELECT changeset_id FROM sign_offs").changeset_id).toBe("wt-dirty-1234567890ab");
      expect(one("SELECT changeset_id FROM reviewed_changesets").changeset_id).toBe("wt-dirty-1234567890ab");
      expect(one("SELECT parent_changeset_id FROM changesets WHERE id = 'wt-aaaaaaaaaaaa'").parent_changeset_id).toBe("wt-dirty-1234567890ab");
    });

    it("leaves branch-view and clean-range ids untouched", () => {
      remigrate({
        changesets: [
          { id: "wt-aaaaaaaaaaaa", source: { workdir: "/wt/a", branch: "b", identifier: "aaaaaaaaaaaaaaaabbbb", dirty: false } },
          { id: "wt-range-0123456-abcdef0", source: { workdir: "/wt/a", branch: "b", identifier: "abcdef0123456789", dirty: false, range: { fromRef: "0123456789abcdef", toRef: "HEAD" } } },
        ],
        interactions: [{ id: "ix1", changesetId: "wt-aaaaaaaaaaaa" }],
      });
      const ids = (db.prepare("SELECT id FROM changesets ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual(["wt-aaaaaaaaaaaa", "wt-range-0123456-abcdef0"]);
      expect((db.prepare("SELECT changeset_id FROM interactions").get() as { changeset_id: string }).changeset_id).toBe("wt-aaaaaaaaaaaa");
    });

    it("leaves interactions whose changeset has no stored row unmigrated", () => {
      // Pre-step-4 rows: interactions reference ids that have no changesets
      // row (and so no source_json to recompute from). Explicitly decided:
      // they stay as they are.
      remigrate({
        changesets: [],
        interactions: [{ id: "ix1", changesetId: "wt-dirty:999999" }],
      });
      expect((db.prepare("SELECT changeset_id FROM interactions").get() as { changeset_id: string }).changeset_id).toBe("wt-dirty:999999");
    });

    it("skips a remap whose target id already exists", () => {
      remigrate({
        changesets: [
          { id: "wt-dirty:123456", source: DIRTY_SOURCE },
          { id: "wt-dirty-1234567890ab", source: DIRTY_SOURCE },
        ],
        interactions: [{ id: "ix1", changesetId: "wt-dirty:123456" }],
      });
      const ids = (db.prepare("SELECT id FROM changesets ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual(["wt-dirty-1234567890ab", "wt-dirty:123456"]);
      expect((db.prepare("SELECT changeset_id FROM interactions").get() as { changeset_id: string }).changeset_id).toBe("wt-dirty:123456");
    });
  });

  describe("schema v12 - agent_queue table + pending-interaction seed", () => {
    // Same rewind pattern as v9-v11: build at head, plant legacy queue state
    // on the interactions table, rewind to 11, re-run. The status column is
    // not dropped in this step (contract retires only the write path), so
    // rewound rows still carry it.
    function remigrate(
      rows: Array<{
        id: string;
        worktreePath: string | null;
        queueStatus: string | null;
        authorId?: string | null;
        changesetId?: string | null;
      }>,
    ) {
      db = openDb(":memory:");
      runMigrations(db);
      for (const r of rows) {
        db.prepare(
          `INSERT INTO interactions
             (id, target, intent, author, author_role, body, created_at,
              changeset_id, worktree_path, agent_queue_status, author_id, payload_json)
           VALUES (?, 'line', 'comment', 'A', 'human', 'b',
                   '2026-01-02T03:04:05.000Z', ?, ?, ?, ?, '{}')`,
        ).run(r.id, r.changesetId ?? null, r.worktreePath, r.queueStatus, r.authorId ?? null);
      }
      db.exec("DELETE FROM agent_queue");
      db.exec("UPDATE schema_meta SET value = '11' WHERE key = 'schema_version'");
      runMigrations(db);
    }

    it("creates the agent_queue table with the full column set on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.prepare(
        `INSERT INTO agent_queue
           (id, request_type, channel_path, changeset_id, status, requested_at,
            requested_by, claimed_at, claimed_by, completed_at, payload_json,
            result_id, error_msg)
         VALUES ('q-1', 'interaction', '/wt/a', NULL, 'pending',
                 '2026-01-01T00:00:00.000Z', NULL, NULL, NULL, NULL,
                 '{"interactionId":"r-1"}', NULL, NULL)`,
      ).run();
      const row = db
        .prepare("SELECT * FROM agent_queue WHERE id = 'q-1'")
        .get() as Record<string, unknown>;
      expect(row.request_type).toBe("interaction");
      expect(row.channel_path).toBe("/wt/a");
      expect(row.changeset_id).toBeNull();
      expect(row.status).toBe("pending");
    });

    it("seeds one interaction queue row per pending interaction", () => {
      remigrate([
        {
          id: "r-pend",
          worktreePath: "/wt/a",
          queueStatus: "pending",
          authorId: "u1",
          changesetId: "wt-abc",
        },
      ]);
      const row = db
        .prepare("SELECT * FROM agent_queue")
        .get() as Record<string, unknown>;
      expect(row.id).toBe("q-seed-r-pend");
      expect(row.request_type).toBe("interaction");
      expect(row.channel_path).toBe("/wt/a");
      expect(row.changeset_id).toBe("wt-abc");
      expect(row.status).toBe("pending");
      expect(row.requested_at).toBe("2026-01-02T03:04:05.000Z");
      expect(row.requested_by).toBe("u1");
      expect(JSON.parse(row.payload_json as string)).toEqual({
        interactionId: "r-pend",
      });
    });

    it("does not seed delivered or unenqueued interactions", () => {
      remigrate([
        { id: "r-del", worktreePath: "/wt/a", queueStatus: "delivered" },
        { id: "r-none", worktreePath: null, queueStatus: null },
      ]);
      const n = db
        .prepare("SELECT COUNT(*) AS n FROM agent_queue")
        .get() as { n: number };
      expect(n.n).toBe(0);
    });

    it("seeds a pending row with no author_id as requested_by null", () => {
      remigrate([
        { id: "r-anon", worktreePath: "/wt/a", queueStatus: "pending" },
      ]);
      const row = db
        .prepare("SELECT requested_by, changeset_id FROM agent_queue")
        .get() as Record<string, unknown>;
      expect(row.requested_by).toBeNull();
      expect(row.changeset_id).toBeNull();
    });

    it("leaves the interactions row's own queue state untouched (contract comes later)", () => {
      remigrate([
        { id: "r-pend2", worktreePath: "/wt/b", queueStatus: "pending" },
      ]);
      const row = db
        .prepare("SELECT agent_queue_status, worktree_path FROM interactions WHERE id = 'r-pend2'")
        .get() as Record<string, unknown>;
      expect(row.agent_queue_status).toBe("pending");
      expect(row.worktree_path).toBe("/wt/b");
    });
  });

  describe("schema v13 - plans table", () => {
    it("creates the plans table with the full column set on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.prepare(
        `INSERT INTO plans
           (id, changeset_id, source, headline, structure_json, claims_json,
            entry_points_json, generated_by, created_at)
         VALUES ('p-1', 'wt-abc', 'rule', 'add the thing',
                 '{"files":[],"symbols":[]}', '[]', '[]', NULL,
                 '2026-09-02T00:00:00.000Z')`,
      ).run();
      const row = db
        .prepare("SELECT * FROM plans WHERE id = 'p-1'")
        .get() as Record<string, unknown>;
      expect(row.changeset_id).toBe("wt-abc");
      expect(row.source).toBe("rule");
      expect(row.headline).toBe("add the thing");
      expect(row.generated_by).toBeNull();
    });

    it("is re-runnable — a rewind across v13 does not throw", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.exec("UPDATE schema_meta SET value = '12' WHERE key = 'schema_version'");
      expect(() => runMigrations(db)).not.toThrow();
      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);
    });
  });

  describe("schema v14 - quiz: plans.questions_json + quiz_responses", () => {
    it("adds a nullable questions_json column to plans and creates quiz_responses", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.prepare(
        `INSERT INTO plans
           (id, changeset_id, source, headline, structure_json, claims_json,
            entry_points_json, generated_by, created_at, questions_json)
         VALUES ('p-1', 'wt-abc', 'ai', 'add the thing',
                 '{"files":[],"symbols":[]}', '[]', '[]', 'agent-1',
                 '2026-09-29T00:00:00.000Z', '[{"id":"q-cs"}]')`,
      ).run();
      db.prepare(
        `INSERT INTO plans
           (id, changeset_id, source, headline, structure_json, claims_json,
            entry_points_json, generated_by, created_at)
         VALUES ('p-0', 'wt-abc', 'rule', 'floor',
                 '{"files":[],"symbols":[]}', '[]', '[]', NULL,
                 '2026-09-28T00:00:00.000Z')`,
      ).run();
      const rows = db
        .prepare("SELECT id, questions_json FROM plans ORDER BY id")
        .all() as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        { id: "p-0", questions_json: null },
        { id: "p-1", questions_json: '[{"id":"q-cs"}]' },
      ]);

      db.prepare(
        `INSERT INTO quiz_responses
           (plan_id, question_id, user_id, answer, self_eval, submitted_at)
         VALUES ('p-1', 'q-cs', 'u-romina', 'moves presence onto the capability event', NULL,
                 '2026-09-29T00:01:00.000Z')`,
      ).run();
      // (plan_id, question_id, user_id) is the primary key: a second answer
      // to the same question by the same user is a conflict, not a row.
      expect(() =>
        db
          .prepare(
            `INSERT INTO quiz_responses
               (plan_id, question_id, user_id, answer, self_eval, submitted_at)
             VALUES ('p-1', 'q-cs', 'u-romina', 'again', NULL, '2026-09-29T00:02:00.000Z')`,
          )
          .run(),
      ).toThrow();
    });

    it("is re-runnable — a rewind across v14 does not throw", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.exec("UPDATE schema_meta SET value = '13' WHERE key = 'schema_version'");
      expect(() => runMigrations(db)).not.toThrow();
      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);
    });
  });

  describe("schema v15 - self_eval 'claude_wrong' becomes 'expected_wrong'", () => {
    it("rewrites rows stored under the old value and leaves the others alone", () => {
      db = openDb(":memory:");
      runMigrations(db);
      // Land a row as the v14 code would have, then replay the step over it.
      db.exec("UPDATE schema_meta SET value = '14' WHERE key = 'schema_version'");
      db.prepare(
        `INSERT INTO quiz_responses
           (plan_id, question_id, user_id, answer, self_eval, submitted_at)
         VALUES ('p-1', 'q-1', 'u-romina', 'a', 'claude_wrong', '2026-09-29T00:01:00.000Z'),
                ('p-1', 'q-2', 'u-romina', 'b', 'got_it', '2026-09-29T00:02:00.000Z'),
                ('p-1', 'q-3', 'u-romina', 'c', NULL, '2026-09-29T00:03:00.000Z')`,
      ).run();
      runMigrations(db);
      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);
      const rows = db
        .prepare("SELECT question_id, self_eval FROM quiz_responses ORDER BY question_id")
        .all();
      expect(rows).toEqual([
        { question_id: "q-1", self_eval: "expected_wrong" },
        { question_id: "q-2", self_eval: "got_it" },
        { question_id: "q-3", self_eval: null },
      ]);
    });

    it("is re-runnable — a rewind across v15 does not throw", () => {
      db = openDb(":memory:");
      runMigrations(db);
      db.exec("UPDATE schema_meta SET value = '14' WHERE key = 'schema_version'");
      expect(() => runMigrations(db)).not.toThrow();
      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);
    });
  });

  describe("schema v5 - changesets + diff_files", () => {
    it("creates the changesets table on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const rows = db.prepare("SELECT * FROM changesets LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("creates the diff_files table on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const rows = db.prepare("SELECT * FROM diff_files LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("requires id/source_type/source_json/ingested_at but allows null parent_changeset_id", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(`
        INSERT INTO changesets (id, parent_changeset_id, source_type, source_json, ingested_at)
        VALUES (?, ?, ?, ?, ?)
      `).run("wt-abc123", null, "worktree", "{}", "2026-01-01T00:00:00.000Z");

      const row = db
        .prepare("SELECT * FROM changesets WHERE id = ?")
        .get("wt-abc123") as Record<string, unknown>;
      expect(row).toMatchObject({
        id: "wt-abc123",
        parent_changeset_id: null,
        source_type: "worktree",
        source_json: "{}",
        ingested_at: "2026-01-01T00:00:00.000Z",
      });
    });

    it("makes (changeset_id, path) the diff_files primary key", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(`
        INSERT INTO changesets (id, parent_changeset_id, source_type, source_json, ingested_at)
        VALUES (?, ?, ?, ?, ?)
      `).run("wt-abc123", null, "worktree", "{}", "2026-01-01T00:00:00.000Z");

      const insert = db.prepare(
        "INSERT OR IGNORE INTO diff_files (changeset_id, path, status, file_json) VALUES (?, ?, ?, ?)"
      );
      insert.run("wt-abc123", "src/a.ts", "modified", "{}");
      const second = insert.run("wt-abc123", "src/a.ts", "added", "{}");
      expect(second.changes).toBe(0);
    });

    it("round-trips diff_files rows keyed by (changeset_id, path)", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(`
        INSERT INTO changesets (id, parent_changeset_id, source_type, source_json, ingested_at)
        VALUES (?, ?, ?, ?, ?)
      `).run("wt-abc123", null, "worktree", "{}", "2026-01-01T00:00:00.000Z");

      db.prepare(
        "INSERT INTO diff_files (changeset_id, path, status, file_json) VALUES (?, ?, ?, ?)"
      ).run("wt-abc123", "src/a.ts", "modified", '{"language":"typescript"}');

      const row = db
        .prepare("SELECT * FROM diff_files WHERE changeset_id = ? AND path = ?")
        .get("wt-abc123", "src/a.ts") as Record<string, unknown>;
      expect(row).toMatchObject({
        changeset_id: "wt-abc123",
        path: "src/a.ts",
        status: "modified",
        file_json: '{"language":"typescript"}',
      });
    });
  });

  describe("migrating from v2 preserves data", () => {
    it("migrates a hand-built v2 database to v4, keeping interaction rows and adding users + author_id", () => {
      db = openDb(":memory:");
      // Hand-build a v2 database: v0 + v1 migration SQL, then stamp version 2 —
      // simulates an install that stopped at v2 before this change shipped.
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
      db.exec("CREATE INDEX idx_interactions_changeset ON interactions (changeset_id)");
      db.exec("CREATE INDEX idx_interactions_worktree ON interactions (worktree_path, agent_queue_status)");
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
      db.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)");
      db.exec("INSERT INTO schema_meta VALUES ('schema_version', '2')");

      db.prepare(
        "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("pre-existing", "line", "ask", "Carol", "user", "existing row", "2026-01-01T00:00:00.000Z", "{}");

      runMigrations(db);

      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);

      const row = db
        .prepare("SELECT * FROM interactions WHERE id = ?")
        .get("pre-existing") as Record<string, unknown>;
      expect(row.body).toBe("existing row");
      expect(row.author_id).toBeNull();

      const usersRows = db.prepare("SELECT * FROM users LIMIT 0").all();
      expect(usersRows).toEqual([]);
    });
  });

  describe("schema v6 - progress + prefs tables", () => {
    it("creates the read_lines table on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const rows = db.prepare("SELECT * FROM read_lines LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("creates the sign_offs table on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const rows = db.prepare("SELECT * FROM sign_offs LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("creates the reviewed_changesets table on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const rows = db.prepare("SELECT * FROM reviewed_changesets LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("creates the prefs table on a fresh migration", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const rows = db.prepare("SELECT * FROM prefs LIMIT 0").all();
      expect(rows).toEqual([]);
    });

    it("makes (user_id, changeset_id, path) the read_lines primary key", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const insert = db.prepare(
        "INSERT OR IGNORE INTO read_lines (user_id, changeset_id, path, ranges_json, updated_at) VALUES (?, ?, ?, ?, ?)"
      );
      insert.run("u1", "wt-abc123", "src/a.ts", '{"new":[],"old":[]}', "2026-01-01T00:00:00.000Z");
      const second = insert.run("u1", "wt-abc123", "src/a.ts", '{"new":[[1,2]],"old":[]}', "2026-01-02T00:00:00.000Z");
      expect(second.changes).toBe(0);
    });

    it("round-trips a read_lines row", () => {
      db = openDb(":memory:");
      runMigrations(db);

      db.prepare(
        "INSERT INTO read_lines (user_id, changeset_id, path, ranges_json, updated_at) VALUES (?, ?, ?, ?, ?)"
      ).run("u1", "wt-abc123", "src/a.ts", '{"new":[[1,5]],"old":[]}', "2026-01-01T00:00:00.000Z");

      const row = db
        .prepare("SELECT * FROM read_lines WHERE user_id = ? AND changeset_id = ? AND path = ?")
        .get("u1", "wt-abc123", "src/a.ts") as Record<string, unknown>;
      expect(row).toMatchObject({
        user_id: "u1",
        changeset_id: "wt-abc123",
        path: "src/a.ts",
        ranges_json: '{"new":[[1,5]],"old":[]}',
        updated_at: "2026-01-01T00:00:00.000Z",
      });
    });

    it("makes (user_id, changeset_id, path) the sign_offs primary key", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const insert = db.prepare(
        "INSERT OR IGNORE INTO sign_offs (user_id, changeset_id, path, signed_at) VALUES (?, ?, ?, ?)"
      );
      insert.run("u1", "wt-abc123", "src/a.ts", "2026-01-01T00:00:00.000Z");
      const second = insert.run("u1", "wt-abc123", "src/a.ts", "2026-01-02T00:00:00.000Z");
      expect(second.changes).toBe(0);
    });

    it("makes (user_id, changeset_id, review_token) the reviewed_changesets primary key", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const insert = db.prepare(
        "INSERT OR IGNORE INTO reviewed_changesets (user_id, changeset_id, review_token, signed_at) VALUES (?, ?, ?, ?)"
      );
      insert.run("u1", "wt-abc123", "tok-1", "2026-01-01T00:00:00.000Z");
      const second = insert.run("u1", "wt-abc123", "tok-1", "2026-01-02T00:00:00.000Z");
      expect(second.changes).toBe(0);

      // A different token for the same user/changeset is a distinct row.
      const third = insert.run("u1", "wt-abc123", "tok-2", "2026-01-02T00:00:00.000Z");
      expect(third.changes).toBe(1);
    });

    it("makes (user_id, key) the prefs primary key", () => {
      db = openDb(":memory:");
      runMigrations(db);

      const insert = db.prepare(
        "INSERT OR IGNORE INTO prefs (user_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)"
      );
      insert.run("u1", "theme", '"dark"', "2026-01-01T00:00:00.000Z");
      const second = insert.run("u1", "theme", '"light"', "2026-01-02T00:00:00.000Z");
      expect(second.changes).toBe(0);
    });
  });

  describe("migrating from v4 preserves data", () => {
    it("migrates a v4 database to v5, keeping interaction + user rows and adding changesets + diff_files", () => {
      db = openDb(":memory:");
      // Hand-build a v4 database — simulates an install that stopped there
      // before this change shipped.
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
          payload_json       TEXT NOT NULL,
          author_id          TEXT
        )
      `);
      db.exec("CREATE INDEX idx_interactions_changeset ON interactions (changeset_id)");
      db.exec("CREATE INDEX idx_interactions_worktree ON interactions (worktree_path, agent_queue_status)");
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
      db.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)");
      db.exec("INSERT INTO schema_meta VALUES ('schema_version', '4')");

      db.prepare(
        "INSERT INTO interactions (id, target, intent, author, author_role, body, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("pre-existing", "line", "ask", "Dana", "user", "existing row", "2026-01-01T00:00:00.000Z", "{}");
      db.prepare(
        "INSERT INTO users (id, role, display_name, last_seen_at) VALUES (?, ?, ?, ?)"
      ).run("u-pre", "human", "", "2026-01-01T00:00:00.000Z");

      runMigrations(db);

      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);

      const interactionRow = db
        .prepare("SELECT * FROM interactions WHERE id = ?")
        .get("pre-existing") as Record<string, unknown>;
      expect(interactionRow.body).toBe("existing row");

      const userRow = db
        .prepare("SELECT * FROM users WHERE id = ?")
        .get("u-pre") as Record<string, unknown>;
      expect(userRow.display_name).toBe("");

      const changesetRows = db.prepare("SELECT * FROM changesets LIMIT 0").all();
      expect(changesetRows).toEqual([]);
      const diffFileRows = db.prepare("SELECT * FROM diff_files LIMIT 0").all();
      expect(diffFileRows).toEqual([]);
    });
  });

  describe("migrating from v5 preserves data", () => {
    it("migrates a v5 database to v6, keeping changeset rows and adding read_lines + sign_offs + reviewed_changesets + prefs", () => {
      db = openDb(":memory:");
      // Hand-build a v5 database — simulates an install that stopped there
      // before this change shipped.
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
          payload_json       TEXT NOT NULL,
          author_id          TEXT
        )
      `);
      db.exec("CREATE INDEX idx_interactions_changeset ON interactions (changeset_id)");
      db.exec("CREATE INDEX idx_interactions_worktree ON interactions (worktree_path, agent_queue_status)");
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
      db.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT)");
      db.exec("INSERT INTO schema_meta VALUES ('schema_version', '5')");

      db.prepare(`
        INSERT INTO changesets (id, parent_changeset_id, source_type, source_json, ingested_at)
        VALUES (?, ?, ?, ?, ?)
      `).run("wt-pre", null, "worktree", "{}", "2026-01-01T00:00:00.000Z");
      db.prepare(
        "INSERT INTO diff_files (changeset_id, path, status, file_json) VALUES (?, ?, ?, ?)"
      ).run("wt-pre", "src/a.ts", "modified", "{}");

      runMigrations(db);

      expect(getSchemaVersion(db)).toBe(SCHEMA_HEAD);

      const changesetRow = db
        .prepare("SELECT * FROM changesets WHERE id = ?")
        .get("wt-pre") as Record<string, unknown>;
      expect(changesetRow.source_json).toBe("{}");

      const diffFileRow = db
        .prepare("SELECT * FROM diff_files WHERE changeset_id = ? AND path = ?")
        .get("wt-pre", "src/a.ts") as Record<string, unknown>;
      expect(diffFileRow.status).toBe("modified");

      const readLineRows = db.prepare("SELECT * FROM read_lines LIMIT 0").all();
      expect(readLineRows).toEqual([]);
      const signOffRows = db.prepare("SELECT * FROM sign_offs LIMIT 0").all();
      expect(signOffRows).toEqual([]);
      const reviewedChangesetRows = db.prepare("SELECT * FROM reviewed_changesets LIMIT 0").all();
      expect(reviewedChangesetRows).toEqual([]);
      const prefsRows = db.prepare("SELECT * FROM prefs LIMIT 0").all();
      expect(prefsRows).toEqual([]);
    });
  });
});
