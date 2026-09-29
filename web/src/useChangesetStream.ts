// The per-changeset SSE client (step 8). Opens
// GET /api/changesets/:id/stream for the active changeset and funnels
// known events into APPLY_EXTERNAL_UPDATE — the replacement, surface by
// surface, for the polling loops in the changeset data path. Reconnects
// are the platform EventSource's job; when a reconnect can't be bridged
// from the server's ring the `resync` event asks the caller to refetch
// the snapshot instead.

import { useEffect, useRef } from "react";
import { apiUrl } from "./apiUrl";
import type { Action, PolledAgentReply } from "./state";
import type { AgentQueueItemWire, ServerPlan } from "./planClient";
import type { Capability, CapabilityKey } from "./primitives/capability";

/** What the hook needs from EventSource — narrow so tests can fake it. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (e: MessageEvent) => void): void;
  close(): void;
}

export interface UseChangesetStreamArgs {
  /** The active changeset, or null when none is loaded (stream closed). */
  changesetId: string | null;
  dispatch: (action: Action) => void;
  /** The server couldn't bridge the reconnect gap — refetch the snapshot. */
  onResync?: () => void;
  /** A plan generation landed (rule or ai) — PlanProvider consumes this. */
  onPlanCreated?: (plan: ServerPlan) => void;
  /** A queue row appeared or transitioned — one callback for created and
   *  updated; consumers discriminate on `status`. */
  onQueueUpdated?: (item: AgentQueueItemWire) => void;
  /** A capability flipped — today only `ai.mcp`, the channel's watcher
   *  presence, including the subscribe-time snapshot frame. */
  onCapabilityChanged?: (key: CapabilityKey, cap: Capability) => void;
  /** Test seam; defaults to the platform EventSource. */
  factory?: (url: string) => EventSourceLike;
}

export function useChangesetStream({
  changesetId,
  dispatch,
  onResync,
  onPlanCreated,
  onQueueUpdated,
  onCapabilityChanged,
  factory,
}: UseChangesetStreamArgs): void {
  // Latest callbacks in refs so a new closure identity doesn't tear the
  // stream down and back up on every render.
  const dispatchRef = useRef(dispatch);
  const onResyncRef = useRef(onResync);
  const onPlanCreatedRef = useRef(onPlanCreated);
  const onQueueUpdatedRef = useRef(onQueueUpdated);
  const onCapabilityChangedRef = useRef(onCapabilityChanged);
  const factoryRef = useRef(factory);
  useEffect(() => {
    dispatchRef.current = dispatch;
    onResyncRef.current = onResync;
    onPlanCreatedRef.current = onPlanCreated;
    onQueueUpdatedRef.current = onQueueUpdated;
    onCapabilityChangedRef.current = onCapabilityChanged;
    factoryRef.current = factory;
  }, [dispatch, onResync, onPlanCreated, onQueueUpdated, onCapabilityChanged, factory]);

  useEffect(() => {
    if (!changesetId) return;

    let cancelled = false;
    let source: EventSourceLike | null = null;

    void (async () => {
      // apiUrl resolves the sidecar port under Tauri; in browser dev the
      // path passes through the Vite proxy unchanged.
      const url = await apiUrl(
        `/api/changesets/${encodeURIComponent(changesetId)}/stream`,
      );
      if (cancelled) return;
      if (factoryRef.current) {
        source = factoryRef.current(url);
      } else if (typeof EventSource === "undefined") {
        // jsdom (component tests) has no EventSource; the surfaces fed by
        // the stream fall back to their snapshot fetches.
        return;
      } else {
        source = new EventSource(url);
      }

      source.addEventListener("interaction.upsert", (e) => {
        const item = JSON.parse(e.data as string) as Record<string, unknown>;
        // Agent posts carry `postedAt` (the agent-reply wire item); a
        // reviewer-row shape is this client's own write echoing back and
        // already in state.
        if (typeof item.postedAt !== "string") return;
        dispatchRef.current({
          type: "APPLY_EXTERNAL_UPDATE",
          update: {
            kind: "interaction.upsert",
            item: item as unknown as PolledAgentReply,
          },
        });
      });

      source.addEventListener("plan.created", (e) => {
        onPlanCreatedRef.current?.(JSON.parse(e.data as string) as ServerPlan);
      });

      const queueListener = (e: MessageEvent) => {
        onQueueUpdatedRef.current?.(
          JSON.parse(e.data as string) as AgentQueueItemWire,
        );
      };
      source.addEventListener("agent_queue.created", queueListener);
      source.addEventListener("agent_queue.updated", queueListener);

      source.addEventListener("capability.changed", (e) => {
        const data = JSON.parse(e.data as string) as {
          key: CapabilityKey;
          cap: Capability;
        };
        onCapabilityChangedRef.current?.(data.key, data.cap);
      });

      source.addEventListener("resync", () => {
        onResyncRef.current?.();
      });
    })();

    return () => {
      cancelled = true;
      source?.close();
    };
  }, [changesetId]);
}
