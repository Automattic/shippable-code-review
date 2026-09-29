import { describe, expect, it } from "vitest";

import {
  AGENT_USER_ID,
  handleCompleteWork,
  handlePostPlan,
} from "./handler.js";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const PLAN_INPUT = {
  changesetId: "wt-abc",
  headline: "tighten the parser",
  structure: { files: [], symbols: [] },
  claims: [
    { text: "x", evidence: [{ kind: "file", path: "a.ts" }] },
  ],
  entryPoints: [],
};

describe("handlePostPlan", () => {
  it("posts the plan with identity headers and reports the new plan id", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await handlePostPlan(PLAN_INPUT, {
      port: 9999,
      fetchFn: async (url, init) => {
        calls.push({ url: String(url), init: init! });
        return jsonResponse({ id: "p-123" });
      },
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("p-123");

    expect(calls[0].url).toBe("http://127.0.0.1:9999/api/agent/plans");
    const sent = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    expect(sent.changesetId).toBe("wt-abc");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["X-Shippable-User-Id"]).toBe(AGENT_USER_ID);
    expect(headers["X-Shippable-User-Role"]).toBe("ai");
  });

  it("forwards questions verbatim when the agent supplies them", async () => {
    const questions = [
      { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "?", expectedAnswer: "!" },
    ];
    let sent: Record<string, unknown> = {};
    await handlePostPlan({ ...PLAN_INPUT, questions }, {
      port: 9999,
      fetchFn: async (_url, init) => {
        sent = JSON.parse(String(init!.body)) as Record<string, unknown>;
        return jsonResponse({ id: "p-1" });
      },
    });
    expect(sent.questions).toEqual(questions);
  });

  it("surfaces the server's validation message on a 400", async () => {
    const result = await handlePostPlan(PLAN_INPUT, {
      port: 9999,
      fetchFn: async () =>
        jsonResponse({ error: "invalid plan: claims.0.evidence: too small" }, 400),
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("claims.0.evidence");
  });
});

describe("handleCompleteWork", () => {
  it("posts the transition and reports the resulting status", async () => {
    let sent: Record<string, unknown> = {};
    const result = await handleCompleteWork(
      { queueId: "q-1", ok: false, errorMsg: "diff too large" },
      {
        port: 9999,
        fetchFn: async (url, init) => {
          expect(String(url)).toBe(
            "http://127.0.0.1:9999/api/agent/queue/complete",
          );
          sent = JSON.parse(String(init!.body)) as Record<string, unknown>;
          return jsonResponse({ ok: true, status: "failed" });
        },
      },
    );
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual({ id: "q-1", ok: false, errorMsg: "diff too large" });
    expect(result.content[0].text).toContain("failed");
  });

  it("surfaces a 409 (never-claimed job) as a tool error", async () => {
    const result = await handleCompleteWork(
      { queueId: "q-1", ok: true },
      {
        port: 9999,
        fetchFn: async () =>
          jsonResponse({ error: "job is not in_progress" }, 409),
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not in_progress");
  });
});
