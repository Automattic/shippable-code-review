// What a thread *is*, as opposed to where it sits. `threadKey` conflated the
// two — its prefix carried the kind, the rest carried the position. Anchors
// take over positioning, so the kind needs somewhere of its own to live.
//
// Deriving it from the anchor alone doesn't work: an AI annotation and a human
// comment on the same line produce the same anchor, and on a one-line hunk a
// summary produces the same anchor as an annotation.

import { isResponseIntent } from "./types";
import type { Interaction, ThreadKind } from "./types";

/** Read the kind out of a legacy `threadKey`. Null for shapes with no kind —
 *  `agent-detached:` synthetics and anything unparseable. */
export function threadKindFromKey(key: string): ThreadKind | null {
  const colon = key.indexOf(":");
  if (colon < 0) return null;
  switch (key.slice(0, colon)) {
    case "note":
      return "annotation";
    case "hunkSummary":
      return "summary";
    case "user":
    case "block":
    case "userFile":
    case "blockFile":
      return "comment";
    default:
      return null;
  }
}

/** The kind of the thread a list of interactions belongs to. Every entry on a
 *  thread carries the same one, so the first that has it answers for all. Rows
 *  stored before the cutover have none — those fall back to the key that used
 *  to carry it. */
export function threadKindOf(
  list: Interaction[],
  threadKey: string,
): ThreadKind | null {
  for (const ix of list) {
    if (ix.kind) return ix.kind;
  }
  return threadKindFromKey(threadKey);
}

/**
 * True when the interaction responds to another interaction rather than to
 * code. A response intent says so outright — an ack answers an AI annotation
 * but anchors to the annotated line, so its anchor alone would read as a
 * thread head. Only a response can carry one: both write boundaries reject a
 * `line`/`block` target paired with a response intent
 * (`isValidInteractionPair`, and `AskIntent` on the agent's top-level post).
 *
 * An ask can be a response too — a follow-up question — and there the
 * interaction it roots on is what says so.
 */
export function isReply(ix: Interaction): boolean {
  if (isResponseIntent(ix.intent)) return true;
  return ix.anchor?.type === "interaction";
}

/**
 * The ingest-derived head of an annotation or summary thread — the row the
 * static AI pipeline wrote. The dialogue agent shares the "ai" role, so role
 * alone can't tell them apart; the ingest head is the one non-reply row on a
 * thread of ingest kind.
 */
export function isIngestHead(ix: Interaction): boolean {
  return (ix.kind === "annotation" || ix.kind === "summary") && !isReply(ix);
}
