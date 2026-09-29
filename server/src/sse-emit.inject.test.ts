import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";
import {
  bindChannelPath,
  subscribe,
  resetForTests as resetBus,
  type BusEvent,
} from "./sse.ts";
import { insertPlan } from "./db/plan-store.ts";
import { claimNext, enqueueJob, sweepInFlight } from "./db/queue-store.ts";
import { markWatchPoll, WATCH_TTL_MS } from "./agent-queue.ts";

// Step-8 commit 2: every write path emits onto the SSE bus. Driven through
// the inject harness (real createApp routing, no socket) with a collector
// subscribed on the bus — the assertions are bus effects, not HTTP bodies.

const run = promisify(execFile);

let app: InjectedApp;
let events: BusEvent[];

function names(): string[] {
  return events.map((e) => e.event);
}

function last(): BusEvent {
  return events[events.length - 1];
}

beforeEach(async () => {
  app = await startInjectedApp();
  resetBus();
  events = [];
  subscribe("cs-1", (e) => events.push(e));
});

afterEach(() => {
  app.close();
  vi.useRealTimers();
});

async function upsertInteraction(
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const res = await app.inject({
    method: "POST",
    url: "/api/interactions",
    body: {
      id: "r-1",
      changesetId: "cs-1",
      target: "line",
      intent: "comment",
      author: "romina",
      authorRole: "human",
      body: "does this handle the empty case?",
      ...overrides,
    },
  });
  expect(res.status).toBe(200);
}

describe("interaction writes", () => {
  it("upsert emits interaction.upsert with the stored row on the changeset stream", async () => {
    await upsertInteraction();
    expect(names()).toEqual(["interaction.upsert"]);
    const data = last().data as Record<string, unknown>;
    expect(data.id).toBe("r-1");
    expect(data.changesetId).toBe("cs-1");
    expect(data.body).toBe("does this handle the empty case?");
  });

  it("delete emits interaction.deleted with the id", async () => {
    await upsertInteraction();
    const res = await app.inject({
      method: "DELETE",
      url: "/api/interactions?id=r-1",
    });
    expect(res.status).toBe(200);
    expect(names()).toEqual(["interaction.upsert", "interaction.deleted"]);
    expect(last().data).toEqual({ id: "r-1" });
  });

  it("deleting an unknown id emits nothing", async () => {
    await app.inject({ method: "DELETE", url: "/api/interactions?id=nope" });
    expect(events).toEqual([]);
  });

  it("enqueue emits agent_queue.created routed by the interaction's changeset", async () => {
    await upsertInteraction();
    const res = await app.inject({
      method: "POST",
      url: "/api/interactions/enqueue",
      body: { id: "r-1", worktreePath: "/wt/a" },
    });
    expect(res.status).toBe(200);
    expect(names()).toEqual(["interaction.upsert", "agent_queue.created"]);
    const data = last().data as Record<string, unknown>;
    expect(data.requestType).toBe("interaction");
    expect(data.channelPath).toBe("/wt/a");
    expect(data.status).toBe("pending");
  });
});

describe("queue writes", () => {
  it("enqueueJob emits agent_queue.created once, not again on the idempotent re-enqueue", () => {
    enqueueJob({ requestType: "plan", channelPath: "/wt/a", changesetId: "cs-1" });
    enqueueJob({ requestType: "plan", channelPath: "/wt/a", changesetId: "cs-1" });
    expect(names()).toEqual(["agent_queue.created"]);
    const data = last().data as Record<string, unknown>;
    expect(data.requestType).toBe("plan");
    expect(data.status).toBe("pending");
  });

  it("a wait-for-work claim emits agent_queue.updated with the in_progress row", async () => {
    enqueueJob({ requestType: "plan", channelPath: "/wt/a", changesetId: "cs-1" });
    const res = await app.inject({
      method: "POST",
      url: "/api/agent/wait-for-work",
      body: { channels: ["/wt/a"] },
    });
    expect(res.status).toBe(200);
    expect(names()).toContain("agent_queue.updated");
    const updated = events.find((e) => e.event === "agent_queue.updated")!
      .data as Record<string, unknown>;
    expect(updated.status).toBe("in_progress");
  });

  it("queue/complete with ok:false emits agent_queue.updated failed carrying the error", async () => {
    const jobId = enqueueJob({
      requestType: "review",
      channelPath: "/wt/a",
      changesetId: "cs-1",
    });
    claimNext({ channels: ["/wt/a"], claimedBy: "agent" });
    events = [];
    const res = await app.inject({
      method: "POST",
      url: "/api/agent/queue/complete",
      body: { id: jobId, ok: false, errorMsg: "model refused" },
    });
    expect(res.status).toBe(200);
    expect(names()).toEqual(["agent_queue.updated"]);
    const data = last().data as Record<string, unknown>;
    expect(data.status).toBe("failed");
    expect(data.errorMsg).toBe("model refused");
  });

  it("the boot sweep emits agent_queue.updated failed for each swept row", () => {
    enqueueJob({ requestType: "review", channelPath: "/wt/a", changesetId: "cs-1" });
    claimNext({ channels: ["/wt/a"], claimedBy: "agent" });
    events = [];
    sweepInFlight();
    expect(names()).toEqual(["agent_queue.updated"]);
    const data = last().data as Record<string, unknown>;
    expect(data.status).toBe("failed");
    expect(data.errorMsg).toBe("server restarted while in flight");
  });
});

describe("plan writes", () => {
  it("insertPlan emits plan.created with the stored plan (rule and ai alike)", () => {
    insertPlan({
      changesetId: "cs-1",
      source: "rule",
      headline: "Two hooks move",
      structure: { files: [], symbols: [] },
      claims: [],
      entryPoints: [],
    });
    expect(names()).toEqual(["plan.created"]);
    const data = last().data as Record<string, unknown>;
    expect(data.headline).toBe("Two hooks move");
    expect(data.source).toBe("rule");
    expect(typeof data.id).toBe("string");
    expect(typeof data.createdAt).toBe("string");
  });

  it("the agent's plan post emits plan.created and the claimed job's agent_queue.updated done", async () => {
    enqueueJob({ requestType: "plan", channelPath: "/wt/a", changesetId: "cs-1" });
    claimNext({ channels: ["/wt/a"], claimedBy: "agent" });
    events = [];
    const res = await app.inject({
      method: "POST",
      url: "/api/agent/plans",
      body: {
        changesetId: "cs-1",
        headline: "Six slots appear",
        structure: { files: [], symbols: [] },
        claims: [],
        entryPoints: [],
      },
    });
    expect(res.status).toBe(200);
    expect(names()).toEqual(["plan.created", "agent_queue.updated"]);
    const job = last().data as Record<string, unknown>;
    expect(job.status).toBe("done");
    expect(job.resultId).toBe((events[0].data as Record<string, unknown>).id);
  });
});

describe("agent posts (channel-path routed)", () => {
  let wt: string;

  beforeEach(async () => {
    wt = await fs.mkdtemp(path.join(os.tmpdir(), "sse-emit-wt-"));
    await run("git", ["init", wt]);
    bindChannelPath("cs-1", wt);
  });

  afterEach(async () => {
    await fs.rm(wt, { recursive: true, force: true });
  });

  it("a reply post emits interaction.upsert with the reply wire item", async () => {
    await upsertInteraction({ worktreePath: wt });
    events = [];
    const res = await app.inject({
      method: "POST",
      url: "/api/agent/replies",
      body: { worktreePath: wt, parentId: "r-1", body: "handled", intent: "respond" },
    });
    expect(res.status).toBe(200);
    expect(names()).toEqual(["interaction.upsert"]);
    const data = last().data as Record<string, unknown>;
    expect(data.parentId).toBe("r-1");
    expect(data.authorRole).toBe("ai");
    expect(data.target).toBe("reply");
    expect(typeof data.postedAt).toBe("string");
  });

  it("a top-level post emits interaction.upsert with anchor and structured fields", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/agent/replies",
      body: {
        worktreePath: wt,
        file: "src/app.ts",
        lines: "12-14",
        target: "block",
        body: "this loop re-reads the file per iteration",
        intent: "question",
        rationale: "N+1 reads",
      },
    });
    expect(res.status).toBe(200);
    expect(names()).toEqual(["interaction.upsert"]);
    const data = last().data as Record<string, unknown>;
    expect(data.file).toBe("src/app.ts");
    expect(data.lines).toBe("12-14");
    expect(data.authorRole).toBe("ai");
    expect(data.rationale).toBe("N+1 reads");
  });
});

describe("sign-off writes", () => {
  const identity = { "x-shippable-user-id": "u-romina" };

  it("file sign-off emits sign_off.changed with signedAt, and un-sign with null", async () => {
    const on = await app.inject({
      method: "POST",
      url: "/api/progress/file-sign-off",
      headers: identity,
      body: { changesetId: "cs-1", path: "src/app.ts", signedOff: true },
    });
    expect(on.status).toBe(200);
    expect(names()).toEqual(["sign_off.changed"]);
    const signed = last().data as Record<string, unknown>;
    expect(signed.userId).toBe("u-romina");
    expect(signed.file).toBe("src/app.ts");
    expect(typeof signed.signedAt).toBe("string");

    await app.inject({
      method: "POST",
      url: "/api/progress/file-sign-off",
      headers: identity,
      body: { changesetId: "cs-1", path: "src/app.ts", signedOff: false },
    });
    expect((last().data as Record<string, unknown>).signedAt).toBeNull();
  });

  it("changeset sign-off emits changeset_sign_off.changed", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/progress/changeset-sign-off",
      headers: identity,
      body: { changesetId: "cs-1", reviewToken: "tok-1", signedOff: true },
    });
    expect(res.status).toBe(200);
    expect(names()).toEqual(["changeset_sign_off.changed"]);
    const data = last().data as Record<string, unknown>;
    expect(data.userId).toBe("u-romina");
    expect(typeof data.signedAt).toBe("string");
  });
});

describe("watcher presence as the ai.mcp capability", () => {
  // Distinct per-test paths: watch stamps are module state in agent-queue.ts
  // and other tests in this file poll "/wt/a". Step 9: presence.changed is
  // gone; the flip is capability.changed for ai.mcp (§1.4, §3b).
  const WATCHING = { key: "ai.mcp", cap: { available: true } };
  const NOT_WATCHING = {
    key: "ai.mcp",
    cap: { available: false, reason: "no agent is watching this worktree" },
  };

  it("emits available on the first poll, nothing on refreshes, and unavailable after the TTL lapses", () => {
    vi.useFakeTimers();
    bindChannelPath("cs-1", "/wt/presence-flip");
    markWatchPoll("/wt/presence-flip");
    expect(names()).toEqual(["capability.changed"]);
    expect(last().data).toEqual(WATCHING);

    vi.advanceTimersByTime(WATCH_TTL_MS / 2);
    markWatchPoll("/wt/presence-flip");
    expect(names()).toEqual(["capability.changed"]);

    vi.advanceTimersByTime(WATCH_TTL_MS);
    expect(names()).toEqual(["capability.changed", "capability.changed"]);
    expect(last().data).toEqual(NOT_WATCHING);
  });

  it("a refresh postpones the expiry flip", () => {
    vi.useFakeTimers();
    bindChannelPath("cs-1", "/wt/presence-refresh");
    markWatchPoll("/wt/presence-refresh");
    vi.advanceTimersByTime(WATCH_TTL_MS - 1000);
    markWatchPoll("/wt/presence-refresh");
    vi.advanceTimersByTime(WATCH_TTL_MS - 1000);
    expect(names()).toEqual(["capability.changed"]);
    vi.advanceTimersByTime(1000);
    expect(last().data).toEqual(NOT_WATCHING);
  });
});
