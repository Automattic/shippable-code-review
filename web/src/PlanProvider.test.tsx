// @vitest-environment jsdom
// Step 8: PlanProvider's regenerate wait is event-driven. plan.created
// flips the cache to ready the moment the agent posts; a failed plan job
// surfaces its error; and there is no timeout — "no AI plan arrived" as a
// polling artifact is gone.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";

afterEach(cleanup);

vi.mock("./planClient", async (importOriginal) => {
  const original = await importOriginal<typeof import("./planClient")>();
  return {
    ...original,
    fetchLatestPlan: vi.fn().mockResolvedValue({ plan: null, quiz: null }),
    queueAgentJob: vi.fn().mockResolvedValue({ id: "q-1" }),
  };
});

import {
  PlanProvider,
  useApplyPlanStreamEvent,
  usePlanState,
  useRefetchPlan,
  useRegeneratePlan,
  useSetActivePlanCs,
  useTriggerPlan,
} from "./PlanProvider";
import { fetchLatestPlan, queueAgentJob, type ServerPlan } from "./planClient";
import type { ChangeSet } from "./types";

const CS = { id: "cs-1", files: [], commits: [] } as unknown as ChangeSet;
const OTHER_CS = { id: "cs-2", files: [], commits: [] } as unknown as ChangeSet;

function aiPlan(overrides: Partial<ServerPlan> = {}): ServerPlan {
  return {
    id: "p-1",
    changesetId: "cs-1",
    source: "ai",
    headline: "Six slots appear",
    structure: { files: [], symbols: [] },
    claims: [],
    entryPoints: [],
    questions: null,
    generatedBy: null,
    createdAt: "2026-09-04T00:00:00.000Z",
    ...overrides,
  };
}

function harness() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <PlanProvider>{children}</PlanProvider>
  );
  return renderHook(
    () => ({
      state: usePlanState(CS),
      apply: useApplyPlanStreamEvent(),
      regenerate: useRegeneratePlan(),
      setActive: useSetActivePlanCs(),
      refetch: useRefetchPlan(),
      trigger: useTriggerPlan(),
    }),
    { wrapper },
  );
}

beforeEach(() => {
  vi.mocked(queueAgentJob).mockClear();
});

describe("PlanProvider stream events", () => {
  it("an ai plan.created for the active changeset lands as ready, no poll involved", () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() =>
      h.result.current.apply({ kind: "plan.created", plan: aiPlan() }),
    );
    expect(h.result.current.state.status).toBe("ready");
    expect(h.result.current.state.plan.headline).toBe("Six slots appear");
  });

  it("ignores rule plans and plans for other changesets", () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() => {
      h.result.current.apply({
        kind: "plan.created",
        plan: aiPlan({ source: "rule" }),
      });
      h.result.current.apply({
        kind: "plan.created",
        plan: aiPlan({ changesetId: "cs-2" }),
      });
    });
    expect(h.result.current.state.status).toBe("idle");
  });

  it("regenerate queues the job and stays loading with no timeout", async () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() => h.result.current.regenerate(CS));
    expect(h.result.current.state.status).toBe("loading");
    expect(vi.mocked(queueAgentJob)).toHaveBeenCalledWith(
      "plan",
      "cs-1",
      "/wt/a",
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    });
    expect(h.result.current.state.status).toBe("loading");
    vi.useRealTimers();
  });

  it("a failed plan job flips the wait to fallback carrying the job's error", () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() => h.result.current.regenerate(CS));
    act(() =>
      h.result.current.apply({
        kind: "agent_queue.updated",
        item: {
          id: "q-1",
          requestType: "plan",
          channelPath: "/wt/a",
          changesetId: "cs-1",
          status: "failed",
          requestedAt: "",
          requestedBy: null,
          claimedAt: null,
          claimedBy: null,
          completedAt: null,
          resultId: null,
          errorMsg: "model refused",
        },
      }),
    );
    expect(h.result.current.state.status).toBe("fallback");
    expect(h.result.current.state.error).toBe("model refused");
  });

  it("a claimed plan job marks the wait as agent-working; plan.created clears it", () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() => h.result.current.regenerate(CS));
    expect(h.result.current.state.working).toBeFalsy();
    act(() =>
      h.result.current.apply({
        kind: "agent_queue.updated",
        item: {
          id: "q-1",
          requestType: "plan",
          channelPath: "/wt/a",
          changesetId: "cs-1",
          status: "in_progress",
          requestedAt: "",
          requestedBy: null,
          claimedAt: "2026-09-04T00:00:01.000Z",
          claimedBy: "agent",
          completedAt: null,
          resultId: null,
          errorMsg: null,
        },
      }),
    );
    expect(h.result.current.state.status).toBe("loading");
    expect(h.result.current.state.working).toBe(true);
    act(() =>
      h.result.current.apply({ kind: "plan.created", plan: aiPlan() }),
    );
    expect(h.result.current.state.status).toBe("ready");
    expect(h.result.current.state.working).toBeFalsy();
  });

  it("refetch bypasses the once-per-session gate and lands the server's latest ai plan", async () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    vi.mocked(fetchLatestPlan).mockResolvedValue({
      plan: aiPlan({ headline: "Landed while the stream was down" }),
      quiz: null,
    });
    await act(async () => {
      h.result.current.refetch(CS);
    });
    expect(h.result.current.state.status).toBe("ready");
    expect(h.result.current.state.plan.headline).toBe(
      "Landed while the stream was down",
    );
  });

  it("switching the active changeset mid-regenerate restores the previous entry", () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() =>
      h.result.current.apply({ kind: "plan.created", plan: aiPlan() }),
    );
    act(() => h.result.current.regenerate(CS));
    expect(h.result.current.state.status).toBe("loading");
    act(() => h.result.current.setActive(OTHER_CS, "/wt/b"));
    expect(h.result.current.state.status).toBe("ready");
  });
});

describe("PlanProvider quiz (step 9)", () => {
  const Q_CS = { id: "q-cs", type: "q1" as const, target: { type: "changeset" as const }, prompt: "What does this do?", expectedAnswer: "Moves presence." };
  const Q_FILE = { id: "q-file", type: "q1" as const, target: { type: "file" as const, file: "a.ts" }, prompt: "And a.ts?", expectedAnswer: "Parses." };

  beforeEach(() => {
    vi.mocked(fetchLatestPlan).mockReset().mockResolvedValue({ plan: null, quiz: null });
  });

  it("starts with no quiz", () => {
    const h = harness();
    expect(h.result.current.state.questions).toEqual([]);
    expect(h.result.current.state.quizPlanId).toBeNull();
  });

  it("the load read lands the visible quiz even when the latest plan is a rule floor", async () => {
    vi.mocked(fetchLatestPlan).mockResolvedValue({
      plan: aiPlan({ id: "p-floor", source: "rule" }),
      quiz: { planId: "p-quiz", questions: [Q_CS] },
    });
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    await act(async () => {
      h.result.current.trigger(CS);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.result.current.state.questions).toEqual([Q_CS]);
    expect(h.result.current.state.quizPlanId).toBe("p-quiz");
    // The rule floor itself still doesn't replace the rendered plan.
    expect(h.result.current.state.status).toBe("idle");
  });

  it("a streamed ai plan with questions replaces the quiz and keys it to that plan", () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() =>
      h.result.current.apply({ kind: "plan.created", plan: aiPlan({ id: "p-2", questions: [Q_CS, Q_FILE] }) }),
    );
    expect(h.result.current.state.questions.map((q) => q.id)).toEqual(["q-cs", "q-file"]);
    expect(h.result.current.state.quizPlanId).toBe("p-2");
  });

  it("a later plan that omits questions keeps the quiz; an explicit [] clears it", () => {
    const h = harness();
    act(() => h.result.current.setActive(CS, "/wt/a"));
    act(() =>
      h.result.current.apply({ kind: "plan.created", plan: aiPlan({ id: "p-2", questions: [Q_CS] }) }),
    );
    act(() =>
      h.result.current.apply({ kind: "plan.created", plan: aiPlan({ id: "p-3", questions: null }) }),
    );
    expect(h.result.current.state.questions.map((q) => q.id)).toEqual(["q-cs"]);
    expect(h.result.current.state.quizPlanId).toBe("p-2");

    act(() =>
      h.result.current.apply({ kind: "plan.created", plan: aiPlan({ id: "p-4", questions: [] }) }),
    );
    expect(h.result.current.state.questions).toEqual([]);
    expect(h.result.current.state.quizPlanId).toBe("p-4");
  });
});
