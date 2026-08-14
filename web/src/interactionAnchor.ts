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
function originFor(ix: Interaction, cs: ChangeSet, side: "base" | "head"): BlockOrigin {
  const wt = cs.worktreeSource;
  // `commitSha` is the sha of the view that was loaded, which is what an anchor
  // has to record. Not `state.sha` — that's the live-reload probe and always
  // reads HEAD, so it lies whenever you review an older commit or a range.
  //
  // A deleted line exists only in the base, so its number is meaningless
  // against head. Worktree loads before `baseSha` existed fall back to head
  // rather than dropping the anchor.
  const sha =
    ix.originSha ??
    (side === "base" ? (wt?.baseSha ?? wt?.commitSha) : wt?.commitSha) ??
    cs.id;

  // The server stamps `dirty:<hash>` on working-tree views (worktrees.ts:670).
  // It is a sentinel, not a sha, and must never reach a committed origin — the
  // prefix check covers recents persisted before `WorktreeSource.dirty` existed.
  const dirty =
    ix.originType === "dirty" ||
    (!ix.originSha && wt?.dirty) ||
    sha.startsWith("dirty:");
  if (dirty) {
    return {
      type: "dirty",
      hash: ix.anchorHash ?? "",
      context: ix.anchorContext ?? [],
    };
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
    // A summary or verdict is about the hunk, so it spans every line of it.
    case "hunkSummary":
    case "teammate":
      return [0, hunk.lines.length - 1];
    default:
      return [parsed.lineIdx, parsed.lineIdx];
  }
}

/**
 * Derive a primitives `Anchor` from an interaction that still carries a
 * `threadKey`. Returns null when the key names a hunk or file this changeset no
 * longer has, so the caller can leave the row un-anchored rather than invent a
 * position.
 */
export function anchorFromInteraction(ix: Interaction, cs: ChangeSet): Anchor | null {
  // A reply is positioned by what it answers, not by the code — the thread head
  // owns the code anchor and `resolveRootAnchor` walks up to it.
  if (ix.parentId) return { type: "interaction", interactionId: ix.parentId };

  const parsed = parseReplyKey(ix.threadKey);
  if (parsed === null) return null;

  switch (parsed.kind) {
    case "user":
    case "block":
    case "note":
    case "hunkSummary":
    case "teammate": {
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
        origin: originFor(ix, cs, span.side),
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
        origin: originFor(ix, cs, "head"),
      };
    }
  }
}
