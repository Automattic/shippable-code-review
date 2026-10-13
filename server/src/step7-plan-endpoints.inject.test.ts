import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as agentQueue from "./agent-queue.ts";
import { insertChangeset } from "./db/changeset-store.ts";
import { getDb, resetForTests } from "./db/index.ts";
import { getPlan, insertPlan, latestPlanForChangeset } from "./db/plan-store.ts";
import { claimNext, enqueueJob } from "./db/queue-store.ts";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";

let app: InjectedApp;

beforeEach(async () => {
  app = await startInjectedApp();
});

afterEach(() => {
  app.close();
  agentQueue.resetForTests();
  resetForTests();
});

describe("GET /api/plans", () => {
  it("returns the latest plan for a changeset, camelCase and parsed", async () => {
    insertPlan({
      changesetId: "wt-abc",
      source: "rule",
      headline: "old",
      structure: { files: [], symbols: [] },
      claims: [],
      entryPoints: [],
      createdAt: "2026-09-01T00:00:00.000Z",
    });
    insertPlan({
      changesetId: "wt-abc",
      source: "ai",
      headline: "new",
      structure: { files: [{ path: "a.ts" }], symbols: [] },
      claims: [{ text: "x", references: [{ type: "file", file: "a.ts" }] }],
      entryPoints: [],
      generatedBy: "agent-1",
      createdAt: "2026-09-02T00:00:00.000Z",
    });

    const r = await app.inject({
      method: "GET",
      url: "/api/plans?changesetId=wt-abc",
    });
    expect(r.status).toBe(200);
    const plan = r.body.plan as Record<string, unknown>;
    expect(plan.headline).toBe("new");
    expect(plan.source).toBe("ai");
    expect(plan.generatedBy).toBe("agent-1");
    expect((plan.structure as { files: unknown[] }).files).toHaveLength(1);
  });

  it("returns plan null for a changeset with no plan", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/api/plans?changesetId=wt-none",
    });
    expect(r.status).toBe(200);
    expect(r.body.plan).toBeNull();
  });

  it("rejects a missing changesetId", async () => {
    const r = await app.inject({ method: "GET", url: "/api/plans" });
    expect(r.status).toBe(400);
  });
});

describe("deprecated Anthropic endpoints (step 7)", () => {
  it("stamps /api/plan with a Deprecation header while it still answers", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/plan",
      body: { changeset: { id: "x", files: [] } },
    });
    expect(r.headers?.deprecation).toBe("true");
  });

  it("stamps /api/review with a Deprecation header while it still answers", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/review",
      body: { text: "hi" },
    });
    expect(r.headers?.deprecation).toBe("true");
  });
});

describe("POST /api/agent-queue/jobs", () => {
  it("queues a plan job for a watched channel, identity stamped", async () => {
    agentQueue.markWatchPoll("/wt/a");
    const r = await app.inject({
      method: "POST",
      url: "/api/agent-queue/jobs",
      headers: { "x-shippable-user-id": "u-romina" },
      body: { type: "plan", changesetId: "wt-abc", worktreePath: "/wt/a" },
    });
    expect(r.status).toBe(200);
    const row = getDb()
      .prepare("SELECT * FROM agent_queue WHERE id = ?")
      .get(r.body.id) as Record<string, unknown>;
    expect(row.request_type).toBe("plan");
    expect(row.status).toBe("pending");
    expect(row.changeset_id).toBe("wt-abc");
    expect(row.requested_by).toBe("u-romina");
  });

  it("queues a review job the same way", async () => {
    agentQueue.markWatchPoll("/wt/a");
    const r = await app.inject({
      method: "POST",
      url: "/api/agent-queue/jobs",
      body: { type: "review", changesetId: "wt-abc", worktreePath: "/wt/a" },
    });
    expect(r.status).toBe(200);
    const row = getDb()
      .prepare("SELECT request_type FROM agent_queue WHERE id = ?")
      .get(r.body.id) as { request_type: string };
    expect(row.request_type).toBe("review");
  });

  it("409s when no agent is watching the channel — never queue an unclaimable job", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent-queue/jobs",
      body: { type: "plan", changesetId: "wt-abc", worktreePath: "/wt/nobody" },
    });
    expect(r.status).toBe(409);
    const n = getDb()
      .prepare("SELECT COUNT(*) AS n FROM agent_queue")
      .get() as { n: number };
    expect(n.n).toBe(0);
  });

  it("rejects an interaction type — those ride the enqueue path", async () => {
    agentQueue.markWatchPoll("/wt/a");
    const r = await app.inject({
      method: "POST",
      url: "/api/agent-queue/jobs",
      body: { type: "interaction", changesetId: "wt-abc", worktreePath: "/wt/a" },
    });
    expect(r.status).toBe(400);
  });

  it("rejects missing fields", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent-queue/jobs",
      body: { type: "plan" },
    });
    expect(r.status).toBe(400);
  });
});

describe("POST /api/agent/plans", () => {
  function validBody(over: Record<string, unknown> = {}) {
    return {
      changesetId: "wt-abc",
      headline: "tighten the parser",
      structure: { files: [{ path: "a.ts" }], symbols: [] },
      claims: [
        { text: "parser now rejects x", evidence: [{ kind: "file", path: "a.ts" }] },
      ],
      entryPoints: [],
      ...over,
    };
  }

  it("inserts the AI plan and completes the claimed plan job with result_id", async () => {
    enqueueJob({ requestType: "plan", channelPath: "/wt/a", changesetId: "wt-abc" });
    const claimed = claimNext({ channels: ["/wt/a"], claimedBy: "agent-1" })!;
    expect(claimed.requestType).toBe("plan");
    expect(claimed.status).toBe("in_progress");

    const r = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      headers: { "x-shippable-user-id": "agent-1", "x-shippable-user-role": "ai" },
      body: validBody(),
    });
    expect(r.status).toBe(200);
    const planId = r.body.id as string;
    expect(planId).toMatch(/^p-/);

    const plan = latestPlanForChangeset("wt-abc")!;
    expect(plan.id).toBe(planId);
    expect(plan.source).toBe("ai");
    expect(plan.generatedBy).toBe("agent-1");

    const job = getDb()
      .prepare("SELECT status, result_id FROM agent_queue WHERE id = ?")
      .get(claimed.id) as Record<string, unknown>;
    expect(job.status).toBe("done");
    expect(job.result_id).toBe(planId);
  });

  it("still inserts when no plan job is claimed (agent-initiated regenerate)", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      headers: { "x-shippable-user-id": "agent-1" },
      body: validBody(),
    });
    expect(r.status).toBe(200);
    expect(latestPlanForChangeset("wt-abc")).not.toBeNull();
  });

  it("truncates entryPoints to three", async () => {
    await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      body: validBody({
        entryPoints: [
          { fileId: "f1", reason: { text: "a", evidence: [] } },
          { fileId: "f2", reason: { text: "b", evidence: [] } },
          { fileId: "f3", reason: { text: "c", evidence: [] } },
          { fileId: "f4", reason: { text: "d", evidence: [] } },
        ],
      }),
    });
    expect(latestPlanForChangeset("wt-abc")!.entryPoints).toHaveLength(3);
  });

  it("rejects a claim with no evidence (§7 write-time invariant)", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      body: validBody({ claims: [{ text: "unbacked", evidence: [] }] }),
    });
    expect(r.status).toBe(400);
    expect(latestPlanForChangeset("wt-abc")).toBeNull();
  });

  it("rejects a missing or empty headline", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      body: validBody({ headline: "" }),
    });
    expect(r.status).toBe(400);
  });

  it("rejects a non-object structure", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      body: validBody({ structure: "nope" }),
    });
    expect(r.status).toBe(400);
  });
});

describe("POST /api/agent/queue/complete", () => {
  function claimReviewJob(): string {
    const id = enqueueJob({
      requestType: "review",
      channelPath: "/wt/a",
      changesetId: "wt-abc",
    });
    getDb()
      .prepare(
        "UPDATE agent_queue SET status = 'in_progress', claimed_by = 'agent-1' WHERE id = ?",
      )
      .run(id);
    return id;
  }

  it("marks a claimed job done", async () => {
    const id = claimReviewJob();
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/queue/complete",
      body: { id, ok: true },
    });
    expect(r.status).toBe(200);
    const row = getDb()
      .prepare("SELECT status, completed_at, error_msg FROM agent_queue WHERE id = ?")
      .get(id) as Record<string, unknown>;
    expect(row.status).toBe("done");
    expect(typeof row.completed_at).toBe("string");
    expect(row.error_msg).toBeNull();
  });

  it("marks a claimed job failed with the agent's message", async () => {
    const id = claimReviewJob();
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/queue/complete",
      body: { id, ok: false, errorMsg: "diff too large" },
    });
    expect(r.status).toBe(200);
    const row = getDb()
      .prepare("SELECT status, error_msg FROM agent_queue WHERE id = ?")
      .get(id) as Record<string, unknown>;
    expect(row.status).toBe("failed");
    expect(row.error_msg).toBe("diff too large");
  });

  it("409s a job that was never claimed", async () => {
    const id = enqueueJob({
      requestType: "review",
      channelPath: "/wt/a",
      changesetId: "wt-abc",
    });
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/queue/complete",
      body: { id, ok: true },
    });
    expect(r.status).toBe(409);
  });

  it("404s an unknown job id", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/queue/complete",
      body: { id: "q-nope", ok: true },
    });
    expect(r.status).toBe(404);
  });

  it("rejects a body without id or ok", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/queue/complete",
      body: { ok: true },
    });
    expect(r.status).toBe(400);
  });
});

describe("POST /api/agent/plans — questions (step 9, §12)", () => {
  const QUESTIONS = [
    { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "What does this do?", expectedAnswer: "Moves presence." },
    { id: "q-block", type: "q2", target: { type: "block", file: "a.ts", lo: 3, hi: 9 }, prompt: "What if lo > hi?", expectedAnswer: "Rejected." },
    { id: "q-sym", type: "q2", target: { type: "symbol", file: "a.ts", symbol: "parse" }, prompt: "Who calls parse?", expectedAnswer: "b.ts." },
    { id: "q-file", type: "q1", target: { type: "file", file: "a.ts" }, prompt: "What does a.ts do?", expectedAnswer: "Parses." },
  ];
  function body(over: Record<string, unknown> = {}) {
    return {
      changesetId: "wt-abc",
      headline: "tighten the parser",
      structure: { files: [{ path: "a.ts" }], symbols: [] },
      claims: [{ text: "x", evidence: [{ kind: "file", path: "a.ts" }] }],
      entryPoints: [],
      ...over,
    };
  }
  const post = (b: unknown) =>
    app.inject({
      method: "POST",
      url: "/api/agent/plans",
      headers: { "x-shippable-user-id": "agent-1", "x-shippable-user-role": "ai" },
      body: b,
    });

  // File-targeted questions must name files the changeset holds.
  beforeEach(() => {
    insertChangeset(
      {
        id: "wt-abc",
        parentChangesetId: null,
        sourceType: "worktree",
        source: { workdir: "/tmp/wt", branch: "main", identifier: "abc", dirty: false },
        ingestedAt: "2026-01-01T00:00:00.000Z",
      },
      [{ path: "a.ts", status: "modified", file: {} }],
    );
  });

  it("stores every target shape and serves them back on GET /api/plans", async () => {
    const r = await post(body({ questions: QUESTIONS }));
    expect(r.status).toBe(200);
    const get = await app.inject({ method: "GET", url: "/api/plans?changesetId=wt-abc" });
    expect((get.body as { plan: { questions: unknown } }).plan.questions).toEqual(QUESTIONS);
  });

  it("omitted questions store null; an explicit [] stores []", async () => {
    const omitted = await post(body());
    expect(getPlan(omitted.body.id as string)!.questions).toBeNull();
    const cleared = await post(body({ questions: [] }));
    expect(getPlan(cleared.body.id as string)!.questions).toEqual([]);
  });

  it("rejects duplicate question ids within one post", async () => {
    const r = await post(body({ questions: [QUESTIONS[0], { ...QUESTIONS[1], id: "q-cs" }] }));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/question ids/i);
  });

  it("rejects an empty prompt or expectedAnswer, an unknown target, and an inverted block", async () => {
    for (const bad of [
      { ...QUESTIONS[0], prompt: "" },
      { ...QUESTIONS[0], expectedAnswer: "" },
      { ...QUESTIONS[0], target: { type: "hunk", hunkId: "h1" } },
      { ...QUESTIONS[1], target: { type: "block", file: "a.ts", lo: 9, hi: 3 } },
      { ...QUESTIONS[0], claudeAnswer: "old name", expectedAnswer: undefined },
    ]) {
      const r = await post(body({ questions: [bad] }));
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
  });
});

describe("GET /api/plans — the visible quiz (step 9, §12)", () => {
  const Q = [
    { id: "q-cs", type: "q1" as const, target: { type: "changeset" as const }, prompt: "?", expectedAnswer: "!" },
  ];
  const base = {
    changesetId: "wt-abc",
    headline: "h",
    structure: { files: [], symbols: [] },
    claims: [],
    entryPoints: [],
  };

  it("serves the quiz beside the plan, keyed to the plan that carried it", async () => {
    const quizPlanId = insertPlan({ ...base, source: "ai", questions: Q, createdAt: "2026-09-29T00:00:00.000Z" });
    const r = await app.inject({ method: "GET", url: "/api/plans?changesetId=wt-abc" });
    expect((r.body as { quiz: unknown }).quiz).toEqual({ planId: quizPlanId, questions: Q });
  });

  it("keeps serving the quiz after a newer plan lands without questions — a reload must not lose it", async () => {
    const quizPlanId = insertPlan({ ...base, source: "ai", questions: Q, createdAt: "2026-09-29T00:00:00.000Z" });
    const floorId = insertPlan({ ...base, source: "rule", createdAt: "2026-09-29T00:01:00.000Z" });
    const r = await app.inject({ method: "GET", url: "/api/plans?changesetId=wt-abc" });
    const body = r.body as { plan: { id: string }; quiz: { planId: string } };
    expect(body.plan.id).toBe(floorId);
    expect(body.quiz.planId).toBe(quizPlanId);
  });

  it("quiz is null when no plan ever carried questions", async () => {
    insertPlan({ ...base, source: "rule" });
    const r = await app.inject({ method: "GET", url: "/api/plans?changesetId=wt-abc" });
    expect((r.body as { quiz: unknown }).quiz).toBeNull();
  });
});
