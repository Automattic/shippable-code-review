// Typed client for /api/progress/*. Wraps postJson from apiClient — no fetch
// plumbing here, same shape as interactionClient.ts. Server contracts are
// binding (landed in Task 3): see server/src/progress-endpoints.ts.

import { getJson, postJson } from "./apiClient";
import type { FileRanges, Range } from "./readLineRanges";
import type { QuizSelfEval } from "./types";

export interface ReadLineFile extends FileRanges {
  path: string;
}

export interface QuizResponse {
  planId: string;
  questionId: string;
  answer: string;
  selfEval: QuizSelfEval | null;
  submittedAt: string;
}

/** GET /api/progress response — the current user's rows for one changeset. */
export interface ProgressSnapshot {
  readLines: ReadLineFile[];
  fileSignOffs: string[];
  reviewedTokens: string[];
  /** Answers to the changeset's visible quiz. */
  quizResponses: QuizResponse[];
}

/** Fetch the current user's progress for `changesetId`. */
export async function getProgress(changesetId: string): Promise<ProgressSnapshot> {
  return getJson<ProgressSnapshot>(
    `/api/progress?changesetId=${encodeURIComponent(changesetId)}`,
  );
}

/** Replace read-line ranges for every listed path. Both-empty ranges for a
 *  path delete its row server-side. Only send files that actually changed —
 *  the caller (useProgressSync) diffs against the last-flushed baseline. */
export async function postReadLines(
  changesetId: string,
  files: ReadLineFile[],
): Promise<void> {
  await postJson<{ ok: true }>("/api/progress/read-lines", { changesetId, files });
}

/** Set (or clear) a file's sign-off for the current user. */
export async function postFileSignOff(
  changesetId: string,
  path: string,
  signedOff: boolean,
): Promise<void> {
  await postJson<{ ok: true }>("/api/progress/file-sign-off", {
    changesetId,
    path,
    signedOff,
  });
}

/** Set (or clear) a changeset's sign-off at `reviewToken` (the current
 *  revision — see getChangesetReviewToken in state.ts). */
export async function postChangesetSignOff(
  changesetId: string,
  reviewToken: string,
  signedOff: boolean,
): Promise<void> {
  await postJson<{ ok: true }>("/api/progress/changeset-sign-off", {
    changesetId,
    reviewToken,
    signedOff,
  });
}

/** Store a quiz answer, a self-eval, or both. A self-eval alone updates
 *  the answer already stored for that question. */
export async function postQuizResponse(
  changesetId: string,
  planId: string,
  questionId: string,
  response: { answer: string; selfEval?: QuizSelfEval } | { selfEval: QuizSelfEval },
): Promise<void> {
  await postJson<{ ok: true }>("/api/progress/quiz-response", {
    changesetId,
    planId,
    questionId,
    ...response,
  });
}

export type { Range };
