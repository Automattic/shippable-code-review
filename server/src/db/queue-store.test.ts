import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getDb, initDb, resetForTests } from "./index.ts";
import {
  claimNext,
  enqueueInteraction,
  sweepInFlight,
} from "./queue-store.ts";

beforeEach(async () => {
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
});

afterEach(() => {
  resetForTests();
});

function queueRow(id: string): Record<string, unknown> {
  return getDb()
    .prepare("SELECT * FROM agent_queue WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

describe("enqueueInteraction", () => {
  it("inserts a pending interaction row keyed to its channel", () => {
    const id = enqueueInteraction({
      interactionId: "r-1",
      channelPath: "/wt/a",
      changesetId: "wt-abc",
      requestedBy: "u1",
      requestedAt: "2026-08-31T10:00:00.000Z",
    });
    const row = queueRow(id);
    expect(row.request_type).toBe("interaction");
    expect(row.channel_path).toBe("/wt/a");
    expect(row.changeset_id).toBe("wt-abc");
    expect(row.status).toBe("pending");
    expect(row.requested_at).toBe("2026-08-31T10:00:00.000Z");
    expect(row.requested_by).toBe("u1");
    expect(JSON.parse(row.payload_json as string)).toEqual({
      interactionId: "r-1",
    });
  });

  it("tolerates absent changeset and requester (nullable soft references)", () => {
    const id = enqueueInteraction({
      interactionId: "r-2",
      channelPath: "/wt/a",
    });
    const row = queueRow(id);
    expect(row.changeset_id).toBeNull();
    expect(row.requested_by).toBeNull();
  });
});

describe("claimNext", () => {
  it("claims the oldest pending row in a watched channel; interaction claim is the ack", () => {
    enqueueInteraction({
      interactionId: "r-new",
      channelPath: "/wt/a",
      requestedAt: "2026-08-31T10:01:00.000Z",
    });
    enqueueInteraction({
      interactionId: "r-old",
      channelPath: "/wt/a",
      requestedAt: "2026-08-31T10:00:00.000Z",
    });

    const item = claimNext({
      channels: ["/wt/a"],
      claimedBy: "agent-1",
      now: "2026-08-31T10:05:00.000Z",
    });
    expect(item).not.toBeNull();
    expect(item!.payload).toEqual({ interactionId: "r-old" });
    expect(item!.status).toBe("done");
    expect(item!.claimedBy).toBe("agent-1");
    expect(item!.claimedAt).toBe("2026-08-31T10:05:00.000Z");
    expect(item!.completedAt).toBe("2026-08-31T10:05:00.000Z");

    const row = queueRow(item!.id);
    expect(row.status).toBe("done");
  });

  it("is single-consumer: a claimed row is never returned again", () => {
    enqueueInteraction({ interactionId: "r-1", channelPath: "/wt/a" });
    expect(claimNext({ channels: ["/wt/a"], claimedBy: "a1" })).not.toBeNull();
    expect(claimNext({ channels: ["/wt/a"], claimedBy: "a2" })).toBeNull();
  });

  it("never returns rows from unwatched channels", () => {
    enqueueInteraction({ interactionId: "r-1", channelPath: "/wt/other" });
    expect(claimNext({ channels: ["/wt/a"], claimedBy: "a1" })).toBeNull();
  });

  it("honors the request-type filter", () => {
    enqueueInteraction({ interactionId: "r-1", channelPath: "/wt/a" });
    expect(
      claimNext({ channels: ["/wt/a"], types: ["plan"], claimedBy: "a1" }),
    ).toBeNull();
    expect(
      claimNext({
        channels: ["/wt/a"],
        types: ["interaction"],
        claimedBy: "a1",
      }),
    ).not.toBeNull();
  });
});

describe("sweepInFlight", () => {
  it("fails in_progress rows and leaves the other states alone", () => {
    // No producer creates in_progress rows in this step — plant one directly,
    // as a crashed plan/review job would leave it.
    getDb()
      .prepare(
        `INSERT INTO agent_queue
           (id, request_type, channel_path, status, requested_at)
         VALUES ('q-stuck', 'review', '/wt/a', 'in_progress', '2026-08-31T09:00:00.000Z')`,
      )
      .run();
    enqueueInteraction({ interactionId: "r-1", channelPath: "/wt/a" });

    const swept = sweepInFlight("2026-08-31T10:00:00.000Z");
    expect(swept).toBe(1);

    const stuck = queueRow("q-stuck");
    expect(stuck.status).toBe("failed");
    expect(stuck.error_msg).toBe("server restarted while in flight");
    expect(stuck.completed_at).toBe("2026-08-31T10:00:00.000Z");

    const pending = getDb()
      .prepare("SELECT COUNT(*) AS n FROM agent_queue WHERE status = 'pending'")
      .get() as { n: number };
    expect(pending.n).toBe(1);
  });
});
