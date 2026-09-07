// @vitest-environment jsdom
// Step 8: the delivered/replies surface is fetch-on-demand, not polled.
// One snapshot per worktree, `refresh()` when a stream event says the
// queue moved, `applyPresence()` when the watcher flag flips. No interval
// exists to test — the "no more fetches over time" case is the point.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useDelivered } from "./useDelivered";
import type { AgentRepliesResult } from "./agentContextClient";
import type { DeliveredInteraction } from "./types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function delivered(
  id: string,
  deliveredAt = "2026-05-06T12:00:00.000Z",
): DeliveredInteraction {
  return {
    id,
    target: "line",
    intent: "comment",
    author: "you",
    authorRole: "human",
    file: "f.ts",
    lines: "1",
    body: "b",
    commitSha: "sha",
    supersedes: null,
    enqueuedAt: "2026-05-06T11:00:00.000Z",
    deliveredAt,
  };
}

function repliesResult(watching: boolean): AgentRepliesResult {
  return { replies: [], watching };
}

function fetchers(watching = false) {
  return {
    fetcher: vi.fn(async () => [delivered("r-1")]),
    repliesFetcher: vi.fn(async () => repliesResult(watching)),
  };
}

describe("useDelivered", () => {
  it("fetches one snapshot per worktree and does not poll", async () => {
    const f = fetchers();
    const hook = renderHook(() =>
      useDelivered({ worktreePath: "/wt/a", ...f }),
    );
    await waitFor(() =>
      expect(hook.result.current.delivered.map((d) => d.id)).toEqual(["r-1"]),
    );
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    // Nothing else is scheduled — rerenders don't refetch.
    hook.rerender();
    hook.rerender();
    await act(async () => {});
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });

  it("fetches nothing while worktreePath is null", async () => {
    const f = fetchers();
    renderHook(() => useDelivered({ worktreePath: null, ...f }));
    await act(async () => {});
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.repliesFetcher).not.toHaveBeenCalled();
  });

  it("refresh() refetches both endpoints", async () => {
    const f = fetchers();
    const hook = renderHook(() =>
      useDelivered({ worktreePath: "/wt/a", ...f }),
    );
    await waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.refresh();
    });
    await waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(2));
    expect(f.repliesFetcher).toHaveBeenCalledTimes(2);
  });

  it("takes the initial watching flag from the snapshot and lets presence events override it", async () => {
    const f = fetchers(true);
    const hook = renderHook(() =>
      useDelivered({ worktreePath: "/wt/a", ...f }),
    );
    await waitFor(() => expect(hook.result.current.watching).toBe(true));
    act(() => hook.result.current.applyPresence(false));
    expect(hook.result.current.watching).toBe(false);
    act(() => hook.result.current.applyPresence(true));
    expect(hook.result.current.watching).toBe(true);
  });

  it("a failed fetch flips error and freezes the last-known data", async () => {
    const f = fetchers();
    const hook = renderHook(() =>
      useDelivered({ worktreePath: "/wt/a", ...f }),
    );
    await waitFor(() =>
      expect(hook.result.current.delivered).toHaveLength(1),
    );
    f.fetcher.mockRejectedValueOnce(new Error("down"));
    f.repliesFetcher.mockRejectedValueOnce(new Error("down"));
    await act(async () => {
      hook.result.current.refresh();
    });
    await waitFor(() => expect(hook.result.current.error).toBe(true));
    expect(hook.result.current.delivered).toHaveLength(1);
  });

  it("switching worktrees wipes the snapshot and fetches the new one", async () => {
    const f = fetchers();
    const hook = renderHook(
      ({ path }: { path: string | null }) =>
        useDelivered({ worktreePath: path, ...f }),
      { initialProps: { path: "/wt/a" as string | null } },
    );
    await waitFor(() =>
      expect(hook.result.current.delivered).toHaveLength(1),
    );
    hook.rerender({ path: "/wt/b" });
    expect(hook.result.current.delivered).toEqual([]);
    await waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(2));
    expect(f.fetcher).toHaveBeenLastCalledWith("/wt/b");
  });
});
