import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as agentQueue from "./agent-queue.ts";
import { getDb, initDb, resetForTests } from "./db/index.ts";
import { insertPlan } from "./db/plan-store.ts";
import { enqueueInteraction, enqueueJob } from "./db/queue-store.ts";
import { upsertInteraction, type StoredInteraction } from "./db/interaction-store.ts";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";

// The claim endpoint behind shippable_wait_for_work, driven through the real
// createApp() request listener (socket-free — see test-helpers). The loop
// stays in the MCP subprocess like today's watch tool; the server side is a
// single atomic claim per call.

function makeIx(over: Partial<StoredInteraction> = {}): StoredInteraction {
  return {
    id: "r-1",
    threadKey: "user:hunk-1:3",
    target: "line",
    intent: "comment",
    author: "romina",
    authorRole: "human",
    body: "please rename this helper",
    createdAt: "2026-08-31T10:00:00.000Z",
    changesetId: "wt-abc",
    worktreePath: "/wt/a",
    agentQueueStatus: null,
    authorId: "u1",
    payload: { anchorPath: "src/a.ts", anchorLineNo: 12 },
    anchor: null,
    kind: "comment",
    ...over,
  };
}

describe("POST /api/agent/wait-for-work", () => {
  let app: InjectedApp;

  beforeEach(async () => {
    app = await startInjectedApp();
  });

  afterEach(() => {
    app.close();
    agentQueue.resetForTests();
    resetForTests();
  });

  it("claims the oldest pending interaction and inlines its rendered feedback", async () => {
    upsertInteraction(makeIx());
    enqueueInteraction({
      interactionId: "r-1",
      channelPath: "/wt/a",
      changesetId: "wt-abc",
      requestedBy: "u1",
    });

    const r = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      headers: { "x-shippable-user-id": "agent-9", "x-shippable-user-role": "ai" },
      body: { channels: ["/wt/a"] },
    });
    expect(r.status).toBe(200);
    const item = r.body.item as Record<string, unknown>;
    expect(item.requestType).toBe("interaction");
    expect(item.status).toBe("done");
    expect(item.claimedBy).toBe("agent-9");
    expect(item.payload).toEqual({ interactionId: "r-1" });
    expect(String(r.body.payload)).toContain("please rename this helper");
  });

  it("stamps watch presence for every polled channel", async () => {
    await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: ["/wt/a", "/wt/b"] },
    });
    expect(agentQueue.isWatching("/wt/a")).toBe(true);
    expect(agentQueue.isWatching("/wt/b")).toBe(true);
  });

  it("returns item null when nothing is pending", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: ["/wt/a"] },
    });
    expect(r.status).toBe(200);
    expect(r.body.item).toBeNull();
    expect(r.body.payload).toBeNull();
  });

  it("is single-consumer across calls", async () => {
    upsertInteraction(makeIx());
    enqueueInteraction({ interactionId: "r-1", channelPath: "/wt/a" });

    const first = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: ["/wt/a"] },
    });
    expect(first.body.item).not.toBeNull();

    const second = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: ["/wt/a"] },
    });
    expect(second.body.item).toBeNull();
  });

  it("inlines a work instruction for a claimed plan job, existing plan included", async () => {
    insertPlan({
      changesetId: "wt-abc",
      source: "rule",
      headline: "the current floor",
      structure: { files: [], symbols: [] },
      claims: [],
      entryPoints: [],
    });
    enqueueJob({ requestType: "plan", channelPath: "/wt/a", changesetId: "wt-abc" });

    const r = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: ["/wt/a"] },
    });
    const item = r.body.item as Record<string, unknown>;
    expect(item.requestType).toBe("plan");
    expect(item.status).toBe("in_progress");
    const payload = String(r.body.payload);
    expect(payload).toContain("wt-abc");
    expect(payload).toContain("shippable_post_plan");
    expect(payload).toContain("the current floor");
  });

  it("inlines a work instruction for a claimed review job naming the completion tool", async () => {
    enqueueJob({ requestType: "review", channelPath: "/wt/a", changesetId: "wt-abc" });
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: ["/wt/a"] },
    });
    const item = r.body.item as Record<string, unknown>;
    expect(item.requestType).toBe("review");
    const payload = String(r.body.payload);
    expect(payload).toContain("wt-abc");
    expect(payload).toContain("shippable_post_review_comment");
    expect(payload).toContain("shippable_complete_work");
    expect(payload).toContain(String(item.id));
  });

  it("rejects a body without a non-empty channels array", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: [] },
    });
    expect(r.status).toBe(400);
  });
});

describe("boot sweep", () => {
  afterEach(() => {
    resetForTests();
  });

  it("fails rows left in_progress by a dead server when the app boots", async () => {
    await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
    getDb()
      .prepare(
        `INSERT INTO agent_queue
           (id, request_type, channel_path, status, requested_at)
         VALUES ('q-stuck', 'review', '/wt/a', 'in_progress', '2026-08-31T09:00:00.000Z')`,
      )
      .run();

    const { createApp } = await import("./index.ts");
    const server = createApp();
    server.closeAllConnections?.();

    const row = getDb()
      .prepare("SELECT status, error_msg FROM agent_queue WHERE id = 'q-stuck'")
      .get() as { status: string; error_msg: string };
    expect(row.status).toBe("failed");
    expect(row.error_msg).toBe("server restarted while in flight");
  });
});
