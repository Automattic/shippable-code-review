import { captureAnchorContext } from "./anchor";
import { parseReplyKey } from "./types";
import type { Anchor, BlockOrigin } from "./primitives/anchor";
import type { ChangeSet, DiffLine, Hunk, Interaction, ParsedReplyKey } from "./types";

/** A hunk-index range resolved to file coordinates, and which side they read against. */
interface Span {
  lo: number;
  hi: number;
  side: "base" | "head";
}

/**
 * Resolve an inclusive range of hunk line *indices* to the file line *numbers*
 * they name. Thread keys address lines by position within the hunk; anchors are
 * in file coordinates, and the two only coincide when the hunk starts at line 1.
 *
 * Head wins whenever the range touches a single line that survives into it, so a
 * mixed selection spans its added/context lines and treats the deleted ones as
 * context. Only a deletion-only range reads against the base.
 */
function spanFor(lines: DiffLine[], loIdx: number, hiIdx: number): Span | null {
  const slice = lines.slice(loIdx, hiIdx + 1);
  if (slice.length === 0) return null;

  const head = slice.map((l) => l.newNo).filter((n) => n != null);
  if (head.length > 0) {
    return { lo: head[0]!, hi: head[head.length - 1]!, side: "head" };
  }
  const base = slice.map((l) => l.oldNo).filter((n) => n != null);
  if (base.length > 0) {
    return { lo: base[0]!, hi: base[base.length - 1]!, side: "base" };
  }
  return null;
}

/**
 * Origin for an interaction's anchor. User-authored rows carry their own
 * `originSha`/`originType` from the payload; AI rows are stripped on persist and
 * regenerated from ingest, so they take the changeset's own provenance.
 */
function originFor(
  ix: Interaction,
  cs: ChangeSet,
  side: "base" | "head",
  capture: { hash: string; context: DiffLine[] } | null,
): BlockOrigin {
  const wt = cs.worktreeSource;
  // `commitSha` is the sha of the view that was loaded, which is what an anchor
  // has to record. Not `state.sha` — that's the live-reload probe and always
  // reads HEAD, so it lies whenever you review an older commit or a range.
  //
  // A deleted line exists only in the base, so its number is meaningless
  // against head. Worktree loads before `baseSha` existed fall back to head
  // rather than dropping the anchor.
  // A changeset with no worktree source (a pasted diff) has no shas at all, so
  // `cs.id` stands in. Base-side positions take `<id>^` — git's parent notation
  // — because the side has to stay readable from the origin alone, and without
  // it a deleted line would be indistinguishable from the head line that shares
  // its number.
  const sha =
    ix.originSha ??
    (side === "base"
      ? (wt?.baseSha ?? wt?.commitSha ?? `${cs.id}^`)
      : (wt?.commitSha ?? cs.id));

  // The server stamps `dirty:<hash>` on working-tree views (worktrees.ts:670).
  // It is a sentinel, not a sha, and must never reach a committed origin — the
  // prefix check covers recents persisted before `WorktreeSource.dirty` existed.
  const dirty =
    ix.originType === "dirty" ||
    (!ix.originSha && wt?.dirty) ||
    sha.startsWith("dirty:");
  if (dirty) {
    // A stored capture is the snapshot from when the comment was written —
    // the real one. AI rows are stripped of theirs on persist and regenerated
    // from ingest, so they arrive with nothing and take a fresh capture; an
    // empty snapshot would identify no content at all.
    if (ix.anchorHash !== undefined || ix.anchorContext !== undefined) {
      return {
        type: "dirty",
        hash: ix.anchorHash ?? "",
        context: ix.anchorContext ?? [],
      };
    }
    return { type: "dirty", hash: capture?.hash ?? "", context: capture?.context ?? [] };
  }
  return { type: "committed", sha };
}

function findHunk(cs: ChangeSet, hunkId: string): { path: string; hunk: Hunk } | null {
  for (const f of cs.files) {
    for (const h of f.hunks) {
      if (h.id === hunkId) return { path: f.path, hunk: h };
    }
  }
  return null;
}

/** Inclusive hunk-line index range a key addresses. */
function indicesFor(parsed: ParsedReplyKey, hunk: Hunk): [number, number] {
  switch (parsed.kind) {
    case "block":
      return [parsed.lo, parsed.hi];
    // A summary is about the hunk, so it spans every line of it.
    case "hunkSummary":
      return [0, hunk.lines.length - 1];
    default:
      return [parsed.lineIdx, parsed.lineIdx];
  }
}

/**
 * Derive a primitives `Anchor` from a legacy thread key — the creation shim
 * while keys are still minted. Returns null when the key names a hunk or file
 * this changeset no longer has, so the caller can leave the row un-anchored
 * rather than invent a position. Replies never come here: their anchor is the
 * interaction they answer, set where the reply is created or loaded.
 */
/**
 * The anchor for a span of hunk lines, with no interaction involved. The draft
 * entry points need one before a comment exists to derive it from; this and
 * `anchorFromInteraction` share `spanFor`/`originFor`, so a draft and the
 * comment it becomes land in the same place.
 */
export function blockAnchorForHunkLines(
  cs: ChangeSet,
  hunkId: string,
  loIdx: number,
  hiIdx: number,
): Anchor | null {
  const found = findHunk(cs, hunkId);
  if (!found) return null;
  const span = spanFor(found.hunk.lines, loIdx, hiIdx);
  if (!span) return null;
  return {
    type: "block",
    file: found.path,
    lo: span.lo,
    hi: span.hi,
    origin: originFor(
      { originSha: undefined, originType: undefined } as Interaction,
      cs,
      span.side,
      captureAnchorContext(found.hunk.lines, hiIdx),
    ),
  };
}

/**
 * The anchor for a span of a file's head-side line numbers — the coordinates
 * an agent reading the worktree can name. Inside a hunk it is the same
 * anchor a draft on those lines would get; outside every hunk (unchanged
 * context, or a file this changeset doesn't contain) it keeps the
 * coordinates and reads against head, like the file-anchored comment keys.
 */
export function blockAnchorForFileLines(
  cs: ChangeSet,
  path: string,
  lo: number,
  hi: number,
): Extract<Anchor, { type: "block" }> {
  const file = cs.files.find((f) => f.path === path);
  for (const h of file?.hunks ?? []) {
    const hiIdx = h.lines.findIndex((l) => l.newNo === hi);
    if (hiIdx === -1) continue;
    const loIdx = h.lines.findIndex((l) => l.newNo === lo);
    const inHunk = blockAnchorForHunkLines(cs, h.id, loIdx === -1 ? hiIdx : loIdx, hiIdx);
    if (inHunk?.type === "block") return inHunk;
  }
  return {
    type: "block",
    file: path,
    lo,
    hi,
    origin: originFor(
      { originSha: undefined, originType: undefined } as Interaction,
      cs,
      "head",
      null,
    ),
  };
}

export function anchorFromInteraction(
  ix: Interaction,
  threadKey: string,
  cs: ChangeSet,
): Anchor | null {
  const parsed = parseReplyKey(threadKey);
  if (parsed === null) return null;

  switch (parsed.kind) {
    case "user":
    case "block":
    case "note":
    case "hunkSummary": {
      const found = findHunk(cs, parsed.hunkId);
      if (!found) return null;
      const [loIdx, hiIdx] = indicesFor(parsed, found.hunk);
      const span = spanFor(found.hunk.lines, loIdx, hiIdx);
      if (!span) return null;
      return {
        type: "block",
        file: found.path,
        lo: span.lo,
        hi: span.hi,
        // Captured at the high end — where the thread renders (view.ts:1481).
        origin: originFor(ix, cs, span.side, captureAnchorContext(found.hunk.lines, hiIdx)),
      };
    }
    case "userFile":
    case "blockFile": {
      const file = cs.files.find((f) => f.id === parsed.fileId);
      if (!file) return null;
      // Already file coordinates. These keys only exist for lines outside any
      // hunk, which are unchanged by definition, so they read against head.
      const [lo, hi] =
        parsed.kind === "blockFile" ? [parsed.lo, parsed.hi] : [parsed.newNo, parsed.newNo];
      return {
        type: "block",
        file: file.path,
        lo,
        hi,
        // File-anchored keys name lines outside every hunk, so there is no
        // window to capture.
        origin: originFor(ix, cs, "head", null),
      };
    }
  }
}

/**
 * Inverse of `anchorFromInteraction`: locate the hunk line an anchor names.
 * The render tree is organised by (hunkId, lineIdx) while an anchor is in file
 * coordinates, so every reader that positions a thread needs this translation.
 *
 * Both endpoints come back as hunk indices. Readers that position a thread on
 * a single line use `hiIdx`, matching the existing render rule that a block
 * thread sits on its last line so the projection and the cursor-line render
 * agree (view.ts:1481). Returns null for anchors that name no code — an unresolved
 * reply, a whole file, the changeset — and for a position this diff no longer
 * contains.
 *
 * A changeset with no worktree source carries `<id>^` as the origin of a
 * base-side position, which is what keeps a deleted line distinguishable from
 * the head line that shares its number.
 */
/** True when the anchor's `lo`/`hi` read against the base side of the diff —
 *  i.e. they are `oldNo`s, and the thread sits on a deleted line. Decided the
 *  same way `originFor` decided it: the base sha is the only thing that marks
 *  one. False for every non-block anchor, which has no side. */
export function anchorIsBaseSide(anchor: Anchor, cs: ChangeSet): boolean {
  if (anchor.type !== "block") return false;
  const wt = cs.worktreeSource;
  return (
    anchor.origin.type === "committed" &&
    ((wt?.baseSha !== undefined &&
      anchor.origin.sha === wt.baseSha &&
      wt.baseSha !== wt.commitSha) ||
      anchor.origin.sha === `${cs.id}^`)
  );
}

export function hunkLineForAnchor(
  anchor: Anchor,
  cs: ChangeSet,
): { hunkId: string; loIdx: number; hiIdx: number } | null {
  if (anchor.type !== "block") return null;

  const file = cs.files.find((f) => f.path === anchor.file);
  if (!file) return null;

  const base = anchorIsBaseSide(anchor, cs);

  const noOf = (l: DiffLine) => (base ? l.oldNo : l.newNo);
  for (const h of file.hunks) {
    const hiIdx = h.lines.findIndex((l) => noOf(l) === anchor.hi);
    if (hiIdx === -1) continue;
    // `lo` may name a line this side dropped — a mixed range spans its
    // head-side numbers, so its low end can sit past a deleted line. Collapse
    // to the high end rather than reporting a range the hunk doesn't have.
    const loIdx = h.lines.findIndex((l) => noOf(l) === anchor.lo);
    return { hunkId: h.id, loIdx: loIdx === -1 ? hiIdx : loIdx, hiIdx };
  }
  return null;
}
