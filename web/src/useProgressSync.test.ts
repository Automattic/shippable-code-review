// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useProgressSync, splitFileId } from "./useProgressSync";
import { useInteractionSync } from "./useInteractionSync";
import { initialState, reducer } from "./state";
import type { Action } from "./state";
import type { ChangeSet, DiffFile, DiffLine, Hunk, ReviewState, WorktreeSource } from "./types";

const postFileSignOff = vi.fn();
const postChangesetSignOff = vi.fn();
const postReadLines = vi.fn();
const postQuizResponse = vi.fn();
vi.mock("./progressClient", () => ({
  postQuizResponse: (...args: unknown[]) => postQuizResponse(...args),
  postFileSignOff: (...args: unknown[]) => postFileSignOff(...args),
  postChangesetSignOff: (...args: unknown[]) => postChangesetSignOff(...args),
  postReadLines: (...args: unknown[]) => postReadLines(...args),
}));

const upsertInteraction = vi.fn();
vi.mock("./interactionClient", () => ({
  upsertInteraction: (...args: unknown[]) => upsertInteraction(...args),
  deleteInteraction: vi.fn(),
}));

// ── fixtures ────────────────────────────────────────────────────────────

const CS_ID = "cs-1";

function diffLine(n: number): DiffLine {
  return { kind: "context", text: `l${n}`, oldNo: n, newNo: n };
}

function makeHunk(id: string, count = 4): Hunk {
  return {
    id,
    header: "@@",
    oldStart: 1,
    oldCount: count,
    newStart: 1,
    newCount: count,
    lines: Array.from({ length: count }, (_, i) => diffLine(i + 1)),
  };
}

function makeFile(id: string, path: string): DiffFile {
  return { id, path, language: "ts", status: "modified", hunks: [makeHunk(`${id}#h1`)] };
}

function makeChangeset(worktreeSource?: WorktreeSource): ChangeSet {
  return {
    id: CS_ID,
    title: "t",
    author: "a",
    branch: "b",
    base: "main",
    createdAt: "2026-01-01T00:00:00Z",
    description: "",
    files: [makeFile(`${CS_ID}/a.ts`, "a.ts"), makeFile(`${CS_ID}/b.ts`, "b.ts")],
    worktreeSource,
  };
}

const wtSource: WorktreeSource = {
  worktreePath: "/wt",
  commitSha: "aaa",
  branch: "main",
  state: { sha: "aaa", dirty: false, dirtyHash: null },
};

function baseState(cs: ChangeSet): ReviewState {
  return initialState([cs]);
}

beforeEach(() => {
  vi.useFakeTimers();
  postFileSignOff.mockReset().mockResolvedValue(undefined);
  postChangesetSignOff.mockReset().mockResolvedValue(undefined);
  postReadLines.mockReset().mockResolvedValue(undefined);
  postQuizResponse.mockReset().mockResolvedValue(undefined);
  upsertInteraction.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  // Unmount every hook rendered this test — useProgressSync registers
  // window-level beforeunload/pagehide listeners, which otherwise leak
  // across tests sharing this file's jsdom window.
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("splitFileId", () => {
  it("strips the known csId prefix, leaving path intact even with slashes", () => {
    expect(splitFileId(`${CS_ID}/src/deep/nested.ts`, CS_ID)).toBe("src/deep/nested.ts");
  });

  it("returns null when fileId doesn't carry the csId's prefix", () => {
    expect(splitFileId("other-cs/a.ts", CS_ID)).toBeNull();
  });

  it("uses the LAST occurrence of the csId prefix when path itself contains it", () => {
    const pathological = `${CS_ID}/${CS_ID}/weird.ts`;
    expect(splitFileId(pathological, CS_ID)).toBe("weird.ts");
  });
});

// ── TOGGLE_FILE_REVIEWED ────────────────────────────────────────────────

describe("useProgressSync — TOGGLE_FILE_REVIEWED", () => {
  it("dispatches locally and POSTs signedOff:true when turning on", () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    act(() => {
      result.current.dispatch({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
    });

    expect(dispatch).toHaveBeenCalledWith({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
    expect(postFileSignOff).toHaveBeenCalledExactlyOnceWith(CS_ID, "a.ts", true);
  });

  it("sends signedOff:false when turning off an already-reviewed file", () => {
    const cs = makeChangeset();
    let state = baseState(cs);
    state = reducer(state, { type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` }); // pre-reviewed
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    act(() => {
      result.current.dispatch({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
    });

    expect(postFileSignOff).toHaveBeenCalledExactlyOnceWith(CS_ID, "a.ts", false);
  });

  it("splits fileId → path using the active changesetId even when path contains slashes", () => {
    const cs = makeChangeset();
    cs.files.push(makeFile(`${CS_ID}/src/deep/nested.ts`, "src/deep/nested.ts"));
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    act(() => {
      result.current.dispatch({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/src/deep/nested.ts` });
    });

    expect(postFileSignOff).toHaveBeenCalledExactlyOnceWith(CS_ID, "src/deep/nested.ts", true);
  });

  it("does not POST when there is no active changeset", () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, null));

    act(() => {
      result.current.dispatch({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
    });

    expect(dispatch).toHaveBeenCalledOnce();
    expect(postFileSignOff).not.toHaveBeenCalled();
  });

  it("on failure: redispatches the same action once (revert) and toasts, without a second POST", async () => {
    postFileSignOff.mockRejectedValueOnce(new Error("network down"));
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const toastHandler = vi.fn();
    window.addEventListener("shippable:toast", toastHandler);

    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    await act(async () => {
      result.current.dispatch({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Original dispatch + revert dispatch, both of the same action.
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[0][0]).toEqual({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
    expect(dispatch.mock.calls[1][0]).toEqual({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
    // Exactly one network attempt — the revert must not re-trigger a POST.
    expect(postFileSignOff).toHaveBeenCalledOnce();
    expect(toastHandler).toHaveBeenCalledOnce();
    window.removeEventListener("shippable:toast", toastHandler);
  });
});

// ── quiz answers ─────────────────────────────────────────────────────────

describe("useProgressSync — quiz answers", () => {
  it("mirrors a submitted answer to the server, keyed to the plan that asked", () => {
    const state = baseState(makeChangeset());
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));
    const action: Action = {
      type: "SUBMIT_QUIZ_ANSWER",
      planId: "p-1",
      questionId: "q-cs",
      answer: "moves presence",
      now: 1,
    };
    act(() => result.current.dispatch(action));
    expect(dispatch).toHaveBeenCalledWith(action);
    expect(postQuizResponse).toHaveBeenCalledWith(CS_ID, "p-1", "q-cs", { answer: "moves presence" });
  });

  it("mirrors a self-eval on its own", () => {
    const state = baseState(makeChangeset());
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));
    act(() =>
      result.current.dispatch({
        type: "SET_QUIZ_SELF_EVAL",
        planId: "p-1",
        questionId: "q-cs",
        selfEval: "missed",
      }),
    );
    expect(postQuizResponse).toHaveBeenCalledWith(CS_ID, "p-1", "q-cs", { selfEval: "missed" });
  });

  it("does not POST without an active changeset", () => {
    const state = baseState(makeChangeset());
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, null));
    act(() =>
      result.current.dispatch({
        type: "SUBMIT_QUIZ_ANSWER",
        planId: "p-1",
        questionId: "q-cs",
        answer: "x",
        now: 1,
      }),
    );
    expect(dispatch).toHaveBeenCalledOnce();
    expect(postQuizResponse).not.toHaveBeenCalled();
  });

  it("on failure: toasts and keeps the typed answer — nothing to toggle back, and losing the text would be worse", async () => {
    postQuizResponse.mockRejectedValueOnce(new Error("network down"));
    const state = baseState(makeChangeset());
    const dispatch = vi.fn();
    const toastHandler = vi.fn();
    window.addEventListener("shippable:toast", toastHandler);
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));
    await act(async () => {
      result.current.dispatch({
        type: "SUBMIT_QUIZ_ANSWER",
        planId: "p-1",
        questionId: "q-cs",
        answer: "x",
        now: 1,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(toastHandler).toHaveBeenCalledOnce();
    window.removeEventListener("shippable:toast", toastHandler);
  });
});

// ── TOGGLE_CHANGESET_REVIEWED ────────────────────────────────────────────

describe("useProgressSync — TOGGLE_CHANGESET_REVIEWED", () => {
  it("POSTs the review token and signedOff:true when turning on", () => {
    const cs = makeChangeset(wtSource);
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    act(() => {
      result.current.dispatch({ type: "TOGGLE_CHANGESET_REVIEWED", changesetId: CS_ID });
    });

    expect(postChangesetSignOff).toHaveBeenCalledExactlyOnceWith(CS_ID, "wt:aaa:-", true);
  });

  it("does not POST when getChangesetReviewToken is null (paste/upload)", () => {
    const cs = makeChangeset(); // no worktreeSource, no prSource → token null
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    act(() => {
      result.current.dispatch({ type: "TOGGLE_CHANGESET_REVIEWED", changesetId: CS_ID });
    });

    expect(dispatch).toHaveBeenCalledOnce(); // still passes through locally
    expect(postChangesetSignOff).not.toHaveBeenCalled();
  });

  it("on failure: redispatches once (revert) and toasts, without a second POST", async () => {
    postChangesetSignOff.mockRejectedValueOnce(new Error("network down"));
    const cs = makeChangeset(wtSource);
    const state = baseState(cs);
    const dispatch = vi.fn();

    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    await act(async () => {
      result.current.dispatch({ type: "TOGGLE_CHANGESET_REVIEWED", changesetId: CS_ID });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(postChangesetSignOff).toHaveBeenCalledOnce();
  });
});

// ── pass-through ──────────────────────────────────────────────────────────

it("passes unrelated actions straight through without any POST", () => {
  const cs = makeChangeset();
  const state = baseState(cs);
  const dispatch = vi.fn();
  const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

  const action: Action = { type: "TOGGLE_PREVIEW_FILE", fileId: `${CS_ID}/a.ts` };
  act(() => {
    result.current.dispatch(action);
  });

  expect(dispatch).toHaveBeenCalledExactlyOnceWith(action);
  expect(postFileSignOff).not.toHaveBeenCalled();
  expect(postChangesetSignOff).not.toHaveBeenCalled();
  expect(postReadLines).not.toHaveBeenCalled();
});

// ── debounced read-line flush ────────────────────────────────────────────

describe("useProgressSync — debounced read-line flush", () => {
  it("flushes dirty files ~1.5s after readLines settles", async () => {
    const cs = makeChangeset();
    const state = baseState(cs); // seeded with one read line on a.ts#h1 lineIdx 0
    const dispatch = vi.fn();
    renderHook(() => useProgressSync(state, dispatch, CS_ID));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });

    expect(postReadLines).toHaveBeenCalledOnce();
    const [csId, files] = postReadLines.mock.calls[0] as [string, unknown];
    expect(csId).toBe(CS_ID);
    expect(files).toEqual([{ path: "a.ts", newRanges: [[1, 1]], oldRanges: [] }]);
  });

  it("collapses rapid readLines changes into a single flush", async () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { rerender } = renderHook(({ s }) => useProgressSync(s, dispatch, CS_ID), {
      initialProps: { s: state },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const midState = reducer(state, {
      type: "MARK_LINES_READ",
      hunkId: `${CS_ID}/a.ts#h1`,
      loLineIdx: 1,
      hiLineIdx: 1,
    });
    rerender({ s: midState });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500); // total 1000ms since first change — debounce not yet elapsed
    });
    expect(postReadLines).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000); // 1500ms since the SECOND change
    });
    expect(postReadLines).toHaveBeenCalledOnce();
    const [, files] = postReadLines.mock.calls[0] as [string, unknown];
    expect(files).toEqual([{ path: "a.ts", newRanges: [[1, 2]], oldRanges: [] }]);
  });

  it("only resends files that changed since the last-flushed baseline", async () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { rerender } = renderHook(({ s }) => useProgressSync(s, dispatch, CS_ID), {
      initialProps: { s: state },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).toHaveBeenCalledOnce();
    postReadLines.mockClear();

    // Mark a line read on b.ts — a.ts's baseline is unchanged.
    const nextState = reducer(state, {
      type: "MARK_LINES_READ",
      hunkId: `${CS_ID}/b.ts#h1`,
      loLineIdx: 0,
      hiLineIdx: 0,
    });
    rerender({ s: nextState });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).toHaveBeenCalledOnce();
    const [, files] = postReadLines.mock.calls[0] as [string, unknown];
    // Only b.ts is dirty — a.ts's already-flushed range must not be resent.
    expect(files).toEqual([{ path: "b.ts", newRanges: [[1, 1]], oldRanges: [] }]);
  });

  it("sends both-empty ranges (a delete) when a previously-flushed file's lines are all marked unread", async () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { rerender } = renderHook(({ s }) => useProgressSync(s, dispatch, CS_ID), {
      initialProps: { s: state },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).toHaveBeenCalledExactlyOnceWith(CS_ID, [
      { path: "a.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);
    postReadLines.mockClear();

    const nextState = reducer(state, {
      type: "MARK_LINES_UNREAD",
      hunkId: `${CS_ID}/a.ts#h1`,
      loLineIdx: 0,
      hiLineIdx: 0,
    });
    rerender({ s: nextState });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).toHaveBeenCalledExactlyOnceWith(CS_ID, [
      { path: "a.ts", newRanges: [], oldRanges: [] },
    ]);
  });

  it("keeps a failed flush dirty and retries on the next tick", async () => {
    postReadLines.mockRejectedValueOnce(new Error("down"));
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    renderHook(() => useProgressSync(state, dispatch, CS_ID));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).toHaveBeenCalledOnce();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500); // retry tick
    });
    expect(postReadLines).toHaveBeenCalledTimes(2);
    expect(postReadLines.mock.calls[1]).toEqual(postReadLines.mock.calls[0]);
  });

  it("flush() bypasses the debounce", async () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    await act(async () => {
      await result.current.flush();
    });

    expect(postReadLines).toHaveBeenCalledOnce();
  });

  it("beforeunload fires a fire-and-forget flush", () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    renderHook(() => useProgressSync(state, dispatch, CS_ID));

    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });

    expect(postReadLines).toHaveBeenCalledOnce();
  });
});

// ── seedBaseline ─────────────────────────────────────────────────────────
// App seeds the baseline with the server's own GET payload right before
// dispatching APPLY_SERVER_PROGRESS, so the flush that follows the state
// change finds nothing dirty — server data must not echo back as a POST.

describe("useProgressSync — seedBaseline", () => {
  it("suppresses the flush echo of server-applied data", async () => {
    const cs = makeChangeset();
    const state = baseState(cs); // projection: a.ts newRanges [[1,1]]
    const dispatch = vi.fn();
    const { result } = renderHook(() => useProgressSync(state, dispatch, CS_ID));

    act(() => {
      result.current.seedBaseline(CS_ID, [
        { path: "a.ts", newRanges: [[1, 1]], oldRanges: [] },
      ]);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).not.toHaveBeenCalled();
  });

  it("flushes only the delta on top of a seeded baseline", async () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result, rerender } = renderHook(
      ({ s }) => useProgressSync(s, dispatch, CS_ID),
      { initialProps: { s: state } },
    );

    act(() => {
      result.current.seedBaseline(CS_ID, [
        { path: "a.ts", newRanges: [[1, 1]], oldRanges: [] },
      ]);
    });

    const nextState = reducer(state, {
      type: "MARK_LINES_READ",
      hunkId: `${CS_ID}/b.ts#h1`,
      loLineIdx: 0,
      hiLineIdx: 0,
    });
    rerender({ s: nextState });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).toHaveBeenCalledExactlyOnceWith(CS_ID, [
      { path: "b.ts", newRanges: [[1, 1]], oldRanges: [] },
    ]);
  });

  it("replaces any previous baseline when re-seeding after a fresh GET + apply", async () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const dispatch = vi.fn();
    const { result, rerender } = renderHook(
      ({ s }) => useProgressSync(s, dispatch, CS_ID),
      { initialProps: { s: state } },
    );

    // First flush establishes a baseline for a.ts ([[1,1]]).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    postReadLines.mockClear();

    // A fresh GET returns more data; App seeds then applies. Neither the
    // old [[1,1]] baseline nor the new state may produce an echo POST.
    const serverFiles = [{ path: "a.ts", newRanges: [[1, 4]] as [number, number][], oldRanges: [] }];
    act(() => {
      result.current.seedBaseline(CS_ID, serverFiles);
    });
    rerender({
      s: reducer(state, {
        type: "APPLY_SERVER_PROGRESS",
        changesetId: CS_ID,
        readLines: serverFiles,
        fileSignOffs: [],
        reviewedTokens: [],
        quizResponses: [],
      }),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(postReadLines).not.toHaveBeenCalled();
  });
});

// ── composition with useInteractionSync ──────────────────────────────────
// Simulates App.tsx's wiring: the interaction wrapper's returned dispatch is
// fed as the "inner" dispatch to the progress wrapper. Any single gesture
// (docked UI or a detached-window action relayed through the same parent
// dispatch prop) must reach the real reducer dispatch exactly once, and each
// wrapper must only fire its own network call for the action types it owns.

describe("useProgressSync composed with useInteractionSync", () => {
  it("a TOGGLE_FILE_REVIEWED gesture reaches the real dispatch exactly once and only progressSync POSTs", () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const rawDispatch = vi.fn();

    const { result } = renderHook(() => {
      const interactionDispatch = useInteractionSync(state, rawDispatch, cs, null);
      return useProgressSync(state, interactionDispatch, CS_ID);
    });

    act(() => {
      result.current.dispatch({ type: "TOGGLE_FILE_REVIEWED", fileId: `${CS_ID}/a.ts` });
    });

    expect(rawDispatch).toHaveBeenCalledExactlyOnceWith({
      type: "TOGGLE_FILE_REVIEWED",
      fileId: `${CS_ID}/a.ts`,
    });
    expect(postFileSignOff).toHaveBeenCalledOnce();
    expect(upsertInteraction).not.toHaveBeenCalled();
  });

  it("an ADD_INTERACTION gesture reaches the real dispatch exactly once and only interactionSync mirrors it", () => {
    const cs = makeChangeset();
    const state = baseState(cs);
    const rawDispatch = vi.fn();

    const { result } = renderHook(() => {
      const interactionDispatch = useInteractionSync(state, rawDispatch, cs, null);
      return useProgressSync(state, interactionDispatch, CS_ID);
    });

    const interaction = {
      id: "ix-1",
      threadKey: "note:1",
      target: "line" as const,
      intent: "comment" as const,
      author: "me",
      authorRole: "human" as const,
      body: "hi",
      createdAt: "2026-01-01T00:00:00Z",
    };

    act(() => {
      result.current.dispatch({ type: "ADD_INTERACTION", targetKey: "note:1", interaction });
    });

    expect(rawDispatch).toHaveBeenCalledOnce();
    expect(upsertInteraction).toHaveBeenCalledOnce();
    expect(postFileSignOff).not.toHaveBeenCalled();
    expect(postChangesetSignOff).not.toHaveBeenCalled();
  });
});
