// What a thread *is*, as opposed to where it sits. `threadKey` conflated the
// two — its prefix carried the kind, the rest carried the position. Anchors
// take over positioning, so the kind needs somewhere of its own to live.
//
// Deriving it from the anchor alone doesn't work: an AI annotation and a human
// comment on the same line produce the same anchor, and on a one-line hunk a
// summary produces the same anchor as an annotation.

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
    case "teammate":
      return "verdict";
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
