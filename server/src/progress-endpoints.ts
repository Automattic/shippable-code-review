// Handlers for /api/progress and /api/prefs — the HTTP edge over
// progress-store.ts and prefs-store.ts. Validation lives here (trust the
// boundary); the stores are not re-validated. Identity is required on every
// endpoint here — no anonymous progress.

import type { IncomingMessage, ServerResponse } from "node:http";
import { writeJson, readJson } from "./http.ts";
import { getRequestIdentity } from "./identity.ts";
import {
  replaceReadLines,
  getProgress,
  setFileSignOff,
  setChangesetSignOff,
  upsertQuizResponse,
  type QuizSelfEval,
  type ReadLineFile,
  type Range,
} from "./db/progress-store.ts";
import { getPlan } from "./db/plan-store.ts";
import { getPrefs, setPref } from "./db/prefs-store.ts";
import { emit } from "./sse.ts";

const MAX_ID_LENGTH = 200;
const MAX_PATH_LENGTH = 1024;
const MAX_RANGE_VALUE = 10_000_000;
const MAX_RANGES_PER_SIDE = 2000;
const MAX_FILES_PER_BATCH = 500;
const MAX_PREF_KEY_LENGTH = 128;
const MAX_PREF_VALUE_BYTES = 16 * 1024;

// ─── Pure validation helpers ────────────────────────────────────────────────
// No I/O — exported so they're unit-testable without HTTP or DB plumbing.

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** Shared shape for changesetId / reviewToken: non-empty string, ≤200 chars. */
export function validateId(
  value: unknown,
  fieldName: string,
): ValidationResult<string> {
  if (typeof value !== "string" || value === "") {
    return { ok: false, error: `${fieldName} must be a non-empty string` };
  }
  if (value.length > MAX_ID_LENGTH) {
    return {
      ok: false,
      error: `${fieldName} must be ${MAX_ID_LENGTH} characters or fewer`,
    };
  }
  return { ok: true, value };
}

export function validatePath(value: unknown): ValidationResult<string> {
  if (typeof value !== "string" || value === "") {
    return { ok: false, error: "path must be a non-empty string" };
  }
  if (value.length > MAX_PATH_LENGTH) {
    return {
      ok: false,
      error: `path must be ${MAX_PATH_LENGTH} characters or fewer`,
    };
  }
  return { ok: true, value };
}

/** One side (new or old) of a file's read ranges: [lo, hi] integer pairs. */
export function validateRanges(
  value: unknown,
  fieldName: string,
): ValidationResult<Range[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: `${fieldName} must be an array` };
  }
  if (value.length > MAX_RANGES_PER_SIDE) {
    return {
      ok: false,
      error: `${fieldName} must have ${MAX_RANGES_PER_SIDE} pairs or fewer`,
    };
  }
  const ranges: Range[] = [];
  for (const pair of value) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Number.isInteger(pair[0]) ||
      !Number.isInteger(pair[1])
    ) {
      return {
        ok: false,
        error: `${fieldName} entries must be [lo, hi] integer pairs`,
      };
    }
    const [lo, hi] = pair as [number, number];
    if (lo < 0 || hi < lo || hi > MAX_RANGE_VALUE) {
      return {
        ok: false,
        error: `${fieldName} entries must satisfy 0 <= lo <= hi <= ${MAX_RANGE_VALUE}`,
      };
    }
    ranges.push([lo, hi]);
  }
  return { ok: true, value: ranges };
}

export function validateReadLineFile(value: unknown): ValidationResult<ReadLineFile> {
  if (!value || typeof value !== "object") {
    return { ok: false, error: "each file must be an object" };
  }
  const f = value as Record<string, unknown>;
  const path = validatePath(f.path);
  if (!path.ok) return path;
  const newRanges = validateRanges(f.newRanges, "newRanges");
  if (!newRanges.ok) return newRanges;
  const oldRanges = validateRanges(f.oldRanges, "oldRanges");
  if (!oldRanges.ok) return oldRanges;
  return {
    ok: true,
    value: { path: path.value, newRanges: newRanges.value, oldRanges: oldRanges.value },
  };
}

export function validateReadLineFiles(value: unknown): ValidationResult<ReadLineFile[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: "files must be an array" };
  }
  if (value.length > MAX_FILES_PER_BATCH) {
    return {
      ok: false,
      error: `files must have ${MAX_FILES_PER_BATCH} entries or fewer`,
    };
  }
  const files: ReadLineFile[] = [];
  for (const raw of value) {
    const file = validateReadLineFile(raw);
    if (!file.ok) return file;
    files.push(file.value);
  }
  return { ok: true, value: files };
}

export function validateBoolean(
  value: unknown,
  fieldName: string,
): ValidationResult<boolean> {
  if (typeof value !== "boolean") {
    return { ok: false, error: `${fieldName} must be a boolean` };
  }
  return { ok: true, value };
}

export function validatePrefKey(value: unknown): ValidationResult<string> {
  if (typeof value !== "string" || value === "") {
    return { ok: false, error: "key must be a non-empty string" };
  }
  if (value.length > MAX_PREF_KEY_LENGTH) {
    return {
      ok: false,
      error: `key must be ${MAX_PREF_KEY_LENGTH} characters or fewer`,
    };
  }
  return { ok: true, value };
}

/**
 * `null` is the delete sentinel (returned as-is); anything else is
 * JSON-serialized and size-checked. `undefined` (the field was omitted) is
 * rejected — callers must say "delete" explicitly with `null`.
 */
export function validatePrefValue(value: unknown): ValidationResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (value === undefined) return { ok: false, error: "value is required" };
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") > MAX_PREF_VALUE_BYTES) {
    return {
      ok: false,
      error: `value must serialize to ${MAX_PREF_VALUE_BYTES} bytes or fewer`,
    };
  }
  return { ok: true, value: json };
}

// ─── Identity gate ───────────────────────────────────────────────────────────

/** Resolves the caller's userId or writes the 400 and returns null. */
function requireIdentity(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): string | null {
  const identity = getRequestIdentity(req);
  if (!identity) {
    writeJson(res, origin, 400, { error: "identity required" });
    return null;
  }
  return identity.userId;
}

// ─── Handlers ────────────────────────────────────────────────────────────────

/** GET /api/progress?changesetId=<id> → ProgressSnapshot */
export async function handleProgressGet(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const userId = requireIdentity(req, res, origin);
  if (userId === null) return;

  const url = new URL(req.url ?? "", "http://localhost");
  const changesetId = validateId(url.searchParams.get("changesetId"), "changesetId");
  if (!changesetId.ok) {
    writeJson(res, origin, 400, { error: changesetId.error });
    return;
  }

  writeJson(res, origin, 200, getProgress(userId, changesetId.value));
}

/** POST /api/progress/read-lines — { changesetId, files: ReadLineFile[] } → { ok: true } */
export async function handleProgressReadLines(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const userId = requireIdentity(req, res, origin);
  if (userId === null) return;

  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  const changesetId = validateId(b.changesetId, "changesetId");
  if (!changesetId.ok) {
    writeJson(res, origin, 400, { error: changesetId.error });
    return;
  }
  const files = validateReadLineFiles(b.files);
  if (!files.ok) {
    writeJson(res, origin, 400, { error: files.error });
    return;
  }

  replaceReadLines(userId, changesetId.value, files.value);
  writeJson(res, origin, 200, { ok: true });
}

/** POST /api/progress/file-sign-off — { changesetId, path, signedOff } → { ok: true } */
export async function handleProgressFileSignOff(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const userId = requireIdentity(req, res, origin);
  if (userId === null) return;

  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  const changesetId = validateId(b.changesetId, "changesetId");
  if (!changesetId.ok) {
    writeJson(res, origin, 400, { error: changesetId.error });
    return;
  }
  const path = validatePath(b.path);
  if (!path.ok) {
    writeJson(res, origin, 400, { error: path.error });
    return;
  }
  const signedOff = validateBoolean(b.signedOff, "signedOff");
  if (!signedOff.ok) {
    writeJson(res, origin, 400, { error: signedOff.error });
    return;
  }

  const now = new Date().toISOString();
  setFileSignOff(userId, changesetId.value, path.value, signedOff.value, now);
  emit(changesetId.value, "sign_off.changed", {
    userId,
    file: path.value,
    signedAt: signedOff.value ? now : null,
  });
  writeJson(res, origin, 200, { ok: true });
}

/** POST /api/progress/changeset-sign-off — { changesetId, reviewToken, signedOff } → { ok: true } */
export async function handleProgressChangesetSignOff(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const userId = requireIdentity(req, res, origin);
  if (userId === null) return;

  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  const changesetId = validateId(b.changesetId, "changesetId");
  if (!changesetId.ok) {
    writeJson(res, origin, 400, { error: changesetId.error });
    return;
  }
  const reviewToken = validateId(b.reviewToken, "reviewToken");
  if (!reviewToken.ok) {
    writeJson(res, origin, 400, { error: reviewToken.error });
    return;
  }
  const signedOff = validateBoolean(b.signedOff, "signedOff");
  if (!signedOff.ok) {
    writeJson(res, origin, 400, { error: signedOff.error });
    return;
  }

  const now = new Date().toISOString();
  setChangesetSignOff(
    userId,
    changesetId.value,
    reviewToken.value,
    signedOff.value,
    now,
  );
  emit(changesetId.value, "changeset_sign_off.changed", {
    userId,
    signedAt: signedOff.value ? now : null,
  });
  writeJson(res, origin, 200, { ok: true });
}

/** GET /api/prefs → { prefs: Record<key, unknown> } */
const QUIZ_SELF_EVALS: readonly QuizSelfEval[] = ["got_it", "expected_wrong", "missed"];
const MAX_ANSWER_BYTES = 16 * 1024;

// POST /api/progress/quiz-response — body { changesetId, planId, questionId,
// answer?, selfEval? }. A submit carries `answer` (with or without an eval);
// a later eval carries `selfEval` alone and updates the existing row (§12).
// `planId` must be a plan of `changesetId`: question ids are only unique
// within one post, so the plan is what the answer is keyed to.
export async function handleProgressQuizResponse(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const userId = requireIdentity(req, res, origin);
  if (userId === null) return;

  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  const changesetId = validateId(b.changesetId, "changesetId");
  if (!changesetId.ok) {
    writeJson(res, origin, 400, { error: changesetId.error });
    return;
  }
  const planId = validateId(b.planId, "planId");
  if (!planId.ok) {
    writeJson(res, origin, 400, { error: planId.error });
    return;
  }
  const questionId = validateId(b.questionId, "questionId");
  if (!questionId.ok) {
    writeJson(res, origin, 400, { error: questionId.error });
    return;
  }
  const answer =
    b.answer === undefined
      ? undefined
      : typeof b.answer === "string" &&
          b.answer.trim() !== "" &&
          Buffer.byteLength(b.answer) <= MAX_ANSWER_BYTES
        ? b.answer
        : null;
  if (answer === null) {
    writeJson(res, origin, 400, { error: "answer must be a non-empty string ≤ 16 KiB" });
    return;
  }
  const selfEval =
    b.selfEval === undefined
      ? undefined
      : QUIZ_SELF_EVALS.includes(b.selfEval as QuizSelfEval)
        ? (b.selfEval as QuizSelfEval)
        : null;
  if (selfEval === null) {
    writeJson(res, origin, 400, { error: `selfEval must be one of ${QUIZ_SELF_EVALS.join(", ")}` });
    return;
  }
  if (answer === undefined && selfEval === undefined) {
    writeJson(res, origin, 400, { error: "expected answer and/or selfEval" });
    return;
  }

  const plan = getPlan(planId.value);
  if (!plan || plan.changesetId !== changesetId.value) {
    writeJson(res, origin, 404, { error: "no such plan for this changeset" });
    return;
  }

  const result = upsertQuizResponse(userId, {
    planId: planId.value,
    questionId: questionId.value,
    answer,
    selfEval,
  });
  if (result === "not_found") {
    writeJson(res, origin, 404, { error: "no answer to evaluate yet" });
    return;
  }
  writeJson(res, origin, 200, { ok: true });
}

export async function handlePrefsGet(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const userId = requireIdentity(req, res, origin);
  if (userId === null) return;

  const rows = getPrefs(userId);
  const prefs: Record<string, unknown> = {};
  for (const [key, valueJson] of Object.entries(rows)) {
    try {
      prefs[key] = JSON.parse(valueJson);
    } catch {
      // A row whose value_json fails to parse is skipped, not surfaced as an
      // error — one corrupt pref shouldn't fail every other pref's read.
    }
  }
  writeJson(res, origin, 200, { prefs });
}

/** POST /api/prefs — { key, value } → { ok: true }; value: null deletes. */
export async function handlePrefsSet(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const userId = requireIdentity(req, res, origin);
  if (userId === null) return;

  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  const key = validatePrefKey(b.key);
  if (!key.ok) {
    writeJson(res, origin, 400, { error: key.error });
    return;
  }
  const value = validatePrefValue(b.value);
  if (!value.ok) {
    writeJson(res, origin, 400, { error: value.error });
    return;
  }

  setPref(userId, key.value, value.value);
  writeJson(res, origin, 200, { ok: true });
}
