import { describe, expect, it } from "vitest";
import {
  buildDiffViewModel,
  buildInspectorViewModel,
  buildLineThreadsProjection,
  buildSidebarViewModel,
  buildStatusBarViewModel,
  filterActiveLineThreads,
} from "./view";
import type { BuildStatusBarViewModelArgs } from "./view";
import { anchorFromInteraction } from "./interactionAnchor";
import type { Anchor } from "./primitives/anchor";
import type {
  ChangeSet,
  Cursor,
  DiffFile,
  DiffLine,
  Hunk,
  Interaction,
  QuizState,
} from "./types";
import {
  blockCommentKey,
  hunkSummaryReplyKey,
  lineNoteReplyKey,
  teammateReplyKey,
  userCommentKey,
  userFileCommentKey,
} from "./types";

function reply(id: string): Interaction {
  return {
    id,
    threadKey: "user:cs1/web/src/state.ts#h1:0:c1",
    target: "reply",
    intent: "comment",
    author: "me",
    authorRole: "user",
    body: "x",
    createdAt: "2026-05-11T00:00:00Z",
  };
}

// Two files: one with a "normal" csId, one with a PR csId that contains
// colons (the regression case — see server/src/github/pr-load.ts:189).
const NORMAL_HUNK = "cs1/web/src/state.ts#h1";
const PR_HUNK = "pr:github.com:owner:repo:123/web/src/view.ts#h1";

const files = [
  {
    id: "f-normal",
    path: "web/src/state.ts",
    status: "modified" as const,
    hunks: [{ id: NORMAL_HUNK, lines: [] }],
  },
  {
    id: "f-pr",
    path: "web/src/view.ts",
    status: "modified" as const,
    hunks: [{ id: PR_HUNK, lines: [] }],
  },
];

const EMPTY_QUIZ: QuizState = {
  questions: {},
  answers: {},
  active: null,
  asked: [],
};

function commentCountByFileId(
  interactions: Record<string, Interaction[]>,
): Map<string, number> {
  const vm = buildSidebarViewModel({
    files,
    currentFileId: "f-normal",
    changesetId: "cs1",
    readLines: {},
    reviewedFiles: new Set(),
    quiz: EMPTY_QUIZ,
    interactions,
  });
  return new Map(vm.files.map((f) => [f.fileId, f.commentCount]));
}

describe("buildSidebarViewModel commentCount", () => {
  it("counts every reply kind against its file", () => {
    const counts = commentCountByFileId({
      [userCommentKey(NORMAL_HUNK, 0, "c1")]: [reply("a")],
      [lineNoteReplyKey(NORMAL_HUNK, 1)]: [reply("b"), reply("c")],
      [blockCommentKey(NORMAL_HUNK, 2, 4, "c1")]: [reply("d")],
      [hunkSummaryReplyKey(NORMAL_HUNK)]: [reply("e")],
      [teammateReplyKey(NORMAL_HUNK)]: [reply("f")],
    });
    expect(counts.get("f-normal")).toBe(6);
    expect(counts.get("f-pr")).toBe(0);
  });

  it("counts replies whose hunkId contains colons (PR csId regression)", () => {
    // Pre-fix this returned 0: the parser split on the first two colons and
    // treated `hunkId` as the literal string `"pr"`, missing every PR file.
    const counts = commentCountByFileId({
      [userCommentKey(PR_HUNK, 0, "c1")]: [reply("a")],
      [lineNoteReplyKey(PR_HUNK, 1)]: [reply("b")],
      [blockCommentKey(PR_HUNK, 2, 3, "c1")]: [reply("c")],
      [hunkSummaryReplyKey(PR_HUNK)]: [reply("d")],
      [teammateReplyKey(PR_HUNK)]: [reply("e")],
    });
    expect(counts.get("f-pr")).toBe(5);
    expect(counts.get("f-normal")).toBe(0);
  });

  it("ignores replies whose hunk no longer exists", () => {
    const counts = commentCountByFileId({
      [userCommentKey("missing-hunk", 0, "c1")]: [reply("a")],
      [hunkSummaryReplyKey("also-missing")]: [reply("b")],
    });
    expect(counts.get("f-normal")).toBe(0);
    expect(counts.get("f-pr")).toBe(0);
  });

  // The head of a verdict thread is the ingest verdict itself, not local
  // activity. Every other fixture here is target: "reply", so this branch had
  // nothing exercising it.
  it("does not count the verdict head of a teammate thread", () => {
    const head: Interaction = { ...reply("v"), target: "block" };
    const counts = commentCountByFileId({
      [teammateReplyKey(NORMAL_HUNK)]: [head, reply("r")],
    });
    expect(counts.get("f-normal")).toBe(1);
  });

  it("counts an agent-authored entry on a verdict thread", () => {
    const head: Interaction = { ...reply("v"), target: "block" };
    const agent: Interaction = { ...reply("a"), target: "block", authorRole: "agent" };
    const counts = commentCountByFileId({
      [teammateReplyKey(NORMAL_HUNK)]: [head, agent],
    });
    expect(counts.get("f-normal")).toBe(1);
  });

  // Routing reads the typed kind; the two only disagree if made to.
  it("excludes the head of a verdict-kinded thread on a non-teammate key", () => {
    const head: Interaction = {
      ...reply("v"), target: "block", kind: "verdict",
    };
    const counts = commentCountByFileId({
      [userCommentKey(NORMAL_HUNK, 0, "c1")]: [head, { ...reply("r"), kind: "verdict" }],
    });
    expect(counts.get("f-normal")).toBe(1);
  });

  it("counts the head of a comment-kinded thread on a teammate key", () => {
    const head: Interaction = {
      ...reply("v"), target: "block", kind: "comment",
    };
    const counts = commentCountByFileId({
      [teammateReplyKey(NORMAL_HUNK)]: [head, { ...reply("r"), kind: "comment" }],
    });
    expect(counts.get("f-normal")).toBe(2);
  });

  // ── anchor-positioned counting ────────────────────────────────────────────
  // The key's hunk id is what routed a thread to a file. An anchor names the
  // file directly, so it needs no hunk to still exist.

  function blockAnchor(file: string, lo = 3, hi = 3): Anchor {
    return { type: "block", file, lo, hi, origin: { type: "committed", sha: "cs1" } };
  }

  it("counts a thread against the file its anchor names", () => {
    const counts = commentCountByFileId({
      [userCommentKey("missing-hunk", 0, "c1")]: [
        { ...reply("a"), anchor: blockAnchor("web/src/state.ts") },
      ],
    });
    expect(counts.get("f-normal")).toBe(1);
  });

  it("prefers the anchor's file over the one the key's hunk implies", () => {
    const counts = commentCountByFileId({
      [userCommentKey(NORMAL_HUNK, 0, "c1")]: [
        { ...reply("a"), anchor: blockAnchor("web/src/view.ts") },
      ],
    });
    expect(counts.get("f-pr")).toBe(1);
    expect(counts.get("f-normal")).toBe(0);
  });

  it("ignores a thread anchored to a file this changeset does not have", () => {
    const counts = commentCountByFileId({
      [userCommentKey(NORMAL_HUNK, 0, "c1")]: [
        { ...reply("a"), anchor: blockAnchor("web/src/gone.ts") },
      ],
    });
    expect(counts.get("f-normal")).toBe(0);
    expect(counts.get("f-pr")).toBe(0);
  });

  it("counts a reply against the file its thread head is anchored to", () => {
    // A reply anchors to the interaction it answers, which names no file. The
    // head's anchor speaks for the thread.
    const counts = commentCountByFileId({
      [userCommentKey("missing-hunk", 0, "c1")]: [
        { ...reply("a"), anchor: blockAnchor("web/src/state.ts") },
        { ...reply("b"), anchor: { type: "interaction", interactionId: "a" } },
      ],
    });
    expect(counts.get("f-normal")).toBe(2);
  });

  it("looks past a leading reply anchor to the head's file", () => {
    const counts = commentCountByFileId({
      [userCommentKey("missing-hunk", 0, "c1")]: [
        { ...reply("b"), anchor: { type: "interaction", interactionId: "a" } },
        { ...reply("a"), anchor: blockAnchor("web/src/state.ts") },
      ],
    });
    expect(counts.get("f-normal")).toBe(2);
  });

  it("falls back to the key when no entry carries a block anchor", () => {
    const counts = commentCountByFileId({
      [userCommentKey(NORMAL_HUNK, 0, "c1")]: [
        { ...reply("b"), anchor: { type: "interaction", interactionId: "a" } },
      ],
    });
    expect(counts.get("f-normal")).toBe(1);
  });

  it("ignores malformed keys", () => {
    const counts = commentCountByFileId({
      "no-colon-anywhere": [reply("a")],
      "user:": [reply("b")],
      "unknown:kind:5": [reply("c")],
    });
    expect(counts.get("f-normal")).toBe(0);
    expect(counts.get("f-pr")).toBe(0);
  });
});

describe("buildStatusBarViewModel defaultHint", () => {
  function args(
    overrides: Partial<BuildStatusBarViewModelArgs> = {},
  ): BuildStatusBarViewModelArgs {
    return {
      totalFiles: 3,
      fileIdx: 0,
      totalHunks: 2,
      hunkIdx: 0,
      totalLines: 10,
      lineIdx: 0,
      readCoverage: 0,
      reviewedFiles: 0,
      selection: null,
      lineHasAiNote: false,
      lineNoteAcked: false,
      currentFileReadFraction: 0,
      currentFileReviewed: false,
      currentChangesetSignedOff: false,
      ...overrides,
    };
  }

  it("nudges ⇧S once the whole changeset is read but unsigned", () => {
    const vm = buildStatusBarViewModel(
      args({ readCoverage: 1, currentChangesetSignedOff: false }),
    );
    expect(vm.defaultHint).toContain("⇧S sign off changeset");
  });

  it("skips the ⇧S nudge when no stable token is available", () => {
    const vm = buildStatusBarViewModel(
      args({ readCoverage: 1, currentChangesetSignedOff: null }),
    );
    expect(vm.defaultHint).not.toContain("⇧S");
  });

  it("prefers the ⇧S nudge over the per-file ⇧M nudge when both conditions hold", () => {
    const vm = buildStatusBarViewModel(
      args({
        readCoverage: 1,
        currentFileReadFraction: 1,
        currentFileReviewed: false,
        currentChangesetSignedOff: false,
      }),
    );
    expect(vm.defaultHint).toContain("⇧S sign off changeset");
    expect(vm.defaultHint).not.toContain("⇧M");
  });
});

describe("buildInspectorViewModel userCommentRows", () => {
  const HUNK_ID = "cs1/web/src/state.ts#h1";
  const diffLine: DiffLine = { kind: "add", text: "x", newNo: 10 };
  // Distinct line numbers: anchors address lines by number, so three lines
  // all carrying newNo 10 can't be told apart.
  const iln = (newNo: number): DiffLine => ({ kind: "add", text: "x", newNo });
  const hunk: Hunk = {
    id: HUNK_ID,
    header: "@@",
    oldStart: 1,
    oldCount: 3,
    newStart: 1,
    newCount: 3,
    lines: [iln(10), iln(11), iln(12)],
  };
  const file: DiffFile = {
    id: "f1",
    path: "web/src/state.ts",
    language: "ts",
    status: "modified",
    hunks: [hunk],
  };
  const inspectorCs: ChangeSet = {
    id: "cs1",
    title: "t",
    author: "a",
    branch: "head",
    base: "base",
    createdAt: "2026-05-11T00:00:00Z",
    description: "",
    files: [file],
  };
  const cursor: Cursor = {
    changesetId: "cs1",
    fileId: "f1",
    hunkId: HUNK_ID,
    lineIdx: 0,
  };

  function inspectorRows(replies: Record<string, Interaction[]>) {
    return buildInspectorViewModel({
      file,
      changeset: inspectorCs,
      hunk,
      line: diffLine,
      cursor,
      symbols: new Map(),
      acked: new Set(),
      replies,
      draftingKey: null,
      draftAnchor: null,
    }).userCommentRows;
  }

  // Key says line 0; anchor says newNo 12, which is line 2.
  it("rows a thread at its anchor, not at its key", () => {
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const vm = buildInspectorViewModel({
      file,
      changeset: inspectorCs,
      hunk,
      line: diffLine,
      cursor,
      symbols: new Map(),
      acked: new Set(),
      replies: {
        [key]: [{
          ...reply("a"),
          anchor: { type: "block", file: "web/src/state.ts", lo: 12, hi: 12,
                    origin: { type: "committed", sha: "cs1" } },
        }],
      },
      draftingKey: null,
      draftAnchor: null,
    });
    expect(vm.userCommentRows.map((r) => [r.threadKey, r.lineIdx])).toEqual([[key, 2]]);
  });

  it("emits one row per user thread when two share a line", () => {
    const k1 = userCommentKey(HUNK_ID, 1, "aaa");
    const k2 = userCommentKey(HUNK_ID, 1, "bbb");
    const rows = inspectorRows({
      [k1]: [reply("a")],
      [k2]: [reply("b")],
    });
    const userRows = rows.filter((r) => r.rangeHiLineIdx === undefined);
    expect(userRows).toHaveLength(2);
    expect(new Set(userRows.map((r) => r.threadKey))).toEqual(
      new Set([k1, k2]),
    );
    expect(userRows.every((r) => r.lineIdx === 1)).toBe(true);
  });

  it("emits a single row for a block thread", () => {
    const bk = blockCommentKey(HUNK_ID, 0, 2, "ccc");
    const rows = inspectorRows({ [bk]: [reply("c")] });
    const blockRows = rows.filter((r) => r.rangeHiLineIdx !== undefined);
    expect(blockRows).toHaveLength(1);
    expect(blockRows[0].threadKey).toBe(bk);
    expect(blockRows[0].rangeHiLineIdx).toBe(2);
  });
});

describe("buildLineThreadsProjection", () => {
  const HUNK_A = "cs1/web/src/state.ts#hA";
  const HUNK_B = "cs1/web/src/state.ts#hB";
  // Distinct line numbers per line: anchors address lines by number, so a
  // fixture where every line is newNo 10 can't tell one line from another.
  const ln = (newNo: number): DiffLine => ({ kind: "add", text: "x", newNo });
  const hunks = [
    { id: HUNK_A, lines: [ln(10), ln(11), ln(12)] },
    { id: HUNK_B, lines: [ln(20), ln(21)] },
  ];
  const projCs: ChangeSet = {
    id: "cs1",
    title: "t",
    author: "a",
    branch: "head",
    base: "base",
    createdAt: "2026-05-11T00:00:00Z",
    description: "",
    files: [{
      id: "f1",
      path: "web/src/state.ts",
      language: "ts",
      status: "modified",
      hunks: hunks.map((h) => ({
        ...h,
        header: "@@",
        oldStart: 1, oldCount: h.lines.length,
        newStart: 1, newCount: h.lines.length,
      })),
    }],
  };
  const cursor: Cursor = {
    changesetId: "cs1",
    fileId: "f1",
    hunkId: HUNK_A,
    lineIdx: 0,
  };

  function project(
    replies: Record<string, Interaction[]>,
    signals?: Parameters<typeof buildLineThreadsProjection>[0]["signals"],
  ) {
    return buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies,
      draftingKey: null,
      draftAnchor: null,
      signals,
    });
  }

  it("buckets user-comment threads under their own line, across all hunks", () => {
    const onA1 = userCommentKey(HUNK_A, 1, "aaa");
    const onB0 = userCommentKey(HUNK_B, 0, "bbb");
    const entries = project({
      [onA1]: [reply("a")],
      [onB0]: [reply("b")],
    });
    const a1 = entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 1);
    const b0 = entries.find((e) => e.hunkId === HUNK_B && e.lineIdx === 0);
    expect(a1?.userCommentRows.map((r) => r.threadKey)).toEqual([onA1]);
    expect(b0?.userCommentRows.map((r) => r.threadKey)).toEqual([onB0]);
  });

  // Position comes from the interaction's anchor. The key still carries one,
  // so they are made to disagree: key says line 0, anchor says newNo 12 (idx 2).
  it("buckets a thread at its anchor, not at its key", () => {
    const key = userCommentKey(HUNK_A, 0, "aaa");
    const entries = project({
      [key]: [{
        ...reply("a"),
        anchor: { type: "block", file: "web/src/state.ts", lo: 12, hi: 12,
                  origin: { type: "committed", sha: "cs1" } },
      }],
    });
    expect(entries.find((e) => e.lineIdx === 2)?.userCommentRows.map((r) => r.threadKey))
      .toEqual([key]);
    expect(entries.find((e) => e.lineIdx === 0)).toBeUndefined();
  });

  it("buckets a range thread under its last line and carries the range fields", () => {
    const key = userCommentKey(HUNK_A, 0, "rng");
    const entries = project({
      [key]: [{
        ...reply("a"),
        anchor: { type: "block", file: "web/src/state.ts", lo: 10, hi: 12,
                  origin: { type: "committed", sha: "cs1" } },
      }],
    });
    const row = entries.find((e) => e.lineIdx === 2)?.userCommentRows[0];
    expect(row?.lineIdx).toBe(0);
    expect(row?.rangeHiLineIdx).toBe(2);
    expect(row?.rangeHiLineNo).toBe(12);
  });

  it("resolves a thread into the hunk its anchor lands in, not the one its key names", () => {
    const key = userCommentKey(HUNK_A, 0, "xh");
    const entries = project({
      [key]: [{
        ...reply("a"),
        anchor: { type: "block", file: "web/src/state.ts", lo: 21, hi: 21,
                  origin: { type: "committed", sha: "cs1" } },
      }],
    });
    expect(entries.find((e) => e.hunkId === HUNK_B && e.lineIdx === 1)
      ?.userCommentRows.map((r) => r.threadKey)).toEqual([key]);
  });

  // A reply anchors to what it answers, not to code, so its anchor resolves to
  // no line. A thread whose head predates the cutover and whose reply does not
  // must still find a position rather than stopping at the first anchor it sees.
  it("looks past an anchor that resolves to no line", () => {
    const key = userCommentKey(HUNK_A, 1, "mixed");
    const entries = project({
      [key]: [
        reply("head"),
        { ...reply("r"), anchor: { type: "interaction", interactionId: "head" } },
      ],
    });
    expect(entries.find((e) => e.lineIdx === 1)?.userCommentRows.map((r) => r.threadKey))
      .toEqual([key]);
  });

  it("drops a thread whose anchor no longer resolves against the diff", () => {
    const key = userCommentKey(HUNK_A, 0, "gone");
    const entries = project({
      [key]: [{
        ...reply("a"),
        anchor: { type: "block", file: "web/src/state.ts", lo: 999, hi: 999,
                  origin: { type: "committed", sha: "cs1" } },
      }],
    });
    expect(entries).toEqual([]);
  });

  // The draft carries its own anchor because no interaction exists yet to
  // carry one. Key says line 0; the draft's anchor says newNo 12, i.e. line 2.
  it("positions a draft from the anchor it carries, not from its key", () => {
    const key = userCommentKey(HUNK_A, 0, "draft");
    const entries = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: {},
      draftingKey: key,
      draftAnchor: { type: "block", file: "web/src/state.ts", lo: 12, hi: 12,
                     origin: { type: "committed", sha: "cs1" } },
    });
    expect(entries.find((e) => e.lineIdx === 2)?.userCommentRows.map((r) => r.isDrafting))
      .toEqual([true]);
    expect(entries.find((e) => e.lineIdx === 0)).toBeUndefined();
  });

  it("positions a range draft under its last line, carrying the range fields", () => {
    const key = blockCommentKey(HUNK_A, 0, 1, "draft");
    const entries = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: {},
      draftingKey: key,
      draftAnchor: { type: "block", file: "web/src/state.ts", lo: 10, hi: 12,
                     origin: { type: "committed", sha: "cs1" } },
    });
    const row = entries.find((e) => e.lineIdx === 2)?.userCommentRows[0];
    expect(row?.rangeHiLineIdx).toBe(2);
    expect(row?.isDrafting).toBe(true);
  });

  // A locally-added interaction hasn't crossed the persist boundary that
  // derives an anchor, so it has none until the next load — the key still
  // has to answer for it.
  it("positions a draft with no messages and no anchor from its key", () => {
    const key = userCommentKey(HUNK_A, 2, "draft");
    const entries = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: {},
      draftingKey: key,
      draftAnchor: null,
    });
    expect(entries.find((e) => e.lineIdx === 2)?.userCommentRows.map((r) => r.isDrafting))
      .toEqual([true]);
  });

  it("emits two rows when two comment threads share a line", () => {
    const k1 = userCommentKey(HUNK_A, 2, "aaa");
    const k2 = userCommentKey(HUNK_A, 2, "bbb");
    const entries = project({ [k1]: [reply("a")], [k2]: [reply("b")] });
    const line2 = entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 2);
    expect(new Set(line2?.userCommentRows.map((r) => r.threadKey))).toEqual(
      new Set([k1, k2]),
    );
  });

  it("marks the cursor line's entry isCursor and others not", () => {
    const entries = project({
      [userCommentKey(HUNK_A, 0, "c")]: [reply("a")],
      [userCommentKey(HUNK_A, 1, "d")]: [reply("b")],
    });
    expect(
      entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 0)?.isCursor,
    ).toBe(true);
    expect(
      entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 1)?.isCursor,
    ).toBe(false);
  });

  it("buckets AI notes from ingest signals onto their line", () => {
    const entries = project(
      {},
      {
        aiNoteByLine: {
          [`${HUNK_B}:1`]: { severity: "warning", summary: "watch out" },
        },
        aiSummaryByHunk: {},
        teammateByHunk: {},
      },
    );
    const b1 = entries.find((e) => e.hunkId === HUNK_B && e.lineIdx === 1);
    expect(b1?.aiNoteRows.map((r) => r.summary)).toEqual(["watch out"]);
  });

  it("omits lines that have no threads", () => {
    const entries = project({
      [userCommentKey(HUNK_A, 1, "c")]: [reply("a")],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].lineIdx).toBe(1);
  });

  it("skips an empty new-comment draft on the cursor line", () => {
    const draftKey = userCommentKey(HUNK_A, 0, "draft");
    const entries = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: { [draftKey]: [] },
      draftingKey: draftKey,
      draftAnchor: null,
    });
    expect(entries).toHaveLength(0);
  });

  it("keeps a draft once it has replies", () => {
    const draftKey = userCommentKey(HUNK_A, 0, "draft");
    const entries = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: { [draftKey]: [reply("a")] },
      draftingKey: draftKey,
      draftAnchor: null,
    });
    const line0 = entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 0);
    expect(line0?.userCommentRows.map((r) => r.threadKey)).toEqual([draftKey]);
  });

  it("keeps an empty draft anchored off the cursor line", () => {
    const draftKey = userCommentKey(HUNK_A, 2, "draft");
    const entries = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: { [draftKey]: [] },
      draftingKey: draftKey,
      draftAnchor: null,
    });
    const line2 = entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 2);
    expect(line2?.userCommentRows.map((r) => r.threadKey)).toEqual([draftKey]);
  });

  it("buckets a block thread under its last line (hi), not its first (lo)", () => {
    const blockKey = blockCommentKey(HUNK_A, 0, 2, "blk");
    const entries = project({ [blockKey]: [reply("a")] });
    const atHi = entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 2);
    const atLo = entries.find((e) => e.hunkId === HUNK_A && e.lineIdx === 0);
    expect(atHi?.userCommentRows.map((r) => r.threadKey)).toEqual([blockKey]);
    expect(atLo?.userCommentRows ?? []).toEqual([]);
  });
});

describe("filterActiveLineThreads", () => {
  const HUNK_A = "cs1/web/src/state.ts#hA";
  const fln = (newNo: number): DiffLine => ({ kind: "add", text: "x", newNo });
  // 4 lines so a block can span 0..3 with the cursor strictly mid-range.
  // Distinct numbers so an anchor can name one line rather than all four.
  const hunks = [
    { id: HUNK_A, lines: [fln(10), fln(11), fln(12), fln(13)] },
  ];
  const projCs: ChangeSet = {
    id: "cs1",
    title: "t",
    author: "a",
    branch: "head",
    base: "base",
    createdAt: "2026-05-11T00:00:00Z",
    description: "",
    files: [{
      id: "f1",
      path: "web/src/state.ts",
      language: "ts",
      status: "modified",
      hunks: hunks.map((h) => ({
        ...h,
        header: "@@",
        oldStart: 1, oldCount: h.lines.length,
        newStart: 1, newCount: h.lines.length,
      })),
    }],
  };

  it("keeps an in-range block when the cursor is mid-range, drops a non-active line comment", () => {
    // Block thread spans lines 0..3; cursor sits on line 1 — strictly inside
    // the range, neither lo (0) nor hi (3). A separate line comment lives on
    // line 2, which the cursor is not on.
    const blockKey = blockCommentKey(HUNK_A, 0, 3, "blk");
    const lineKey = userCommentKey(HUNK_A, 2, "lc");
    const cursor: Cursor = {
      changesetId: "cs1",
      fileId: "f1",
      hunkId: HUNK_A,
      lineIdx: 1,
    };
    const projection = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: { [blockKey]: [reply("a")], [lineKey]: [reply("b")] },
      draftingKey: null,
      draftAnchor: null,
    });

    // The block row's isCurrent is true (cursor within range); the line
    // comment's isCurrent is false (cursor not on line 2).
    const blockEntry = projection.find((e) => e.lineIdx === 3);
    const lineEntry = projection.find((e) => e.lineIdx === 2);
    expect(blockEntry?.userCommentRows[0]?.isCurrent).toBe(true);
    expect(lineEntry?.userCommentRows[0]?.isCurrent).toBe(false);

    const filtered = filterActiveLineThreads(projection);

    // The block entry survives, still anchored at its hi line (3), still
    // carrying the block row. The non-active line-comment entry is dropped.
    expect(filtered.map((e) => e.lineIdx)).toEqual([3]);
    const kept = filtered[0];
    expect(kept.hunkId).toBe(HUNK_A);
    expect(kept.userCommentRows.map((r) => r.threadKey)).toEqual([blockKey]);
  });

  it("drops entries whose only rows are non-active", () => {
    const lineKey = userCommentKey(HUNK_A, 2, "lc");
    const cursor: Cursor = {
      changesetId: "cs1",
      fileId: "f1",
      hunkId: HUNK_A,
      lineIdx: 0,
    };
    const projection = buildLineThreadsProjection({
      hunks,
      changeset: projCs,
      cursor,
      acked: new Set(),
      replies: { [lineKey]: [reply("b")] },
      draftingKey: null,
      draftAnchor: null,
    });
    expect(filterActiveLineThreads(projection)).toEqual([]);
  });
});

describe("buildDiffViewModel — user-comment glyph", () => {
  // idx 0 → newNo 5, idx 1 → newNo 6 (add), idx 2 → newNo 7.
  function glyphFile(): DiffFile {
    return {
      id: "f1",
      path: "a.ts",
      language: "ts",
      status: "modified",
      hunks: [{
        id: "f1#h1",
        header: "@@",
        oldStart: 5, oldCount: 3, newStart: 5, newCount: 3,
        lines: [
          { kind: "context", text: "e", oldNo: 5, newNo: 5 },
          { kind: "add", text: "f", newNo: 6 },
          { kind: "context", text: "g", oldNo: 6, newNo: 7 },
        ],
      }],
    };
  }

  function glyphCs(file: DiffFile): ChangeSet {
    return {
      id: "cs1", title: "t", author: "a", branch: "head", base: "base",
      createdAt: "2026-05-11T00:00:00Z", description: "", files: [file],
    };
  }

  /** Which hunk-line indices carry the user-comment glyph. */
  function glyphIdxs(replies: Record<string, Interaction[]>): number[] {
    const file = glyphFile();
    const vm = buildDiffViewModel({
      file,
      changeset: glyphCs(file),
      currentHunkId: "f1#h1",
      cursorLineIdx: 0,
      read: {},
      isFileReviewed: false,
      acked: new Set(),
      replies,
      expandLevelAbove: {},
      expandLevelBelow: {},
      fileFullyExpanded: false,
      filePreviewing: false,
    });
    return vm.hunks[0].lines.flatMap((l, i) => (l.hasUserComment ? [i] : []));
  }

  function at(key: string, anchor: Anchor | null): Record<string, Interaction[]> {
    return { [key]: [{ ...reply("u1"), threadKey: key, anchor }] };
  }

  function blockAnchorAt(lo: number, hi: number): Anchor {
    return { type: "block", file: "a.ts", lo, hi, origin: { type: "committed", sha: "cs1" } };
  }

  // ── behaviour that predates anchors ──────────────────────────────────────
  it("marks the line a single-line comment sits on", () => {
    expect(glyphIdxs(at(userCommentKey("f1#h1", 1, "c1"), null))).toEqual([1]);
  });

  it("marks no line for a thread with no messages", () => {
    expect(glyphIdxs({ [userCommentKey("f1#h1", 1, "c1")]: [] })).toEqual([]);
  });

  // A backfilled annotation carries a single-line anchor just like a comment
  // does; only its kind tells them apart, and it has its own glyph.
  it("marks no line for an AI annotation", () => {
    expect(glyphIdxs(at(lineNoteReplyKey("f1#h1", 1), blockAnchorAt(6, 6)))).toEqual([]);
  });

  it("marks no line for a hunk summary or a teammate verdict", () => {
    expect(glyphIdxs(at(hunkSummaryReplyKey("f1#h1"), blockAnchorAt(5, 7)))).toEqual([]);
    expect(glyphIdxs(at(teammateReplyKey("f1#h1"), blockAnchorAt(5, 7)))).toEqual([]);
  });

  // Pre-existing gap, preserved deliberately: a range comment has never lit a
  // glyph. Worth fixing, but not inside a positioning cutover.
  it("marks no line for a multi-line block comment", () => {
    expect(glyphIdxs(at(blockCommentKey("f1#h1", 0, 2, "c1"), null))).toEqual([]);
  });

  it("marks no line for a comment on a hunk this file no longer has", () => {
    expect(glyphIdxs(at(userCommentKey("gone#h9", 1, "c1"), null))).toEqual([]);
  });

  // ── positioned by anchor ─────────────────────────────────────────────────
  it("marks the line the anchor names, not the one the key names", () => {
    const idxs = glyphIdxs(at(userCommentKey("f1#h1", 1, "c1"), blockAnchorAt(5, 5)));
    expect(idxs).toEqual([0]);
  });

  it("marks a line whose thread key names a hunk that is gone", () => {
    const idxs = glyphIdxs(at(userCommentKey("gone#h9", 0, "c1"), blockAnchorAt(7, 7)));
    expect(idxs).toEqual([2]);
  });

  it("marks nothing when the anchor names a line this diff no longer shows", () => {
    expect(glyphIdxs(at(userCommentKey("f1#h1", 1, "c1"), blockAnchorAt(99, 99)))).toEqual([]);
  });

  it("marks the head's line for a reply that anchors to its parent", () => {
    const key = userCommentKey("gone#h9", 0, "c1");
    const idxs = glyphIdxs({
      [key]: [
        { ...reply("u1"), threadKey: key, anchor: blockAnchorAt(6, 6) },
        { ...reply("u2"), threadKey: key, anchor: { type: "interaction", interactionId: "u1" } },
      ],
    });
    expect(idxs).toEqual([1]);
  });
});

describe("buildDiffViewModel — full-file comment threads", () => {
  function fileWithFullContent(): DiffFile {
    const hunk: Hunk = {
      id: "f1#h1",
      header: "@@",
      oldStart: 5,
      oldCount: 3,
      newStart: 5,
      newCount: 3,
      lines: [
        { kind: "context", text: "e", oldNo: 5, newNo: 5 },
        { kind: "add", text: "f", newNo: 6 },
        { kind: "context", text: "g", oldNo: 6, newNo: 7 },
      ],
    };
    const fullContent: DiffLine[] = Array.from({ length: 8 }, (_, i) => ({
      kind: "context",
      text: `L${i + 1}`,
      oldNo: i + 1,
      newNo: i + 1,
    }));
    return { id: "f1", path: "a.ts", language: "ts", status: "modified", hunks: [hunk], fullContent };
  }

  function agentReply(id: string): Interaction {
    return {
      id,
      threadKey: "x",
      target: "line",
      intent: "comment",
      author: "claude",
      authorRole: "agent",
      body: "issue here",
      createdAt: "2026-05-11T00:00:00Z",
    };
  }

  // Fixtures file interactions under a record key while carrying their own
  // `threadKey` field; the two used to be allowed to disagree because only the
  // record key was read. Reconcile them and derive the anchor the way the
  // client does, so a fixture can't assert a position the real path wouldn't.
  function anchored(
    replies: Record<string, Interaction[]>,
    cs: ChangeSet,
  ): Record<string, Interaction[]> {
    return Object.fromEntries(
      Object.entries(replies).map(([key, list]) => [
        key,
        list.map((ix) => {
          const withKey = { ...ix, threadKey: key };
          return { ...withKey, anchor: anchorFromInteraction(withKey, cs) };
        }),
      ]),
    );
  }

  it("attaches userFile and hunk-anchored threads to full-file lines by newNo", () => {
    const file = fileWithFullContent();
    const cs = csFor(file);
    const vm = buildDiffViewModel({
      file,
      changeset: cs,
      currentHunkId: "f1#h1",
      cursorLineIdx: 0,
      read: {},
      isFileReviewed: false,
      acked: new Set(),
      replies: anchored({
        [userFileCommentKey("f1", 2)]: [agentReply("ag_fl")],
        [userCommentKey("f1#h1", 1, "c1")]: [reply("u1")],
      }, cs),
      expandLevelAbove: {},
      expandLevelBelow: {},
      fileFullyExpanded: true,
      filePreviewing: false,
    });

    const byNewNo = new Map(vm.fullFileLines.map((l) => [l.newNo, l]));
    // userFile thread on the unchanged line 2.
    expect(byNewNo.get(2)!.threads.map((t) => t.threadKey)).toEqual([
      userFileCommentKey("f1", 2),
    ]);
    expect(byNewNo.get(2)!.threads[0].messages[0]).toMatchObject({
      author: "claude",
      authorRole: "agent",
    });
    // Hunk-anchored user comment on hunk line idx 1 → newNo 6.
    expect(byNewNo.get(6)!.threads.map((t) => t.threadKey)).toEqual([
      userCommentKey("f1#h1", 1, "c1"),
    ]);
    // A line with no comment has an empty threads array.
    expect(byNewNo.get(1)!.threads).toEqual([]);
  });

  function csFor(file: DiffFile): ChangeSet {
    return {
      id: "cs1",
      title: "t",
      author: "a",
      branch: "head",
      base: "base",
      createdAt: "2026-05-11T00:00:00Z",
      description: "",
      files: [file],
    };
  }

  // Position comes from the anchor. The key still carries one, so they are
  // made to disagree: key says hunk line 1 (newNo 6), anchor says newNo 3.
  it("attaches a thread at its anchor, not at its key", () => {
    const file = fileWithFullContent();
    const key = userCommentKey("f1#h1", 1, "c1");
    const vm = buildDiffViewModel({
      file,
      changeset: csFor(file),
      currentHunkId: "f1#h1",
      cursorLineIdx: 0,
      read: {},
      isFileReviewed: false,
      acked: new Set(),
      replies: {
        [key]: [{
          ...reply("u1"),
          anchor: { type: "block", file: "a.ts", lo: 3, hi: 3,
                    origin: { type: "committed", sha: "cs1" } },
        }],
      },
      expandLevelAbove: {},
      expandLevelBelow: {},
      fileFullyExpanded: true,
      filePreviewing: false,
    });

    const byNewNo = new Map(vm.fullFileLines.map((l) => [l.newNo, l]));
    expect(byNewNo.get(3)!.threads.map((t) => t.threadKey)).toEqual([key]);
    expect(byNewNo.get(6)!.threads).toEqual([]);
  });

  // A comment on a deleted line has no newNo on this file. It stays visible in
  // hunk mode; the full-file view has no row to put it on.
  it("drops a thread anchored to the base side", () => {
    const file = fileWithFullContent();
    const vm = buildDiffViewModel({
      file,
      changeset: csFor(file),
      currentHunkId: "f1#h1",
      cursorLineIdx: 0,
      read: {},
      isFileReviewed: false,
      acked: new Set(),
      replies: {
        [userCommentKey("f1#h1", 1, "c1")]: [{
          ...reply("u1"),
          anchor: { type: "block", file: "a.ts", lo: 3, hi: 3,
                    origin: { type: "committed", sha: "cs1^" } },
        }],
      },
      expandLevelAbove: {},
      expandLevelBelow: {},
      fileFullyExpanded: true,
      filePreviewing: false,
    });

    expect(vm.fullFileLines.every((l) => l.threads.length === 0)).toBe(true);
  });

  it("drops a thread anchored to another file", () => {
    const file = fileWithFullContent();
    const vm = buildDiffViewModel({
      file,
      changeset: csFor(file),
      currentHunkId: "f1#h1",
      cursorLineIdx: 0,
      read: {},
      isFileReviewed: false,
      acked: new Set(),
      replies: {
        [userCommentKey("f1#h1", 1, "c1")]: [{
          ...reply("u1"),
          anchor: { type: "block", file: "other.ts", lo: 3, hi: 3,
                    origin: { type: "committed", sha: "cs1" } },
        }],
      },
      expandLevelAbove: {},
      expandLevelBelow: {},
      fileFullyExpanded: true,
      filePreviewing: false,
    });

    expect(vm.fullFileLines.every((l) => l.threads.length === 0)).toBe(true);
  });

  it("emits no full-file threads when not fully expanded", () => {
    const file = fileWithFullContent();
    const vm = buildDiffViewModel({
      file,
      changeset: csFor(file),
      currentHunkId: "f1#h1",
      cursorLineIdx: 0,
      read: {},
      isFileReviewed: false,
      acked: new Set(),
      replies: { [userFileCommentKey("f1", 2)]: [agentReply("ag_fl")] },
      expandLevelAbove: {},
      expandLevelBelow: {},
      fileFullyExpanded: false,
      filePreviewing: false,
    });
    expect(vm.fullFileLines).toEqual([]);
  });

  it("falls back to hunks when fully expanded without fullContent", () => {
    const file = { ...fileWithFullContent(), fullContent: undefined };
    const vm = buildDiffViewModel({
      file,
      changeset: csFor(file),
      currentHunkId: "f1#h1",
      cursorLineIdx: 0,
      read: {},
      isFileReviewed: false,
      acked: new Set(),
      replies: {},
      expandLevelAbove: {},
      expandLevelBelow: {},
      fileFullyExpanded: true,
      filePreviewing: false,
    });
    expect(vm.fullFileLines).toEqual([]);
    expect(vm.hunks).toHaveLength(1);
    expect(vm.fileFullyExpanded).toBe(false);
  });
});

describe("buildInspectorViewModel fileLineThreads", () => {
  const HUNK_ID = "cs1/a.ts#h1";
  const diffLine: DiffLine = { kind: "add", text: "x", newNo: 10 };
  const hunk: Hunk = {
    id: HUNK_ID,
    header: "@@",
    oldStart: 1,
    oldCount: 3,
    newStart: 1,
    newCount: 3,
    lines: [diffLine, diffLine, diffLine],
  };
  const file: DiffFile = {
    id: "f1",
    path: "a.ts",
    language: "ts",
    status: "modified",
    hunks: [hunk],
  };
  const inspectorCs: ChangeSet = {
    id: "cs1",
    title: "t",
    author: "a",
    branch: "head",
    base: "base",
    createdAt: "2026-05-11T00:00:00Z",
    description: "",
    files: [file],
  };
  const cursor: Cursor = { changesetId: "cs1", fileId: "f1", hunkId: HUNK_ID, lineIdx: 0 };

  function agentFileReply(id: string): Interaction {
    return {
      id,
      threadKey: userFileCommentKey("f1", 2),
      target: "line",
      intent: "comment",
      author: "claude",
      authorRole: "agent",
      body: "unchanged-line finding",
      createdAt: "2026-05-11T00:00:00Z",
      anchorPath: "a.ts",
      anchorLineNo: 2,
    };
  }

  it("surfaces userFile threads on the current file, not in the detached bucket", () => {
    const vm = buildInspectorViewModel({
      file,
      changeset: inspectorCs,
      hunk,
      line: diffLine,
      cursor,
      symbols: new Map(),
      acked: new Set(),
      replies: { [userFileCommentKey("f1", 2)]: [agentFileReply("ag1")] },
      draftingKey: null,
      draftAnchor: null,
    });
    expect(vm.detachedThreads).toEqual([]);
    expect(vm.fileLineThreads).toHaveLength(1);
    expect(vm.fileLineThreads[0]).toMatchObject({
      threadKey: userFileCommentKey("f1", 2),
      anchorPath: "a.ts",
      anchorLineNo: 2,
    });
  });

  function fileThread(key: string, anchor: Anchor | null, id = "ag1"): Record<string, Interaction[]> {
    return { [key]: [{ ...agentFileReply(id), threadKey: key, anchor }] };
  }

  function fileAnchor(lo: number, hi: number, path = "a.ts"): Anchor {
    return { type: "block", file: path, lo, hi, origin: { type: "committed", sha: "cs1" } };
  }

  function inspect(replies: Record<string, Interaction[]>) {
    return buildInspectorViewModel({
      file,
      changeset: inspectorCs,
      hunk,
      line: diffLine,
      cursor,
      symbols: new Map(),
      acked: new Set(),
      replies,
      draftingKey: null,
      draftAnchor: null,
    });
  }

  it("surfaces a thread whose anchor sits outside every hunk of this file", () => {
    const key = userFileCommentKey("gone", 2);
    expect(inspect(fileThread(key, fileAnchor(2, 2))).fileLineThreads).toHaveLength(1);
  });

  it("ignores a thread whose anchor lands inside a hunk", () => {
    // Renders inline on its line instead; the hunk covers newNo 10.
    const key = userFileCommentKey("f1", 2);
    expect(inspect(fileThread(key, fileAnchor(10, 10))).fileLineThreads).toEqual([]);
  });

  it("ignores a thread anchored to another file", () => {
    const key = userFileCommentKey("f1", 2);
    expect(inspect(fileThread(key, fileAnchor(2, 2, "b.ts"))).fileLineThreads).toEqual([]);
  });

  // A range comment on unchanged lines rendered nowhere: no hunk holds it, and
  // this surface only took `userFile:` keys. Its anchor puts it here.
  it("surfaces a blockFile thread anchored outside every hunk", () => {
    const key = "blockFile:f1:2-4";
    expect(inspect(fileThread(key, fileAnchor(2, 4))).fileLineThreads).toHaveLength(1);
  });

  it("looks past a leading reply anchor to the head's", () => {
    const key = userFileCommentKey("gone", 2);
    const replies = {
      [key]: [
        { ...agentFileReply("rep"), threadKey: key,
          anchor: { type: "interaction" as const, interactionId: "ag1" } },
        { ...agentFileReply("ag1"), threadKey: key, anchor: fileAnchor(2, 2) },
      ],
    };
    expect(inspect(replies).fileLineThreads).toHaveLength(1);
  });

  it("takes the line number from the anchor when the payload carries none", () => {
    const key = userFileCommentKey("gone", 9);
    const replies = fileThread(key, fileAnchor(4, 4));
    replies[key] = replies[key].map((ix) => ({ ...ix, anchorLineNo: undefined }));
    expect(inspect(replies).fileLineThreads[0]).toMatchObject({ anchorLineNo: 4 });
  });

  it("ignores userFile threads anchored to a different file", () => {
    const vm = buildInspectorViewModel({
      file,
      changeset: inspectorCs,
      hunk,
      line: diffLine,
      cursor,
      symbols: new Map(),
      acked: new Set(),
      replies: { [userFileCommentKey("other", 2)]: [agentFileReply("ag2")] },
      draftingKey: null,
      draftAnchor: null,
    });
    expect(vm.fileLineThreads).toEqual([]);
  });
});
