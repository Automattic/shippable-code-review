import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as agentQueue from "./agent-queue.ts";
import { getDb, resetForTests } from "./db/index.ts";
import { upsertInteraction, type StoredInteraction } from "./db/interaction-store.ts";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";

// The producer half of the step-6 contract: the web's enqueue path writes
// agent_queue rows — the agent_queue_status column is no longer written —
// and every read the UI depends on (the thread pip, the delivered panel)
// derives from the queue instead.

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
    worktreePath: null,
    agentQueueStatus: null,
    authorId: "u1",
    payload: { anchorPath: "src/a.ts", anchorLineNo: 12 },
    anchor: null,
    kind: "comment",
    ...over,
  };
}

let app: InjectedApp;

beforeEach(async () => {
  app = await startInjectedApp();
});

afterEach(() => {
  app.close();
  agentQueue.resetForTests();
  resetForTests();
});

async function enqueue(id: string, worktreePath: string) {
  return app.inject({
    method: "POST",
    url: "/api/interactions/enqueue",
    headers: { "x-shippable-user-id": "u-romina" },
    body: { id, worktreePath },
  });
}

describe("POST /api/interactions/enqueue (queue-backed)", () => {
  it("inserts a pending agent_queue row and leaves the status column unwritten", async () => {
    upsertInteraction(makeIx());
    const r = await enqueue("r-1", "/wt/a");
    expect(r.status).toBe(200);

    const q = getDb()
      .prepare(
        `SELECT * FROM agent_queue
          WHERE request_type = 'interaction'
            AND json_extract(payload_json, '$.interactionId') = 'r-1'`,
      )
      .get() as Record<string, unknown>;
    expect(q.status).toBe("pending");
    expect(q.channel_path).toBe("/wt/a");
    expect(q.changeset_id).toBe("wt-abc");
    expect(q.requested_by).toBe("u-romina");

    const ix = getDb()
      .prepare(
        "SELECT worktree_path, agent_queue_status FROM interactions WHERE id = 'r-1'",
      )
      .get() as Record<string, unknown>;
    expect(ix.worktree_path).toBe("/wt/a");
    expect(ix.agent_queue_status).toBeNull();
  });

  it("does not stack a second pending row for the same interaction", async () => {
    upsertInteraction(makeIx());
    await enqueue("r-1", "/wt/a");
    await enqueue("r-1", "/wt/a");
    const n = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM agent_queue
          WHERE json_extract(payload_json, '$.interactionId') = 'r-1'
            AND status = 'pending'`,
      )
      .get() as { n: number };
    expect(n.n).toBe(1);
  });
});

describe("POST /api/interactions/unenqueue (queue-backed)", () => {
  it("removes the pending queue row and 404s when nothing is pending", async () => {
    upsertInteraction(makeIx());
    await enqueue("r-1", "/wt/a");

    const removed = await app.inject({
      method: "POST",
      url: "/api/interactions/unenqueue",
      body: { id: "r-1" },
    });
    expect(removed.status).toBe(200);
    const n = getDb()
      .prepare("SELECT COUNT(*) AS n FROM agent_queue WHERE status = 'pending'")
      .get() as { n: number };
    expect(n.n).toBe(0);

    const again = await app.inject({
      method: "POST",
      url: "/api/interactions/unenqueue",
      body: { id: "r-1" },
    });
    expect(again.status).toBe(404);
  });
});

describe("GET /api/interactions — agentQueueStatus derived from the queue", () => {
  it("reports pending after enqueue and delivered after a wait-for-work claim", async () => {
    upsertInteraction(makeIx());
    await enqueue("r-1", "/wt/a");

    const before = await app.inject({
      method: "GET",
      url: "/api/interactions?changesetId=wt-abc",
    });
    const pendingRow = (before.body.interactions as Array<Record<string, unknown>>)[0];
    expect(pendingRow.agentQueueStatus).toBe("pending");

    await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      headers: { "x-shippable-user-id": "agent-9" },
      body: { channels: ["/wt/a"] },
    });

    const after = await app.inject({
      method: "GET",
      url: "/api/interactions?changesetId=wt-abc",
    });
    const deliveredRow = (after.body.interactions as Array<Record<string, unknown>>)[0];
    expect(deliveredRow.agentQueueStatus).toBe("delivered");

    const column = getDb()
      .prepare("SELECT agent_queue_status FROM interactions WHERE id = 'r-1'")
      .get() as { agent_queue_status: string | null };
    expect(column.agent_queue_status).toBeNull();
  });
});

describe("GET /api/agent/delivered — queue-claimed and legacy rows", () => {
  // The delivered endpoint validates the path is a real git dir; use this
  // worktree's own root as the channel.
  const WT =
    "/Users/rominasuarez/RadicalSpeedMonth/shippable/.claude/worktrees/migration-step6-queue";
  const WT_PARAM = encodeURIComponent(WT);

  it("includes an interaction claimed via the queue, stamped with the claim time", async () => {
    upsertInteraction(makeIx());
    await enqueue("r-1", WT);
    await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: [WT] },
    });

    const r = await app.inject({
      method: "GET",
      url: `/api/agent/delivered?path=${WT_PARAM}`,
    });
    const delivered = r.body.delivered as Array<Record<string, unknown>>;
    expect(delivered.map((d) => d.id)).toContain("r-1");
    const item = delivered.find((d) => d.id === "r-1")!;
    expect(typeof item.deliveredAt).toBe("string");
  });

  it("still lists pre-migration rows delivered via the old status column", async () => {
    upsertInteraction(
      makeIx({
        id: "r-legacy",
        worktreePath: WT,
        agentQueueStatus: "delivered",
      }),
    );
    const r = await app.inject({
      method: "GET",
      url: `/api/agent/delivered?path=${WT_PARAM}`,
    });
    const delivered = r.body.delivered as Array<Record<string, unknown>>;
    expect(delivered.map((d) => d.id)).toContain("r-legacy");
  });
});

describe("the retired drain endpoint", () => {
  it("POST /api/agent/interactions no longer exists", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/agent/interactions",
      body: { worktreePath: "/wt/a", status: "unread" },
    });
    expect(r.status).toBe(404);
  });
});
