import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as agentQueue from "./agent-queue.ts";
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
