import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initDb, resetForTests } from "./index.ts";
import { insertPlan, latestPlanForChangeset, latestQuizPlanForChangeset } from "./plan-store.ts";

beforeEach(async () => {
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
});

afterEach(() => {
  resetForTests();
});

function makePlan(over: Record<string, unknown> = {}) {
  return {
    changesetId: "wt-abc",
    source: "rule" as const,
    headline: "add the thing",
    structure: { files: [{ path: "a.ts" }], symbols: [] },
    claims: [],
    entryPoints: [],
    ...over,
  };
}

describe("insertPlan / latestPlanForChangeset", () => {
  it("round-trips a plan and mints a p- id", () => {
    const id = insertPlan(makePlan());
    expect(id).toMatch(/^p-/);
    const got = latestPlanForChangeset("wt-abc");
    expect(got).not.toBeNull();
    expect(got!.id).toBe(id);
    expect(got!.source).toBe("rule");
    expect(got!.headline).toBe("add the thing");
    expect(got!.structure).toEqual({ files: [{ path: "a.ts" }], symbols: [] });
    expect(got!.generatedBy).toBeNull();
  });

  it("latest wins: the newest created_at is the visible plan", () => {
    insertPlan(makePlan({ createdAt: "2026-09-01T00:00:00.000Z", headline: "old" }));
    insertPlan(
      makePlan({
        createdAt: "2026-09-02T00:00:00.000Z",
        headline: "new",
        source: "ai",
        generatedBy: "agent-1",
      }),
    );
    const got = latestPlanForChangeset("wt-abc")!;
    expect(got.headline).toBe("new");
    expect(got.source).toBe("ai");
    expect(got.generatedBy).toBe("agent-1");
  });

  it("truncates entryPoints to the first three at write time (§7 invariant)", () => {
    insertPlan(
      makePlan({
        entryPoints: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }],
      }),
    );
    const got = latestPlanForChangeset("wt-abc")!;
    expect(got.entryPoints).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("returns null for a changeset with no plan", () => {
    expect(latestPlanForChangeset("wt-none")).toBeNull();
  });
});

describe("questions on the plan row (step 9, §12)", () => {
  const Q = [
    {
      id: "q-cs",
      type: "q1",
      target: { type: "changeset" },
      prompt: "What does this change do end to end?",
      expectedAnswer: "Moves watcher presence onto the capability event.",
    },
  ];

  it("a plan posted without questions stores null; one with [] stores []; latestPlan returns them parsed", () => {
    insertPlan(makePlan({ createdAt: "2026-09-29T00:00:00.000Z" }));
    expect(latestPlanForChangeset("wt-abc")!.questions).toBeNull();
    insertPlan(makePlan({ source: "ai", questions: [], createdAt: "2026-09-29T00:00:01.000Z" }));
    expect(latestPlanForChangeset("wt-abc")!.questions).toEqual([]);
    insertPlan(makePlan({ source: "ai", questions: Q, createdAt: "2026-09-29T00:00:02.000Z" }));
    expect(latestPlanForChangeset("wt-abc")!.questions).toEqual(Q);
  });

  it("latestQuizPlanForChangeset skips plans without questions — an omitted field never wipes a quiz", () => {
    insertPlan(makePlan({ source: "ai", questions: Q, createdAt: "2026-09-29T00:00:00.000Z" }));
    const quizPlanId = latestPlanForChangeset("wt-abc")!.id;
    insertPlan(makePlan({ source: "ai", createdAt: "2026-09-29T00:00:01.000Z" }));
    insertPlan(makePlan({ createdAt: "2026-09-29T00:00:02.000Z" }));
    expect(latestPlanForChangeset("wt-abc")!.questions).toBeNull();
    expect(latestQuizPlanForChangeset("wt-abc")!.id).toBe(quizPlanId);
  });

  it("latestQuizPlanForChangeset honors an explicit empty quiz — [] is the newest quiz, not a gap", () => {
    insertPlan(makePlan({ source: "ai", questions: Q, createdAt: "2026-09-29T00:00:00.000Z" }));
    insertPlan(makePlan({ source: "ai", questions: [], createdAt: "2026-09-29T00:00:01.000Z" }));
    expect(latestQuizPlanForChangeset("wt-abc")!.questions).toEqual([]);
  });

  it("returns null when no plan ever carried questions", () => {
    insertPlan(makePlan());
    expect(latestQuizPlanForChangeset("wt-abc")).toBeNull();
  });
});
