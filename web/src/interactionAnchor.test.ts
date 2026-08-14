import { describe, expect, it } from "vitest";

import { anchorFromInteraction } from "./interactionAnchor";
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
      hash: "",
      context: [],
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
