// Mirrors local review-progress mutations to the server DB. Same wrapper
// pattern as useInteractionSync (read that first) — the wrapper sees the
// *action*, which lets it tell a user gesture apart from state changes that
// merely appeared (LOAD_CHANGESET, RELOAD_CHANGESET, a future
// APPLY_SERVER_PROGRESS). Composes with useInteractionSync: nest one wrapper's
// returned dispatch inside the other's `dispatch` argument — each only
// intercepts its own action types and passes everything else straight
// through, so nesting order doesn't matter.
//
//   TOGGLE_FILE_REVIEWED / TOGGLE_CHANGESET_REVIEWED → immediate POST; on
//     failure, redispatch the same action (revert) and toast.
//   MARK_LINES_READ / MARK_LINES_UNREAD (in fact, any change to
//     `state.readLines`) → schedules a ~1.5s debounced flush of the dirty
//     files only, diffed against the last-flushed baseline per changeset.
//   everything else → pass through untouched.

import { useCallback, useEffect, useRef } from "react";
import { postChangesetSignOff, postFileSignOff, postQuizResponse, postReadLines, type ReadLineFile } from "./progressClient";
import { fromFileRanges, toFileRanges, type FileRanges } from "./readLineRanges";
import { getChangesetReviewToken } from "./state";
import type { Action } from "./state";
import type { ReviewState } from "./types";

const FLUSH_DEBOUNCE_MS = 1500;
const TOAST_EVENT = "shippable:toast";

function emitToast(message: string): void {
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message } }));
}

/** fileId = `${csId}/${path}`; csId never contains "/" but path can contain
 *  anything (including a substring that looks like `${csId}/`), so split on
 *  the LAST occurrence of the known csId's prefix rather than assuming the
 *  first "/" is the boundary. Returns null if fileId doesn't carry csId's
 *  prefix at all (a stale action for a changeset we're not tracking). */
export function splitFileId(fileId: string, csId: string): string | null {
  const marker = `${csId}/`;
  const idx = fileId.lastIndexOf(marker);
  if (idx === -1) return null;
  return fileId.slice(idx + marker.length);
}

function rangesEqual(a: FileRanges, b: FileRanges): boolean {
  return (
    JSON.stringify(a.newRanges) === JSON.stringify(b.newRanges) &&
    JSON.stringify(a.oldRanges) === JSON.stringify(b.oldRanges)
  );
}

export interface ProgressSync {
  dispatch: React.Dispatch<Action>;
  /** Flush the active changeset's dirty read-line files immediately,
   *  bypassing the debounce. Await before triggering a changeset
   *  switch/refresh so server-side carry-forward at ingest sees current
   *  data — see docs/plans for the migration-step2-progress carry-forward
   *  semantics. */
  flush: () => Promise<void>;
  /** Adopt server-fetched read-line data as this changeset's flushed
   *  baseline, replacing whatever was there. Call right before dispatching
   *  APPLY_SERVER_PROGRESS with the same payload so the state change it
   *  causes doesn't echo the server's own data back as a POST. Don't call
   *  for the legacy-seed overlay — there the flush IS the persistence. */
  seedBaseline: (changesetId: string, files: ReadLineFile[]) => void;
}

export function useProgressSync(
  state: ReviewState,
  dispatch: React.Dispatch<Action>,
  changesetId: string | null,
): ProgressSync {
  const stateRef = useRef(state);
  const changesetIdRef = useRef(changesetId);
  useEffect(() => {
    stateRef.current = state;
    changesetIdRef.current = changesetId;
  });

  // Guards a revert's redispatch from itself triggering a POST — see
  // dispatchSignOff below.
  const revertingRef = useRef(false);

  // Per-changeset baseline of what's actually been sent to the server:
  // changesetId → path → last-flushed FileRanges. A path absent from the
  // baseline that's also absent from the current projection is "nothing to
  // do" (never diffed as dirty); a path present in the baseline but no
  // longer in the projection is a delete (both-empty ranges sent once).
  const lastFlushedRef = useRef<Record<string, Record<string, FileRanges>>>({});
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Diff the current projection against the last-flushed baseline and POST
  // only the dirty files. Returns true iff some dirty data failed to send
  // (the caller reschedules a retry) — the baseline is left untouched on
  // failure, so the same files are dirty again next attempt: no data
  // dropped.
  const flushChangeset = useCallback(async (csId: string): Promise<boolean> => {
    const cs = stateRef.current.changesets.find((c) => c.id === csId);
    if (!cs) return false;

    const projected = toFileRanges(stateRef.current.readLines, cs);
    const baseline = lastFlushedRef.current[csId] ?? {};
    const paths = new Set([...Object.keys(projected), ...Object.keys(baseline)]);
    const dirty: Array<{ path: string; newRanges: FileRanges["newRanges"]; oldRanges: FileRanges["oldRanges"] }> = [];
    for (const path of paths) {
      const cur = projected[path] ?? { newRanges: [], oldRanges: [] };
      const prev = baseline[path];
      if (prev && rangesEqual(cur, prev)) continue;
      if (!prev && cur.newRanges.length === 0 && cur.oldRanges.length === 0) continue;
      dirty.push({ path, ...cur });
    }
    if (dirty.length === 0) return false;

    try {
      await postReadLines(csId, dirty);
      const nextBaseline = { ...baseline };
      for (const f of dirty) {
        if (f.newRanges.length === 0 && f.oldRanges.length === 0) delete nextBaseline[f.path];
        else nextBaseline[f.path] = { newRanges: f.newRanges, oldRanges: f.oldRanges };
      }
      lastFlushedRef.current = { ...lastFlushedRef.current, [csId]: nextBaseline };
      return false;
    } catch (err) {
      console.error("[shippable] read-line sync failed:", err);
      return true;
    }
  }, []);

  const scheduleFlush = useCallback(
    (csId: string, delayMs: number) => {
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void flushChangeset(csId).then((stillDirty) => {
          if (stillDirty) scheduleFlush(csId, FLUSH_DEBOUNCE_MS);
        });
      }, delayMs);
    },
    [clearTimer, flushChangeset],
  );

  // Debounced flush: any change to readLines (or a changeset switch)
  // restarts the ~1.5s timer. React's cleanup-then-rerun on dep change is
  // exactly the debounce we want — rapid MARK_LINES_READ calls collapse
  // into one flush after the last one settles.
  useEffect(() => {
    if (!changesetId) return;
    scheduleFlush(changesetId, FLUSH_DEBOUNCE_MS);
    return clearTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.readLines, changesetId]);

  // Fire-and-forget flush on tab close / navigation. Can't await here — the
  // browser doesn't wait for beforeunload/pagehide handlers to finish — so
  // this is best-effort, matching the binding spec.
  useEffect(() => {
    function handleUnload() {
      const csId = changesetIdRef.current;
      if (csId) void flushChangeset(csId);
    }
    window.addEventListener("beforeunload", handleUnload);
    window.addEventListener("pagehide", handleUnload);
    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      window.removeEventListener("pagehide", handleUnload);
    };
  }, [flushChangeset]);

  const flush = useCallback(async () => {
    const csId = changesetIdRef.current;
    if (!csId) return;
    clearTimer();
    const stillDirty = await flushChangeset(csId);
    if (stillDirty) scheduleFlush(csId, FLUSH_DEBOUNCE_MS);
  }, [clearTimer, flushChangeset, scheduleFlush]);

  const seedBaseline = useCallback((csId: string, files: ReadLineFile[]) => {
    // Normalize through the same projection the flusher uses: ranges the
    // loaded diff can't represent would otherwise diff as dirty forever
    // (and a flush would shrink the server's rows to the representable
    // subset). If the changeset isn't loaded, store the payload as-is.
    const cs = stateRef.current.changesets.find((c) => c.id === csId);
    const byPath: Record<string, FileRanges> = {};
    for (const f of files) byPath[f.path] = { newRanges: f.newRanges, oldRanges: f.oldRanges };
    lastFlushedRef.current = {
      ...lastFlushedRef.current,
      [csId]: cs ? toFileRanges(fromFileRanges(byPath, cs), cs) : byPath,
    };
  }, []);

  const wrappedDispatch = useCallback(
    function progressSyncDispatch(action: Action): void {
      if (action.type === "TOGGLE_FILE_REVIEWED") {
        const csId = changesetIdRef.current;
        const wasReviewed = stateRef.current.reviewedFiles.has(action.fileId);
        dispatch(action);
        if (csId && !revertingRef.current) {
          const path = splitFileId(action.fileId, csId);
          if (path !== null) {
            postFileSignOff(csId, path, !wasReviewed).catch((err: unknown) => {
              console.error("[shippable] file sign-off sync failed:", err);
              revertingRef.current = true;
              progressSyncDispatch(action);
              revertingRef.current = false;
              emitToast("Couldn't save review status — try again");
            });
          }
        }
        return;
      }

      if (action.type === "TOGGLE_CHANGESET_REVIEWED") {
        const cs = stateRef.current.changesets.find((c) => c.id === action.changesetId);
        const token = cs ? getChangesetReviewToken(cs) : null;
        const current = stateRef.current.reviewedChangesets[action.changesetId] ?? [];
        const wasReviewed = token !== null && current.includes(token);
        dispatch(action);
        // Mirrors the reducer's own no-op condition (token === null) — see
        // state.ts's TOGGLE_CHANGESET_REVIEWED case.
        if (token !== null && !revertingRef.current) {
          postChangesetSignOff(action.changesetId, token, !wasReviewed).catch((err: unknown) => {
            console.error("[shippable] changeset sign-off sync failed:", err);
            revertingRef.current = true;
            progressSyncDispatch(action);
            revertingRef.current = false;
            emitToast("Couldn't save review status — try again");
          });
        }
        return;
      }

      if (action.type === "SUBMIT_QUIZ_ANSWER" || action.type === "SET_QUIZ_SELF_EVAL") {
        const csId = changesetIdRef.current;
        dispatch(action);
        if (csId) {
          // No revert on failure, unlike sign-offs: there is no toggle to
          // flip back, and dropping the text the reviewer just typed would
          // be worse than keeping it for the session.
          postQuizResponse(
            csId,
            action.planId,
            action.questionId,
            action.type === "SUBMIT_QUIZ_ANSWER"
              ? { answer: action.answer }
              : { selfEval: action.selfEval },
          ).catch((err: unknown) => {
            console.error("[shippable] quiz answer sync failed:", err);
            emitToast("Couldn't save your quiz answer — it won't survive a reload");
          });
        }
        return;
      }

      dispatch(action);
    },
    [dispatch],
  );

  return { dispatch: wrappedDispatch, flush, seedBaseline };
}
