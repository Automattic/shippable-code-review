// @vitest-environment jsdom
// The per-changeset SSE client (step 8): opens the stream for the active
// changeset, funnels known events into APPLY_EXTERNAL_UPDATE, and asks the
// caller to refetch the snapshot on resync. Driven against a fake
// EventSource — reconnect/backoff is the platform's job, not ours.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

afterEach(cleanup);
import { useChangesetStream, type EventSourceLike } from "./useChangesetStream";
import type { Action } from "./state";

class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Array<(e: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (e: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  close(): void {
    this.closed = true;
  }

  push(type: string, data: unknown): void {
    for (const l of this.listeners.get(type) ?? []) {
      l(new MessageEvent(type, { data: JSON.stringify(data) }));
    }
  }
}

const REPLY = {
  id: "a-1",
  parentId: "r-1",
  body: "handled",
  intent: "respond",
  author: "agent",
  authorRole: "ai",
  target: "reply",
  postedAt: "2026-09-04T00:00:00.000Z",
};

function harness(changesetId: string | null = "cs-1") {
  FakeEventSource.instances = [];
  const dispatched: Action[] = [];
  const onResync = vi.fn();
  const onPlanCreated = vi.fn();
  const onQueueUpdated = vi.fn();
  const onCapabilityChanged = vi.fn();
  const hook = renderHook(
    ({ id }: { id: string | null }) =>
      useChangesetStream({
        changesetId: id,
        dispatch: (a) => dispatched.push(a),
        onResync,
        onPlanCreated,
        onQueueUpdated,
        onCapabilityChanged,
        factory: (url) => new FakeEventSource(url),
      }),
    { initialProps: { id: changesetId } },
  );
  return {
    hook,
    dispatched,
    onResync,
    onPlanCreated,
    onQueueUpdated,
    onCapabilityChanged,
  };
}

async function flush(): Promise<void> {
  // The hook resolves apiUrl() before constructing the source.
  await act(async () => {});
}

describe("useChangesetStream", () => {
  it("opens the stream for the active changeset", async () => {
    harness("cs-1");
    await flush();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toBe(
      "/api/changesets/cs-1/stream",
    );
  });

  it("opens nothing while no changeset is active", async () => {
    harness(null);
    await flush();
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("dispatches APPLY_EXTERNAL_UPDATE for an agent-post interaction.upsert", async () => {
    const { dispatched } = harness();
    await flush();
    act(() => {
      FakeEventSource.instances[0].push("interaction.upsert", REPLY);
    });
    expect(dispatched).toEqual([
      {
        type: "APPLY_EXTERNAL_UPDATE",
        update: { kind: "interaction.upsert", item: REPLY },
      },
    ]);
  });

  it("ignores reviewer-row upserts — the client's own writes echoing back", async () => {
    const { dispatched } = harness();
    await flush();
    act(() => {
      FakeEventSource.instances[0].push("interaction.upsert", {
        id: "r-1",
        changesetId: "cs-1",
        createdAt: "2026-09-04T00:00:00.000Z",
        body: "mine",
      });
    });
    expect(dispatched).toEqual([]);
  });

  it("hands plan.created to onPlanCreated with the parsed plan", async () => {
    const { onPlanCreated } = harness();
    await flush();
    const plan = {
      id: "p-1",
      changesetId: "cs-1",
      source: "ai",
      headline: "Six slots appear",
      structure: { files: [], symbols: [] },
      claims: [],
      entryPoints: [],
      generatedBy: null,
      createdAt: "2026-09-04T00:00:00.000Z",
    };
    act(() => {
      FakeEventSource.instances[0].push("plan.created", plan);
    });
    expect(onPlanCreated).toHaveBeenCalledWith(plan);
  });

  it("hands queue transitions to onQueueUpdated — created and updated alike", async () => {
    const { onQueueUpdated } = harness();
    await flush();
    const pending = { id: "q-1", requestType: "plan", status: "pending" };
    const claimed = { id: "q-1", requestType: "plan", status: "in_progress" };
    act(() => {
      FakeEventSource.instances[0].push("agent_queue.created", pending);
      FakeEventSource.instances[0].push("agent_queue.updated", claimed);
    });
    expect(onQueueUpdated).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining(pending),
    );
    expect(onQueueUpdated).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining(claimed),
    );
  });

  it("hands capability flips to onCapabilityChanged", async () => {
    const { onCapabilityChanged } = harness();
    await flush();
    const off = { available: false, reason: "no agent is watching this worktree" };
    act(() => {
      FakeEventSource.instances[0].push("capability.changed", {
        key: "ai.mcp",
        cap: { available: true },
      });
      FakeEventSource.instances[0].push("capability.changed", { key: "ai.mcp", cap: off });
    });
    expect(onCapabilityChanged).toHaveBeenNthCalledWith(1, "ai.mcp", { available: true });
    expect(onCapabilityChanged).toHaveBeenNthCalledWith(2, "ai.mcp", off);
  });

  it("invokes onResync when the server signals the gap can't be bridged", async () => {
    const { onResync } = harness();
    await flush();
    act(() => {
      FakeEventSource.instances[0].push("resync", {});
    });
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it("closes the old stream and opens a new one when the changeset changes", async () => {
    const { hook } = harness("cs-1");
    await flush();
    hook.rerender({ id: "cs-2" });
    await flush();
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[0].closed).toBe(true);
    expect(FakeEventSource.instances[1].url).toBe(
      "/api/changesets/cs-2/stream",
    );
  });

  it("closes the stream on unmount", async () => {
    const { hook } = harness("cs-1");
    await flush();
    hook.unmount();
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });
});
