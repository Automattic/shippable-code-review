import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { startTestServer, type TestServer } from "./test-helpers.ts";
import { insertChangeset } from "./db/changeset-store.ts";
import {
  emit,
  emitToChannelPath,
  resetForTests as resetBus,
  subscriberCountForTests,
} from "./sse.ts";
import { markWatchPoll, resetForTests as resetQueue } from "./agent-queue.ts";

// Socket-bound coverage of GET /api/changesets/:id/stream — the open-stream
// behavior the inject harness can't exercise (its promise resolves on
// res.end, which a live stream never calls). Same process as the server, so
// emitting on the bus here reaches the endpoint's subscription directly.
// Runs in the out-of-sandbox pile: binding 127.0.0.1 is EPERM in sandboxed
// agent sessions.

const CS = "wt-sse-test";

interface Frame {
  id?: string;
  event: string;
  data: unknown;
}

/** Opens the stream and parses SSE frames as they arrive. */
function openStream(
  url: string,
  lastEventId?: string,
): {
  frames: Frame[];
  comments: string[];
  response: Promise<Response>;
  close: () => void;
} {
  const controller = new AbortController();
  const frames: Frame[] = [];
  const comments: string[] = [];
  const headers: Record<string, string> = {};
  if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
  const response = fetch(url, { headers, signal: controller.signal });
  void (async () => {
    const res = await response;
    if (!res.ok || !res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (raw.startsWith(":")) {
          comments.push(raw);
          continue;
        }
        const frame: Frame = { event: "message", data: null };
        for (const line of raw.split("\n")) {
          if (line.startsWith("id: ")) frame.id = line.slice(4);
          else if (line.startsWith("event: ")) frame.event = line.slice(7);
          else if (line.startsWith("data: "))
            frame.data = JSON.parse(line.slice(6));
        }
        frames.push(frame);
      }
    }
  })().catch(() => {
    // Abort on close() surfaces here; the test asserted what it needed.
  });
  return { frames, comments, response, close: () => controller.abort() };
}

async function until(pred: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let server: TestServer;
let streamUrl: string;

beforeEach(async () => {
  server = await startTestServer();
  resetBus();
  insertChangeset(
    {
      id: CS,
      parentChangesetId: null,
      sourceType: "worktree",
      source: { workdir: "/tmp/wt", branch: "main", identifier: "sse", dirty: false },
      ingestedAt: "2026-01-01T00:00:00.000Z",
    },
    [],
  );
  streamUrl = `${server.baseUrl}/api/changesets/${CS}/stream`;
});

afterEach(async () => {
  await server?.close();
  // Clears the watch stamps the ai.mcp test sets. It also closes the DB,
  // so it has to run here, not in beforeEach after startTestServer has
  // just opened one.
  resetQueue();
});

describe("GET /api/changesets/:id/stream", () => {
  it("opens as text/event-stream and flushes a comment immediately", async () => {
    const s = openStream(streamUrl);
    const res = await s.response;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    await until(() => s.comments.length > 0, "the connected comment");
    s.close();
  });

  it("sends the current ai.mcp capability as the first frame, un-stamped, so it never replays", async () => {
    const s = openStream(streamUrl);
    await until(() => s.frames.length === 1, "the capability frame");
    expect(s.frames[0]).toEqual({
      event: "capability.changed",
      data: {
        key: "ai.mcp",
        cap: { available: false, reason: "no agent is watching this worktree" },
      },
    });
    s.close();

    markWatchPoll("/tmp/wt");
    const watched = openStream(streamUrl);
    await until(() => watched.frames.length >= 1, "the capability frame");
    expect(watched.frames[0].data).toEqual({ key: "ai.mcp", cap: { available: true } });
    watched.close();
  });

  it("delivers bus events emitted after subscribe as id-stamped frames", async () => {
    const s = openStream(streamUrl);
    await until(() => s.frames.length === 1, "stream open");
    emit(CS, "plan.created", { planId: "p-1" });
    emit(CS, "agent_queue.updated", { id: "q-1", status: "claimed" });
    await until(() => s.frames.length === 3, "two frames");
    expect(s.frames.slice(1)).toEqual([
      { id: "1", event: "plan.created", data: { planId: "p-1" } },
      {
        id: "2",
        event: "agent_queue.updated",
        data: { id: "q-1", status: "claimed" },
      },
    ]);
    s.close();
  });

  it("replays missed events when reconnecting with Last-Event-ID", async () => {
    emit(CS, "a", { n: 1 });
    emit(CS, "b", { n: 2 });
    emit(CS, "c", { n: 3 });
    const s = openStream(streamUrl, "1");
    await until(() => s.frames.length === 3, "replayed frames");
    expect(s.frames.slice(1).map((f) => f.event)).toEqual(["b", "c"]);
    s.close();
  });

  it("sends a resync frame carrying the latest id when the gap can't be bridged", async () => {
    for (let i = 0; i < 300; i++) emit(CS, "x", { i });
    const s = openStream(streamUrl, "1");
    await until(() => s.frames.length === 2, "the resync frame");
    expect(s.frames[1]).toEqual({ id: "300", event: "resync", data: {} });
    s.close();
  });

  it("binds the changeset to its worktree at subscribe, so channel-scoped emits arrive", async () => {
    const s = openStream(streamUrl);
    await until(() => s.frames.length === 1, "stream open");
    emitToChannelPath("/tmp/wt", "plan.created", { planId: "p-2" });
    await until(() => s.frames.length === 2, "the channel-routed frame");
    expect(s.frames[1].event).toBe("plan.created");
    expect(s.frames[1].data).toEqual({ planId: "p-2" });
    s.close();
  });

  it("unsubscribes when the client disconnects", async () => {
    const s = openStream(streamUrl);
    await until(() => s.comments.length > 0, "stream open");
    expect(subscriberCountForTests(CS)).toBe(1);
    s.close();
    await until(() => subscriberCountForTests(CS) === 0, "unsubscribe on close");
  });
});
