// The delivered/replies snapshot for the agent panel (step 8: fetched,
// not polled). One fetch per worktree on mount; the workspace calls
// `refresh()` when a queue stream event says a delivery happened and
// `applyPresence()` when the watcher flag flips. The 2s interval this
// replaced lived in the old useDeliveredPolling hook.
//
// Error contract unchanged: a failed fetch flips `error` and freezes the
// arrays in their last-known state until a successful refresh overwrites
// both.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchAgentReplies,
  fetchDelivered,
  type AgentRepliesResult,
} from "./agentContextClient";
import type { PolledAgentReply } from "./state";
import type { DeliveredInteraction } from "./types";

export interface DeliveredResult {
  delivered: DeliveredInteraction[];
  /**
   * Snapshot agent replies (flat list). The caller replays these through
   * `APPLY_EXTERNAL_UPDATE {kind:"interaction.upsert"}` on change; live
   * arrivals ride the changeset stream directly.
   */
  agentReplies: PolledAgentReply[];
  /**
   * True while an agent is in watch mode for this worktree. Seeded by the
   * snapshot fetch, then driven by presence.changed stream events via
   * `applyPresence`.
   */
  watching: boolean;
  /** ISO of the last successful fetch; null until the first one lands. */
  lastSyncAt: string | null;
  /** True iff the most recent fetch errored. */
  error: boolean;
  /** Refetch both endpoints now — called on queue stream events. */
  refresh: () => void;
  /** Apply a presence.changed stream event. */
  applyPresence: (watching: boolean) => void;
}

export interface UseDeliveredArgs {
  /** The active worktree path. `null` disables the hook entirely. */
  worktreePath: string | null;
  /** Test seams; default to the real agentContextClient fetchers. */
  fetcher?: (worktreePath: string) => Promise<DeliveredInteraction[]>;
  repliesFetcher?: (worktreePath: string) => Promise<AgentRepliesResult>;
}

export function useDelivered({
  worktreePath,
  fetcher = fetchDelivered,
  repliesFetcher = fetchAgentReplies,
}: UseDeliveredArgs): DeliveredResult {
  const [delivered, setDelivered] = useState<DeliveredInteraction[]>([]);
  const [agentReplies, setAgentReplies] = useState<PolledAgentReply[]>([]);
  const [watching, setWatching] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [error, setError] = useState(false);
  // Bumped by refresh(); the fetch effect keys on it.
  const [fetchTick, setFetchTick] = useState(0);

  // Adjust-during-render on worktree switch: wipe the previous worktree's
  // snapshot synchronously so no effect needs cascading setState calls.
  const [lastResetWorktree, setLastResetWorktree] = useState<string | null>(
    worktreePath,
  );
  if (lastResetWorktree !== worktreePath) {
    setLastResetWorktree(worktreePath);
    setDelivered([]);
    setAgentReplies([]);
    setWatching(false);
    setLastSyncAt(null);
    setError(false);
  }

  // Latest fetchers in refs so the fetch effect doesn't re-run whenever a
  // new fetcher reference is passed.
  const fetcherRef = useRef(fetcher);
  const repliesFetcherRef = useRef(repliesFetcher);
  useEffect(() => {
    fetcherRef.current = fetcher;
    repliesFetcherRef.current = repliesFetcher;
  }, [fetcher, repliesFetcher]);

  useEffect(() => {
    if (!worktreePath) return;
    let cancelled = false;
    void (async () => {
      // Both endpoints in parallel, outcomes handled independently: a
      // failed replies fetch must not wipe a successful delivered fetch.
      const [deliveredResult, repliesResult] = await Promise.allSettled([
        fetcherRef.current(worktreePath),
        repliesFetcherRef.current(worktreePath),
      ]);
      if (cancelled) return;
      let anyOk = false;
      if (deliveredResult.status === "fulfilled") {
        setDelivered(deliveredResult.value);
        anyOk = true;
      }
      if (repliesResult.status === "fulfilled") {
        setAgentReplies(repliesResult.value.replies);
        setWatching(repliesResult.value.watching);
        anyOk = true;
      }
      if (anyOk) setLastSyncAt(new Date().toISOString());
      setError(
        deliveredResult.status === "rejected" ||
          repliesResult.status === "rejected",
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [worktreePath, fetchTick]);

  const refresh = useCallback(() => setFetchTick((t) => t + 1), []);
  const applyPresence = useCallback((w: boolean) => setWatching(w), []);

  return {
    delivered,
    agentReplies,
    watching,
    lastSyncAt,
    error,
    refresh,
    applyPresence,
  };
}
