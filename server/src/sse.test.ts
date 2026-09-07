import { describe, it, expect, beforeEach } from "vitest";
import {
  bindChannelPath,
  emit,
  emitToChannelPath,
  subscribe,
  resetForTests,
  type BusEvent,
} from "./sse.ts";

// The per-changeset event bus behind GET /api/changesets/:id/stream. Pure
// in-memory: subscriber registry + bounded replay ring. The HTTP endpoint
// (socket-bound, tested in sse-stream.test.ts) is a thin adapter over this.

function collector(): { events: BusEvent[]; listener: (e: BusEvent) => void } {
  const events: BusEvent[] = [];
  return { events, listener: (e) => events.push(e) };
}

beforeEach(() => {
  resetForTests();
});

describe("subscribe/emit", () => {
  it("delivers an emitted event to a live subscriber on the same changeset", () => {
    const c = collector();
    subscribe("cs-1", c.listener);
    emit("cs-1", "plan.created", { id: "p-1" });
    expect(c.events).toEqual([
      { id: 1, event: "plan.created", data: { id: "p-1" } },
    ]);
  });

  it("does not deliver events emitted on a different changeset", () => {
    const c = collector();
    subscribe("cs-1", c.listener);
    emit("cs-2", "plan.created", { id: "p-1" });
    expect(c.events).toEqual([]);
  });

  it("fans one event out to every subscriber of the changeset", () => {
    const a = collector();
    const b = collector();
    subscribe("cs-1", a.listener);
    subscribe("cs-1", b.listener);
    emit("cs-1", "interaction.upsert", { id: "r-1" });
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
  });

  it("stops delivering after unsubscribe", () => {
    const c = collector();
    const sub = subscribe("cs-1", c.listener);
    sub.unsubscribe();
    emit("cs-1", "plan.created", {});
    expect(c.events).toEqual([]);
  });

  it("assigns monotonically increasing ids per changeset, independent across changesets", () => {
    const a = collector();
    const b = collector();
    subscribe("cs-1", a.listener);
    subscribe("cs-2", b.listener);
    emit("cs-1", "x", {});
    emit("cs-1", "x", {});
    emit("cs-2", "x", {});
    expect(a.events.map((e) => e.id)).toEqual([1, 2]);
    expect(b.events.map((e) => e.id)).toEqual([1]);
  });

  it("removes a subscriber whose listener throws, without breaking delivery to the rest", () => {
    const broken: BusEvent[] = [];
    const healthy = collector();
    subscribe("cs-1", () => {
      broken.push({ id: 0, event: "boom", data: null });
      throw new Error("dead socket");
    });
    subscribe("cs-1", healthy.listener);
    emit("cs-1", "x", {});
    emit("cs-1", "x", {});
    // The throwing listener is dropped after its first failure.
    expect(broken).toHaveLength(1);
    expect(healthy.events).toHaveLength(2);
  });
});

describe("Last-Event-Id replay", () => {
  it("replays ring events after the given id on subscribe", () => {
    emit("cs-1", "a", { n: 1 });
    emit("cs-1", "b", { n: 2 });
    emit("cs-1", "c", { n: 3 });
    const c = collector();
    const sub = subscribe("cs-1", c.listener, 1);
    expect(sub.resync).toBe(false);
    expect(sub.replay.map((e) => e.event)).toEqual(["b", "c"]);
    expect(c.events).toEqual([]);
  });

  it("replays nothing when the id is current, and nothing when no id is given", () => {
    emit("cs-1", "a", {});
    const current = subscribe("cs-1", collector().listener, 1);
    expect(current.replay).toEqual([]);
    expect(current.resync).toBe(false);
    const fresh = subscribe("cs-1", collector().listener);
    expect(fresh.replay).toEqual([]);
    expect(fresh.resync).toBe(false);
  });

  it("signals resync when the id predates the ring", () => {
    for (let i = 0; i < 300; i++) emit("cs-1", "x", { i });
    const sub = subscribe("cs-1", collector().listener, 2);
    expect(sub.resync).toBe(true);
    expect(sub.replay).toEqual([]);
  });

  it("keeps only the newest ~256 events in the ring", () => {
    for (let i = 0; i < 300; i++) emit("cs-1", "x", { i });
    // Oldest retained id is 300 - 256 + 1 = 45; replaying from 44 works…
    const ok = subscribe("cs-1", collector().listener, 44);
    expect(ok.resync).toBe(false);
    expect(ok.replay).toHaveLength(256);
    // …but from 43 the event with id 44 is gone.
    const gone = subscribe("cs-1", collector().listener, 43);
    expect(gone.resync).toBe(true);
  });

  it("signals resync when the id is from a previous server run (ahead of the counter)", () => {
    emit("cs-1", "x", {});
    const sub = subscribe("cs-1", collector().listener, 99);
    expect(sub.resync).toBe(true);
  });

  it("reports the channel's latest id so a resync frame can reset the client's cursor", () => {
    expect(subscribe("cs-1", collector().listener).latestId).toBe(0);
    emit("cs-1", "x", {});
    emit("cs-1", "x", {});
    expect(subscribe("cs-1", collector().listener, 99).latestId).toBe(2);
  });
});

describe("channel-path routing", () => {
  // Agent-channel writes (posts, presence) know a worktree path, not a
  // changeset id. The stream endpoint binds each subscribed changeset to its
  // worktree at subscribe time; emitToChannelPath fans out over the bound
  // changesets.

  it("routes a channel-path emit to every changeset bound to that path", () => {
    const a = collector();
    const b = collector();
    subscribe("cs-1", a.listener);
    subscribe("cs-2", b.listener);
    bindChannelPath("cs-1", "/wt/one");
    bindChannelPath("cs-2", "/wt/one");
    emitToChannelPath("/wt/one", "presence.changed", { watching: true });
    expect(a.events.map((e) => e.event)).toEqual(["presence.changed"]);
    expect(b.events.map((e) => e.event)).toEqual(["presence.changed"]);
  });

  it("does not route to changesets bound to a different path, or to unbound ones", () => {
    const other = collector();
    const unbound = collector();
    subscribe("cs-other", other.listener);
    subscribe("cs-unbound", unbound.listener);
    bindChannelPath("cs-other", "/wt/two");
    emitToChannelPath("/wt/one", "presence.changed", { watching: true });
    expect(other.events).toEqual([]);
    expect(unbound.events).toEqual([]);
  });

  it("appends channel-path events to each bound changeset's ring for replay", () => {
    bindChannelPath("cs-1", "/wt/one");
    emit("cs-1", "x", {});
    emitToChannelPath("/wt/one", "interaction.upsert", { id: "a-1" });
    const sub = subscribe("cs-1", collector().listener, 1);
    expect(sub.replay).toEqual([
      { id: 2, event: "interaction.upsert", data: { id: "a-1" } },
    ]);
  });
});
