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
  type AgentQueueItemWire,
  type ServerPlan,
} from "./planClient";
import { questionFromWire } from "./quiz";
import type { ChangeSet, Question, QuestionWire, ReviewPlan } from "./types";

/** The stream events the plan surface consumes, handed in by the
 *  workspace's useChangesetStream via useApplyPlanStreamEvent. */
export type PlanStreamEvent =
  | { kind: "plan.created"; plan: ServerPlan }
  | { kind: "agent_queue.updated"; item: AgentQueueItemWire };

export type PlanStatus = "idle" | "loading" | "ready" | "fallback";

export interface PlanState {
  plan: ReviewPlan;
  /** The changeset's visible quiz (§12), targets resolved against the
   *  loaded diff. Empty when there is none. */
  questions: Question[];
  /** The plan that quiz belongs to — what answers are keyed by. */
  quizPlanId: string | null;
  status: PlanStatus;
  error?: string;
  /** True while a claimed plan job is running (agent_queue.updated said
   *  in_progress and nothing has settled the wait yet). */
  working?: boolean;
}

interface CacheEntry {
  status: Exclude<PlanStatus, "idle">;
  plan?: ReviewPlan;
  error?: string;
  working?: boolean;
}

/** The quiz is tracked apart from the plan entry: it outlives plans that
 *  carry no questions (every rule floor, and an AI plan that omitted the
 *  field), and it lands even when no AI plan replaces the rendered one. */
interface QuizEntry {
  planId: string;
  questions: Question[];
}

interface PlanContextValue {
  get(cs: ChangeSet): PlanState;
  trigger(cs: ChangeSet): void;
  regenerate(cs: ChangeSet): void;
  setActive(cs: ChangeSet | null, worktreePath?: string | null): void;
  applyStreamEvent(event: PlanStreamEvent): void;
  refetch(cs: ChangeSet): void;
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

/** Plan cache + job coordinator (step 7: AI via MCP; step 8: SSE). Reads
 *  come from the server's plans table — the rule floor is written at
 *  ingest, AI generations arrive through the agent queue — and regenerate
 *  queues a `plan` job instead of calling a model from the server. One
 *  provider wraps the workspace; the overlay and the file sidebar both
 *  consume from here so plans survive overlay open/close.
 *
 *  Cache is in-session (a plain Map in state, dropped on reload). An auto
 *  fetch is one GET and lands into the cache; a regenerate queues the job
 *  and then waits on stream events — `plan.created` flips it ready, a
 *  failed plan job surfaces its error, and there is deliberately no
 *  timeout: the old 90s poll cap called a slow agent "no plan arrived". */
export function PlanProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<Map<string, CacheEntry>>(
    () => new Map(),
  );
  const [quizzes, setQuizzes] = useState<Map<string, QuizEntry>>(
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
  const activeCsIdRef = useRef<string | null>(null);
  // The active changeset itself — a streamed quiz resolves its block
  // targets against the loaded diff.
  const activeCsRef = useRef<ChangeSet | null>(null);
  // In-flight regenerate wait. Holds the pre-regenerate entry so a
  // changeset switch mid-wait can restore it instead of leaving a
  // perpetual "loading" behind.
  const regenerateRef = useRef<{
    key: string;
    previous: CacheEntry | undefined;
  } | null>(null);

  const writeEntry = useCallback((key: string, entry: CacheEntry) => {
    setEntries((prev) => {
      const next = new Map(prev);
      next.set(key, entry);
      return next;
    });
  }, []);

  const landQuiz = useCallback(
    (key: string, cs: ChangeSet, planId: string, wire: QuestionWire[]) => {
      setQuizzes((prev) => {
        const next = new Map(prev);
        next.set(key, {
          planId,
          questions: wire.map((w) => questionFromWire(w, cs)),
        });
        return next;
      });
    },
    [],
  );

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
        .then(({ plan, quiz }) => {
          if (quiz) landQuiz(key, cs, quiz.planId, quiz.questions);
          if (!plan || plan.source !== "ai") return;
          writeEntry(key, {
            status: "ready",
            plan: serverPlanToReviewPlan(plan),
          });
        })
        .catch(() => {
          // Unreachable server or unpersisted changeset — the rule floor
          // renders regardless; a retry happens via regenerate.
          attemptedRef.current.delete(key);
        });
    },
    [writeEntry, landQuiz],
  );

  const regenerate = useCallback(
    (cs: ChangeSet) => {
      const key = cacheKey(cs);
      const channel = channelRef.current;
      const previous = entries.get(key);
      if (!channel) {
        writeEntry(key, {
          status: "fallback",
          plan: previous?.plan,
          error:
            "AI plans need a worktree changeset with a connected agent.",
        });
        return;
      }
      regenerateRef.current = { key, previous };
      writeEntry(key, {
        status: "loading",
        plan: previous?.plan,
      });
      // Queue and stop — arrival rides the stream: `plan.created` flips
      // this entry ready, a failed job surfaces its error, and a claim
      // event is the "agent working" signal. Only the queueing itself can
      // fail from here.
      queueAgentJob("plan", cs.id, channel).catch((err: unknown) => {
        if (regenerateRef.current?.key !== key) return;
        regenerateRef.current = null;
        const message = err instanceof Error ? err.message : String(err);
        writeEntry(key, {
          status: "fallback",
          plan: previous?.plan,
          error: message,
        });
      });
    },
    [entries, writeEntry],
  );

  // Resync recovery: the stream couldn't bridge a gap (typically a server
  // restart), so any plan.created we missed is only in the DB. Same read
  // as trigger, minus the once-per-session gate.
  const refetch = useCallback(
    (cs: ChangeSet) => {
      const key = cacheKey(cs);
      fetchLatestPlan(cs.id)
        .then(({ plan, quiz }) => {
          if (quiz) landQuiz(key, cs, quiz.planId, quiz.questions);
          if (!plan || plan.source !== "ai") return;
          writeEntry(key, {
            status: "ready",
            plan: serverPlanToReviewPlan(plan),
          });
        })
        .catch(() => {
          // The stream will resync again, or the user regenerates.
        });
    },
    [writeEntry, landQuiz],
  );

  const setActive = useCallback(
    (cs: ChangeSet | null, worktreePath?: string | null) => {
      const key = cs ? cacheKey(cs) : null;
      activeKeyRef.current = key;
      activeCsIdRef.current = cs?.id ?? null;
      activeCsRef.current = cs;
      channelRef.current = worktreePath ?? null;
      if (regenerateRef.current && regenerateRef.current.key !== key) {
        // The stream follows the active changeset, so the event that
        // would settle this wait can no longer arrive — put the entry
        // back the way regenerate found it.
        restoreOrClear(regenerateRef.current.key, regenerateRef.current.previous);
        regenerateRef.current = null;
      }
    },
    [restoreOrClear],
  );

  const applyStreamEvent = useCallback(
    (event: PlanStreamEvent) => {
      if (event.kind === "plan.created") {
        // The rule floor re-lands on every ingest; only ai generations
        // replace the rendered plan. The stream is scoped to the active
        // changeset, but the id check keeps a late event from a previous
        // subscription from landing on the wrong cache entry.
        if (event.plan.source !== "ai") return;
        if (event.plan.changesetId !== activeCsIdRef.current) return;
        const key = activeKeyRef.current;
        if (!key) return;
        if (regenerateRef.current?.key === key) regenerateRef.current = null;
        // Omitted questions keep the current quiz; [] replaces it with none.
        if (event.plan.questions !== null && activeCsRef.current) {
          landQuiz(key, activeCsRef.current, event.plan.id, event.plan.questions);
        }
        writeEntry(key, {
          status: "ready",
          plan: serverPlanToReviewPlan(event.plan),
        });
        return;
      }
      // agent_queue.updated: a claim marks the wait "agent working"; a
      // failure settles it with the job's error. Other job types belong
      // to the queue-feedback surface.
      const item = event.item;
      if (item.requestType !== "plan") return;
      if (item.changesetId !== activeCsIdRef.current) return;
      const key = activeKeyRef.current;
      if (!key) return;
      if (item.status === "in_progress") {
        setEntries((prev) => {
          const entry = prev.get(key);
          if (!entry || entry.status !== "loading" || entry.working) {
            return prev;
          }
          const next = new Map(prev);
          next.set(key, { ...entry, working: true });
          return next;
        });
        return;
      }
      if (item.status !== "failed") return;
      const previous = regenerateRef.current?.previous;
      if (regenerateRef.current?.key === key) regenerateRef.current = null;
      writeEntry(key, {
        status: "fallback",
        plan: previous?.plan,
        error: item.errorMsg ?? "The plan job failed.",
      });
    },
    [writeEntry, landQuiz],
  );

  const get = useCallback(
    (cs: ChangeSet): PlanState => {
      const rulePlan = planReview(cs);
      const key = cacheKey(cs);
      const entry = entries.get(key);
      const quiz = quizzes.get(key);
      const questions = quiz?.questions ?? [];
      const quizPlanId = quiz?.planId ?? null;
      if (!entry) {
        return { plan: rulePlan, questions, quizPlanId, status: "idle" };
      }
      return {
        plan: entry.plan ?? rulePlan,
        questions,
        quizPlanId,
        status: entry.status,
        error: entry.error,
        working: entry.working,
      };
    },
    [entries, quizzes],
  );

  // Context value rebuilds on every entries change. That's the point — every
  // consumer of get(cs) needs to re-render when the cache flips.
  const value: PlanContextValue = useMemo(
    () => ({ get, trigger, regenerate, setActive, applyStreamEvent, refetch }),
    [get, trigger, regenerate, setActive, applyStreamEvent, refetch],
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

/** The workspace's stream handler: feeds plan.created and queue
 *  transitions from useChangesetStream into the plan cache. */
export function useApplyPlanStreamEvent(): (event: PlanStreamEvent) => void {
  const ctx = useContext(PlanContext);
  if (!ctx) throw new Error("useApplyPlanStreamEvent: missing PlanProvider");
  return ctx.applyStreamEvent;
}

/** Resync recovery: force a server read for `cs`, bypassing trigger's
 *  once-per-session gate. */
export function useRefetchPlan(): (cs: ChangeSet) => void {
  const ctx = useContext(PlanContext);
  if (!ctx) throw new Error("useRefetchPlan: missing PlanProvider");
  return ctx.refetch;
}
