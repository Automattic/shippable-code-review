import { blockAnchorForFileLines } from "./interactionAnchor";
import type { ChangeSet, Question, QuestionWire } from "./types";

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
  all: Question[],
  cs: ChangeSet,
  fileId: string,
  asked: string[],
): Question[] {
  const askedSet = new Set(asked);
  const file = cs.files.find((f) => f.id === fileId);
  if (!file) return [];
  return all.filter(
    (q) =>
      !askedSet.has(q.id) &&
      q.target.type !== "changeset" &&
      q.target.file === file.path,
  );
}

/** Head of the eligible queue for a file mark. Order follows the agent's
 *  emission order — we don't re-sort. */
export function pickNextForFile(
  all: Question[],
  cs: ChangeSet,
  fileId: string,
  asked: string[],
): Question | null {
  const eligible = eligibleQuestionsForFile(all, cs, fileId, asked);
  return eligible[0] ?? null;
}

/** Next question for the Shift+S sequence. Picks the first unanswered
 *  question, preferring changeset-level targets, then anything else.
 *  `asked` already filters surfaced questions. */
export function pickNextForChangeset(
  all: Question[],
  asked: string[],
): Question | null {
  const askedSet = new Set(asked);
  const unanswered = all.filter((q) => !askedSet.has(q.id));
  return (
    unanswered.find((q) => q.target.type === "changeset") ??
    unanswered[0] ??
    null
  );
}
