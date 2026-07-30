import { describe, expect, it } from "vitest";
import { toFileRanges, fromFileRanges, remapFileRanges } from "./readLineRanges";
import type { ChangeSet, DiffLine } from "./types";

// Fixture changeset: two files, three hunks total, mixing context/add/del
// lines (including a run of consecutive dels to exercise merging) and a
// second hunk on the same file (to exercise cross-hunk aggregation).
const CS_ID = "cs-1";

// Fresh arrays every call — tests mutate their own changeset's lines
// in place (e.g. the "defensive" case below), and must not leak that
// mutation into every other test via a shared array reference.
function fileALines1(): DiffLine[] {
  return [
    { kind: "context", text: "one", oldNo: 1, newNo: 1 },
    { kind: "del", text: "old two", oldNo: 2 },
    { kind: "add", text: "new two", newNo: 2 },
    { kind: "context", text: "three", oldNo: 3, newNo: 3 },
  ];
}
function fileALines2(): DiffLine[] {
  return [
    { kind: "add", text: "ten", newNo: 10 },
    { kind: "context", text: "eleven", oldNo: 8, newNo: 11 },
  ];
}
function fileBLines(): DiffLine[] {
  return [
    { kind: "del", text: "five", oldNo: 5 },
    { kind: "del", text: "six", oldNo: 6 },
    { kind: "context", text: "seven", oldNo: 7, newNo: 5 },
  ];
}

function makeChangeset(): ChangeSet {
  return {
    id: CS_ID,
    title: "t",
    author: "a",
    branch: "b",
    base: "base",
    createdAt: "now",
    description: "",
    files: [
      {
        id: `${CS_ID}/a.ts`,
        path: "a.ts",
        language: "ts",
        status: "modified",
        hunks: [
          { id: `${CS_ID}/a.ts#h1`, header: "@@", oldStart: 1, oldCount: 3, newStart: 1, newCount: 3, lines: fileALines1() },
          { id: `${CS_ID}/a.ts#h2`, header: "@@", oldStart: 8, oldCount: 1, newStart: 10, newCount: 2, lines: fileALines2() },
        ],
      },
      {
        id: `${CS_ID}/b.ts`,
        path: "b.ts",
        language: "ts",
        status: "modified",
        hunks: [
          { id: `${CS_ID}/b.ts#h1`, header: "@@", oldStart: 5, oldCount: 3, newStart: 5, newCount: 1, lines: fileBLines() },
        ],
      },
    ],
  };
}

describe("toFileRanges", () => {
  it("projects add/context lines to newRanges and del lines to oldRanges", () => {
    const cs = makeChangeset();
    const readLines = { [`${CS_ID}/a.ts#h1`]: new Set([0, 1, 2, 3]) }; // all 4 lines of hunk 1
    const result = toFileRanges(readLines, cs);
    expect(result["a.ts"]).toEqual({
      newRanges: [[1, 3]], // context(1), add(2), context(3) → merged
      oldRanges: [[2, 2]], // only the del line
    });
  });

  it("merges adjacent and overlapping numbers, sorted ascending", () => {
    const cs = makeChangeset();
    // Both dels in b.ts are adjacent (5,6) — must collapse to one range.
    const readLines = { [`${CS_ID}/b.ts#h1`]: new Set([0, 1]) };
    const result = toFileRanges(readLines, cs);
    expect(result["b.ts"]).toEqual({ newRanges: [], oldRanges: [[5, 6]] });
  });

  it("context lines use newNo as the canonical side — do not also add oldNo", () => {
    const cs = makeChangeset();
    // lineIdx 0 of a.ts#h1 is a context line: oldNo=1, newNo=1.
    const readLines = { [`${CS_ID}/a.ts#h1`]: new Set([0]) };
    const result = toFileRanges(readLines, cs);
    expect(result["a.ts"]).toEqual({ newRanges: [[1, 1]], oldRanges: [] });
  });

  it("aggregates across multiple hunks of the same file", () => {
    const cs = makeChangeset();
    const readLines = {
      [`${CS_ID}/a.ts#h1`]: new Set([0]), // newNo 1
      [`${CS_ID}/a.ts#h2`]: new Set([0]), // newNo 10
    };
    const result = toFileRanges(readLines, cs);
    expect(result["a.ts"]).toEqual({ newRanges: [[1, 1], [10, 10]], oldRanges: [] });
  });

  it("omits files and hunks with no read lines", () => {
    const cs = makeChangeset();
    const result = toFileRanges({}, cs);
    expect(result).toEqual({});
  });

  it("skips lines whose relevant number is null/undefined (defensive)", () => {
    const cs = makeChangeset();
    // Corrupt lineIdx 1 (a del) to have no oldNo — shouldn't happen per
    // parseDiff's guarantees, but the boundary must not throw.
    cs.files[0].hunks[0].lines[1] = { kind: "del", text: "old two" };
    const readLines = { [`${CS_ID}/a.ts#h1`]: new Set([1]) };
    expect(() => toFileRanges(readLines, cs)).not.toThrow();
    expect(toFileRanges(readLines, cs)).toEqual({});
  });
});

describe("fromFileRanges", () => {
  it("reconstructs exactly the lineIdxs whose projected number is in range", () => {
    const cs = makeChangeset();
    const fileRanges = { "a.ts": { newRanges: [[1, 3]] as [number, number][], oldRanges: [] } };
    const result = fromFileRanges(fileRanges, cs);
    // newNo 1 (context, idx0), newNo 2 (add, idx2), newNo 3 (context, idx3) are in [1,3].
    expect(result[`${CS_ID}/a.ts#h1`]).toEqual(new Set([0, 2, 3]));
    expect(result[`${CS_ID}/a.ts#h2`]).toBeUndefined();
  });

  it("does not mark a del line read via its (absent) newNo side", () => {
    const cs = makeChangeset();
    // del line at idx1 of a.ts#h1 has no newNo; only oldRanges can select it.
    const fileRanges = { "a.ts": { newRanges: [[1, 3]] as [number, number][], oldRanges: [] } };
    const result = fromFileRanges(fileRanges, cs);
    expect(result[`${CS_ID}/a.ts#h1`]?.has(1)).toBe(false);
  });
});

describe("round trip: toFileRanges → fromFileRanges is identity", () => {
  const cs = makeChangeset();
  // Every (hunkId, lineIdx) pair that actually exists in the fixture.
  const allPairs: Array<{ hunkId: string; lineIdx: number }> = [];
  for (const file of cs.files) {
    for (const hunk of file.hunks) {
      hunk.lines.forEach((_line, lineIdx) => allPairs.push({ hunkId: hunk.id, lineIdx }));
    }
  }

  function readLinesFor(subsetMask: number): Record<string, Set<number>> {
    const byHunk: Record<string, Set<number>> = {};
    for (let i = 0; i < allPairs.length; i++) {
      if (!((subsetMask >> i) & 1)) continue;
      const { hunkId, lineIdx } = allPairs[i];
      (byHunk[hunkId] ??= new Set()).add(lineIdx);
    }
    return byHunk;
  }

  function normalize(readLines: Record<string, Set<number>>): Record<string, number[]> {
    const out: Record<string, number[]> = {};
    for (const [hunkId, set] of Object.entries(readLines)) {
      if (set.size === 0) continue;
      out[hunkId] = [...set].sort((a, b) => a - b);
    }
    return out;
  }

  const totalSubsets = 2 ** allPairs.length;

  it(`is identity for every one of the ${totalSubsets} subsets of the fixture's lines`, () => {
    for (let mask = 0; mask < totalSubsets; mask++) {
      const original = readLinesFor(mask);
      const projected = toFileRanges(original, cs);
      const reconstructed = fromFileRanges(projected, cs);
      expect(normalize(reconstructed)).toEqual(normalize(original));
    }
  });
});

describe("remapFileRanges", () => {
  // A rebase shifted the same content down by 10 lines. Content per
  // (hunkIdx, lineIdx) is identical — only absolute numbers moved.
  function parentHunks() {
    return [
      {
        lines: [
          { kind: "context", text: "ctx1", oldNo: 2, newNo: 2 },
          { kind: "add", text: "added", newNo: 3 },
          { kind: "context", text: "ctx2", oldNo: 3, newNo: 4 },
          { kind: "del", text: "gone", oldNo: 5 },
        ] as DiffLine[],
      },
    ];
  }
  function childHunks() {
    return [
      {
        lines: [
          { kind: "context", text: "ctx1", oldNo: 12, newNo: 12 },
          { kind: "add", text: "added", newNo: 13 },
          { kind: "context", text: "ctx2", oldNo: 13, newNo: 14 },
          { kind: "del", text: "gone", oldNo: 15 },
        ] as DiffLine[],
      },
    ];
  }

  it("shifts marks to the child's coordinates on both sides", () => {
    const result = remapFileRanges(parentHunks(), childHunks(), {
      newRanges: [[2, 3]],
      oldRanges: [[5, 5]],
    });
    expect(result).toEqual({ newRanges: [[12, 13]], oldRanges: [[15, 15]] });
  });

  it("carries only the marked lines", () => {
    const result = remapFileRanges(parentHunks(), childHunks(), {
      newRanges: [[4, 4]], // only ctx2
      oldRanges: [],
    });
    expect(result).toEqual({ newRanges: [[14, 14]], oldRanges: [] });
  });

  it("returns empty ranges when nothing marked projects onto the hunks", () => {
    const result = remapFileRanges(parentHunks(), childHunks(), {
      newRanges: [[100, 200]],
      oldRanges: [],
    });
    expect(result).toEqual({ newRanges: [], oldRanges: [] });
  });

  it("maps hunks by index", () => {
    const parent = [
      { lines: [{ kind: "add", text: "a", newNo: 1 }] as DiffLine[] },
      { lines: [{ kind: "add", text: "b", newNo: 9 }] as DiffLine[] },
    ];
    const child = [
      { lines: [{ kind: "add", text: "a", newNo: 5 }] as DiffLine[] },
      { lines: [{ kind: "add", text: "b", newNo: 20 }] as DiffLine[] },
    ];
    const result = remapFileRanges(parent, child, {
      newRanges: [[9, 9]],
      oldRanges: [],
    });
    expect(result).toEqual({ newRanges: [[20, 20]], oldRanges: [] });
  });
});
