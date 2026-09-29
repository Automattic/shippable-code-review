import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchLatestPlan,
  queueAgentJob,
  serverPlanToReviewPlan,
} from "./planClient";

import type { ServerPlan } from "./planClient";

const SERVER_PLAN: ServerPlan = {
  id: "p-1",
  changesetId: "wt-abc",
  source: "ai",
  headline: "tighten the parser",
  structure: { files: [], symbols: [] },
  claims: [{ text: "x", evidence: [{ kind: "description" }] }],
  entryPoints: [],
  questions: null,
  generatedBy: "agent-1",
  createdAt: "2026-09-02T00:00:00.000Z",
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe("fetchLatestPlan", () => {
  it("returns the server plan and the visible quiz for a changeset", async () => {
    const quiz = {
      planId: "p-0",
      questions: [
        { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "?", expectedAnswer: "!" },
      ],
    };
    fetchMock.mockResolvedValue(jsonResponse({ plan: SERVER_PLAN, quiz }));
    const { plan, quiz: got } = await fetchLatestPlan("wt-abc");
    expect(plan).toEqual(SERVER_PLAN);
    expect(got).toEqual(quiz);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "/api/plans?changesetId=wt-abc",
    );
  });

  it("returns nulls when the server has neither", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ plan: null, quiz: null }));
    expect(await fetchLatestPlan("wt-none")).toEqual({ plan: null, quiz: null });
  });
});

describe("serverPlanToReviewPlan", () => {
  it("maps the stored columns onto the client's ReviewPlan field names", () => {
    const rp = serverPlanToReviewPlan(SERVER_PLAN);
    expect(rp.headline).toBe("tighten the parser");
    expect(rp.intent).toEqual(SERVER_PLAN.claims);
    expect(rp.map).toEqual(SERVER_PLAN.structure);
    expect(rp.entryPoints).toEqual([]);
  });
});

describe("queueAgentJob", () => {
  it("posts the job and returns its queue id", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: "q-9" }));
    const out = await queueAgentJob("plan", "wt-abc", "/wt/a");
    expect(out.id).toBe("q-9");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe("/api/agent-queue/jobs");
    expect(JSON.parse(String(init.body))).toEqual({
      type: "plan",
      changesetId: "wt-abc",
      worktreePath: "/wt/a",
    });
  });

  it("throws the server's message on a refusal", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "no agent is watching this worktree" }, 409),
    );
    await expect(queueAgentJob("plan", "wt-abc", "/wt/a")).rejects.toThrow(
      /no agent is watching/,
    );
  });
});
