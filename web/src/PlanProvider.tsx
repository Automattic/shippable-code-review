/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { planReview } from "./plan";
import {
  fetchLatestPlan,
  queueAgentJob,
  serverPlanToReviewPlan,
} from "./planClient";
import type { ChangeSet, Question, ReviewPlan } from "./types";

export type PlanStatus = "idle" | "loading" | "ready" | "fallback";

export interface PlanState {
  plan: ReviewPlan;
  questions: Question[];
  status: PlanStatus;
  error?: string;
}

interface CacheEntry {
  status: Exclude<PlanStatus, "idle">;
  plan?: ReviewPlan;
  questions: Question[];
  error?: string;
}

interface PlanContextValue {
  get(cs: ChangeSet): PlanState;
  trigger(cs: ChangeSet): void;
  regenerate(cs: ChangeSet): void;
  setActive(cs: ChangeSet | null, worktreePath?: string | null): void;
}

const PlanContext = createContext<PlanContextValue | null>(null);

/** Stable per-CS cache key. Captures file shape + commit shas so a re-ingest
 *  that keeps cs.id but changes the diff invalidates the cached plan. */
function cacheKey(cs: ChangeSet): string {
  const files = cs.files
    .map((f) => `${f.id}:${f.hunks.length}`)
    .join(",");
  const commits = (cs.commits ?? []).map((c) => c.sha).join(",");
  return `${cs.id}|${files}|${commits}`;
}

/** How the queued-job poll paces itself: every POLL_MS, at most MAX_POLLS
 *  (~90s). MCP is request/response — the agent buffers and posts atomically
 *  (§7, "no streaming") — so arrival is a single flip the poll watches for.
 *  SSE (step 8) replaces the poll with an event. */
const POLL_MS = 2500;
const MAX_POLLS = 36;

/** Plan cache + job coordinator (step 7: AI via MCP). Reads come from the
 *  server's plans table — the rule floor is written at ingest, AI
 *  generations arrive through the agent queue — and regenerate queues a
 *  `plan` job instead of calling a model from the server. One provider
 *  wraps the workspace; the overlay and the file sidebar both consume from
 *  here so plans survive overlay open/close.
 *
 *  Cache is in-session (a plain Map in state, dropped on reload). An auto
 *  fetch is one GET and lands into the cache; a regenerate polls for the
 *  posted plan and is cancelled if the user switches changesets. */
export function PlanProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<Map<string, CacheEntry>>(
    () => new Map(),
  );

  // Auto-fetch idempotence: one server read per cache key per session,
  // regardless of whether it found an AI plan (no entry is written when it
  // didn't — the rule floor renders from the client generator either way).
  const attemptedRef = useRef<Set<string>>(new Set());
  // The active changeset's worktree channel — where regenerate queues its
  // job. Null for non-worktree sources (PR, file, paste): no channel, no
  // queue, and the UI disables the button.
  const channelRef = useRef<string | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  // In-flight regenerate poll; `cancelled` is flipped by a CS switch.
  const regenerateRef = useRef<{ key: string; cancelled: boolean } | null>(
    null,
  );

  const writeEntry = useCallback((key: string, entry: CacheEntry) => {
    setEntries((prev) => {
      const next = new Map(prev);
      next.set(key, entry);
      return next;
    });
  }, []);

  const restoreOrClear = useCallback(
    (key: string, previous: CacheEntry | undefined) => {
      setEntries((prev) => {
        const next = new Map(prev);
        if (previous) next.set(key, previous);
        else next.delete(key);
        return next;
      });
    },
    [],
  );

  const trigger = useCallback(
    (cs: ChangeSet) => {
      const key = cacheKey(cs);
      if (attemptedRef.current.has(key)) return;
      attemptedRef.current.add(key);
      fetchLatestPlan(cs.id)
        .then((server) => {
          if (!server || server.source !== "ai") return;
          writeEntry(key, {
            status: "ready",
            plan: serverPlanToReviewPlan(server),
            questions: [],
          });
        })
        .catch(() => {
          // Unreachable server or unpersisted changeset — the rule floor
          // renders regardless; a retry happens via regenerate.
          attemptedRef.current.delete(key);
        });
    },
    [writeEntry],
  );

  const regenerate = useCallback(
    (cs: ChangeSet) => {
      const key = cacheKey(cs);
      const channel = channelRef.current;
      const previous = entries.get(key);
      if (regenerateRef.current?.key === key) {
        regenerateRef.current.cancelled = true;
      }
      if (!channel) {
        writeEntry(key, {
          status: "fallback",
          plan: previous?.plan,
          questions: previous?.questions ?? [],
          error:
            "AI plans need a worktree changeset with a connected agent.",
        });
        return;
      }
      const token = { key, cancelled: false };
      regenerateRef.current = token;
      writeEntry(key, {
        status: "loading",
        plan: previous?.plan,
        questions: previous?.questions ?? [],
      });

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms));

      (async () => {
        const baseline = (await fetchLatestPlan(cs.id).catch(() => null))
          ?.createdAt;
        await queueAgentJob("plan", cs.id, channel);
        for (let i = 0; i < MAX_POLLS; i++) {
          await sleep(POLL_MS);
          if (token.cancelled) return;
          const latest = await fetchLatestPlan(cs.id).catch(() => null);
          if (
            latest &&
            latest.source === "ai" &&
            (!baseline || latest.createdAt > baseline)
          ) {
            writeEntry(key, {
              status: "ready",
              plan: serverPlanToReviewPlan(latest),
              questions: [],
            });
            return;
          }
        }
        if (token.cancelled) return;
        writeEntry(key, {
          status: "fallback",
          plan: previous?.plan,
          questions: previous?.questions ?? [],
          error:
            "No AI plan arrived — is an agent still watching this worktree?",
        });
      })().catch((err: unknown) => {
        if (token.cancelled) {
          restoreOrClear(key, previous);
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        writeEntry(key, {
          status: "fallback",
          plan: previous?.plan,
          questions: previous?.questions ?? [],
          error: message,
        });
      });
    },
    [entries, writeEntry, restoreOrClear],
  );

  const setActive = useCallback(
    (cs: ChangeSet | null, worktreePath?: string | null) => {
      const key = cs ? cacheKey(cs) : null;
      activeKeyRef.current = key;
      channelRef.current = worktreePath ?? null;
      if (regenerateRef.current && regenerateRef.current.key !== key) {
        regenerateRef.current.cancelled = true;
        regenerateRef.current = null;
      }
    },
    [],
  );

  const get = useCallback(
    (cs: ChangeSet): PlanState => {
      const rulePlan = planReview(cs);
      const entry = entries.get(cacheKey(cs));
      if (!entry) {
        return { plan: rulePlan, questions: [], status: "idle" };
      }
      return {
        plan: entry.plan ?? rulePlan,
        questions: entry.questions,
        status: entry.status,
        error: entry.error,
      };
    },
    [entries],
  );

  // Context value rebuilds on every entries change. That's the point — every
  // consumer of get(cs) needs to re-render when the cache flips.
  const value: PlanContextValue = useMemo(
    () => ({ get, trigger, regenerate, setActive }),
    [get, trigger, regenerate, setActive],
  );

  return (
    <PlanContext.Provider value={value}>{children}</PlanContext.Provider>
  );
}

/** Read the plan state for a ChangeSet. Returns the rule-based plan as the
 *  base, replaced by the AI plan once it lands. Components that need to fire
 *  a request use {@link useTriggerPlan} or {@link useRegeneratePlan}. */
export function usePlanState(cs: ChangeSet): PlanState {
  const ctx = useContext(PlanContext);
  if (!ctx) throw new Error("usePlanState: missing PlanProvider");
  return ctx.get(cs);
}

export function useTriggerPlan(): (cs: ChangeSet) => void {
  const ctx = useContext(PlanContext);
  if (!ctx) throw new Error("useTriggerPlan: missing PlanProvider");
  return ctx.trigger;
}

export function useRegeneratePlan(): (cs: ChangeSet) => void {
  const ctx = useContext(PlanContext);
  if (!ctx) throw new Error("useRegeneratePlan: missing PlanProvider");
  return ctx.regenerate;
}

export function useSetActivePlanCs(): (
  cs: ChangeSet | null,
  worktreePath?: string | null,
) => void {
  const ctx = useContext(PlanContext);
  if (!ctx) throw new Error("useSetActivePlanCs: missing PlanProvider");
  return ctx.setActive;
}
