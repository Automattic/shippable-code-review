import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initDb, resetForTests } from "./index.ts";
import {
  getChangeset,
  insertChangeset,
  listDiffFiles,
} from "./changeset-store.ts";

beforeEach(async () => {
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
});

afterEach(() => {
  resetForTests();
});

describe("insertChangeset", () => {
  it("inserts a changeset with a null parent and no files", () => {
    const inserted = insertChangeset(
      {
        id: "wt-abc123",
        parentChangesetId: null,
        sourceType: "worktree",
        source: { workdir: "/tmp/wt", branch: "main", identifier: "abc123", dirty: false },
        ingestedAt: "2026-01-01T00:00:00.000Z",
      },
      [],
    );

    expect(inserted).toBe(true);
    expect(getChangeset("wt-abc123")).toEqual({
      id: "wt-abc123",
      parentChangesetId: null,
      sourceType: "worktree",
      source: { workdir: "/tmp/wt", branch: "main", identifier: "abc123", dirty: false },
      ingestedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(listDiffFiles("wt-abc123")).toEqual([]);
  });

  it("inserts a changeset with a set parent and round-trips its files", () => {
    const files = [
      {
        path: "src/a.ts",
        status: "modified",
        file: { language: "typescript", hunks: [] },
      },
      {
        path: "src/b.ts",
        status: "added",
        file: { language: "typescript", hunks: [] },
      },
    ];

    const inserted = insertChangeset(
      {
        id: "wt-def456",
        parentChangesetId: "wt-abc123",
        sourceType: "worktree",
        source: { workdir: "/tmp/wt", branch: "main", identifier: "def456", dirty: false },
        ingestedAt: "2026-01-02T00:00:00.000Z",
      },
      files,
    );

    expect(inserted).toBe(true);
    expect(getChangeset("wt-def456")).toEqual({
      id: "wt-def456",
      parentChangesetId: "wt-abc123",
      sourceType: "worktree",
      source: { workdir: "/tmp/wt", branch: "main", identifier: "def456", dirty: false },
      ingestedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(listDiffFiles("wt-def456")).toEqual([
      { changesetId: "wt-def456", path: "src/a.ts", status: "modified", file: { language: "typescript", hunks: [] } },
      { changesetId: "wt-def456", path: "src/b.ts", status: "added", file: { language: "typescript", hunks: [] } },
    ]);
  });

  it("re-inserting the same id returns false and leaves the row unchanged, but refreshes its diff_files to the latest snapshot", () => {
    insertChangeset(
      {
        id: "wt-abc123",
        parentChangesetId: null,
        sourceType: "worktree",
        source: { workdir: "/tmp/wt", branch: "main", identifier: "abc123", dirty: false },
        ingestedAt: "2026-01-01T00:00:00.000Z",
      },
      [{ path: "src/a.ts", status: "modified", file: { language: "typescript" } }],
    );

    const secondInsert = insertChangeset(
      {
        id: "wt-abc123",
        parentChangesetId: "wt-zzz999",
        sourceType: "worktree",
        source: { workdir: "/tmp/other", branch: "other", identifier: "abc123", dirty: true },
        ingestedAt: "2026-01-03T00:00:00.000Z",
      },
      [{ path: "src/b.ts", status: "added", file: { language: "typescript" } }],
    );

    expect(secondInsert).toBe(false);
    expect(getChangeset("wt-abc123")).toEqual({
      id: "wt-abc123",
      parentChangesetId: null,
      sourceType: "worktree",
      source: { workdir: "/tmp/wt", branch: "main", identifier: "abc123", dirty: false },
      ingestedAt: "2026-01-01T00:00:00.000Z",
    });
    // Same id re-ingested means the reviewer's view moved under a stable id
    // (mid-review edits) — the stored snapshot tracks the latest ingest so
    // carry-forward compares against what was actually on screen.
    expect(listDiffFiles("wt-abc123")).toEqual([
      { changesetId: "wt-abc123", path: "src/b.ts", status: "added", file: { language: "typescript" } },
    ]);
  });
});

describe("getChangeset", () => {
  it("returns undefined for an unknown id", () => {
    expect(getChangeset("no-such-changeset")).toBeUndefined();
  });
});

describe("listDiffFiles", () => {
  it("returns an empty array for an unknown changeset id", () => {
    expect(listDiffFiles("no-such-changeset")).toEqual([]);
  });
});
