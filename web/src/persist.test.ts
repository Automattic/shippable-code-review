// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSnapshot,
  clearSession,
  hasProgress,
  loadSession,
  peekLegacyResume,
  peekSession,
  readLegacyProgress,
  saveSession,
} from "./persist";
import { hunkContentKey } from "./anchor";
import type { Anchor } from "./primitives/anchor";
import { initialState } from "./state";
import type { ChangeSet, DiffFile, DiffLine, Hunk, ReviewState } from "./types";

const STORAGE_KEY = "shippable:review:v2";
// The v8 progress blob — read-only legacy, seeds the server once (Q-E5).
const LEGACY_KEY = "shippable:review:v1";

function makeLines(n: number): DiffLine[] {
  return Array.from({ length: n }, (_, i) => ({
    kind: "context" as const,
    text: `l${i}`,
    oldNo: i + 1,
    newNo: i + 1,
  }));
}
function makeHunk(id: string, n = 3): Hunk {
  return {
    id,
    header: `@@ -1,${n} +1,${n} @@`,
    oldStart: 1,
    oldCount: n,
    newStart: 1,
    newCount: n,
    lines: makeLines(n),
  };
}
function makeFile(id: string, hunks: Hunk[]): DiffFile {
  return { id, path: `${id}.ts`, language: "ts", status: "modified", hunks };
}
function makeChangeset(): ChangeSet {
  return {
    id: "cs1",
    title: "cs1",
    author: "tester",
    branch: "head",
    base: "base",
    createdAt: "2026-04-30T00:00:00.000Z",
    description: "",
    files: [makeFile("cs1/f1", [makeHunk("cs1/f1#h1")])],
  };
}

const emptyQuiz = { questions: {}, answers: {}, active: null, asked: [] };

/** A complete, valid legacy v8 blob with overridable slices. */
function legacySnapshot(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 8,
    cursor: { changesetId: "cs1", fileId: "cs1/f1", hunkId: "cs1/f1#h1", lineIdx: 0 },
    readLines: {},
    hunkKeys: {},
    reviewedFiles: [],
    fileKeys: {},
    reviewedChangesets: {},
    dismissedGuides: [],
    drafts: {},
    quiz: emptyQuiz,
    ...over,
  };
}

/** ChangeSet whose hunk/file ids embed csId, with real per-line text so
 *  content keys are computable — the id-churn fixtures need both. */
function csOf(csId: string, filesTexts: Record<string, string[]>): ChangeSet {
  const files = Object.entries(filesTexts).map(([path, texts]) => ({
    id: `${csId}/${path}`,
    path,
    language: "ts",
    status: "modified" as const,
    hunks: [
      {
        id: `${csId}/${path}#h1`,
        header: "@@",
        oldStart: 1,
        oldCount: texts.length,
        newStart: 1,
        newCount: texts.length,
        lines: texts.map((t, i) => ({
          kind: "context" as const,
          text: t,
          oldNo: i + 1,
          newNo: i + 1,
        })),
      },
    ],
  }));
  return { ...makeChangeset(), id: csId, title: csId, files };
}

afterEach(() => {
  localStorage.clear();
});

// ── v9 snapshot shape ──────────────────────────────────────────────────────

describe("persist v9 — snapshot carries only client-side slices", () => {
  it("buildSnapshot serializes cursor, dismissedGuides, drafts, quiz — no progress slices", () => {
    const cs = makeChangeset();
    const state = initialState([cs]);
    const snap = buildSnapshot(state, { "some:key": { body: "draft text", anchor: null } });

    expect(snap.v).toBe(12);
    expect(snap.cursor).toEqual(state.cursor);
    expect(snap.dismissedGuides).toBeDefined();
    expect(snap.drafts).toEqual({ "some:key": { body: "draft text", anchor: null } });
    // Questions come from the server plan and answers from the server's
    // progress snapshot (step 9) — only the client-side quiz slices persist.
    expect(snap.quiz).toEqual({ active: state.quiz.active, asked: state.quiz.asked });
    // Progress moved to the server — no trace of it in the snapshot.
    expect("readLines" in snap).toBe(false);
    expect("hunkKeys" in snap).toBe(false);
    expect("reviewedFiles" in snap).toBe(false);
    expect("fileKeys" in snap).toBe(false);
    expect("reviewedChangesets" in snap).toBe(false);
  });

  it("round-trips cursor, dismissedGuides, drafts, and the quiz's active/asked — questions and answers are the server's", () => {
    const cs = makeChangeset();
    const state: ReviewState = {
      ...initialState([cs]),
      dismissedGuides: new Set(["guide-a"]),
      quiz: {
        questions: {
          cs1: {
            planId: "p-1",
            questions: [
              {
                id: "q-1",
                type: "q1",
                target: { type: "file", file: "cs1/f1.ts" },
                prompt: "what?",
                expectedAnswer: "answer",
              },
            ],
          },
        },
        answers: { "p-1:q-1": { answer: "my take", submittedAt: 123, selfEval: "got_it" } },
        active: { questionId: "q-2", mode: "sequence" },
        asked: ["p-1:q-1"],
      },
    };
    const draftKey = "note:cs1/f1#h1:0";
    saveSession(state, { [draftKey]: { body: "my draft", anchor: null } });

    const hydrated = loadSession([cs]);
    expect(hydrated.state).not.toBeNull();
    expect(hydrated.state!.cursor).toEqual(state.cursor);
    expect(hydrated.state!.dismissedGuides).toEqual(new Set(["guide-a"]));
    expect(hydrated.state!.quiz).toEqual({
      questions: {},
      answers: {},
      active: { questionId: "q-2", mode: "sequence" },
      asked: ["p-1:q-1"],
    });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).quiz).toEqual({
      active: { questionId: "q-2", mode: "sequence" },
      asked: ["p-1:q-1"],
    });
    expect(hydrated.drafts).toEqual({ [draftKey]: { body: "my draft", anchor: null } });
    // No progress fields in the hydrated shape.
    expect("readLines" in hydrated.state!).toBe(false);
    expect("reviewedFiles" in hydrated.state!).toBe(false);
    expect("reviewedChangesets" in hydrated.state!).toBe(false);
  });

  it("saveSession writes the v2 key and never touches the legacy blob", () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(legacySnapshot()));
    const before = localStorage.getItem(LEGACY_KEY);

    saveSession(initialState([makeChangeset()]), {});

    expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
    expect(localStorage.getItem(LEGACY_KEY)).toBe(before);
  });
});

// ── hasProgress (reduced to surviving slices) ─────────────────────────────

describe("persist v9 — hasProgress", () => {
  it("is false for a freshly-seeded session", () => {
    saveSession(initialState([makeChangeset()]), {});
    const snap = peekSession();
    expect(snap).not.toBeNull();
    expect(hasProgress(snap!)).toBe(false);
  });

  it("is true when a draft has content", () => {
    saveSession(initialState([makeChangeset()]), { "note:x:0": { body: "wip", anchor: null } });
    expect(hasProgress(peekSession()!)).toBe(true);
  });

  it("ignores whitespace-only drafts", () => {
    saveSession(initialState([makeChangeset()]), { "note:x:0": { body: "   ", anchor: null } });
    expect(hasProgress(peekSession()!)).toBe(false);
  });

  it("is true when the cursor moved beyond line 0", () => {
    const state = initialState([makeChangeset()]);
    saveSession({ ...state, cursor: { ...state.cursor, lineIdx: 2 } }, {});
    expect(hasProgress(peekSession()!)).toBe(true);
  });
});

// ── fails closed ──────────────────────────────────────────────────────────

describe("persist v9 — fails closed on non-v9 snapshots at the v2 key", () => {
  it("rejects a v8-shaped blob written to the v2 key", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(legacySnapshot()));
    expect(peekSession()).toBeNull();
    expect(loadSession([])).toEqual({ state: null, drafts: {} });
  });

  it("rejects v > 9", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 999,
        cursor: { changesetId: "cs", fileId: "f", hunkId: "h", lineIdx: 0 },
        dismissedGuides: [],
        drafts: {},
        quiz: emptyQuiz,
      }),
    );
    expect(peekSession()).toBeNull();
    expect(loadSession([])).toEqual({ state: null, drafts: {} });
  });

  it("rejects malformed JSON", () => {
    localStorage.setItem(STORAGE_KEY, "{ not json");
    expect(peekSession()).toBeNull();
    expect(loadSession([])).toEqual({ state: null, drafts: {} });
  });

  it("a v11 snapshot carries active forward but not asked — its ids were not plan-scoped", () => {
    const cs = makeChangeset();
    const cursor = initialState([cs]).cursor;
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 11,
        cursor,
        dismissedGuides: [],
        drafts: {},
        quiz: { active: { questionId: "q-1", mode: "single" }, asked: ["q-1"] },
      }),
    );
    expect(loadSession([cs]).state!.quiz).toEqual({
      questions: {},
      answers: {},
      active: { questionId: "q-1", mode: "single" },
      asked: [],
    });
  });

  it("a v10 snapshot carries active forward and drops its stored questions, answers and asked", () => {
    const cs = makeChangeset();
    const cursor = initialState([cs]).cursor;
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 10,
        cursor,
        dismissedGuides: [],
        drafts: {},
        quiz: {
          questions: {
            cs1: [{ id: "q-1", type: "q1", target: { kind: "changeset" }, prompt: "?", claudeAnswer: "old shape" }],
          },
          answers: { "q-1": { answer: "prototype data", submittedAt: 1, selfEval: null } },
          active: { questionId: "q-1", mode: "single" },
          asked: ["q-1"],
        },
      }),
    );
    expect(loadSession([cs]).state!.quiz).toEqual({
      questions: {},
      answers: {},
      active: { questionId: "q-1", mode: "single" },
      asked: [],
    });
  });

  it("rejects a snapshot with a malformed quiz blob", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 9,
        cursor: { changesetId: "cs", fileId: "f", hunkId: "h", lineIdx: 0 },
        dismissedGuides: [],
        drafts: {},
        quiz: {},
      }),
    );
    expect(peekSession()).toBeNull();
    expect(loadSession([])).toEqual({ state: null, drafts: {} });
  });
});

// ── drafts filtering ──────────────────────────────────────────────────────

describe("persist v9 — hunk-validity filtering for drafts", () => {
  it("drops drafts whose hunkId no longer exists in the loaded changeset", () => {
    const cs = makeChangeset();
    saveSession(initialState([cs]), {
      "note:cs1/f1#h1:0": { body: "keep me", anchor: null },
      "note:cs1/f1#deleted:0": { body: "drop me", anchor: null },
    });

    const hydrated = loadSession([cs]);
    expect(hydrated.drafts).toEqual({
      "note:cs1/f1#h1:0": { body: "keep me", anchor: null },
    });
  });
});

// ── drafts carry their own anchor ─────────────────────────────────────────
// A draft is a comment that hasn't been sent, so it is positioned the way a
// comment is. The key is only the thread's identity.

// Characterisation: `replyKeyTargetsValidHunk` strips only the trailing
// segment, so for `user:<hunk>:<lineIdx>:<id>` it compares `<hunk>:<lineIdx>`
// against the hunk ids and never matches.
describe("persist v9 — what the key filter actually kept", () => {
  it("drops every user comment draft, id segment and all", () => {
    const cs = makeChangeset();
    saveSession(initialState([cs]), {
      "user:cs1/f1#h1:0:c1": { body: "a live user comment draft", anchor: null },
      "note:cs1/f1#h1:0": { body: "an AI-thread draft", anchor: null },
    });

    expect(loadSession([cs]).drafts).toEqual({
      "note:cs1/f1#h1:0": { body: "an AI-thread draft", anchor: null },
    });
  });
});

describe("persist v10 — anchored drafts", () => {
  function draftAnchor(path: string, lo = 1, hi = 1): Anchor {
    return { type: "block", file: path, lo, hi, origin: { type: "committed", sha: "cs1" } };
  }

  it("round-trips a draft's anchor with its body", () => {
    const cs = makeChangeset();
    const anchor = draftAnchor("cs1/f1.ts");
    saveSession(initialState([cs]), { "user:cs1/f1#h1:0:c1": { body: "hi", anchor } });

    expect(loadSession([cs]).drafts).toEqual({
      "user:cs1/f1#h1:0:c1": { body: "hi", anchor },
    });
  });

  it("keeps a draft whose key names a hunk that is gone but whose anchor still resolves", () => {
    const cs = makeChangeset();
    saveSession(initialState([cs]), {
      "user:cs1/f1#gone:0:c1": { body: "hi", anchor: draftAnchor("cs1/f1.ts") },
    });

    expect(Object.keys(loadSession([cs]).drafts)).toEqual(["user:cs1/f1#gone:0:c1"]);
  });

  it("drops a draft anchored to a file the changeset no longer has", () => {
    const cs = makeChangeset();
    saveSession(initialState([cs]), {
      "user:cs1/f1#h1:0:c1": { body: "hi", anchor: draftAnchor("cs1/deleted.ts") },
    });

    expect(loadSession([cs]).drafts).toEqual({});
  });

  // `replyKeyTargetsValidHunk` had no case for the file-line kinds, so a draft
  // on an unchanged line was dropped on every single load.
  it("keeps a draft on an unchanged line, which the key filter always dropped", () => {
    const cs = makeChangeset();
    saveSession(initialState([cs]), {
      "userFile:cs1/f1:2": { body: "hi", anchor: draftAnchor("cs1/f1.ts", 2, 2) },
    });

    expect(Object.keys(loadSession([cs]).drafts)).toEqual(["userFile:cs1/f1:2"]);
  });

  it("reads a v9 snapshot, taking each draft string as a body with no anchor", () => {
    const cs = makeChangeset();
    localStorage.setItem(
      "shippable:review:v2",
      JSON.stringify({
        v: 9,
        cursor: { changesetId: "cs1", fileId: "cs1/f1", hunkId: "cs1/f1#h1", lineIdx: 0 },
        dismissedGuides: [],
        drafts: { "note:cs1/f1#h1:0": "typed before the upgrade" },
        quiz: emptyQuiz,
      }),
    );

    expect(loadSession([cs]).drafts).toEqual({
      "note:cs1/f1#h1:0": { body: "typed before the upgrade", anchor: null },
    });
  });

  it("counts an anchored draft as progress", () => {
    const cs = makeChangeset();
    saveSession(initialState([cs]), {
      "user:cs1/f1#h1:0:c1": { body: "typed something", anchor: draftAnchor("cs1/f1.ts") },
    });

    expect(hasProgress(peekSession()!)).toBe(true);
  });
});

// ── empty / unusable changeset boot path ──────────────────────────────────

describe("persist v9 — empty / unusable changeset boot path", () => {
  it("returns empty hydration when the only changeset has no files", () => {
    const emptyCs: ChangeSet = { ...makeChangeset(), id: "wt-clean", files: [] };
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 9,
        cursor: { changesetId: "wt-clean", fileId: "x", hunkId: "y", lineIdx: 0 },
        dismissedGuides: [],
        drafts: {},
        quiz: emptyQuiz,
      }),
    );

    expect(() => loadSession([emptyCs])).not.toThrow();
    expect(loadSession([emptyCs])).toEqual({ state: null, drafts: {} });
  });

  it("returns empty hydration when the only file has no hunks", () => {
    const cs: ChangeSet = {
      ...makeChangeset(),
      files: [{ id: "cs1/f1", path: "cs1/f1.ts", language: "ts", status: "modified", hunks: [] }],
    };
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 9,
        cursor: { changesetId: "cs1", fileId: "cs1/f1", hunkId: "missing", lineIdx: 0 },
        dismissedGuides: [],
        drafts: {},
        quiz: emptyQuiz,
      }),
    );

    expect(() => loadSession([cs])).not.toThrow();
    expect(loadSession([cs])).toEqual({ state: null, drafts: {} });
  });

  it("falls back to the first hunk-bearing file when the persisted cursor is unresolvable", () => {
    const cs: ChangeSet = {
      ...makeChangeset(),
      files: [
        { id: "cs1/img.png", path: "img.png", language: "text", status: "added", hunks: [] },
        makeFile("cs1/text.ts", [makeHunk("cs1/text.ts#h1")]),
      ],
    };
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 9,
        cursor: { changesetId: "cs1", fileId: "cs1/gone", hunkId: "gone", lineIdx: 0 },
        dismissedGuides: [],
        drafts: {},
        quiz: emptyQuiz,
      }),
    );

    const hydrated = loadSession([cs]);
    expect(hydrated.state).not.toBeNull();
    expect(hydrated.state?.cursor.fileId).toBe("cs1/text.ts");
    expect(hydrated.state?.cursor.hunkId).toBe("cs1/text.ts#h1");
  });
});

// ── legacy v8 fallback for the surviving slices ───────────────────────────
// First boot after the upgrade: no v9 snapshot yet, but a v8 blob exists.
// Cursor / dismissals / drafts / quiz must carry so the in-flight review
// resumes exactly where it was. (Progress slices go through
// readLegacyProgress + the server seed instead.)

describe("persist v9 — legacy v8 fallback", () => {
  it("hydrates the surviving slices from the legacy blob when no v9 exists", () => {
    const cs = makeChangeset();
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify(
        legacySnapshot({
          cursor: { changesetId: "cs1", fileId: "cs1/f1", hunkId: "cs1/f1#h1", lineIdx: 2 },
          dismissedGuides: ["guide-a"],
          drafts: { "note:cs1/f1#h1:0": "legacy draft" },
        }),
      ),
    );

    const hydrated = loadSession([cs]);
    expect(hydrated.state).not.toBeNull();
    expect(hydrated.state!.cursor.lineIdx).toBe(2);
    expect(hydrated.state!.dismissedGuides).toEqual(new Set(["guide-a"]));
    expect(hydrated.drafts).toEqual({
      "note:cs1/f1#h1:0": { body: "legacy draft", anchor: null },
    });
  });

  it("re-keys the legacy cursor onto new ids when its hunk content survives", () => {
    const csOld = csOf("wt-dirty:aaa", { "a.ts": ["a1", "a2", "a3"] });
    const oldHunk = csOld.files[0].hunks[0];
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify(
        legacySnapshot({
          cursor: {
            changesetId: "wt-dirty:aaa",
            fileId: "wt-dirty:aaa/a.ts",
            hunkId: "wt-dirty:aaa/a.ts#h1",
            lineIdx: 2,
          },
          hunkKeys: { "wt-dirty:aaa/a.ts#h1": hunkContentKey("a.ts", oldHunk.lines) },
        }),
      ),
    );

    const csNew = csOf("wt-dirty:bbb", { "a.ts": ["a1", "a2", "a3"] });
    const hydrated = loadSession([csNew]);
    expect(hydrated.state?.cursor).toEqual({
      changesetId: "wt-dirty:bbb",
      fileId: "wt-dirty:bbb/a.ts",
      hunkId: "wt-dirty:bbb/a.ts#h1",
      lineIdx: 2,
    });
  });

  it("is ignored once a v9 snapshot exists — v9 wins", () => {
    const cs = makeChangeset();
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify(legacySnapshot({ drafts: { "note:cs1/f1#h1:0": "stale" } })),
    );
    saveSession(initialState([cs]), {
      "note:cs1/f1#h1:0": { body: "current", anchor: null },
    });

    const hydrated = loadSession([cs]);
    expect(hydrated.drafts).toEqual({
      "note:cs1/f1#h1:0": { body: "current", anchor: null },
    });
  });
});

// ── readLegacyProgress (the Q-E5 seed source) ─────────────────────────────

describe("readLegacyProgress", () => {
  it("returns null when there is no legacy blob", () => {
    expect(readLegacyProgress([makeChangeset()])).toBeNull();
  });

  it("returns progress slices resolved against the loaded changesets", () => {
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify(
        legacySnapshot({
          readLines: { "cs1/f1#h1": [0, 1] },
          reviewedFiles: ["cs1/f1"],
          reviewedChangesets: { cs1: ["wt:aaa:-"], "cs-elsewhere": ["tok"] },
        }),
      ),
    );

    const legacy = readLegacyProgress([makeChangeset()]);
    expect(legacy).not.toBeNull();
    expect(legacy!.readLines["cs1/f1#h1"]).toEqual(new Set([0, 1]));
    expect(legacy!.reviewedFiles).toEqual(new Set(["cs1/f1"]));
    // Kept verbatim, including entries for changesets not currently loaded —
    // the seed bridge slices per changeset itself.
    expect(legacy!.reviewedChangesets).toEqual({
      cs1: ["wt:aaa:-"],
      "cs-elsewhere": ["tok"],
    });
  });

  it("re-keys read lines and reviewed files onto same-content hunks under new ids", () => {
    const csOld = csOf("wt-dirty:aaa", {
      "a.ts": ["a1", "a2", "a3"],
      "b.ts": ["b1", "b2", "b3"],
    });
    const keyOf = (path: string) =>
      hunkContentKey(path, csOld.files.find((f) => f.path === path)!.hunks[0].lines);
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify(
        legacySnapshot({
          readLines: {
            "wt-dirty:aaa/a.ts#h1": [0, 1, 2],
            "wt-dirty:aaa/b.ts#h1": [0, 1, 2],
          },
          hunkKeys: {
            "wt-dirty:aaa/a.ts#h1": keyOf("a.ts"),
            "wt-dirty:aaa/b.ts#h1": keyOf("b.ts"),
          },
        }),
      ),
    );

    // New load after an edit to b.ts only — all ids churned.
    const csNew = csOf("wt-dirty:bbb", {
      "a.ts": ["a1", "a2", "a3"],
      "b.ts": ["b1", "EDITED", "b3"],
    });
    const legacy = readLegacyProgress([csNew]);
    expect(legacy!.readLines["wt-dirty:bbb/a.ts#h1"]).toEqual(new Set([0, 1, 2]));
    expect(legacy!.readLines["wt-dirty:bbb/b.ts#h1"]).toBeUndefined();
  });
});

// ── peekLegacyResume ──────────────────────────────────────────────────────

describe("peekLegacyResume", () => {
  it("returns null with no legacy blob", () => {
    expect(peekLegacyResume()).toBeNull();
  });

  it("returns null when the legacy blob shows no real engagement", () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(legacySnapshot()));
    expect(peekLegacyResume()).toBeNull();
  });

  it("returns the legacy cursor when the blob shows progress", () => {
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify(legacySnapshot({ reviewedFiles: ["cs1/f1"] })),
    );
    expect(peekLegacyResume()).toEqual({
      cursor: { changesetId: "cs1", fileId: "cs1/f1", hunkId: "cs1/f1#h1", lineIdx: 0 },
    });
  });
});

// ── clearSession ──────────────────────────────────────────────────────────

describe("clearSession", () => {
  it("removes the v9 snapshot AND the legacy blob (reset must not resurrect via the seed bridge)", () => {
    saveSession(initialState([makeChangeset()]), {});
    localStorage.setItem(LEGACY_KEY, JSON.stringify(legacySnapshot()));

    clearSession();

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
  });
});
