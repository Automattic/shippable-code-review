// Pure projection between client read-line state and per-file server ranges.
// No React, no I/O — see progressClient.ts for the wire call and
// useProgressSync.ts for the debounced flush that uses this.
//
// Client state: `readLines: Record<hunkId, Set<lineIdx>>`, where `lineIdx`
// indexes a hunk's `lines` array. The server only understands file-coordinate
// line numbers, dual-sided (a "read" mark on a `del` line is meaningless in
// the new-file coordinate space, and vice versa for `add`/`context`), so
// projecting to/from it needs the diff structure, not just the numbers.

import type { ChangeSet, DiffLine } from "./types";

export type Range = [number, number];

export interface FileRanges {
  newRanges: Range[];
  oldRanges: Range[];
}

/** Sort + merge adjacent/overlapping line numbers into ascending [lo,hi] pairs. */
function mergeRanges(nums: number[]): Range[] {
  if (nums.length === 0) return [];
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const ranges: Range[] = [];
  let lo = sorted[0];
  let hi = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const n = sorted[i];
    if (n <= hi + 1) {
      hi = n;
    } else {
      ranges.push([lo, hi]);
      lo = n;
      hi = n;
    }
  }
  ranges.push([lo, hi]);
  return ranges;
}

/** The file-coordinate number a read `line` contributes, and which side it
 *  belongs on. `del` lines only exist pre-change (`oldNo`); `add`/`context`
 *  lines are keyed on `newNo` — context lines use newNo as their canonical
 *  side, so they never also add their oldNo. */
function sideFor(line: DiffLine): { side: "old" | "new"; no: number } | null {
  if (line.kind === "del") {
    return line.oldNo != null ? { side: "old", no: line.oldNo } : null;
  }
  return line.newNo != null ? { side: "new", no: line.newNo } : null;
}

/**
 * Project this changeset's slice of `readLines` into per-file server ranges.
 * Only files with at least one read line are present in the result — an
 * absent path means "nothing read," not "explicitly empty" (callers that
 * need the delete sentinel send `{newRanges: [], oldRanges: []}` themselves;
 * see useProgressSync's dirty diff).
 */
export function toFileRanges(
  readLines: Record<string, Set<number>>,
  changeset: ChangeSet,
): Record<string, FileRanges> {
  const result: Record<string, FileRanges> = {};
  for (const file of changeset.files) {
    const newNos: number[] = [];
    const oldNos: number[] = [];
    for (const hunk of file.hunks) {
      const read = readLines[hunk.id];
      if (!read || read.size === 0) continue;
      hunk.lines.forEach((line, lineIdx) => {
        if (!read.has(lineIdx)) return;
        const projected = sideFor(line);
        if (!projected) return;
        (projected.side === "old" ? oldNos : newNos).push(projected.no);
      });
    }
    if (newNos.length === 0 && oldNos.length === 0) continue;
    result[file.path] = { newRanges: mergeRanges(newNos), oldRanges: mergeRanges(oldNos) };
  }
  return result;
}

/**
 * Remap `ranges` (in a parent file's coordinates) onto a child file whose
 * hunks match the parent's 1:1 by index with identical line content — the
 * caller establishes that (see the server's carry-forward). Marks live on
 * (hunkIdx, lineIdx) pairs, which content equality preserves; only the
 * absolute line numbers move (e.g. a rebase shifting hunks down).
 */
export function remapFileRanges(
  parentHunks: Array<{ lines: DiffLine[] }>,
  childHunks: Array<{ lines: DiffLine[] }>,
  ranges: FileRanges,
): FileRanges {
  const newSet = rangesToSet(ranges.newRanges);
  const oldSet = rangesToSet(ranges.oldRanges);
  const newNos: number[] = [];
  const oldNos: number[] = [];
  parentHunks.forEach((hunk, hunkIdx) => {
    const childLines = childHunks[hunkIdx]?.lines;
    if (!childLines) return;
    hunk.lines.forEach((line, lineIdx) => {
      const parentSide = sideFor(line);
      if (!parentSide) return;
      const marked =
        parentSide.side === "old" ? oldSet.has(parentSide.no) : newSet.has(parentSide.no);
      if (!marked) return;
      const childLine = childLines[lineIdx];
      if (!childLine) return;
      const childSide = sideFor(childLine);
      if (!childSide) return;
      (childSide.side === "old" ? oldNos : newNos).push(childSide.no);
    });
  });
  return { newRanges: mergeRanges(newNos), oldRanges: mergeRanges(oldNos) };
}

function rangesToSet(ranges: Range[]): Set<number> {
  const set = new Set<number>();
  for (const [lo, hi] of ranges) {
    for (let n = lo; n <= hi; n++) set.add(n);
  }
  return set;
}

/**
 * Reverse of `toFileRanges`: reconstruct `readLines` (scoped to this
 * changeset) from per-file server ranges. A line is read iff its projected
 * (side, no) — same rule as `sideFor` — falls in the matching range set.
 */
export function fromFileRanges(
  fileRanges: Record<string, FileRanges>,
  changeset: ChangeSet,
): Record<string, Set<number>> {
  const result: Record<string, Set<number>> = {};
  for (const file of changeset.files) {
    const fr = fileRanges[file.path];
    if (!fr) continue;
    const newSet = rangesToSet(fr.newRanges);
    const oldSet = rangesToSet(fr.oldRanges);
    for (const hunk of file.hunks) {
      let lineIdxs: Set<number> | null = null;
      hunk.lines.forEach((line, lineIdx) => {
        const projected = sideFor(line);
        if (!projected) return;
        const isRead = projected.side === "old" ? oldSet.has(projected.no) : newSet.has(projected.no);
        if (!isRead) return;
        if (!lineIdxs) lineIdxs = new Set();
        lineIdxs.add(lineIdx);
      });
      if (lineIdxs) result[hunk.id] = lineIdxs;
    }
  }
  return result;
}
