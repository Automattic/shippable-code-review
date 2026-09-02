import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as agentQueue from "./agent-queue.ts";
import { getDb, resetForTests } from "./db/index.ts";
import { insertPlan } from "./db/plan-store.ts";
import { enqueueJob } from "./db/queue-store.ts";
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
