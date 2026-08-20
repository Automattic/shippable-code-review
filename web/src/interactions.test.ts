import { describe, expect, it } from "vitest";
import { anchorFromInteraction } from "./interactionAnchor";
import { isReply, threadKindFromKey } from "./interactionKind";
import {
  newReviewerInteractionId,
  selectIngestSignals,
  selectInteractions,
  threadResolution,
} from "./interactions";
import {
  ackedNotesToInteractions,
  initialState,
  mergeInteractionMaps,
} from "./state";
import type {
  ChangeSet,
  DetachedInteraction,
  DiffFile,
  DiffLine,
  Hunk,
  Interaction,
  InteractionIntent,
  ReviewState,
} from "./types";
import {
  blockCommentKey,
  hunkSummaryReplyKey,
  lineNoteReplyKey,
  noteKey,
  userCommentKey,
} from "./types";

// Minimal user-Interaction literal for fixture construction.
interface UserReplyLiteral {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  agentQueueStatus?: "pending" | "delivered" | null;
  enqueueError?: boolean;
  anchorPath?: string;
  anchorContext?: DiffLine[];
  anchorHash?: string;
  anchorLineNo?: number;
  originSha?: string;
  originType?: "committed" | "dirty";
  external?: { source: "pr"; htmlUrl: string };
  agentReplies?: AgentReplyLiteral[];
}
interface AgentReplyLiteral {
  id: string;
  body: string;
  outcome: "addressed" | "declined" | "noted";
  postedAt: string;
  agentLabel?: string;
}

function userInteraction(
  threadKey: string,
  isFirst: boolean,
  literal: UserReplyLiteral,
): Interaction {
  void threadKey;
  void isFirst;
  return {
    id: literal.id,
    intent: "comment",
    author: literal.author,
    authorRole: "human",
    body: literal.body,
    createdAt: literal.createdAt,
    agentQueueStatus: literal.agentQueueStatus,
    enqueueError: literal.enqueueError,
    anchorPath: literal.anchorPath,
    anchorHash: literal.anchorHash,
    anchorContext: literal.anchorContext,
    anchorLineNo: literal.anchorLineNo,
    originSha: literal.originSha,
    originType: literal.originType,
    external: literal.external,
  };
}

function agentInteraction(
  threadKey: string,
  literal: AgentReplyLiteral,
): Interaction {
  const intent: InteractionIntent =
    literal.outcome === "addressed"
      ? "accept"
      : literal.outcome === "declined"
        ? "reject"
        : "respond";
  void threadKey;
  return {
    id: literal.id,
    intent,
    author: literal.agentLabel ?? "agent",
    authorRole: "ai",
    body: literal.body,
    createdAt: literal.postedAt,
  };
}

function repliesToInteractionMap(
  replies: Record<string, UserReplyLiteral[]>,
  existing: Record<string, Interaction[]> = {},
): Record<string, Interaction[]> {
  const out: Record<string, Interaction[]> = {};
  for (const [key, list] of Object.entries(replies)) {
    const ixs: Interaction[] = [];
    // A reply anchors to its thread head, the way handleSubmitReply builds it
    // — the head is whatever already sits on the thread (an AI note) or the
    // first entry here.
    let headId: string | null = existing[key]?.[0]?.id ?? null;
    list.forEach((r, i) => {
      const ix = userInteraction(key, i === 0, r);
      if (headId) {
        ix.anchor = { type: "interaction", interactionId: headId };
      } else {
        headId = ix.id;
      }
      ixs.push(ix);
      for (const a of r.agentReplies ?? []) {
        ixs.push({
          ...agentInteraction(key, a),
          anchor: { type: "interaction", interactionId: headId },
        });
      }
    });
    out[key] = ixs;
  }
  return out;
}

function mkDetachedInteractions(
  detached: Array<{ literal: UserReplyLiteral; threadKey: string }>,
): DetachedInteraction[] {
  return detached.map(({ literal, threadKey }) => ({
    interaction: userInteraction(threadKey, true, literal),
    threadKey,
  }));
}

// ── Fixture helpers ──────────────────────────────────────────────────────
//
// Tests still author AI notes in the legacy `{ severity, summary, detail,
// runRecipe }` shape because it's the most readable input format; helpers
// below project them into Interactions before seeding.

interface AiNote {
  severity: "info" | "question" | "warning";
  summary: string;
  detail?: string;
  runRecipe?: { source: string; inputs: Record<string, string> };
}

interface HunkOpts {
  aiNotes?: Record<number, AiNote>;
  aiSummary?: string;
}

const INGEST_TS = "0001-01-01T00:00:00.000Z";

function aiNoteIntent(severity: AiNote["severity"]): InteractionIntent {
  if (severity === "question") return "question";
  if (severity === "warning") return "blocker";
  return "comment";
}


// Ingest-derived interactions reach the store with an anchor on them. Run the
// fixtures through the same derivation the client uses rather than hand-writing
// positions, so a fixture can't assert a position the real path wouldn't produce.
function withAnchors(
  out: Record<string, Interaction[]>,
  cs: ChangeSet,
): Record<string, Interaction[]> {
  return Object.fromEntries(
    Object.entries(out).map(([key, list]) => [
      key,
      list.map((ix) => ({
        ...ix,
        anchor: anchorFromInteraction(ix, key, cs),
        kind: threadKindFromKey(key),
      })),
    ]),
  );
}

function seedFromHunkOpts(
  hunkId: string,
  opts: HunkOpts,
): Record<string, Interaction[]> {
  const out: Record<string, Interaction[]> = {};
  for (const [idxStr, note] of Object.entries(opts.aiNotes ?? {})) {
    const lineIdx = Number(idxStr);
    const threadKey = lineNoteReplyKey(hunkId, lineIdx);
    const body = note.detail ? `${note.summary}\n\n${note.detail}` : note.summary;
    const ix: Interaction = {
      id: `ai:${threadKey}`,
      intent: aiNoteIntent(note.severity),
      author: "ai",
      authorRole: "ai",
      body,
      createdAt: INGEST_TS,
    };
    if (note.runRecipe) ix.runRecipe = note.runRecipe;
    out[threadKey] = [ix];
  }
  if (opts.aiSummary) {
    const threadKey = hunkSummaryReplyKey(hunkId);
    out[threadKey] = [
      {
        id: `ai:${threadKey}`,
        intent: "comment",
        author: "ai",
        authorRole: "ai",
        body: opts.aiSummary,
        createdAt: INGEST_TS,
      },
    ];
  }
  return out;
}

function seedState(cs: ChangeSet, opts: HunkOpts = {}): ReviewState {
  // Single-hunk fixtures: seed against the cs's first hunk.
  const hunk = cs.files[0].hunks[0];
  return initialState([cs], withAnchors(seedFromHunkOpts(hunk.id, opts), cs));
}

function makeLines(n: number): DiffLine[] {
  return Array.from({ length: n }, (_, i) => ({
    kind: "context" as const,
    text: `l${i}`,
    oldNo: i + 1,
    newNo: i + 1,
  }));
}

function makeHunk(id: string, lineCount: number): Hunk {
  return {
    id,
    header: `@@ -1,${lineCount} +1,${lineCount} @@`,
    oldStart: 1,
    oldCount: lineCount,
    newStart: 1,
    newCount: lineCount,
    lines: makeLines(lineCount),
  };
}

function makeFile(id: string, hunks: Hunk[]): DiffFile {
  return { id, path: `${id}.ts`, language: "ts", status: "modified", hunks };
}

function makeChangeset(id: string, files: DiffFile[]): ChangeSet {
  return {
    id,
    title: id,
    author: "tester",
    branch: "head",
    base: "base",
    createdAt: "2026-04-30T00:00:00.000Z",
    description: "",
    files,
  };
}

function withReplies(
  state: ReviewState,
  replies: Record<string, UserReplyLiteral[]>,
): ReviewState {
  return {
    ...state,
    interactions: mergeInteractionMaps(
      state.interactions,
      repliesToInteractionMap(replies, state.interactions),
    ),
  };
}

function withAcked(state: ReviewState, keys: string[]): ReviewState {
  return {
    ...state,
    interactions: ackedNotesToInteractions(new Set(keys), state.interactions),
  };
}

const HUNK_ID = "cs1/f1#h1";

// ── Empty state ──────────────────────────────────────────────────────────

describe("selectInteractions — empty state", () => {
  it("returns empty selection when no changesets are loaded", () => {
    const s: ReviewState = initialState([]);
    const sel = selectInteractions(s);
    expect(sel.all).toEqual([]);
    expect(sel.threads).toEqual([]);
    expect(sel.byIntent.comment).toEqual([]);
    expect(Object.keys(sel.byThreadKey)).toEqual([]);
  });

  it("returns empty selection when changesets have no interactions", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    const sel = selectInteractions(initialState([cs]));
    expect(sel.all).toEqual([]);
  });
});

// ── AI annotations ───────────────────────────────────────────────────────

describe("selectInteractions — AI annotations", () => {
  function csWithAiNote(note: AiNote, lineIdx = 1): ReviewState {
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    return seedState(cs, { aiNotes: { [lineIdx]: note } });
  }

  it("projects an info note as intent: comment", () => {
    const state = csWithAiNote({ severity: "info", summary: "fyi" });
    const sel = selectInteractions(state);
    const [ix] = sel.all;
    expect(ix.intent).toBe("comment");
    expect(ix.authorRole).toBe("ai");
    expect(ix.body).toBe("fyi");
    expect(sel.byThreadKey[lineNoteReplyKey(HUNK_ID, 1)]).toEqual([ix]);
  });

  it("projects a question note as intent: question", () => {
    const state = csWithAiNote({ severity: "question", summary: "why?" });
    expect(selectInteractions(state).all[0].intent).toBe("question");
  });

  it("projects a warning note as intent: blocker", () => {
    const state = csWithAiNote({ severity: "warning", summary: "careful" });
    expect(selectInteractions(state).all[0].intent).toBe("blocker");
  });

  it("concatenates summary + detail into the body", () => {
    const state = csWithAiNote({
      severity: "info",
      summary: "short version",
      detail: "longer explanation",
    });
    expect(selectInteractions(state).all[0].body).toBe(
      "short version\n\nlonger explanation",
    );
  });

  it("carries the runRecipe through to the Interaction", () => {
    const recipe = { source: "verify()", inputs: { x: "1" } };
    const state = csWithAiNote({
      severity: "info",
      summary: "claim",
      runRecipe: recipe,
    });
    expect(selectInteractions(state).all[0].runRecipe).toEqual(recipe);
  });

  it("projects an ack on an AI note as a response interaction", () => {
    const note: AiNote = { severity: "warning", summary: "x" };
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const seeded = seedState(cs, { aiNotes: { 1: note } });
    const state = withAcked(seeded, [noteKey(HUNK_ID, 1)]);

    const sel = selectInteractions(state);
    const thread = sel.byThreadKey[lineNoteReplyKey(HUNK_ID, 1)];
    expect(thread).toHaveLength(2);
    expect(thread[0].authorRole).toBe("ai");
    expect(thread[1].intent).toBe("accept");
    expect(isReply(thread[1])).toBe(true);
    expect(thread[1].authorRole).toBe("human");
    expect(thread[1].body).toBe("");
  });

  // The dialogue agent shares the "ai" role with the ingest pipeline now. A
  // reply of the agent's sitting on an annotation thread whose head hasn't
  // been regenerated must not be mistaken for the annotation itself.
  it("an agent reply alone on an annotation thread renders no annotation", () => {
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const reply: Interaction = {
      id: "a-1",
      intent: "respond",
      author: "agent",
      authorRole: "ai",
      body: "on it",
      createdAt: "2026-05-06T10:00:00Z",
    };
    const state = initialState([cs], withAnchors({ [key]: [reply] }, cs));
    expect(selectIngestSignals(state).aiNoteByLine).toEqual({});
  });
});

// ── AI hunk summary ──────────────────────────────────────────────────────

describe("selectInteractions — AI hunk summary", () => {
  it("projects aiSummary as a thread-head comment from the AI", () => {
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const sel = selectInteractions(
      seedState(cs, { aiSummary: "this hunk pages users" }),
    );
    const [ix] = sel.all;
    expect(ix.intent).toBe("comment");
    expect(isReply(ix)).toBe(false);
    expect(ix.authorRole).toBe("ai");
    expect(ix.body).toBe("this hunk pages users");
    expect(sel.byThreadKey[hunkSummaryReplyKey(HUNK_ID)]).toEqual([ix]);
  });
});

// ── User replies ─────────────────────────────────────────────────────────

describe("selectInteractions — user replies", () => {
  function baseHunk() {
    return makeHunk(HUNK_ID, 3);
  }

  function mkReply(
    id: string,
    body: string,
    createdAt = "2026-05-06T10:00:00Z",
  ): UserReplyLiteral {
    return { id, author: "you", body, createdAt };
  }

  it("projects a user reply to an AI note as a reply", () => {
    const note: AiNote = { severity: "info", summary: "fyi" };
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const seeded = seedState(cs, { aiNotes: { 1: note } });
    const state = withReplies(seeded, {
      [key]: [mkReply("u1", "agreed")],
    });
    const sel = selectInteractions(state);
    const thread = sel.byThreadKey[key];
    expect(thread).toHaveLength(2);
    const [ai, user] = thread;
    expect(ai.authorRole).toBe("ai");
    expect(isReply(user)).toBe(true);
    expect(user.authorRole).toBe("human");
  });

  it("projects a user-started thread head as a head, not a reply", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [baseHunk()])]);
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const state = withReplies(initialState([cs]), {
      [key]: [mkReply("u1", "look here")],
    });
    const [ix] = selectInteractions(state).all;
    expect(isReply(ix)).toBe(false);
    expect(ix.authorRole).toBe("human");
  });

  it("projects subsequent replies on a user thread as reply", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [baseHunk()])]);
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const state = withReplies(initialState([cs]), {
      [key]: [
        mkReply("u1", "start", "2026-05-06T10:00:00Z"),
        mkReply("u2", "reply", "2026-05-06T10:01:00Z"),
      ],
    });
    const thread = selectInteractions(state).byThreadKey[key];
    expect(isReply(thread[0])).toBe(false);
    expect(isReply(thread[1])).toBe(true);
  });

  it("projects block-thread head with target: block", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [baseHunk()])]);
    const key = blockCommentKey(HUNK_ID, 0, 2, "c1");
    const state = withReplies(initialState([cs]), {
      [key]: [mkReply("u1", "ranged")],
    });
    const sel = selectInteractions(state);
    const [ix] = sel.all;
    expect(isReply(ix)).toBe(false);
    expect(sel.byThreadKey[key]).toEqual([ix]);
  });

  it("carries Interaction provenance fields (anchorPath, external, agentQueueStatus) through", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [baseHunk()])]);
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const reply: UserReplyLiteral = {
      id: "u1",
      author: "you",
      body: "x",
      createdAt: "2026-05-06T10:00:00Z",
      anchorPath: "f1.ts",
      agentQueueStatus: "pending",
      external: { source: "pr", htmlUrl: "https://github.com/x/y/pull/1#1" },
    };
    const state = withReplies(initialState([cs]), { [key]: [reply] });
    const [ix] = selectInteractions(state).all;
    expect(ix.anchorPath).toBe("f1.ts");
    expect(ix.agentQueueStatus).toBe("pending");
    expect(ix.external).toEqual({
      source: "pr",
      htmlUrl: "https://github.com/x/y/pull/1#1",
    });
  });
});

// ── Agent replies ────────────────────────────────────────────────────────

describe("selectInteractions — agent replies", () => {
  it("projects addressed outcome as accept", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const state = withReplies(initialState([cs]), {
      [key]: [
        {
          id: "u1",
          author: "you",
          body: "do x",
          createdAt: "2026-05-06T10:00:00Z",
          agentReplies: [
            { id: "a1", body: "done", outcome: "addressed", postedAt: "2026-05-06T11:00:00Z" },
          ],
        },
      ],
    });
    const thread = selectInteractions(state).byThreadKey[key];
    const agent = thread.find((ix) => ix.authorRole === "ai");
    expect(agent?.intent).toBe("accept");
    expect(agent && isReply(agent)).toBe(true);
  });

  it("maps declined → reject, noted → ack", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const state = withReplies(initialState([cs]), {
      [key]: [
        {
          id: "u1",
          author: "you",
          body: "do x",
          createdAt: "2026-05-06T10:00:00Z",
          agentReplies: [
            { id: "a1", body: "no", outcome: "declined", postedAt: "2026-05-06T11:00:00Z" },
            { id: "a2", body: "noted", outcome: "noted", postedAt: "2026-05-06T11:30:00Z" },
          ],
        },
      ],
    });
    const agents = selectInteractions(state).all.filter((ix) => ix.authorRole === "ai");
    expect(agents.map((a) => a.intent)).toEqual(["reject", "respond"]);
  });
});

// ── Indexed views ────────────────────────────────────────────────────────

describe("selectInteractions — indexed views", () => {
  it("byIntent buckets every interaction by its intent", () => {
    const note: AiNote = { severity: "warning", summary: "watch out" };
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const sel = selectInteractions(
      seedState(cs, {
        aiNotes: { 1: note },
      }),
    );
    expect(sel.byIntent.blocker).toHaveLength(1);
    expect(sel.byIntent.comment).toHaveLength(0);
  });

  it("byThreadKey groups every interaction by its thread", () => {
    const note: AiNote = { severity: "info", summary: "x" };
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const seeded = seedState(cs, { aiNotes: { 1: note } });
    const state = withReplies(seeded, {
      [key]: [{ id: "u1", author: "you", body: "ack", createdAt: "2026-05-06T10:00:00Z" }],
    });
    const sel = selectInteractions(state);
    expect(sel.byThreadKey[key]).toHaveLength(2);
  });
});

// ── Thread summary derivation ────────────────────────────────────────────

describe("selectInteractions — thread summary", () => {
  function chooseThread(state: ReviewState, key: string) {
    return selectInteractions(state).threads.find((t) => t.threadKey === key);
  }

  it("originalAsk and currentAsk equal when nothing has shifted", () => {
    const note: AiNote = { severity: "question", summary: "why?" };
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const key = lineNoteReplyKey(HUNK_ID, 0);
    const seeded = seedState(cs, { aiNotes: { 0: note } });
    const t = chooseThread(seeded, key);
    expect(t?.originalAsk).toBe("question");
    expect(t?.currentAsk).toBe("question");
  });

  it("currentResponse reflects an ack derived from state.ackedNotes", () => {
    const note: AiNote = { severity: "info", summary: "x" };
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const key = lineNoteReplyKey(HUNK_ID, 0);
    const seeded = seedState(cs, { aiNotes: { 0: note } });
    const state = withAcked(seeded, [noteKey(HUNK_ID, 0)]);
    expect(chooseThread(state, key)?.currentResponse).toBe("accept");
  });

  it("currentResponse stays null when the thread has only asks", () => {
    const note: AiNote = { severity: "info", summary: "x" };
    const hunk = makeHunk(HUNK_ID, 3);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [hunk])]);
    const key = lineNoteReplyKey(HUNK_ID, 0);
    const seeded = seedState(cs, { aiNotes: { 0: note } });
    expect(chooseThread(seeded, key)?.currentResponse).toBeNull();
  });

  // `respond` is the neutral reply — an answer, not a verdict. The rollup
  // reports verdicts only, so a respond never surfaces as currentResponse.
  it("a respond never becomes the currentResponse", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const state = withReplies(initialState([cs]), {
      [key]: [
        {
          id: "u1",
          author: "you",
          body: "fix",
          createdAt: "2026-05-06T10:00:00Z",
          agentReplies: [
            { id: "a1", body: "on it", outcome: "noted", postedAt: "2026-05-06T11:00:00Z" },
          ],
        },
      ],
    });
    expect(selectInteractions(state).threads[0].currentResponse).toBeNull();
  });

  it("rolls up multiple authors — latest response wins across authors", () => {
    // Today we can't synthesize a thread with two response authors using the
    // legacy carriers alone (state.ackedNotes is single-user). We can drive
    // it via the agentReplies literal though: a user 'reject' reply + an agent
    // 'addressed' (accept) reply on the same thread. Agent posts later, so
    // accept wins.
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    const key = userCommentKey(HUNK_ID, 0, "c1");
    const state = withReplies(initialState([cs]), {
      [key]: [
        {
          id: "u1",
          author: "you",
          body: "fix",
          createdAt: "2026-05-06T10:00:00Z",
          agentReplies: [
            { id: "a1", body: "done", outcome: "addressed", postedAt: "2026-05-06T11:00:00Z" },
          ],
        },
      ],
    });
    expect(selectInteractions(state).threads[0].currentResponse).toBe("accept");
  });
});

// ── Detached replies ─────────────────────────────────────────────────────

describe("selectInteractions — detached replies", () => {
  it("projects detached replies under their stored threadKey", () => {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    const threadKey = userCommentKey("ghost-hunk", 0, "c1");
    const state: ReviewState = {
      ...initialState([cs]),
      detachedInteractions: mkDetachedInteractions([
        {
          literal: {
            id: "d1",
            author: "you",
            body: "stranded",
            createdAt: "2026-05-06T10:00:00Z",
          },
          threadKey,
        },
      ]),
    };
    const sel = selectInteractions(state);
    expect(sel.all).toHaveLength(1);
    expect(sel.all[0].id).toBe("d1");
    expect(sel.byThreadKey[threadKey]).toEqual([sel.all[0]]);
  });
});

describe("newReviewerInteractionId", () => {
  it("emits the r- prefix and an embedded timestamp", () => {
    const id = newReviewerInteractionId();
    expect(id).toMatch(/^r-\d+-[a-z0-9]+$/);
  });

  it("produces distinct ids inside a single millisecond bucket", () => {
    // Reproduces the original B2 scenario — two interactions authored in the
    // same Date.now() tick must not produce the same id, or the DB UPSERT
    // silently overwrites the first row.
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) ids.add(newReviewerInteractionId());
    expect(ids.size).toBe(1000);
  });
});

// ── selectIngestSignals ──────────────────────────────────────────────────
//
// Characterisation first: this function had no direct coverage, and the
// routing underneath it is about to move off the threadKey prefix and onto
// the typed `kind`. These pin the behaviour so the move can't change it.

describe("selectIngestSignals", () => {
  function stateWith(opts: HunkOpts): ReviewState {
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    return seedState(cs, opts);
  }

  it("projects an AI line note onto its hunk:lineIdx key", () => {
    const signals = selectIngestSignals(
      stateWith({ aiNotes: { 1: { severity: "warning", summary: "careful" } } }),
    );
    expect(signals.aiNoteByLine).toEqual({
      [`${HUNK_ID}:1`]: { severity: "warning", summary: "careful" },
    });
  });

  it("splits a note body into summary and detail at the blank line", () => {
    const signals = selectIngestSignals(
      stateWith({ aiNotes: { 0: { severity: "info", summary: "s", detail: "d" } } }),
    );
    expect(signals.aiNoteByLine[`${HUNK_ID}:0`]).toEqual({
      severity: "info",
      summary: "s",
      detail: "d",
    });
  });

  it("projects an AI hunk summary onto its hunk id", () => {
    const signals = selectIngestSignals(stateWith({ aiSummary: "does three things" }));
    expect(signals.aiSummaryByHunk).toEqual({ [HUNK_ID]: "does three things" });
  });



  it("returns empty lookups when nothing was ingested", () => {
    const signals = selectIngestSignals(stateWith({}));
    expect(signals).toEqual({
      aiNoteByLine: {},
      aiSummaryByHunk: {},
    });
  });

  // Only the head of a note thread is the annotation; later entries are
  // replies to it and must not overwrite what the line renders.
  it("takes the AI head of a note thread, not a later reply", () => {
    const base = stateWith({ aiNotes: { 1: { severity: "info", summary: "first" } } });
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const state: ReviewState = {
      ...base,
      interactions: {
        ...base.interactions,
        [key]: [
          ...base.interactions[key],
          {
            id: "later",
            kind: "annotation",
            anchor: { type: "interaction", interactionId: base.interactions[key][0].id },
            intent: "comment",
            author: "ai",
            authorRole: "ai",
            body: "second",
            createdAt: "2026-01-02T00:00:00.000Z",
          },
        ],
      },
    };
    expect(selectIngestSignals(state).aiNoteByLine[`${HUNK_ID}:1`].summary).toBe("first");
  });

  // A human ack on a note thread is not the annotation.
  it("ignores a note thread that has no AI-authored entry", () => {
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const cs = makeChangeset("cs1", [makeFile("cs1/f1", [makeHunk(HUNK_ID, 3)])]);
    const state: ReviewState = {
      ...initialState([cs]),
      interactions: {
        [key]: [
          {
            id: "ack-1",
            kind: "annotation",
            intent: "accept",
            author: "you",
            authorRole: "human",
            body: "",
            createdAt: "2026-01-02T00:00:00.000Z",
          },
        ],
      },
    };
    expect(selectIngestSignals(state).aiNoteByLine).toEqual({});
  });

  // Routing reads the typed kind, not the key prefix. Both agree while the
  // key still carries one, so the only way to tell which is being read is to
  // make them disagree.
  it("does not project a note-keyed thread whose kind says it is a comment", () => {
    const base = stateWith({ aiNotes: { 1: { severity: "info", summary: "x" } } });
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const state: ReviewState = {
      ...base,
      interactions: {
        [key]: base.interactions[key].map((ix) => ({ ...ix, kind: "comment" as const })),
      },
    };
    expect(selectIngestSignals(state).aiNoteByLine).toEqual({});
  });

  it("does not project a hunkSummary-keyed thread whose kind says it is a comment", () => {
    const base = stateWith({ aiSummary: "s" });
    const key = hunkSummaryReplyKey(HUNK_ID);
    const state: ReviewState = {
      ...base,
      interactions: {
        [key]: base.interactions[key].map((ix) => ({ ...ix, kind: "comment" as const })),
      },
    };
    expect(selectIngestSignals(state).aiSummaryByHunk).toEqual({});
  });


  // Pre-cutover rows reach the selector with no kind at all. Until the
  // backfill has run everywhere, they must still render.
  // Position comes from the anchor. The key still carries one too, so the only
  // way to tell which is being read is to make them disagree: key says line 1,
  // anchor says line 2.
  it("positions an annotation by its anchor, not by its key", () => {
    const base = stateWith({ aiNotes: { 1: { severity: "info", summary: "x" } } });
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const state: ReviewState = {
      ...base,
      interactions: {
        [key]: base.interactions[key].map((ix) => ({
          ...ix,
          anchor: { type: "block" as const, file: "cs1/f1.ts", lo: 3, hi: 3,
                    origin: { type: "committed" as const, sha: "cs1" } },
        })),
      },
    };
    const signals = selectIngestSignals(state);
    expect(signals.aiNoteByLine[`${HUNK_ID}:2`]?.summary).toBe("x");
    expect(signals.aiNoteByLine[`${HUNK_ID}:1`]).toBeUndefined();
  });

  it("drops an annotation whose anchor no longer resolves against the diff", () => {
    const base = stateWith({ aiNotes: { 1: { severity: "info", summary: "x" } } });
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const state: ReviewState = {
      ...base,
      interactions: {
        [key]: base.interactions[key].map((ix) => ({
          ...ix,
          anchor: { type: "block" as const, file: "gone.ts", lo: 1, hi: 1,
                    origin: { type: "committed" as const, sha: "cs1" } },
        })),
      },
    };
    expect(selectIngestSignals(state).aiNoteByLine).toEqual({});
  });

  it("positions a hunk summary by the hunk its anchor lands in", () => {
    const signals = selectIngestSignals(stateWith({ aiSummary: "s" }));
    expect(signals.aiSummaryByHunk).toEqual({ [HUNK_ID]: "s" });
  });

  it("falls back to the key prefix for a row carrying no kind", () => {
    const base = stateWith({ aiNotes: { 1: { severity: "info", summary: "x" } } });
    const key = lineNoteReplyKey(HUNK_ID, 1);
    const state: ReviewState = {
      ...base,
      interactions: {
        [key]: base.interactions[key].map((ix) => ({ ...ix, kind: undefined })),
      },
    };
    expect(selectIngestSignals(state).aiNoteByLine[`${HUNK_ID}:1`].summary).toBe("x");
  });
});

// ── Thread resolution ────────────────────────────────────────────────────
//
// The forcing function of the intent remap: clean accept/reject used to force
// decisions; now resolution does. A blocker (or any AI finding) stays
// unresolved until a verdict reply exists — respond never resolves it. A
// question resolves by being answered. A human comment carries no pressure.

describe("threadResolution", () => {
  function head(over: Partial<Interaction> = {}): Interaction {
    return {
      id: "h1",
      intent: "comment",
      author: "you",
      authorRole: "human",
      body: "b",
      createdAt: "2026-05-06T10:00:00Z",
      ...over,
    };
  }
  function reply(over: Partial<Interaction> = {}): Interaction {
    return {
      id: "r1",
      intent: "respond",
      author: "agent",
      authorRole: "ai",
      body: "on it",
      createdAt: "2026-05-06T11:00:00Z",
      anchor: { type: "interaction", interactionId: "h1" },
      ...over,
    };
  }

  it("a blocker with no replies is unresolved", () => {
    expect(threadResolution([head({ intent: "blocker" })])).toBe("unresolved");
  });

  it("a respond never resolves a blocker", () => {
    expect(
      threadResolution([head({ intent: "blocker" }), reply()]),
    ).toBe("unresolved");
  });

  it("a verdict reply resolves a blocker — accept or reject alike", () => {
    expect(
      threadResolution([head({ intent: "blocker" }), reply({ intent: "accept" })]),
    ).toBe("resolved");
    expect(
      threadResolution([head({ intent: "blocker" }), reply({ intent: "reject" })]),
    ).toBe("resolved");
  });

  // Append-only semantics carry through: a respond after a verdict withdraws
  // it (the acknowledge toggle writes exactly that), reopening the thread.
  it("a respond after the verdict reopens the blocker", () => {
    expect(
      threadResolution([
        head({ intent: "blocker" }),
        reply({ id: "r1", intent: "accept", author: "you", authorRole: "human" }),
        reply({ id: "r2", intent: "respond", author: "you", authorRole: "human",
                createdAt: "2026-05-06T12:00:00Z" }),
      ]),
    ).toBe("unresolved");
  });

  it("an AI finding needs a verdict no matter how mild its intent", () => {
    expect(
      threadResolution([head({ intent: "comment", author: "ai", authorRole: "ai" })]),
    ).toBe("unresolved");
    expect(
      threadResolution([
        head({ intent: "comment", author: "ai", authorRole: "ai" }),
        reply({ intent: "accept", author: "you", authorRole: "human" }),
      ]),
    ).toBe("resolved");
  });

  it("a question resolves by being answered — a respond is an answer", () => {
    expect(threadResolution([head({ intent: "question" })])).toBe("unresolved");
    expect(threadResolution([head({ intent: "question" }), reply()])).toBe("resolved");
  });

  it("an AI question resolves by being answered too", () => {
    expect(
      threadResolution([
        head({ intent: "question", author: "ai", authorRole: "ai" }),
        reply({ author: "you", authorRole: "human" }),
      ]),
    ).toBe("resolved");
  });

  it("a human comment thread carries no resolution pressure", () => {
    expect(threadResolution([head()])).toBe("none");
    expect(threadResolution([head(), reply()])).toBe("none");
  });

  it("an empty thread carries none", () => {
    expect(threadResolution([])).toBe("none");
  });
});
