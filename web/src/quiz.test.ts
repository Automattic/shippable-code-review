import { describe, it, expect } from "vitest";
import {
  eligibleQuestionsForFile,
  pickNextForFile,
  pickNextForChangeset,
  questionFromWire,
  quizKey,
} from "./quiz";
import type { ChangeSet, DiffFile, Question, QuestionTarget, QuizPlan } from "./types";

const COMMITTED = { type: "committed" as const, sha: "abc123" };

function q(id: string, target: QuestionTarget): Question {
  return { id, type: "q1", target, prompt: "p", expectedAnswer: "c" };
}
const plan = (questions: Question[]): QuizPlan => ({ planId: "p-1", questions });

const fileA: DiffFile = {
  id: "cs-1/a.ts",
  path: "a.ts",
  language: "ts",
  status: "modified",
  hunks: [
    {
      id: "h-a-1",
      header: "@@ -10,3 +10,4 @@",
      oldStart: 10,
      oldCount: 3,
      newStart: 10,
      newCount: 4,
      lines: [
        { kind: "context", text: "const a = 1;", oldNo: 10, newNo: 10 },
        { kind: "del", text: "const b = 2;", oldNo: 11 },
        { kind: "add", text: "const b = 3;", newNo: 11 },
        { kind: "add", text: "const c = 4;", newNo: 12 },
        { kind: "context", text: "export {};", oldNo: 12, newNo: 13 },
      ],
    },
  ],
} as DiffFile;
const fileB: DiffFile = {
  id: "cs-1/b.ts",
  path: "b.ts",
  language: "ts",
  status: "modified",
  hunks: [{ id: "h-b-1", header: "@@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [] }],
} as DiffFile;
const cs: ChangeSet = {
  id: "cs-1",
  title: "x",
  description: "",
  branch: "f",
  base: "main",
  createdAt: "2026-01-01T00:00:00Z",
  author: "u",
  files: [fileA, fileB],
  worktreeSource: { worktreePath: "/wt", commitSha: "abc123", baseSha: "base999", branch: "f" },
};

describe("questionFromWire — the agent's target becomes an Anchor against the loaded diff", () => {
  const wire = (target: unknown) =>
    ({ id: "q", type: "q2", target, prompt: "p?", expectedAnswer: "a" }) as Parameters<
      typeof questionFromWire
    >[0];

  it("changeset, file and symbol targets are already anchors", () => {
    expect(questionFromWire(wire({ type: "changeset" }), cs).target).toEqual({ type: "changeset" });
    expect(questionFromWire(wire({ type: "file", file: "a.ts" }), cs).target).toEqual({
      type: "file",
      file: "a.ts",
    });
    expect(
      questionFromWire(wire({ type: "symbol", file: "a.ts", symbol: "parse" }), cs).target,
    ).toEqual({ type: "symbol", file: "a.ts", symbol: "parse" });
  });

  it("a block inside a hunk takes the loaded view's commit as its origin", () => {
    expect(questionFromWire(wire({ type: "block", file: "a.ts", lo: 11, hi: 12 }), cs).target).toEqual({
      type: "block",
      file: "a.ts",
      lo: 11,
      hi: 12,
      origin: COMMITTED,
    });
  });

  it("a block outside every hunk names unchanged context and still anchors against head", () => {
    expect(questionFromWire(wire({ type: "block", file: "a.ts", lo: 80, hi: 90 }), cs).target).toEqual({
      type: "block",
      file: "a.ts",
      lo: 80,
      hi: 90,
      origin: COMMITTED,
    });
  });

  it("a block in a file the changeset doesn't contain keeps its coordinates — it just never surfaces", () => {
    const question = questionFromWire(wire({ type: "block", file: "gone.ts", lo: 1, hi: 2 }), cs);
    expect(question.target).toEqual({ type: "block", file: "gone.ts", lo: 1, hi: 2, origin: COMMITTED });
    expect(eligibleQuestionsForFile(plan([question]), cs, fileA.id, [])).toEqual([]);
    expect(eligibleQuestionsForFile(plan([question]), cs, fileB.id, [])).toEqual([]);
  });

  it("carries id, type, prompt and expectedAnswer through unchanged", () => {
    expect(questionFromWire(wire({ type: "changeset" }), cs)).toEqual({
      id: "q",
      type: "q2",
      target: { type: "changeset" },
      prompt: "p?",
      expectedAnswer: "a",
    });
  });
});

describe("quizKey", () => {
  it("scopes a question id by the plan that posted it — ids are only unique within one post", () => {
    expect(quizKey("p-1", "q-1")).not.toBe(quizKey("p-2", "q-1"));
    expect(quizKey("p-1", "q-1")).toBe(quizKey("p-1", "q-1"));
  });
});

describe("eligibleQuestionsForFile", () => {
  it("matches every code anchor by its file — file, block, symbol alike", () => {
    const all = [
      q("q-file-a", { type: "file", file: "a.ts" }),
      q("q-block-a", { type: "block", file: "a.ts", lo: 11, hi: 12, origin: COMMITTED }),
      q("q-sym-a", { type: "symbol", file: "a.ts", symbol: "foo" }),
      q("q-file-b", { type: "file", file: "b.ts" }),
      q("q-block-b", { type: "block", file: "b.ts", lo: 1, hi: 1, origin: COMMITTED }),
    ];
    expect(eligibleQuestionsForFile(plan(all), cs, fileA.id, []).map((x) => x.id)).toEqual([
      "q-file-a",
      "q-block-a",
      "q-sym-a",
    ]);
  });

  it("excludes changeset-target questions", () => {
    const all = [q("q-cs", { type: "changeset" })];
    expect(eligibleQuestionsForFile(plan(all), cs, fileA.id, [])).toEqual([]);
  });

  it("excludes questions already in `asked` — under this plan's key", () => {
    const all = [q("q-1", { type: "file", file: "a.ts" })];
    expect(eligibleQuestionsForFile(plan(all), cs, fileA.id, ["p-1:q-1"])).toEqual([]);
    expect(eligibleQuestionsForFile(plan(all), cs, fileA.id, ["p-0:q-1"])).toEqual(all);
  });

  it("returns nothing for a file id the changeset doesn't have", () => {
    const all = [q("q-1", { type: "file", file: "a.ts" })];
    expect(eligibleQuestionsForFile(plan(all), cs, "cs-1/nope.ts", [])).toEqual([]);
  });
});

describe("pickNextForFile", () => {
  const all = [
    q("q-file", { type: "file", file: "a.ts" }),
    q("q-block", { type: "block", file: "a.ts", lo: 11, hi: 12, origin: COMMITTED }),
  ];

  it("returns the head of the eligible queue in emission order", () => {
    expect(pickNextForFile(plan(all), cs, fileA.id, [])?.id).toBe("q-file");
  });

  it("skips asked questions", () => {
    expect(pickNextForFile(plan(all), cs, fileA.id, ["p-1:q-file"])?.id).toBe("q-block");
  });

  it("returns null when nothing eligible remains", () => {
    expect(pickNextForFile(plan([q("q-cs", { type: "changeset" })]), cs, fileA.id, [])).toBeNull();
  });
});

describe("pickNextForChangeset", () => {
  it("prefers the changeset-level question first", () => {
    const all = [
      q("q-file", { type: "file", file: "a.ts" }),
      q("q-cs", { type: "changeset" }),
    ];
    expect(pickNextForChangeset(plan(all), [])?.id).toBe("q-cs");
  });

  it("falls back to the first remaining non-changeset question", () => {
    const all = [
      q("q-cs", { type: "changeset" }),
      q("q-file", { type: "file", file: "a.ts" }),
    ];
    expect(pickNextForChangeset(plan(all), ["p-1:q-cs"])?.id).toBe("q-file");
  });

  it("returns null when everything is asked", () => {
    expect(pickNextForChangeset(plan([q("q-cs", { type: "changeset" })]), ["p-1:q-cs"])).toBeNull();
  });
});
