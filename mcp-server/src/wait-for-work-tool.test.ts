import { describe, expect, it } from "vitest";

import {
  AGENT_USER_ID,
  WAIT_DELIVERED_HINT,
  WAIT_IDLE_HINT,
  handleWaitForWork,
} from "./handler.js";

// The consumer half of the step-6 queue: loop POST /api/agent/wait-for-work
// until a claim lands or the window closes. Deterministic via the same
// fetch/sleep/now seams as the watch tool it replaces.

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

describe("handleWaitForWork", () => {
  it("returns the rendered payload when a claim lands, with the follow-up hint", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await handleWaitForWork(
      { worktreePath: "/wt/a" },
      {
        port: 9999,
        fetchFn: async (url, init) => {
          calls.push({ url: String(url), init: init! });
          return jsonResponse({
            item: {
              id: "q-1",
              requestType: "interaction",
              channelPath: "/wt/a",
              status: "done",
              payload: { interactionId: "r-1" },
            },
            payload: "<reviewer-feedback>please rename</reviewer-feedback>",
          });
        },
      },
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("please rename");
    expect(result.content[0].text).toContain(WAIT_DELIVERED_HINT);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:9999/api/agent/wait-for-work");
    const sent = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    expect(sent.channels).toEqual(["/wt/a"]);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["X-Shippable-User-Id"]).toBe(AGENT_USER_ID);
    expect(headers["X-Shippable-User-Role"]).toBe("ai");
  });

  it("polls until the window closes, then returns the idle hint", async () => {
    let polls = 0;
    let clock = 0;
    const sleeps: number[] = [];
    const result = await handleWaitForWork(
      { worktreePath: "/wt/a", timeoutSeconds: 5 },
      {
        port: 9999,
        fetchFn: async () => {
          polls += 1;
          return jsonResponse({ item: null, payload: null });
        },
        sleepFn: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        nowFn: () => clock,
      },
    );
    expect(result.content[0].text).toContain(WAIT_IDLE_HINT);
    expect(polls).toBeGreaterThan(1);
    expect(sleeps.length).toBeGreaterThan(0);
  });

  it("passes a types filter through to the server", async () => {
    let sent: Record<string, unknown> = {};
    await handleWaitForWork(
      { worktreePath: "/wt/a", types: ["interaction"] },
      {
        port: 9999,
        fetchFn: async (_url, init) => {
          sent = JSON.parse(String(init!.body)) as Record<string, unknown>;
          return jsonResponse({
            item: { requestType: "interaction", payload: {} },
            payload: "x",
          });
        },
      },
    );
    expect(sent.types).toEqual(["interaction"]);
  });

  it("reports an unreachable server as a tool error", async () => {
    const result = await handleWaitForWork(
      { worktreePath: "/wt/a" },
      {
        port: 9999,
        fetchFn: async () => {
          throw new Error("connect ECONNREFUSED");
        },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("ECONNREFUSED");
  });
});
