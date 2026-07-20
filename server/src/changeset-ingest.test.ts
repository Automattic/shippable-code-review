import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initDb, resetForTests } from "./db/index.ts";
import { getChangeset, listDiffFiles } from "./db/changeset-store.ts";
import {
  deriveChangesetId,
  persistIngestedChangeset,
} from "./changeset-ingest.ts";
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

  it("dirty view: sha carries the dirty: prefix, still wt-<sha12>", () => {
    expect(
      deriveChangesetId({ sha: "dirty:1234567890abcdef" }),
    ).toBe("wt-dirty:123456");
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
