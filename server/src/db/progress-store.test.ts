import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getDb, initDb, resetForTests } from "./index.ts";
import {
  copyForwardProgress,
  copyForwardRemappedFile,
  getProgress,
  replaceReadLines,
  setChangesetSignOff,
  setFileSignOff,
  upsertQuizResponse,
  type Range,
} from "./progress-store.ts";
import { insertPlan } from "./plan-store.ts";
import type { QuestionWire } from "../plan-wire.ts";

beforeEach(async () => {
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
});

afterEach(() => {
  resetForTests();
});

describe("getProgress", () => {
  it("returns empty readLines, fileSignOffs, reviewedTokens, quizResponses for an unknown user/changeset", () => {
    expect(getProgress("u1", "wt-abc123")).toEqual({
      readLines: [],
      fileSignOffs: [],
      reviewedTokens: [],
      quizResponses: [],
    });
  });
});

describe("quiz responses (step 9, §12)", () => {
  const Q: QuestionWire[] = [
    { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "?", expectedAnswer: "!" },
  ];

  function quizPlan(createdAt: string, questions: QuestionWire[] | null = Q): string {
    return insertPlan({
      changesetId: "wt-abc",
      source: "ai",
      headline: "h",
      structure: { files: [], symbols: [] },
      claims: [],
      entryPoints: [],
      questions,
      createdAt,
    });
  }

  it("upserts one row per (plan, question, user): submit writes the answer, a later self-eval keeps it", () => {
    const planId = quizPlan("2026-09-29T00:00:00.000Z");
    upsertQuizResponse("u1", { planId, questionId: "q-cs", answer: "moves presence", submittedAt: "2026-09-29T00:01:00.000Z" });
    upsertQuizResponse("u1", { planId, questionId: "q-cs", selfEval: "got_it" });
    expect(getProgress("u1", "wt-abc").quizResponses).toEqual([
      { planId, questionId: "q-cs", answer: "moves presence", selfEval: "got_it", submittedAt: "2026-09-29T00:01:00.000Z" },
    ]);
  });

  it("a self-eval with no prior answer is refused — there is nothing to evaluate", () => {
    const planId = quizPlan("2026-09-29T00:00:00.000Z");
    expect(upsertQuizResponse("u1", { planId, questionId: "q-cs", selfEval: "missed" })).toBe("not_found");
  });

  it("the snapshot carries only the latest quiz plan's responses, per user", () => {
    const old = quizPlan("2026-09-29T00:00:00.000Z");
    upsertQuizResponse("u1", { planId: old, questionId: "q-cs", answer: "old answer", submittedAt: "2026-09-29T00:00:30.000Z" });
    const current = quizPlan("2026-09-29T00:01:00.000Z");
    upsertQuizResponse("u1", { planId: current, questionId: "q-cs", answer: "new answer", submittedAt: "2026-09-29T00:01:30.000Z" });
    upsertQuizResponse("u2", { planId: current, questionId: "q-cs", answer: "someone else", submittedAt: "2026-09-29T00:01:31.000Z" });
    const snap = getProgress("u1", "wt-abc").quizResponses;
    expect(snap.map((r) => r.answer)).toEqual(["new answer"]);
    // A regenerate without questions does not move the quiz — the old
    // answers stay visible.
    quizPlan("2026-09-29T00:02:00.000Z", null);
    expect(getProgress("u1", "wt-abc").quizResponses.map((r) => r.answer)).toEqual(["new answer"]);
  });
});

describe("replaceReadLines", () => {
  it("round-trips new and old ranges for a file", () => {
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[1, 5], [10, 12]], oldRanges: [[2, 4]] },
    ]);

    expect(getProgress("u1", "wt-abc123")).toEqual({
      readLines: [
        { path: "src/a.ts", newRanges: [[1, 5], [10, 12]], oldRanges: [[2, 4]] },
      ],
      fileSignOffs: [],
      reviewedTokens: [],
      quizResponses: [],
    });
  });

  it("stamps updated_at with the current time", () => {
    const before = Date.now();
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[1, 2]], oldRanges: [] },
    ]);

    const row = getDb()
      .prepare("SELECT updated_at FROM read_lines WHERE user_id = ? AND changeset_id = ? AND path = ?")
      .get("u1", "wt-abc123", "src/a.ts") as { updated_at: string };
    expect(new Date(row.updated_at).getTime()).toBeGreaterThanOrEqual(before);
  });

  it("overwrites a file's row on a later call — INSERT OR REPLACE, not accumulate", () => {
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[1, 2]], oldRanges: [] },
    ]);
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[1, 2], [5, 8]], oldRanges: [] },
    ]);

    expect(getProgress("u1", "wt-abc123").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[1, 2], [5, 8]], oldRanges: [] },
    ]);
  });

  it("deletes the row instead of storing it when both new and old ranges are empty", () => {
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[1, 2]], oldRanges: [] },
    ]);
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [], oldRanges: [] },
    ]);

    expect(getProgress("u1", "wt-abc123").readLines).toEqual([]);
  });

  it("clearing an already-empty file is a no-op, not an error", () => {
    expect(() =>
      replaceReadLines("u1", "wt-abc123", [
        { path: "src/never-touched.ts", newRanges: [], oldRanges: [] },
      ]),
    ).not.toThrow();
    expect(getProgress("u1", "wt-abc123").readLines).toEqual([]);
  });

  it("writes multiple files in one call, independently", () => {
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[1, 2]], oldRanges: [] },
      { path: "src/b.ts", newRanges: [], oldRanges: [[3, 4]] },
    ]);

    const readLines = getProgress("u1", "wt-abc123").readLines;
    expect(readLines).toHaveLength(2);
    expect(readLines).toEqual(
      expect.arrayContaining([
        { path: "src/a.ts", newRanges: [[1, 2]], oldRanges: [] },
        { path: "src/b.ts", newRanges: [], oldRanges: [[3, 4]] },
      ]),
    );
  });

  it("keeps read lines isolated per user", () => {
    replaceReadLines("u1", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[1, 2]], oldRanges: [] },
    ]);
    replaceReadLines("u2", "wt-abc123", [
      { path: "src/a.ts", newRanges: [[9, 9]], oldRanges: [] },
    ]);

    expect(getProgress("u1", "wt-abc123").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[1, 2]], oldRanges: [] },
    ]);
    expect(getProgress("u2", "wt-abc123").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[9, 9]], oldRanges: [] },
    ]);
  });
});

describe("setFileSignOff", () => {
  it("signs off a file", () => {
    setFileSignOff("u1", "wt-abc123", "src/a.ts", true, "2026-01-01T00:00:00.000Z");
    expect(getProgress("u1", "wt-abc123").fileSignOffs).toEqual(["src/a.ts"]);
  });

  it("un-signs a file by deleting its row", () => {
    setFileSignOff("u1", "wt-abc123", "src/a.ts", true, "2026-01-01T00:00:00.000Z");
    setFileSignOff("u1", "wt-abc123", "src/a.ts", false);
    expect(getProgress("u1", "wt-abc123").fileSignOffs).toEqual([]);
  });

  it("is idempotent — signing off twice leaves a single row", () => {
    setFileSignOff("u1", "wt-abc123", "src/a.ts", true, "2026-01-01T00:00:00.000Z");
    setFileSignOff("u1", "wt-abc123", "src/a.ts", true, "2026-01-02T00:00:00.000Z");
    expect(getProgress("u1", "wt-abc123").fileSignOffs).toEqual(["src/a.ts"]);
  });

  it("un-signing a file that was never signed off is a no-op, not an error", () => {
    expect(() =>
      setFileSignOff("u1", "wt-abc123", "src/never-signed.ts", false),
    ).not.toThrow();
    expect(getProgress("u1", "wt-abc123").fileSignOffs).toEqual([]);
  });

  it("keeps sign-offs isolated per user", () => {
    setFileSignOff("u1", "wt-abc123", "src/a.ts", true, "2026-01-01T00:00:00.000Z");
    expect(getProgress("u2", "wt-abc123").fileSignOffs).toEqual([]);
  });
});

describe("setChangesetSignOff", () => {
  it("signs off a changeset for a given review token", () => {
    setChangesetSignOff("u1", "wt-abc123", "tok-1", true, "2026-01-01T00:00:00.000Z");
    expect(getProgress("u1", "wt-abc123").reviewedTokens).toEqual(["tok-1"]);
  });

  it("toggling off deletes only that token's row, leaving other tokens signed off", () => {
    setChangesetSignOff("u1", "wt-abc123", "tok-1", true, "2026-01-01T00:00:00.000Z");
    setChangesetSignOff("u1", "wt-abc123", "tok-2", true, "2026-01-01T00:00:00.000Z");
    setChangesetSignOff("u1", "wt-abc123", "tok-1", false);

    expect(getProgress("u1", "wt-abc123").reviewedTokens).toEqual(["tok-2"]);
  });

  it("is idempotent — signing off the same token twice leaves one row", () => {
    setChangesetSignOff("u1", "wt-abc123", "tok-1", true, "2026-01-01T00:00:00.000Z");
    setChangesetSignOff("u1", "wt-abc123", "tok-1", true, "2026-01-02T00:00:00.000Z");
    expect(getProgress("u1", "wt-abc123").reviewedTokens).toEqual(["tok-1"]);
  });

  it("un-signing a token that was never signed off is a no-op, not an error", () => {
    expect(() =>
      setChangesetSignOff("u1", "wt-abc123", "tok-never", false),
    ).not.toThrow();
    expect(getProgress("u1", "wt-abc123").reviewedTokens).toEqual([]);
  });
});

describe("copyForwardProgress", () => {
  it("copies read_lines and sign_offs for named paths from source to child", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
      { path: "src/b.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);
    setFileSignOff("u1", "wt-source", "src/a.ts", true, "2026-01-01T00:00:00.000Z");

    getDb().transaction(() => {
      copyForwardProgress("wt-child", "wt-source", ["src/a.ts"]);
    });

    const childProgress = getProgress("u1", "wt-child");
    expect(childProgress.readLines).toEqual([
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);
    expect(childProgress.fileSignOffs).toEqual(["src/a.ts"]);
  });

  it("only copies the named paths, not the whole source changeset", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
      { path: "src/b.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);

    getDb().transaction(() => {
      copyForwardProgress("wt-child", "wt-source", ["src/a.ts"]);
    });

    expect(getProgress("u1", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);
  });

  it("only copies rows that exist — a named path with no progress copies nothing for it", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);

    getDb().transaction(() => {
      copyForwardProgress("wt-child", "wt-source", ["src/a.ts", "src/never-touched.ts"]);
    });

    expect(getProgress("u1", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);
  });

  it("copies rows for all users, not just one", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);
    replaceReadLines("u2", "wt-source", [
      { path: "src/a.ts", newRanges: [[9, 9]], oldRanges: [] },
    ]);

    getDb().transaction(() => {
      copyForwardProgress("wt-child", "wt-source", ["src/a.ts"]);
    });

    expect(getProgress("u1", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);
    expect(getProgress("u2", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[9, 9]], oldRanges: [] },
    ]);
  });

  it("preserves the source ranges_json/updated_at/signed_at values verbatim", () => {
    getDb()
      .prepare(
        "INSERT INTO read_lines (user_id, changeset_id, path, ranges_json, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("u1", "wt-source", "src/a.ts", '{"new":[[1,5]],"old":[]}', "2026-01-01T00:00:00.000Z");
    getDb()
      .prepare(
        "INSERT INTO sign_offs (user_id, changeset_id, path, signed_at) VALUES (?, ?, ?, ?)",
      )
      .run("u1", "wt-source", "src/a.ts", "2026-01-01T12:00:00.000Z");

    getDb().transaction(() => {
      copyForwardProgress("wt-child", "wt-source", ["src/a.ts"]);
    });

    const readLineRow = getDb()
      .prepare("SELECT * FROM read_lines WHERE user_id = ? AND changeset_id = ? AND path = ?")
      .get("u1", "wt-child", "src/a.ts") as Record<string, unknown>;
    expect(readLineRow.updated_at).toBe("2026-01-01T00:00:00.000Z");

    const signOffRow = getDb()
      .prepare("SELECT * FROM sign_offs WHERE user_id = ? AND changeset_id = ? AND path = ?")
      .get("u1", "wt-child", "src/a.ts") as Record<string, unknown>;
    expect(signOffRow.signed_at).toBe("2026-01-01T12:00:00.000Z");
  });

  it("never touches reviewed_changesets", () => {
    setChangesetSignOff("u1", "wt-source", "tok-1", true, "2026-01-01T00:00:00.000Z");
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);

    getDb().transaction(() => {
      copyForwardProgress("wt-child", "wt-source", ["src/a.ts"]);
    });

    expect(getProgress("u1", "wt-child").reviewedTokens).toEqual([]);
  });

  it("is callable inside an existing transaction without opening a nested one", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);

    expect(() =>
      getDb().transaction(() => {
        copyForwardProgress("wt-child", "wt-source", ["src/a.ts"]);
      }),
    ).not.toThrow();
  });

  it("does nothing when paths is empty", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);

    expect(() =>
      getDb().transaction(() => {
        copyForwardProgress("wt-child", "wt-source", []);
      }),
    ).not.toThrow();
    expect(getProgress("u1", "wt-child").readLines).toEqual([]);
  });
});

// The remap function itself is `remapFileRanges`, tested in
// web/src/readLineRanges.test.ts. These stub it to a plain shift/drop so the
// assertions are about what the store does with the result.
describe("copyForwardRemappedFile", () => {
  const shiftBy = (n: number) => (ranges: { newRanges: Range[]; oldRanges: Range[] }) => ({
    newRanges: ranges.newRanges.map(([lo, hi]) => [lo + n, hi + n] as Range),
    oldRanges: ranges.oldRanges.map(([lo, hi]) => [lo + n, hi + n] as Range),
  });
  const dropAll = () => ({ newRanges: [] as Range[], oldRanges: [] as Range[] });

  it("writes each user's read lines into the child at their remapped positions", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [[2, 2]] },
    ]);

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", false, shiftBy(10));

    expect(getProgress("u1", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[11, 15]], oldRanges: [[12, 12]] },
    ]);
  });

  it("remaps every user's row, not just the first", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);
    replaceReadLines("u2", "wt-source", [
      { path: "src/a.ts", newRanges: [[9, 9]], oldRanges: [] },
    ]);

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", false, shiftBy(10));

    expect(getProgress("u1", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[11, 15]], oldRanges: [] },
    ]);
    expect(getProgress("u2", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[19, 19]], oldRanges: [] },
    ]);
  });

  it("writes no row for a user whose ranges remap to nothing — 'nothing read' has no row", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", false, dropAll);

    expect(getProgress("u1", "wt-child").readLines).toEqual([]);
    expect(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM read_lines WHERE changeset_id = ?")
        .get("wt-child"),
    ).toEqual({ n: 0 });
  });

  it("carries the file sign-off when carrySignOff is true", () => {
    setFileSignOff("u1", "wt-source", "src/a.ts", true, "2026-01-01T12:00:00.000Z");

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", true, shiftBy(10));

    expect(getProgress("u1", "wt-child").fileSignOffs).toEqual(["src/a.ts"]);
  });

  it("leaves the file sign-off behind when carrySignOff is false — a partially changed file must be re-ticked", () => {
    setFileSignOff("u1", "wt-source", "src/a.ts", true, "2026-01-01T12:00:00.000Z");

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", false, shiftBy(10));

    expect(getProgress("u1", "wt-child").fileSignOffs).toEqual([]);
  });

  it("preserves the source updated_at/signed_at rather than restamping", () => {
    getDb()
      .prepare(
        "INSERT INTO read_lines (user_id, changeset_id, path, ranges_json, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("u1", "wt-source", "src/a.ts", '{"new":[[1,5]],"old":[]}', "2026-01-01T00:00:00.000Z");
    setFileSignOff("u1", "wt-source", "src/a.ts", true, "2026-01-01T12:00:00.000Z");

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", true, shiftBy(10));

    const readLineRow = getDb()
      .prepare("SELECT * FROM read_lines WHERE user_id = ? AND changeset_id = ? AND path = ?")
      .get("u1", "wt-child", "src/a.ts") as Record<string, unknown>;
    expect(readLineRow.updated_at).toBe("2026-01-01T00:00:00.000Z");

    const signOffRow = getDb()
      .prepare("SELECT * FROM sign_offs WHERE user_id = ? AND changeset_id = ? AND path = ?")
      .get("u1", "wt-child", "src/a.ts") as Record<string, unknown>;
    expect(signOffRow.signed_at).toBe("2026-01-01T12:00:00.000Z");
  });

  it("touches only the named path, leaving the source's other files behind", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
      { path: "src/b.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", false, shiftBy(10));

    expect(getProgress("u1", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[11, 15]], oldRanges: [] },
    ]);
  });

  it("never touches reviewed_changesets", () => {
    setChangesetSignOff("u1", "wt-source", "tok-1", true, "2026-01-01T00:00:00.000Z");
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);

    copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", true, shiftBy(10));

    expect(getProgress("u1", "wt-child").reviewedTokens).toEqual([]);
  });

  it("is callable inside an existing transaction without opening a nested one", () => {
    replaceReadLines("u1", "wt-source", [
      { path: "src/a.ts", newRanges: [[1, 5]], oldRanges: [] },
    ]);

    expect(() =>
      getDb().transaction(() => {
        copyForwardRemappedFile("wt-child", "wt-source", "src/a.ts", false, shiftBy(10));
      }),
    ).not.toThrow();
    expect(getProgress("u1", "wt-child").readLines).toEqual([
      { path: "src/a.ts", newRanges: [[11, 15]], oldRanges: [] },
    ]);
  });
});
