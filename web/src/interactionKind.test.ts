import { describe, expect, it } from "vitest";
import { isReply, threadKindFromKey } from "./interactionKind";
import {
  blockCommentKey,
  blockFileCommentKey,
  hunkSummaryReplyKey,
  lineNoteReplyKey,
  userCommentKey,
  userFileCommentKey,
} from "./types";
import type { Anchor } from "./primitives/anchor";
import type { Interaction } from "./types";

describe("threadKindFromKey", () => {
  it("reads an AI line annotation from a note: key", () => {
    expect(threadKindFromKey(lineNoteReplyKey("cs1/foo.ts#h1", 2))).toBe("annotation");
  });

  it("reads an AI hunk summary from a hunkSummary: key", () => {
    expect(threadKindFromKey(hunkSummaryReplyKey("cs1/foo.ts#h1"))).toBe("summary");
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

describe("isReply", () => {
  const CODE: Anchor = {
    type: "block", file: "a.ts", lo: 1, hi: 1,
    origin: { type: "committed", sha: "cs1" },
  };
  const ON_INTERACTION: Anchor = { type: "interaction", interactionId: "r1" };

  function ix(over: Partial<Interaction> = {}): Interaction {
    return {
      id: "x",
      threadKey: userCommentKey("cs1/a.ts#h1", 0, "c1"),
      target: "line",
      intent: "comment",
      author: "you",
      authorRole: "user",
      body: "b",
      createdAt: "2026-08-14T00:00:00.000Z",
      ...over,
    };
  }

  // An ack answers an AI annotation but anchors to the annotated line, so the
  // anchor alone would call it a thread head.
  it("counts a response intent as a reply even when it anchors to code", () => {
    expect(isReply(ix({ intent: "ack", anchor: CODE }))).toBe(true);
    expect(isReply(ix({ intent: "unack", anchor: CODE }))).toBe(true);
    expect(isReply(ix({ intent: "accept", anchor: CODE }))).toBe(true);
    expect(isReply(ix({ intent: "reject", anchor: CODE }))).toBe(true);
  });

  it("counts an ask that roots on another interaction as a reply", () => {
    expect(isReply(ix({ intent: "question", anchor: ON_INTERACTION }))).toBe(true);
  });

  it("does not count an ask that roots on code as a reply", () => {
    expect(isReply(ix({ intent: "comment", anchor: CODE }))).toBe(false);
    expect(isReply(ix({ intent: "blocker", anchor: CODE }))).toBe(false);
  });

  it("falls back to target when the row carries no anchor", () => {
    expect(isReply(ix({ intent: "comment", target: "reply" }))).toBe(true);
    expect(isReply(ix({ intent: "comment", target: "line" }))).toBe(false);
    expect(isReply(ix({ intent: "comment", target: "block" }))).toBe(false);
  });
});
