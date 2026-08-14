import { describe, expect, it } from "vitest";

import {
  anchorFromInteraction,
  blockAnchorForHunkLines,
  hunkLineForAnchor,
} from "./interactionAnchor";
import { captureAnchorContext } from "./anchor";
import { resolveRootAnchor } from "./primitives/anchor";
import type { Anchor } from "./primitives/anchor";
import {
  blockCommentKey,
  blockFileCommentKey,
  hunkSummaryReplyKey,
  lineNoteReplyKey,
  teammateReplyKey,
  userCommentKey,
  userFileCommentKey,
} from "./types";
import type { ChangeSet, DiffLine, Interaction } from "./types";

// Step 5 expand phase: derive a primitives Anchor from an interaction that
// still carries a threadKey. Nothing reads the result yet — the dual-write
// lands beside threadKey so the migrate phase has something to switch to.

// Index-sensitive: thread keys address hunk lines by position, so the two
// `user:` tests below name idx 1 and 2. Append, don't insert.
function lines(): DiffLine[] {
  return [
    { kind: "context", text: "ctx", oldNo: 10, newNo: 10 },
    { kind: "add", text: "added", newNo: 11 },
    { kind: "del", text: "removed", oldNo: 11 },
    { kind: "add", text: "added two", newNo: 12 },
    { kind: "context", text: "ctx two", oldNo: 12, newNo: 13 },
    { kind: "del", text: "removed two", oldNo: 13 },
    { kind: "del", text: "removed three", oldNo: 14 },
  ];
}

function changeset(wt: Record<string, unknown> = {}): ChangeSet {
  return {
    id: "cs1",
    title: "t",
    author: "a",
    branch: "head",
    base: "base",
    createdAt: "2026-08-04T00:00:00.000Z",
    description: "",
    files: [
      {
        id: "cs1/foo.ts",
        path: "foo.ts",
        language: "ts",
        status: "modified",
        hunks: [
          {
            id: "cs1/foo.ts#h1",
            header: "@@ -10,5 +10,4 @@",
            oldStart: 10,
            oldCount: 5,
            newStart: 10,
            newCount: 4,
            lines: lines(),
          },
        ],
      },
    ],
    worktreeSource: {
      worktreePath: "/tmp/wt",
      commitSha: "abc1230000000000",
      baseSha: "def4560000000000",
      branch: "head",
      state: { sha: "abc1230000000000", dirty: false, dirtyHash: null },
      ...wt,
    },
  } as unknown as ChangeSet;
}

function interaction(overrides: Partial<Interaction> = {}): Interaction {
  return {
    id: "r-1",
    threadKey: userCommentKey("cs1/foo.ts#h1", 1, "c1"),
    target: "line",
    intent: "comment",
    author: "you",
    authorRole: "user",
    body: "looks off",
    createdAt: "2026-08-04T00:00:00.000Z",
    ...overrides,
  };
}

describe("anchorFromInteraction", () => {
  it("maps a user line comment to a single-line block at the line's new-side number", () => {
    const anchor = anchorFromInteraction(interaction(), changeset());

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 11,
      hi: 11,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("anchors a comment on a deleted line to the base sha, at its old-side number", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: userCommentKey("cs1/foo.ts#h1", 2, "c2") }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 11,
      hi: 11,
      origin: { type: "committed", sha: "def4560000000000" },
    });
  });

  // A block key addresses hunk lines by index; the anchor is in file
  // coordinates. The two spaces only coincide when the hunk starts at line 1.
  it("maps a block range to the file line numbers its hunk indices resolve to", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockCommentKey("cs1/foo.ts#h1", 3, 4, "c3") }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 12,
      hi: 13,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("anchors a deletion-only range to the base sha, spanning its old-side numbers", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockCommentKey("cs1/foo.ts#h1", 5, 6, "c4") }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 13,
      hi: 14,
      origin: { type: "committed", sha: "def4560000000000" },
    });
  });

  // Decided 2026-08-04: a mixed-side selection anchors to head, and the
  // deleted lines inside it are context rather than part of the span.
  it("spans only the head-side numbers when a range mixes added and deleted lines", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockCommentKey("cs1/foo.ts#h1", 1, 4, "c5") }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 11,
      hi: 13,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("skips a leading deleted line when the rest of the range is head-side", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockCommentKey("cs1/foo.ts#h1", 2, 3, "c6") }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 12,
      hi: 12,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  // File-anchored keys carry line numbers, not hunk indices, so they pass
  // through untranslated. They exist only for lines outside any hunk, which are
  // unchanged by definition — always head-side.
  it("passes a file comment's line number through as a single-line block", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: userFileCommentKey("cs1/foo.ts", 400) }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 400,
      hi: 400,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("passes a file block's range through untranslated", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockFileCommentKey("cs1/foo.ts", 400, 412) }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 400,
      hi: 412,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("returns null when the key names a file this changeset no longer has", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: userFileCommentKey("cs1/gone.ts", 3) }),
      changeset(),
    );

    expect(anchor).toBeNull();
  });

  // `state.sha` is a live-reload probe — always the worktree's HEAD
  // (`worktrees.ts:301`) — while `commitSha` is the sha of the view actually
  // loaded. Reviewing an old commit or a range makes them differ, and the
  // anchor has to record what was reviewed.
  it("anchors to the loaded commit, not the worktree's current HEAD", () => {
    const anchor = anchorFromInteraction(
      interaction(),
      changeset({
        commitSha: "0ldc0mm1t0000000",
        state: { sha: "headf00d00000000", dirty: false, dirtyHash: null },
      }),
    );

    expect(anchor?.type).toBe("block");
    expect(anchor && "origin" in anchor && anchor.origin).toEqual({
      type: "committed",
      sha: "0ldc0mm1t0000000",
    });
  });

  // The server stamps `dirty:<hash>` on a working-tree view (`worktrees.ts:670`).
  // It is a sentinel, not a sha. Recents persisted before `WorktreeSource.dirty`
  // existed carry it with no flag alongside — it still must not read as committed.
  it("never records the dirty sentinel as a committed sha", () => {
    const anchor = anchorFromInteraction(
      interaction(),
      changeset({ commitSha: "dirty:deadbeefdead" }),
    );

    expect(anchor && "origin" in anchor && anchor.origin).toEqual({
      type: "dirty",
      ...captureAnchorContext(lines(), 1),
    });
  });

  // AI rows are stripped on persist and regenerated from ingest, so they carry
  // no payload origin and take the changeset's own.
  it("maps an AI line note to a single-line block at the annotated line", () => {
    const anchor = anchorFromInteraction(
      interaction({
        threadKey: lineNoteReplyKey("cs1/foo.ts#h1", 0),
        authorRole: "ai",
      }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 10,
      hi: 10,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("anchors an AI note on a deleted line to the base sha", () => {
    const anchor = anchorFromInteraction(
      interaction({
        threadKey: lineNoteReplyKey("cs1/foo.ts#h1", 2),
        authorRole: "ai",
      }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 11,
      hi: 11,
      origin: { type: "committed", sha: "def4560000000000" },
    });
  });

  it("spans the whole hunk for a hunk summary", () => {
    const anchor = anchorFromInteraction(
      interaction({
        threadKey: hunkSummaryReplyKey("cs1/foo.ts#h1"),
        authorRole: "ai",
      }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 10,
      hi: 13,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("spans the whole hunk for a teammate verdict", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: teammateReplyKey("cs1/foo.ts#h1") }),
      changeset(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 10,
      hi: 13,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("returns null when the key names a hunk this changeset no longer has", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: hunkSummaryReplyKey("cs1/foo.ts#gone") }),
      changeset(),
    );

    expect(anchor).toBeNull();
  });

  it("anchors a reply to the interaction it answers, not to the code", () => {
    const anchor = anchorFromInteraction(
      interaction({ id: "r-2", parentId: "r-1" }),
      changeset(),
    );

    expect(anchor).toEqual({ type: "interaction", interactionId: "r-1" });
  });

  // The reply carries the thread head's key today. Anchoring it to the code
  // would duplicate the head's position and let the two drift apart.
  it("prefers the parent link over the thread key a reply inherited", () => {
    const anchor = anchorFromInteraction(
      interaction({
        id: "r-2",
        parentId: "r-1",
        threadKey: userCommentKey("cs1/foo.ts#h1", 1, "c1"),
      }),
      changeset(),
    );

    expect(anchor).toEqual({ type: "interaction", interactionId: "r-1" });
  });

  it("resolves a reply chain back to the block its thread head sits on", () => {
    const cs = changeset();
    const head = interaction({ id: "r-1" });
    const reply = interaction({ id: "r-2", parentId: "r-1" });
    const nested = interaction({ id: "r-3", parentId: "r-2" });

    const anchors = new Map<string, Anchor>(
      [head, reply, nested].map((ix) => [ix.id, anchorFromInteraction(ix, cs)!]),
    );

    // Assert the chain is links, not copies of the head's position — otherwise
    // resolution would "succeed" without walking anything.
    expect(anchors.get("r-3")).toEqual({ type: "interaction", interactionId: "r-2" });
    expect(anchors.get("r-2")).toEqual({ type: "interaction", interactionId: "r-1" });

    const root = resolveRootAnchor(anchors.get("r-3")!, (id) => anchors.get(id));

    expect(root).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 11,
      hi: 11,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });
});

// The render tree is organised by (hunkId, lineIdx); anchors are file
// coordinates. Switching readers onto anchors needs the inverse mapping.
describe("hunkLineForAnchor", () => {
  it("resolves a head-side line number back to its hunk index", () => {
    const anchor = anchorFromInteraction(interaction(), changeset())!;

    expect(hunkLineForAnchor(anchor, changeset())).toEqual({
      hunkId: "cs1/foo.ts#h1",
      loIdx: 1,
      hiIdx: 1,
    });
  });

  it("resolves a base-side line number against the old side", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: userCommentKey("cs1/foo.ts#h1", 2, "c2") }),
      changeset(),
    )!;

    expect(hunkLineForAnchor(anchor, changeset())).toEqual({
      hunkId: "cs1/foo.ts#h1",
      loIdx: 2,
      hiIdx: 2,
    });
  });

  // Existing render code anchors a block thread to its last line so the
  // projection and the cursor-line render agree (view.ts:1481).
  it("resolves a range back to both of its hunk indices", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockCommentKey("cs1/foo.ts#h1", 3, 4, "c3") }),
      changeset(),
    )!;

    expect(hunkLineForAnchor(anchor, changeset())).toEqual({
      hunkId: "cs1/foo.ts#h1",
      loIdx: 3,
      hiIdx: 4,
    });
  });

  // A mixed range spans its head-side numbers, so `lo` can name a line the
  // base side dropped. Collapsing to the high end beats reporting a range the
  // hunk does not have.
  it("collapses to the high end when lo names no line on this side", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockCommentKey("cs1/foo.ts#h1", 5, 6, "c4") }),
      changeset(),
    )!;

    expect(hunkLineForAnchor(anchor, changeset())).toEqual({
      hunkId: "cs1/foo.ts#h1",
      loIdx: 5,
      hiIdx: 6,
    });
  });

  it("returns null for a file this changeset no longer has", () => {
    const anchor = {
      type: "block" as const,
      file: "gone.ts",
      lo: 11,
      hi: 11,
      origin: { type: "committed" as const, sha: "abc1230000000000" },
    };

    expect(hunkLineForAnchor(anchor, changeset())).toBeNull();
  });

  it("returns null for a line number no hunk covers", () => {
    const anchor = {
      type: "block" as const,
      file: "foo.ts",
      lo: 900,
      hi: 900,
      origin: { type: "committed" as const, sha: "abc1230000000000" },
    };

    expect(hunkLineForAnchor(anchor, changeset())).toBeNull();
  });

  it("returns null for an anchor that names no code", () => {
    expect(
      hunkLineForAnchor({ type: "interaction", interactionId: "r-1" }, changeset()),
    ).toBeNull();
    expect(hunkLineForAnchor({ type: "changeset" }, changeset())).toBeNull();
    expect(hunkLineForAnchor({ type: "file", file: "foo.ts" }, changeset())).toBeNull();
  });

  // The pair has to compose: whatever position a key maps to must map back to
  // the line the key named. Anything else silently relocates a comment.
  it.each([
    ["a head-side line", userCommentKey("cs1/foo.ts#h1", 1, "c1"), 1],
    ["a deleted line", userCommentKey("cs1/foo.ts#h1", 2, "c2"), 2],
    ["a context line", userCommentKey("cs1/foo.ts#h1", 0, "c3"), 0],
    ["a later added line", userCommentKey("cs1/foo.ts#h1", 3, "c4"), 3],
    ["a deletion-only range", blockCommentKey("cs1/foo.ts#h1", 5, 6, "c5"), 6],
    ["a head-side range", blockCommentKey("cs1/foo.ts#h1", 3, 4, "c6"), 4],
  ])("round-trips %s", (_label, threadKey, expectedIdx) => {
    const cs = changeset();
    const anchor = anchorFromInteraction(interaction({ threadKey }), cs)!;

    expect(hunkLineForAnchor(anchor, cs)?.hiIdx).toBe(expectedIdx);
  });
});

// A pasted diff has no worktreeSource, so a deleted line's anchor falls back
// to the changeset id as its origin — there is no base sha to mark the side.
// The flat lo/hi shape then can't say which side `hi` reads against, so the
// inverse has to try both.
describe("hunkLineForAnchor without a worktree source", () => {
  function pasted(): ChangeSet {
    const cs = changeset();
    return { ...cs, worktreeSource: undefined } as unknown as ChangeSet;
  }

  // idx 2 is the deleted line; newNo 11 is idx 1. Without a marked base the
  // two are indistinguishable and the comment would land on the wrong line.
  it("round-trips a comment on a deleted line", () => {
    const cs = pasted();
    const anchor = anchorFromInteraction(
      interaction({ threadKey: userCommentKey("cs1/foo.ts#h1", 2, "c2") }),
      cs,
    )!;

    expect(anchor).toMatchObject({ origin: { type: "committed", sha: "cs1^" } });
    expect(hunkLineForAnchor(anchor, cs)).toEqual({
      hunkId: "cs1/foo.ts#h1",
      loIdx: 2,
      hiIdx: 2,
    });
  });

  it("resolves a head-side line normally", () => {
    const cs = pasted();
    // newNo 11 is idx 1; oldNo 11 is idx 2. Head wins.
    const anchor = anchorFromInteraction(interaction(), cs)!;

    expect(hunkLineForAnchor(anchor, cs)).toEqual({
      hunkId: "cs1/foo.ts#h1",
      loIdx: 1,
      hiIdx: 1,
    });
  });
});

// AI rows are stripped of anchorPath/anchorHash/anchorContext on persist and
// regenerated from ingest, so on a dirty view they reach originFor with
// nothing to weld. The dirty variant is a content snapshot; an empty one
// identifies nothing.
describe("dirty origin for rows with no stored context", () => {
  function dirtyCs() {
    return changeset({ dirty: true });
  }

  it("captures the context window at derive time for an AI note", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: lineNoteReplyKey("cs1/foo.ts#h1", 1), authorRole: "ai" }),
      dirtyCs(),
    );

    expect(anchor).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 11,
      hi: 11,
      origin: { type: "dirty", ...captureAnchorContext(lines(), 1) },
    });
  });

  it("captures at the high end of a range, where the thread renders", () => {
    const anchor = anchorFromInteraction(
      interaction({ threadKey: blockCommentKey("cs1/foo.ts#h1", 3, 4, "c1"), authorRole: "ai" }),
      dirtyCs(),
    );

    expect(anchor && "origin" in anchor && anchor.origin).toEqual({
      type: "dirty",
      ...captureAnchorContext(lines(), 4),
    });
  });

  // A user row carries its own capture from when the comment was written.
  // That is the real snapshot; re-capturing now would describe today's file.
  it("prefers a stored capture over a fresh one", () => {
    const anchor = anchorFromInteraction(
      interaction({
        threadKey: lineNoteReplyKey("cs1/foo.ts#h1", 1),
        originType: "dirty",
        anchorHash: "storedhash",
        anchorContext: [{ kind: "context", text: "as it was", oldNo: 1, newNo: 1 }],
      }),
      dirtyCs(),
    );

    expect(anchor && "origin" in anchor && anchor.origin).toEqual({
      type: "dirty",
      hash: "storedhash",
      context: [{ kind: "context", text: "as it was", oldNo: 1, newNo: 1 }],
    });
  });
});

describe("blockAnchorForHunkLines", () => {
  it("anchors a single added line to the head side", () => {
    const a = blockAnchorForHunkLines(changeset(), "cs1/foo.ts#h1", 1, 1);
    expect(a).toEqual({
      type: "block",
      file: "foo.ts",
      lo: 11,
      hi: 11,
      origin: { type: "committed", sha: "abc1230000000000" },
    });
  });

  it("anchors a range across its head-side endpoints", () => {
    const a = blockAnchorForHunkLines(changeset(), "cs1/foo.ts#h1", 0, 3);
    expect(a).toMatchObject({ type: "block", lo: 10, hi: 12 });
  });

  // A deletion-only span has no head-side numbers, so it reads against base —
  // and the base sha is what marks it as such.
  it("anchors a deleted line to the base side", () => {
    const a = blockAnchorForHunkLines(changeset(), "cs1/foo.ts#h1", 2, 2);
    expect(a).toMatchObject({ type: "block", lo: 11, hi: 11 });
    expect((a as { origin: { sha: string } }).origin.sha).toBe("def4560000000000");
  });

  // A pasted diff has no shas at all; a base-side span falls back to git
  // parent notation so it can't collide with the head line of the same number.
  it("anchors a deleted line to <id>^ on a shaless changeset", () => {
    const cs = { ...changeset(), worktreeSource: undefined };
    const a = blockAnchorForHunkLines(cs, "cs1/foo.ts#h1", 2, 2);
    expect((a as { origin: { sha: string } }).origin.sha).toBe("cs1^");
  });

  it("returns null for a hunk this changeset does not have", () => {
    expect(blockAnchorForHunkLines(changeset(), "cs1/foo.ts#gone", 0, 0)).toBeNull();
  });

  it("returns null for an out-of-range span", () => {
    expect(blockAnchorForHunkLines(changeset(), "cs1/foo.ts#h1", 99, 99)).toBeNull();
  });

  // The draft entry points build an anchor this way and the persist boundary
  // builds one from the key; a comment must not move between the two.
  it("agrees with the anchor derived from the equivalent thread key", () => {
    const cs = changeset();
    const viaKey = anchorFromInteraction(
      interaction({ threadKey: userCommentKey("cs1/foo.ts#h1", 1, "c1") }),
      cs,
    );
    const viaLines = blockAnchorForHunkLines(cs, "cs1/foo.ts#h1", 1, 1);
    expect(viaLines).toEqual(viaKey);
  });
});
