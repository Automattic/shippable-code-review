import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initDb, resetForTests } from "./index.ts";
import { insertPlan, latestPlanForChangeset } from "./plan-store.ts";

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
