import { describe, expect, it } from "vitest";
import { threadKindFromKey } from "./interactionKind";
import {
  blockCommentKey,
  blockFileCommentKey,
  hunkSummaryReplyKey,
  lineNoteReplyKey,
  teammateReplyKey,
  userCommentKey,
  userFileCommentKey,
} from "./types";

describe("threadKindFromKey", () => {
  it("reads an AI line annotation from a note: key", () => {
    expect(threadKindFromKey(lineNoteReplyKey("cs1/foo.ts#h1", 2))).toBe("annotation");
  });

  it("reads an AI hunk summary from a hunkSummary: key", () => {
    expect(threadKindFromKey(hunkSummaryReplyKey("cs1/foo.ts#h1"))).toBe("summary");
  });

  it("reads a teammate verdict from a teammate: key", () => {
    expect(threadKindFromKey(teammateReplyKey("cs1/foo.ts#h1"))).toBe("verdict");
  });

  it("reads a human comment from each of the four human key shapes", () => {
    expect(threadKindFromKey(userCommentKey("cs1/foo.ts#h1", 2, "c1"))).toBe("comment");
    expect(threadKindFromKey(blockCommentKey("cs1/foo.ts#h1", 1, 3, "c1"))).toBe("comment");
    expect(threadKindFromKey(userFileCommentKey("f1", 40))).toBe("comment");
    expect(threadKindFromKey(blockFileCommentKey("f1", 40, 44))).toBe("comment");
  });

  it("returns null for a key shape it does not recognise", () => {
    expect(threadKindFromKey("agent-detached:a-123")).toBeNull();
    expect(threadKindFromKey("nonsense")).toBeNull();
    expect(threadKindFromKey("")).toBeNull();
  });

  it("does not mistake a hunk id containing a colon-prefixed word for a kind", () => {
    // hunkIds carry `/` and `#`; the prefix is only the span before the FIRST
    // colon, so a path segment called `teammate` can't masquerade as one.
    expect(threadKindFromKey(lineNoteReplyKey("cs1/teammate:x#h1", 0))).toBe("annotation");
  });
});
