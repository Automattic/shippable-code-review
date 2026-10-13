import { blockAnchorForFileLines } from "./interactionAnchor";
import type { ChangeSet, Question, QuestionWire, QuizPlan } from "./types";

/** The key `answers` and `asked` use. Ids are only unique within one plan
 *  post, and both slices are shared across every loaded changeset. */
export function quizKey(planId: string, questionId: string): string {
  return `${planId}:${questionId}`;
}

/** A stored question becomes a Question against the loaded diff: block
 *  targets gain the origin only the diff holder can derive; the other
 *  targets are anchors already. */
export function questionFromWire(wire: QuestionWire, cs: ChangeSet): Question {
  const t = wire.target;
  return {
    ...wire,
    target: t.type === "block" ? blockAnchorForFileLines(cs, t.file, t.lo, t.hi) : t,
  };
}

/** Every code anchor carries its file, so a file mark surfaces the
 *  questions anchored in that file — whole-file, block, or symbol alike. */
export function eligibleQuestionsForFile(
  plan: QuizPlan,
  cs: ChangeSet,
  fileId: string,
  asked: string[],
): Question[] {
  const askedSet = new Set(asked);
  const file = cs.files.find((f) => f.id === fileId);
  if (!file) return [];
  return plan.questions.filter(
    (q) =>
      !askedSet.has(quizKey(plan.planId, q.id)) &&
      q.target.type !== "changeset" &&
      q.target.file === file.path,
  );
}

/** Head of the eligible queue for a file mark. Order follows the agent's
 *  emission order — we don't re-sort. */
export function pickNextForFile(
  plan: QuizPlan,
  cs: ChangeSet,
  fileId: string,
  asked: string[],
): Question | null {
  const eligible = eligibleQuestionsForFile(plan, cs, fileId, asked);
  return eligible[0] ?? null;
}

/** Next question for the Shift+S sequence. Picks the first unanswered
 *  question, preferring changeset-level targets, then anything else.
 *  `asked` already filters surfaced questions. */
export function pickNextForChangeset(
  plan: QuizPlan,
  asked: string[],
): Question | null {
  const askedSet = new Set(asked);
  const unanswered = plan.questions.filter((q) => !askedSet.has(quizKey(plan.planId, q.id)));
  return (
    unanswered.find((q) => q.target.type === "changeset") ??
    unanswered[0] ??
    null
  );
}
