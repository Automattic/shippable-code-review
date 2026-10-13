import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as agentQueue from "./agent-queue.ts";
import { insertChangeset } from "./db/changeset-store.ts";
import { resetForTests } from "./db/index.ts";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";

// End-to-end proof of the quiz data path (step 9, §12) through the real
// createApp routing: an agent posts a plan with questions, the reviewer
// answers and self-evaluates through the progress write, and the progress
// snapshot hands both back.

let app: InjectedApp;

beforeEach(async () => {
  app = await startInjectedApp();
});

afterEach(() => {
  app.close();
  agentQueue.resetForTests();
  resetForTests();
});

const ROMINA = { "x-shippable-user-id": "u-romina", "x-shippable-user-role": "human" };

describe("quiz round trip", () => {
  it("post plan with questions → answer → self-eval → snapshot", async () => {
    const posted = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      headers: { "x-shippable-user-id": "agent-1", "x-shippable-user-role": "ai" },
      body: {
        changesetId: "wt-abc",
        headline: "h",
        structure: { files: [], symbols: [] },
        claims: [],
        entryPoints: [],
        questions: [
          { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "What does this do?", expectedAnswer: "Moves presence." },
        ],
      },
    });
    expect(posted.status).toBe(200);
    const planId = posted.body.id as string;

    const answered = await app.inject({
      method: "POST",
      url: "/api/progress/quiz-response",
      headers: ROMINA,
      body: { changesetId: "wt-abc", planId, questionId: "q-cs", answer: "replaces presence.changed" },
    });
    expect(answered.status).toBe(200);
    const evaluated = await app.inject({
      method: "POST",
      url: "/api/progress/quiz-response",
      headers: ROMINA,
      body: { changesetId: "wt-abc", planId, questionId: "q-cs", selfEval: "got_it" },
    });
    expect(evaluated.status).toBe(200);

    const snap = await app.inject({ method: "GET", url: "/api/progress?changesetId=wt-abc", headers: ROMINA });
    expect(snap.status).toBe(200);
    expect(snap.body.quizResponses).toEqual([
      expect.objectContaining({ planId, questionId: "q-cs", answer: "replaces presence.changed", selfEval: "got_it" }),
    ]);
  });
});

// A question about a file the changeset doesn't contain can never surface —
// the reviewer never marks that file — so it is rejected where the agent can
// still fix it, not stored as a silently dead quiz.
describe("quiz targets name files in the changeset", () => {
  const AGENT = { "x-shippable-user-id": "agent-1", "x-shippable-user-role": "ai" };
  const plan = (questions: unknown[]) => ({
    changesetId: "wt-files",
    headline: "h",
    structure: { files: [], symbols: [] },
    claims: [],
    entryPoints: [],
    questions,
  });

  beforeEach(() => {
    insertChangeset(
      {
        id: "wt-files",
        parentChangesetId: null,
        sourceType: "worktree",
        source: { workdir: "/tmp/wt", branch: "main", identifier: "q", dirty: false },
        ingestedAt: "2026-01-01T00:00:00.000Z",
      },
      [
        { path: "src/a.ts", status: "modified", file: {} },
        { path: "lib/b.php", status: "added", file: {} },
      ],
    );
  });

  it("accepts changeset, file, symbol and block targets on files in the diff", async () => {
    const posted = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      headers: AGENT,
      body: plan([
        { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "p?", expectedAnswer: "a" },
        { id: "q-a", type: "q1", target: { type: "file", file: "src/a.ts" }, prompt: "p?", expectedAnswer: "a" },
        { id: "q-b", type: "q2", target: { type: "symbol", file: "lib/b.php", symbol: "run" }, prompt: "p?", expectedAnswer: "a" },
        { id: "q-c", type: "q2", target: { type: "block", file: "lib/b.php", lo: 3, hi: 9 }, prompt: "p?", expectedAnswer: "a" },
      ]),
    });
    expect(posted.status).toBe(200);
  });

  it("rejects the post, naming each question whose file is not in the diff", async () => {
    const posted = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      headers: AGENT,
      body: plan([
        { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "p?", expectedAnswer: "a" },
        { id: "q-gone", type: "q1", target: { type: "file", file: "lib/gone.php" }, prompt: "p?", expectedAnswer: "a" },
        { id: "q-far", type: "q2", target: { type: "block", file: "src/far.ts", lo: 1, hi: 2 }, prompt: "p?", expectedAnswer: "a" },
      ]),
    });
    expect(posted.status).toBe(400);
    expect(posted.body.error).toContain("q-gone");
    expect(posted.body.error).toContain("lib/gone.php");
    expect(posted.body.error).toContain("q-far");
    expect(posted.body.error).toContain("src/far.ts");

    const plans = await app.inject({ method: "GET", url: "/api/plans?changesetId=wt-files", headers: AGENT });
    expect(plans.body.quiz).toBeNull();
  });

  it("a file-targeted question for a changeset the server has never seen is rejected too", async () => {
    const posted = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      headers: AGENT,
      body: {
        ...plan([
          { id: "q-a", type: "q1", target: { type: "file", file: "src/a.ts" }, prompt: "p?", expectedAnswer: "a" },
        ]),
        changesetId: "wt-unknown",
      },
    });
    expect(posted.status).toBe(400);
    expect(posted.body.error).toContain("src/a.ts");
  });
});
