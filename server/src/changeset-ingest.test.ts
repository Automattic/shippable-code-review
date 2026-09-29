import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initDb, resetForTests } from "./db/index.ts";
import { getChangeset, listDiffFiles } from "./db/changeset-store.ts";
import {
  getProgress,
  replaceReadLines,
  setChangesetSignOff,
  setFileSignOff,
} from "./db/progress-store.ts";
import {
  deriveChangesetId,
  persistIngestedChangeset,
} from "./changeset-ingest.ts";
import { latestPlanForChangeset } from "./db/plan-store.ts";
import type { ChangesetResult } from "./worktrees.ts";

beforeEach(async () => {
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
});

afterEach(() => {
  resetForTests();
});

/** Minimal ChangesetResult fixture; overrides fill in what each test cares about. */
function makeResult(overrides: Partial<ChangesetResult> = {}): ChangesetResult {
  return {
    diff: "",
    sha: "abcdef0123456789",
    subject: "test commit",
    author: "tester <t@example.com>",
    date: "2026-01-01T00:00:00.000Z",
    branch: "main",
    parentSha: null,
    baseSha: null,
    fileContents: {},
    state: { sha: "abcdef0123456789", dirty: false, dirtyHash: null },
    ...overrides,
  };
}

const ADDED_FILE_DIFF = [
  "diff --git a/foo.ts b/foo.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/foo.ts",
  "@@ -0,0 +1,1 @@",
  "+hello",
].join("\n");

/** foo.ts identical to TWO_FILE_DIFF_V2's foo.ts; bar.ts differs. */
const TWO_FILE_DIFF_V1 = [
  "diff --git a/foo.ts b/foo.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/foo.ts",
  "@@ -0,0 +1,1 @@",
  "+hello",
  "diff --git a/bar.ts b/bar.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/bar.ts",
  "@@ -0,0 +1,1 @@",
  "+world",
].join("\n");

const TWO_FILE_DIFF_V2 = [
  "diff --git a/foo.ts b/foo.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/foo.ts",
  "@@ -0,0 +1,1 @@",
  "+hello",
  "diff --git a/bar.ts b/bar.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/bar.ts",
  "@@ -0,0 +1,1 @@",
  "+world!!!",
].join("\n");

/** Same content as SHIFTED_DIFF_CHILD, ten lines higher — a pure position
 *  shift, as a rebase onto a moved base produces. */
const SHIFTED_DIFF_PARENT = [
  "diff --git a/baz.ts b/baz.ts",
  "--- a/baz.ts",
  "+++ b/baz.ts",
  "@@ -2,3 +2,4 @@",
  " ctx1",
  "+added",
  " ctx2",
  " ctx3",
].join("\n");

const SHIFTED_DIFF_CHILD = [
  "diff --git a/baz.ts b/baz.ts",
  "--- a/baz.ts",
  "+++ b/baz.ts",
  "@@ -12,3 +12,4 @@",
  " ctx1",
  "+added",
  " ctx2",
  " ctx3",
].join("\n");

/** Two hunks; TWO_HUNK_DIFF_EDITED keeps the first (shifted down five lines)
 *  and edits the second — a mid-review edit touching one part of the file. */
const TWO_HUNK_DIFF = [
  "diff --git a/qux.ts b/qux.ts",
  "--- a/qux.ts",
  "+++ b/qux.ts",
  "@@ -2,3 +2,4 @@",
  " ctx1",
  "+alpha",
  " ctx2",
  " ctx3",
  "@@ -20,3 +21,4 @@",
  " ctx4",
  "+beta",
  " ctx5",
  " ctx6",
].join("\n");

const TWO_HUNK_DIFF_EDITED = [
  "diff --git a/qux.ts b/qux.ts",
  "--- a/qux.ts",
  "+++ b/qux.ts",
  "@@ -7,3 +7,4 @@",
  " ctx1",
  "+alpha",
  " ctx2",
  " ctx3",
  "@@ -25,3 +26,4 @@",
  " ctx4",
  "+beta2",
  " ctx5",
  " ctx6",
].join("\n");

describe("deriveChangesetId", () => {
  it("branch view: wt-<sha12>", () => {
    expect(
      deriveChangesetId({ sha: "abcdef0123456789fedcba" }),
    ).toBe("wt-abcdef012345");
  });

  it("single ref: wt-<sha12>", () => {
    expect(
      deriveChangesetId({ sha: "0123456789abcdef" }),
    ).toBe("wt-0123456789ab");
  });

  // A dirty view's sha is `dirty:<contentHash>` (worktrees.ts stateFor). The
  // id gets its own well-formed branch — previously it fell through the plain
  // form as `wt-dirty:123456`: a colon in the id and six hash chars.
  it("dirty view: wt-dirty-<hash12>", () => {
    expect(
      deriveChangesetId({ sha: "dirty:1234567890abcdef" }),
    ).toBe("wt-dirty-1234567890ab");
  });

  it("range: wt-range-<from7>-<sha7>", () => {
    expect(
      deriveChangesetId({
        fromRef: "0123456789abcdef",
        toRef: "HEAD",
        sha: "abcdef0123456789",
      }),
    ).toBe("wt-range-0123456-abcdef0");
  });

  it("range with includeDirty: appends -d", () => {
    expect(
      deriveChangesetId({
        fromRef: "0123456789abcdef",
        toRef: "HEAD",
        sha: "abcdef0123456789",
        includeDirty: true,
      }),
    ).toBe("wt-range-0123456-abcdef0-d");
  });

  it("fromRef without toRef is not a range: wt-<sha12>", () => {
    expect(
      deriveChangesetId({
        fromRef: "0123456789abcdef",
        sha: "abcdef0123456789",
      }),
    ).toBe("wt-abcdef012345");
  });

  // A range over a dirty tree takes `dirty:<hash>` as its sha too
  // (worktrees.ts rangeChangeset). Slicing that raw gave the id exactly one
  // hash character (`wt-range-<from7>-dirty:1-d`); the hash itself is the
  // content identity, so it is what the id carries.
  it("range over a dirty tree: wt-range-<from7>-<hash7>-d", () => {
    expect(
      deriveChangesetId({
        fromRef: "0123456789abcdef",
        toRef: "HEAD",
        sha: "dirty:1234567890abcdef",
        includeDirty: true,
      }),
    ).toBe("wt-range-0123456-1234567-d");
  });
});

describe("persistIngestedChangeset", () => {
  it("projects hunks to language + hunks only, stripping id/postChangeText/fullContent/symbol annotations", () => {
    const result = makeResult({ diff: ADDED_FILE_DIFF, sha: "aaaaaaaaaaaa1111" });

    const id = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result,
    });

    expect(id).toBe("wt-aaaaaaaaaaaa");
    const files = listDiffFiles(id);
    expect(files).toEqual([
      {
        changesetId: id,
        path: "foo.ts",
        status: "added",
        file: {
          language: "ts",
          hunks: [
            {
              header: "@@ -0,0 +1,1 @@",
              oldStart: 0,
              oldCount: 0,
              newStart: 1,
              newCount: 1,
              lines: [{ kind: "add", text: "hello", newNo: 1 }],
            },
          ],
        },
      },
    ]);
  });

  it("builds source_json for a plain (non-range) load", () => {
    const result = makeResult({
      diff: ADDED_FILE_DIFF,
      sha: "bbbbbbbbbbbb2222",
      branch: "feature-x",
      state: { sha: "bbbbbbbbbbbb2222", dirty: true, dirtyHash: "deadbeef" },
    });

    const id = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result,
    });

    expect(getChangeset(id)?.source).toEqual({
      workdir: "/tmp/wt",
      branch: "feature-x",
      identifier: "bbbbbbbbbbbb2222",
      dirty: true,
    });
  });

  it("builds source_json with a range block for a range load", () => {
    const result = makeResult({
      diff: ADDED_FILE_DIFF,
      sha: "cccccccccccc3333",
      branch: "feature-x",
    });

    const id = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: { fromRef: "0123456789abcdef", toRef: "HEAD", includeDirty: true },
      parentChangesetId: null,
      result,
    });

    expect(getChangeset(id)?.source).toEqual({
      workdir: "/tmp/wt",
      branch: "feature-x",
      identifier: "cccccccccccc3333",
      dirty: false,
      range: { fromRef: "0123456789abcdef", toRef: "HEAD", includeDirty: true },
    });
  });

  it("fromRef without toRef is not a range: derives wt-<sha12> and omits source_json.range", () => {
    const result = makeResult({
      diff: ADDED_FILE_DIFF,
      sha: "cccccccccccc4444",
      branch: "feature-x",
    });

    const id = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: { fromRef: "0123456789abcdef", includeDirty: true },
      parentChangesetId: null,
      result,
    });

    expect(id).toBe("wt-cccccccccccc");
    expect(getChangeset(id)?.source).toEqual({
      workdir: "/tmp/wt",
      branch: "feature-x",
      identifier: "cccccccccccc4444",
      dirty: false,
    });
  });

  it("persists nothing for an empty diff but still returns the derived id", () => {
    const result = makeResult({ diff: "", sha: "dddddddddddd4444" });

    const id = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result,
    });

    expect(id).toBe("wt-dddddddddddd");
    expect(getChangeset(id)).toBeUndefined();
    expect(listDiffFiles(id)).toEqual([]);
  });

  it("normalizes an empty-string parentChangesetId to null instead of storing ''", () => {
    const result = makeResult({ diff: ADDED_FILE_DIFF, sha: "eeeeeeeeeeee6666" });

    const id = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: "",
      result,
    });

    expect(getChangeset(id)?.parentChangesetId).toBeNull();
  });

  it("stores the given parentChangesetId verbatim when no parent row exists to compare against (dangling parent)", () => {
    const result = makeResult({ diff: ADDED_FILE_DIFF, sha: "eeeeeeeeeeee5555" });

    const id = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: "wt-some-parent",
      result,
    });

    expect(getChangeset(id)?.parentChangesetId).toBe("wt-some-parent");
  });

  it("links to the parent when the parent's stored branch matches the new branch", () => {
    const parentResult = makeResult({
      diff: ADDED_FILE_DIFF,
      sha: "1111111111110000",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });

    const childResult = makeResult({
      diff: ADDED_FILE_DIFF,
      sha: "2222222222220000",
      branch: "feature-x",
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    expect(getChangeset(childId)?.parentChangesetId).toBe(parentId);
  });

  it("drops the parent when the reviewed checkout switched branches since the parent was ingested", () => {
    const parentResult = makeResult({
      diff: ADDED_FILE_DIFF,
      sha: "3333333333330000",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });

    const childResult = makeResult({
      diff: ADDED_FILE_DIFF,
      sha: "4444444444440000",
      branch: "main",
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    expect(getChangeset(childId)?.parentChangesetId).toBeNull();
  });

  it("is idempotent on a second ingest of the same result", () => {
    const result = makeResult({ diff: ADDED_FILE_DIFF, sha: "ffffffffffff6666" });

    const first = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result,
    });
    const second = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: "wt-different-parent",
      result,
    });

    expect(second).toBe(first);
    expect(getChangeset(first)?.parentChangesetId).toBeNull();
    expect(listDiffFiles(first)).toHaveLength(1);
  });
});

describe("persistIngestedChangeset: rule plan floor (step 7)", () => {
  it("writes a source-rule plan row for the ingested changeset", () => {
    const id = persistIngestedChangeset({
      worktreePath: "/wt/plan",
      result: makeResult({ diff: ADDED_FILE_DIFF, sha: "bbbbbbbbbbbb2222" }),
    });
    const plan = latestPlanForChangeset(id);
    expect(plan).not.toBeNull();
    expect(plan!.source).toBe("rule");
    expect(plan!.generatedBy).toBeNull();
    expect(plan!.headline).toBe("test commit");
    const structure = plan!.structure as { files: Array<{ path: string }> };
    expect(structure.files.map((f) => f.path)).toEqual(["foo.ts"]);
  });

  it("writes no plan when the diff has no files (persist short-circuits)", () => {
    const id = persistIngestedChangeset({
      worktreePath: "/wt/plan-empty",
      result: makeResult({ diff: "", sha: "cccccccccccc3333" }),
    });
    expect(latestPlanForChangeset(id)).toBeNull();
  });
});

describe("persistIngestedChangeset: carry-forward at ingest", () => {
  it("carries read_lines and sign_offs for a file whose file_json is unchanged, but not for a changed one, when linked via parent", () => {
    const parentResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "1111111111112222",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });

    replaceReadLines("u1", parentId, [
      { path: "foo.ts", newRanges: [[1, 1]], oldRanges: [] },
      { path: "bar.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);
    setFileSignOff("u1", parentId, "foo.ts", true, "2026-01-01T00:00:00.000Z");
    setFileSignOff("u1", parentId, "bar.ts", true, "2026-01-01T00:00:00.000Z");

    const childResult = makeResult({
      diff: TWO_FILE_DIFF_V2, // foo.ts unchanged; bar.ts's content differs
      sha: "2222222222223333",
      branch: "feature-x",
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    const progress = getProgress("u1", childId);
    expect(progress.readLines).toEqual([
      { path: "foo.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);
    expect(progress.fileSignOffs).toEqual(["foo.ts"]);
  });

  it("never carries reviewed_changesets, even when every file is unchanged", () => {
    const parentResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "3333333333334444",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });
    setChangesetSignOff("u1", parentId, "tok-1", true, "2026-01-01T00:00:00.000Z");

    const childResult = makeResult({
      diff: TWO_FILE_DIFF_V1, // identical diff: both files unchanged
      sha: "4444444444445555",
      branch: "feature-x",
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    expect(getProgress("u1", childId).reviewedTokens).toEqual([]);
  });

  it("falls back to the latest changeset with matching workdir+branch when no parent is sent", () => {
    const priorResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "5555555555556666",
      branch: "feature-x",
    });
    const priorId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: priorResult,
    });
    replaceReadLines("u1", priorId, [
      { path: "foo.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);

    const freshResult = makeResult({
      diff: TWO_FILE_DIFF_V2, // foo.ts unchanged vs priorResult
      sha: "6666666666667777",
      branch: "feature-x",
    });
    const freshId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null, // fresh load: request names no parent
      result: freshResult,
    });

    expect(getProgress("u1", freshId).readLines).toEqual([
      { path: "foo.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);
  });

  it("does not copy when no carry source can be resolved (no parent, no matching fallback)", () => {
    const otherWorkdirResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "7777777777778888",
      branch: "feature-x",
    });
    const otherId = persistIngestedChangeset({
      worktreePath: "/tmp/other-wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: otherWorkdirResult,
    });
    replaceReadLines("u1", otherId, [
      { path: "foo.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);

    const freshResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "8888888888889999",
      branch: "feature-x",
    });
    const freshId = persistIngestedChangeset({
      worktreePath: "/tmp/wt", // different workdir than otherId
      requestOpts: undefined,
      parentChangesetId: null,
      result: freshResult,
    });

    expect(getProgress("u1", freshId)).toEqual({
      readLines: [],
      fileSignOffs: [],
      reviewedTokens: [],
      quizResponses: [],
    });
  });

  it("copies nothing on re-ingest of an existing id, even if the source gained new copyable progress since (first write wins)", () => {
    const parentResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "9999999999990000",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });
    setFileSignOff("u1", parentId, "foo.ts", true, "2026-01-01T00:00:00.000Z");

    const childResult = makeResult({
      diff: TWO_FILE_DIFF_V1, // identical to parent: both files unchanged
      sha: "aaaa000000001111",
      branch: "feature-x",
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });
    expect(getProgress("u1", childId).fileSignOffs).toEqual(["foo.ts"]);

    // New copyable progress lands on the parent after the child already
    // carried forward once.
    setFileSignOff("u1", parentId, "bar.ts", true, "2026-01-02T00:00:00.000Z");

    const second = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    expect(second).toBe(childId);
    expect(getProgress("u1", childId).fileSignOffs).toEqual(["foo.ts"]);
  });

  it("a pure position shift (rebase) carries read lines remapped to the new coordinates and keeps the file sign-off", () => {
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: makeResult({
        diff: SHIFTED_DIFF_PARENT,
        sha: "ee00000000008888",
        branch: "feature-x",
      }),
    });
    // ctx1 (new 2) and the added line (new 3) read; baz.ts signed off.
    replaceReadLines("u1", parentId, [
      { path: "baz.ts", newRanges: [[2, 3]], oldRanges: [] },
    ]);
    setFileSignOff("u1", parentId, "baz.ts", true, "2026-01-01T00:00:00.000Z");

    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: makeResult({
        diff: SHIFTED_DIFF_CHILD, // identical content, ten lines lower
        sha: "ff00000000009999",
        branch: "feature-x",
      }),
    });

    const progress = getProgress("u1", childId);
    expect(progress.readLines).toEqual([
      { path: "baz.ts", newRanges: [[12, 13]], oldRanges: [] },
    ]);
    expect(progress.fileSignOffs).toEqual(["baz.ts"]);
  });

  it("an edit touching one hunk carries the other hunk's read lines remapped, and drops the file sign-off", () => {
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: makeResult({
        diff: TWO_HUNK_DIFF,
        sha: "aa0000000000cccc",
        branch: "feature-x",
      }),
    });
    // Both hunks fully read (hunk 1: new 2–5, hunk 2: new 21–24); signed off.
    replaceReadLines("u1", parentId, [
      { path: "qux.ts", newRanges: [[2, 5], [21, 24]], oldRanges: [] },
    ]);
    setFileSignOff("u1", parentId, "qux.ts", true, "2026-01-01T00:00:00.000Z");

    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: makeResult({
        diff: TWO_HUNK_DIFF_EDITED, // hunk 1 shifted to new 7–10; hunk 2 edited
        sha: "bb0000000000dddd",
        branch: "feature-x",
      }),
    });

    const progress = getProgress("u1", childId);
    expect(progress.readLines).toEqual([
      { path: "qux.ts", newRanges: [[7, 10]], oldRanges: [] },
    ]);
    expect(progress.fileSignOffs).toEqual([]);
  });

  it("re-ingest of an existing id refreshes its stored diff_files, so a later child carries against what the reviewer last saw", () => {
    // First load of the branch view stores bar.ts at v1. Branch-view ids
    // only churn when HEAD moves, so mid-review edits re-ingest the SAME id.
    const firstResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "ab00000000006666",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: firstResult,
    });

    // Live reload after an edit: same id, bar.ts now at v2. Without the
    // refresh the stored snapshot stays frozen at v1 and the commit below
    // compares the child against a diff the reviewer never signed off on.
    persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: makeResult({
        diff: TWO_FILE_DIFF_V2,
        sha: "ab00000000006666",
        branch: "feature-x",
      }),
    });

    // The reviewer reads bar.ts as it now is (v2); the client flushes.
    replaceReadLines("u1", parentId, [
      { path: "bar.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);

    // Commit → HEAD moves → new id; bar.ts content is still v2.
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: makeResult({
        diff: TWO_FILE_DIFF_V2,
        sha: "cd00000000007777",
        branch: "feature-x",
      }),
    });

    // bar.ts is byte-identical to what the reviewer last saw — it carries.
    expect(getProgress("u1", childId).readLines).toEqual([
      { path: "bar.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);
  });

  it("falls through to the fallback source when the branch-switch guard drops the parent, if the fallback matches the new branch", () => {
    const parentResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "b000000000001111",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });
    setFileSignOff("u1", parentId, "foo.ts", true, "2026-01-01T00:00:00.000Z");

    // A candidate already ingested on "main" — matches the branch the
    // reviewed checkout has switched to, unlike the parent.
    const mainResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "c000000000002222",
      branch: "main",
    });
    const mainId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: mainResult,
    });
    setFileSignOff("u2", mainId, "foo.ts", true, "2026-01-01T00:00:00.000Z");

    // Reviewed checkout switched from feature-x to main since parentId was
    // ingested — the guard drops parentId as the child's parent link.
    const childResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "d000000000003333",
      branch: "main",
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    expect(getChangeset(childId)?.parentChangesetId).toBeNull();
    // Carried from mainId (the fallback), not from parentId.
    expect(getProgress("u2", childId).fileSignOffs).toEqual(["foo.ts"]);
    expect(getProgress("u1", childId).fileSignOffs).toEqual([]);
  });

  it("does not copy when the guard drops the parent and no fallback matches the new branch", () => {
    const parentResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "e000000000004444",
      branch: "feature-x",
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });
    setFileSignOff("u1", parentId, "foo.ts", true, "2026-01-01T00:00:00.000Z");

    // Reviewed checkout switched to "main"; no prior changeset exists on
    // "main" for this workdir, so there is no fallback candidate either.
    const childResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "f000000000005555",
      branch: "main",
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    expect(getChangeset(childId)?.parentChangesetId).toBeNull();
    expect(getProgress("u1", childId).fileSignOffs).toEqual([]);
  });

  // Locks the behavior, not the guard: two mechanisms independently prevent
  // this carry — `changeset-ingest.ts`'s `result.branch ?` check and SQLite's
  // `json_extract(...) = NULL` never matching. Verified by mutation: deleting
  // the guard leaves this green. Don't read a pass here as cover for removing it.
  it("does not fall back on a detached HEAD — two null branches are not the same branch", () => {
    const priorResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "1111aaaa22223333",
      branch: null,
    });
    const priorId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: priorResult,
    });
    setFileSignOff("u1", priorId, "foo.ts", true, "2026-01-01T00:00:00.000Z");

    // Same workdir, still detached, foo.ts unchanged — but the reviewer could
    // be on an unrelated commit, so the workdir+branch fallback must not fire.
    const freshResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "2222bbbb33334444",
      branch: null,
    });
    const freshId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: freshResult,
    });

    expect(getProgress("u1", freshId)).toEqual({
      readLines: [],
      fileSignOffs: [],
      reviewedTokens: [],
      quizResponses: [],
    });
  });

  it("still carries on a detached HEAD when the request names a parent — the null-branch bar is on the fallback, not the link", () => {
    const parentResult = makeResult({
      diff: TWO_FILE_DIFF_V1,
      sha: "3333cccc44445555",
      branch: null,
    });
    const parentId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: null,
      result: parentResult,
    });
    setFileSignOff("u1", parentId, "foo.ts", true, "2026-01-01T00:00:00.000Z");

    const childResult = makeResult({
      diff: TWO_FILE_DIFF_V2, // foo.ts unchanged, bar.ts edited
      sha: "4444dddd55556666",
      branch: null,
    });
    const childId = persistIngestedChangeset({
      worktreePath: "/tmp/wt",
      requestOpts: undefined,
      parentChangesetId: parentId,
      result: childResult,
    });

    expect(getChangeset(childId)?.parentChangesetId).toBe(parentId);
    expect(getProgress("u1", childId).fileSignOffs).toEqual(["foo.ts"]);
  });
});
