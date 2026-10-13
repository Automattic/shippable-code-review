/**
 * persist.ts — single-key, schema-versioned localStorage persistence
 * for the review session. Hydrates on boot, debounced-saves on change.
 *
 * Review progress (read lines, sign-offs) lives in the server DB as of
 * migration step 2 — this module persists only what stays client-side:
 * cursor, drafts, dismissed guides, quiz. The old v8 blob (which carried
 * progress) is kept read-only at its original key as the one-time server
 * seed — see readLegacyProgress and docs/plans/v1-incremental-migration.md
 * step 2 (Q-E5). Bridge + legacy key are removed in step 5.
 */

import { fileContentKey, hunkContentKey } from "./anchor";
import { getPref, setPref } from "./prefs";
import type { Anchor } from "./primitives/anchor";
import type { ChangeSet, Cursor, QuizState, ReviewState } from "./types";

const STORAGE_KEY = "shippable:review:v2";
const LEGACY_STORAGE_KEY = "shippable:review:v1";

/**
 * Per-worktree live-reload toggle. Keyed by absolute worktree path so
 * pausing on one tree doesn't pause others. Default-on for first encounter
 * (a missing key returns true). A prefs-cache entry rather than part of the
 * review snapshot — toggle state outlives any single review and isn't reset
 * by `clearSession()`.
 */
function readLiveReloadMap(): Record<string, boolean> {
  const v = getPref("liveReload");
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "boolean") out[k] = val;
  }
  return out;
}

export function getLiveReloadEnabled(worktreePath: string): boolean {
  const map = readLiveReloadMap();
  return map[worktreePath] ?? true;
}

export function setLiveReloadEnabled(
  worktreePath: string,
  enabled: boolean,
): void {
  setPref("liveReload", { ...readLiveReloadMap(), [worktreePath]: enabled });
}

// Head schema version is 9, stored at `shippable:review:v2`.
// v8 → v9: readLines / hunkKeys / reviewedFiles / fileKeys /
// reviewedChangesets removed — review progress moved to the server DB
// (APPLY_SERVER_PROGRESS overlays it on changeset load). The v8 snapshot
// stays untouched at the old key, read-only, as the one-time seed for
// changesets the server has no progress for yet.

/**
 * A comment the reviewer has typed but not sent. It is positioned the way the
 * comment it will become is positioned — by anchor — so that surviving a
 * reload doesn't depend on the thread key still describing a live hunk. Rows
 * written before v10 have no anchor and fall back to the key.
 */
export interface DraftComment {
  body: string;
  anchor: Anchor | null;
}

/** The quiz slices that are the client's own: which question is up and
 *  which have been surfaced. Questions come from the server plan, answers
 *  from the server's progress snapshot (step 9). */
interface PersistedQuiz {
  active: QuizState["active"];
  /** quizKeys (plan-scoped) from v12; bare question ids before, which no
   *  longer match anything and are dropped on load. */
  asked: string[];
}

/** What we actually serialize — Sets become arrays, ephemeral fields drop.
 *  v10 → v11: the quiz contracts to `PersistedQuiz`. v11 → v12: `asked`
 *  holds plan-scoped keys. v9–v11 snapshots still load — their quiz blob
 *  carries `active`/`asked` too; the stored questions and answers (v9/v10)
 *  and the unscoped `asked` are dropped. */
interface PersistedSnapshot {
  v: 12;
  cursor: Cursor;
  dismissedGuides: string[];
  drafts: Record<string, DraftComment>;
  quiz: PersistedQuiz;
}

/** The read-only v8 shape at the legacy key. */
interface LegacySnapshot {
  v: 8;
  cursor: Cursor;
  /** Set<number> → number[] per hunk id. */
  readLines: Record<string, number[]>;
  /** hunkId → content key (anchor.ts hunkContentKey) — lets hydration follow
   *  unchanged content to its new ids when the changeset id churns. */
  hunkKeys: Record<string, string>;
  reviewedFiles: string[];
  /** fileId → content key (anchor.ts fileContentKey), same purpose. */
  fileKeys: Record<string, string>;
  /** changesetId → review tokens at which sign-off was given for that cs. */
  reviewedChangesets: Record<string, string[]>;
  dismissedGuides: string[];
  drafts: Record<string, string>;
  quiz: PersistedQuiz;
}

/** What hydration returns after validation. Both fields default to "no
 *  change from blank slate" when the snapshot is missing or invalid. */
export interface HydratedSession {
  state: {
    cursor: Cursor;
    dismissedGuides: Set<string>;
    quiz: QuizState;
  } | null;
  drafts: Record<string, DraftComment>;
}

/** Legacy progress resolved against the loaded changesets — the Q-E5 seed. */
export interface LegacyProgress {
  readLines: Record<string, Set<number>>;
  reviewedFiles: Set<string>;
  reviewedChangesets: Record<string, string[]>;
}

/**
 * Build the JSON-safe snapshot. Caller decides when to write — typically
 * a debounced effect on state/drafts change.
 */
export function buildSnapshot(
  state: ReviewState,
  drafts: Record<string, DraftComment>,
): PersistedSnapshot {
  return {
    v: 12,
    cursor: state.cursor,
    dismissedGuides: Array.from(state.dismissedGuides).sort(),
    drafts,
    quiz: { active: state.quiz.active, asked: state.quiz.asked },
  };
}

/** Best-effort save. Swallows storage errors (private mode, quota) silently. */
export function saveSession(
  state: ReviewState,
  drafts: Record<string, DraftComment>,
): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(buildSnapshot(state, drafts)));
  } catch {
    // ignore — persistence is a nice-to-have, not load-bearing
  }
}

/** Removes the snapshot AND the legacy blob — a deliberate reset must not
 *  resurrect old progress through the seed bridge. (Server-side rows are
 *  untouched; reset is a client-state affair.) */
export function clearSession(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Raw snapshot read without changeset validation. Used at boot to decide
 * which changeset to hydrate (the snapshot's cursor.changesetId tells us
 * what to look up in recents), before we have a changesets array
 * to pass to loadSession. Returns null if the storage entry is missing
 * or malformed.
 */
export function peekSession(): PersistedSnapshot | null {
  const parsed = readKey(STORAGE_KEY);
  return isPersistedSnapshot(parsed) ? parsed : null;
}

/**
 * Boot-resume probe for the first launch after the v8 → v9 upgrade: no v9
 * snapshot exists yet, but the legacy blob shows an in-flight review. Returns
 * its cursor so boot can resume that changeset; null when there's no legacy
 * blob or it shows no real engagement.
 */
export function peekLegacyResume(): { cursor: Cursor } | null {
  const parsed = readKey(LEGACY_STORAGE_KEY);
  if (!isLegacySnapshot(parsed) || !legacyHasProgress(parsed)) return null;
  return { cursor: parsed.cursor };
}

/**
 * Heuristic for "the user actually did something." Progress now lives on the
 * server, so the client-side signals are drafts and a moved cursor — enough
 * to distinguish an in-flight review from a drive-by visit that only wrote
 * the seeded snapshot.
 */
export function hasProgress(s: PersistedSnapshot): boolean {
  for (const d of Object.values(s.drafts)) {
    if (d?.body.trim()) return true;
  }
  return s.cursor.lineIdx > 0;
}

function legacyHasProgress(s: LegacySnapshot): boolean {
  if (s.reviewedFiles.length > 0) return true;
  for (const arr of Object.values(s.reviewedChangesets)) {
    if (arr.length > 0) return true;
  }
  for (const arr of Object.values(s.readLines)) {
    if (arr.length > 1) return true;
  }
  for (const v of Object.values(s.drafts)) {
    if (v && v.trim()) return true;
  }
  return s.cursor.lineIdx > 0;
}

/**
 * Read + validate the persisted snapshot. Returns hydrated state shaped
 * to overlay onto initialState. Cursor is validated against the loaded
 * changesets — if the persisted file/hunk no longer exists, we fall back
 * to the default cursor (caller passes null). When no v9 snapshot exists,
 * the surviving slices hydrate from the legacy v8 blob so the first boot
 * after the upgrade resumes where it left off.
 */
export function loadSession(changesets: ChangeSet[]): HydratedSession {
  const empty: HydratedSession = { state: null, drafts: {} };
  const validHunkIds = collectHunkIds(changesets);

  const parsed = readKey(STORAGE_KEY);
  if (isPersistedSnapshot(parsed)) {
    const cursor =
      validateCursor(parsed.cursor, changesets) ?? defaultCursor(changesets);
    if (!cursor) return empty;
    return {
      state: {
        cursor,
        dismissedGuides: new Set(parsed.dismissedGuides),
        quiz: hydrateQuiz(parsed.quiz, parsed.v === 12),
      },
      drafts: filterDrafts(normalizeDrafts(parsed.drafts), changesets, validHunkIds),
    };
  }

  const legacy = readKey(LEGACY_STORAGE_KEY);
  if (!isLegacySnapshot(legacy)) return empty;
  // Legacy cursors predate server-minted ids churning under them — follow
  // the cursor's hunk content to its new ids when the exact ids are gone.
  const cursor =
    validateCursor(legacy.cursor, changesets) ??
    rekeyCursor(legacy, indexHunksByContentKey(changesets)) ??
    defaultCursor(changesets);
  if (!cursor) return empty;
  return {
    state: {
      cursor,
      dismissedGuides: new Set(legacy.dismissedGuides),
      quiz: hydrateQuiz(legacy.quiz, false),
    },
    drafts: filterDrafts(normalizeDrafts(legacy.drafts), changesets, validHunkIds),
  };
}

/**
 * Progress slices from the legacy v8 blob, resolved against the loaded
 * changesets — direct id matches plus content-key re-keys, same rules the
 * old hydration used. The seed bridge overlays this when the server has no
 * progress for a changeset yet, and the normal write path persists it.
 * Read-only: nothing ever writes the legacy key again.
 */
export function readLegacyProgress(
  changesets: ChangeSet[],
): LegacyProgress | null {
  const snapshot = readKey(LEGACY_STORAGE_KEY);
  if (!isLegacySnapshot(snapshot)) return null;

  const validHunkIds = collectHunkIds(changesets);
  const validFileIds = collectFileIds(changesets);
  const hunkKeyIndex = indexHunksByContentKey(changesets);

  const readLines: Record<string, Set<number>> = {};
  for (const [hunkId, arr] of Object.entries(snapshot.readLines)) {
    const targetId = validHunkIds.has(hunkId)
      ? hunkId
      : rekeyByContent(hunkId, snapshot.hunkKeys, hunkKeyIndex)?.hunkId;
    if (!targetId) continue;
    const set = readLines[targetId] ?? new Set<number>();
    for (const n of arr) if (Number.isFinite(n)) set.add(n);
    readLines[targetId] = set;
  }

  const fileKeyIndex = indexFilesByContentKey(changesets);
  const reviewedFiles = new Set<string>();
  for (const fileId of snapshot.reviewedFiles) {
    if (validFileIds.has(fileId)) {
      reviewedFiles.add(fileId);
      continue;
    }
    const key = snapshot.fileKeys[fileId];
    const rekeyed = key ? fileKeyIndex.get(key) : undefined;
    if (rekeyed) reviewedFiles.add(rekeyed);
  }

  // Keyed by changesetId — entries for changesets not currently loaded are
  // kept; the caller slices per changeset. Stale tokens are harmless: they
  // simply won't match the current revision's derived token.
  const reviewedChangesets: Record<string, string[]> = {};
  for (const [csId, tokens] of Object.entries(snapshot.reviewedChangesets)) {
    if (tokens.length === 0) continue;
    reviewedChangesets[csId] = [...tokens];
  }

  return { readLines, reviewedFiles, reviewedChangesets };
}

// ─── helpers ────────────────────────────────────────────────────────────

function readKey(key: string): unknown {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Content-key → location of the first hunk with that content in the
 *  loaded changesets. Duplicate content keeps the first hit — a stale
 *  match lands somewhere identical, which is as good as correct. */
interface HunkLocation {
  changesetId: string;
  fileId: string;
  hunkId: string;
  lineCount: number;
}

function indexHunksByContentKey(
  changesets: ChangeSet[],
): Map<string, HunkLocation> {
  const out = new Map<string, HunkLocation>();
  for (const cs of changesets) {
    for (const f of cs.files) {
      for (const h of f.hunks) {
        const key = hunkContentKey(f.path, h.lines);
        if (!out.has(key)) {
          out.set(key, {
            changesetId: cs.id,
            fileId: f.id,
            hunkId: h.id,
            lineCount: h.lines.length,
          });
        }
      }
    }
  }
  return out;
}

function indexFilesByContentKey(changesets: ChangeSet[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const cs of changesets) {
    for (const f of cs.files) {
      const key = fileContentKey(f);
      if (!out.has(key)) out.set(key, f.id);
    }
  }
  return out;
}

function rekeyByContent(
  hunkId: string,
  hunkKeys: Record<string, string>,
  index: Map<string, HunkLocation>,
): HunkLocation | undefined {
  const key = hunkKeys[hunkId];
  return key ? index.get(key) : undefined;
}

/** Follow the persisted cursor's hunk content to its new ids. Same-content
 *  hunks have the same line count, but clamp anyway — the key is a hash. */
function rekeyCursor(
  snapshot: LegacySnapshot,
  index: Map<string, HunkLocation>,
): Cursor | null {
  const hit = rekeyByContent(snapshot.cursor.hunkId, snapshot.hunkKeys, index);
  if (!hit) return null;
  return {
    changesetId: hit.changesetId,
    fileId: hit.fileId,
    hunkId: hit.hunkId,
    lineIdx: Math.max(0, Math.min(hit.lineCount - 1, snapshot.cursor.lineIdx)),
  };
}

function isPersistedSnapshot(x: unknown): x is PersistedSnapshot {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return (
    (o.v === 9 || o.v === 10 || o.v === 11 || o.v === 12) &&
    typeof o.cursor === "object" &&
    o.cursor !== null &&
    Array.isArray(o.dismissedGuides) &&
    typeof o.drafts === "object" &&
    o.drafts !== null &&
    isPersistedQuiz(o.quiz)
  );
}

function isLegacySnapshot(x: unknown): x is LegacySnapshot {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  if (
    o.v !== 8 ||
    typeof o.cursor !== "object" ||
    typeof o.readLines !== "object" ||
    !isStringRecord(o.hunkKeys) ||
    !Array.isArray(o.reviewedFiles) ||
    !isStringRecord(o.fileKeys) ||
    typeof o.reviewedChangesets !== "object" || o.reviewedChangesets === null ||
    !Array.isArray(o.dismissedGuides) ||
    typeof o.drafts !== "object" ||
    !isPersistedQuiz(o.quiz)
  ) {
    return false;
  }
  for (const tokens of Object.values(o.reviewedChangesets as Record<string, unknown>)) {
    if (!Array.isArray(tokens)) return false;
    for (const t of tokens) if (typeof t !== "string") return false;
  }
  return true;
}

function hydrateQuiz(q: PersistedQuiz, askedIsPlanScoped: boolean): QuizState {
  return { questions: {}, answers: {}, active: q.active, asked: askedIsPlanScoped ? q.asked : [] };
}

function isPersistedQuiz(x: unknown): x is PersistedQuiz {
  if (!x || typeof x !== "object") return false;
  const q = x as Record<string, unknown>;
  if (!Array.isArray(q.asked) || !q.asked.every((id) => typeof id === "string")) {
    return false;
  }
  if (q.active === undefined) return false;
  if (q.active !== null) {
    if (typeof q.active !== "object") return false;
    const a = q.active as Record<string, unknown>;
    if (typeof a.questionId !== "string") return false;
    if (a.mode !== "single" && a.mode !== "sequence") return false;
  }
  return true;
}

function isStringRecord(x: unknown): x is Record<string, string> {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  for (const v of Object.values(x)) if (typeof v !== "string") return false;
  return true;
}

function validateCursor(
  cursor: Cursor,
  changesets: ChangeSet[],
): Cursor | null {
  const cs = changesets.find((c) => c.id === cursor.changesetId);
  if (!cs) return null;
  const file = cs.files.find((f) => f.id === cursor.fileId);
  if (!file) return null;
  const hunk = file.hunks.find((h) => h.id === cursor.hunkId);
  if (!hunk) return null;
  if (cursor.lineIdx < 0 || cursor.lineIdx >= hunk.lines.length) return null;
  return cursor;
}

function defaultCursor(changesets: ChangeSet[]): Cursor | null {
  const cs = changesets[0];
  if (!cs) return null;
  // Skip hunkless entries (binary adds, pure renames) and anchor on the
  // first reviewable hunk — same rule as the reducer's LOAD_CHANGESET.
  const seatFile = cs.files.find((f) => f.hunks.length > 0);
  const seatHunk = seatFile?.hunks[0];
  if (!seatFile || !seatHunk) return null;
  return {
    changesetId: cs.id,
    fileId: seatFile.id,
    hunkId: seatHunk.id,
    lineIdx: 0,
  };
}

function collectHunkIds(changesets: ChangeSet[]): Set<string> {
  const out = new Set<string>();
  for (const cs of changesets) {
    for (const f of cs.files) {
      for (const h of f.hunks) out.add(h.id);
    }
  }
  return out;
}

function collectFileIds(changesets: ChangeSet[]): Set<string> {
  const out = new Set<string>();
  for (const cs of changesets) {
    for (const f of cs.files) out.add(f.id);
  }
  return out;
}

/** v9 stored a draft as its body alone. */
function normalizeDrafts(raw: Record<string, unknown>): Record<string, DraftComment> {
  const out: Record<string, DraftComment> = {};
  for (const [key, v] of Object.entries(raw)) {
    if (typeof v === "string") out[key] = { body: v, anchor: null };
    else if (v && typeof v === "object" && typeof (v as DraftComment).body === "string") {
      out[key] = { body: (v as DraftComment).body, anchor: (v as DraftComment).anchor ?? null };
    }
  }
  return out;
}

/**
 * Drop drafts whose code is gone. The anchor answers when there is one: the
 * draft survives as long as the file it sits in does, whether or not the line
 * is still inside a hunk — a comment on an unchanged line is a draft too.
 * Only pre-v10 drafts fall back to the key.
 */
function filterDrafts(
  drafts: Record<string, DraftComment>,
  changesets: ChangeSet[],
  validHunkIds: Set<string>,
): Record<string, DraftComment> {
  const paths = new Set<string>();
  for (const cs of changesets) for (const f of cs.files) paths.add(f.path);
  const out: Record<string, DraftComment> = {};
  for (const [key, draft] of Object.entries(drafts)) {
    if (!draft.body) continue;
    const anchor = draft.anchor;
    if (anchor) {
      if (anchor.type === "block" && paths.has(anchor.file)) out[key] = draft;
      continue;
    }
    if (replyKeyTargetsValidHunk(key, validHunkIds)) out[key] = draft;
  }
  return out;
}

/**
 * Thread-key shapes (see types.ts):
 *   note:hunkId:lineIdx · user:hunkId:lineIdx · block:hunkId:lo-hi
 *   hunkSummary:hunkId
 * The hunkId can contain `/` and `#`, so we split on the first colon to
 * get the prefix and treat the remainder accordingly.
 */
function replyKeyTargetsValidHunk(
  key: string,
  validHunkIds: Set<string>,
): boolean {
  const colon = key.indexOf(":");
  if (colon < 0) return false;
  const prefix = key.slice(0, colon);
  const rest = key.slice(colon + 1);
  switch (prefix) {
    case "hunkSummary":
      return validHunkIds.has(rest);
    case "note":
    case "user": {
      const last = rest.lastIndexOf(":");
      if (last < 0) return false;
      return validHunkIds.has(rest.slice(0, last));
    }
    case "block": {
      const last = rest.lastIndexOf(":");
      if (last < 0) return false;
      return validHunkIds.has(rest.slice(0, last));
    }
    default:
      return false;
  }
}
