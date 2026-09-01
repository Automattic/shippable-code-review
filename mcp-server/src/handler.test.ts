import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_USER_ID,
  handlePostReviewComment,
  handleWaitForWork,
} from "./handler.js";

interface CapturedRequest {
  url: string;
  init: RequestInit | undefined;
}

function makeFetch(response: Response | Promise<Response> | Error): {
  fetchFn: typeof fetch;
  calls: CapturedRequest[];
} {
  const calls: CapturedRequest[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
  return { fetchFn, calls };
}

/**
 * A fetch stub that walks `responses` one entry per call, repeating the last
 * entry once exhausted — so a watch loop that polls more than expected stays
 * deterministic. An `Error` entry is thrown to model a fetch rejection.
 */
function makeSequenceFetch(responses: Array<Response | Error>): {
  fetchFn: typeof fetch;
  calls: CapturedRequest[];
} {
  const calls: CapturedRequest[] = [];
  let i = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const entry = responses[Math.min(i, responses.length - 1)]!;
    i++;
    if (entry instanceof Error) throw entry;
    // Clone — a Response body reads once, and a watch loop re-polls the
    // last entry, so each call needs its own readable body.
    return entry.clone();
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("handlePostReviewComment — reply mode", () => {
  it("POSTs to /api/agent/replies with parentInteractionId and returns the assigned id", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "reply-1" }));

    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "fixed it",
        intent: "accept",
      },
      { fetchFn },
    );

    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("reply-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/\/api\/agent\/replies$/);
    // MCP boundary translates: `parentInteractionId` → `parentId` and
    // `replyText` → `body` on the way to the HTTP wire. Server-side
    // names stay unchanged.
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body).toEqual({
      worktreePath: "/repo",
      parentId: "c1",
      body: "fixed it",
      intent: "accept",
    });
  });

  it("falls back to deps.cwd() when worktreePath is absent", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));

    await handlePostReviewComment(
      { parentInteractionId: "c1", replyText: "x", intent: "respond" },
      { fetchFn, cwd: () => "/tmp/cwd" },
    );

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.worktreePath).toBe("/tmp/cwd");
  });

  it("returns an error result on HTTP 500 with port and status in the message", async () => {
    const { fetchFn } = makeFetch(new Response("oops", { status: 500 }));

    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "x",
        intent: "accept",
      },
      { fetchFn, port: 4242 },
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("4242");
    expect(result.content[0]!.text).toContain("500");
  });

  it("returns an error result without throwing on fetch rejection", async () => {
    const { fetchFn } = makeFetch(new Error("ECONNREFUSED"));

    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "x",
        intent: "reject",
      },
      { fetchFn, port: 7777 },
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("ECONNREFUSED");
    expect(result.content[0]!.text).toContain("7777");
  });

  it("honors SHIPPABLE_PORT env when deps.port is absent", async () => {
    vi.stubEnv("SHIPPABLE_PORT", "5050");
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));

    await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "x",
        intent: "respond",
      },
      { fetchFn },
    );

    expect(calls[0]!.url).toBe("http://127.0.0.1:5050/api/agent/replies");
  });

  it("returns an error result when the response body is not valid JSON", async () => {
    const { fetchFn } = makeFetch(
      new Response("not json", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );

    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "x",
        intent: "accept",
      },
      { fetchFn, port: 5151 },
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/JSON|parse/i);
  });

  it("ignores rationale/suggestedFix/confidence on reply-mode posts", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "reply-2" }));

    await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "fixed it",
        intent: "accept",
        rationale: "should not appear",
        suggestedFix: "should not appear",
        confidence: "high",
      },
      { fetchFn },
    );

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body).toEqual({
      worktreePath: "/repo",
      parentId: "c1",
      body: "fixed it",
      intent: "accept",
    });
  });

  it("rejects reply intents that aren't ack/accept/reject", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));
    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "x",
        intent: "comment",
      },
      { fetchFn },
    );
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("handlePostReviewComment — top-level mode", () => {
  it("POSTs with target+file+lines and returns the assigned id", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "tl-1" }));

    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        target: "line",
        file: "src/foo.ts",
        lines: "42",
        replyText: "noticed this",
        intent: "comment",
        rationale: "this matters because",
      },
      { fetchFn },
    );

    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("tl-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/\/api\/agent\/replies$/);
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body).toEqual({
      worktreePath: "/repo",
      target: "line",
      file: "src/foo.ts",
      lines: "42",
      body: "noticed this",
      intent: "comment",
      rationale: "this matters because",
    });
  });

  it("rejects top-level intents that aren't comment/question/request/blocker", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));
    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        target: "block",
        file: "src/foo.ts",
        lines: "1-3",
        replyText: "x",
        intent: "respond",
      },
      { fetchFn },
    );
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("rejects requests that set both parentInteractionId and anchor fields", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));
    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        target: "line",
        file: "src/foo.ts",
        lines: "1",
        replyText: "x",
        intent: "comment",
      },
      { fetchFn },
    );
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("rejects requests that set neither parentInteractionId nor anchor fields", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));
    const result = await handlePostReviewComment(
      { worktreePath: "/repo", replyText: "x", intent: "comment" },
      { fetchFn },
    );
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("rejects a top-level post that omits rationale", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));
    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        target: "line",
        file: "src/foo.ts",
        lines: "42",
        replyText: "noticed this",
        intent: "comment",
      },
      { fetchFn },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/rationale/i);
    expect(calls).toHaveLength(0);
  });

  it("forwards rationale/suggestedFix/confidence as flat keys in the payload", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "tl-2" }));

    const result = await handlePostReviewComment(
      {
        worktreePath: "/repo",
        target: "line",
        file: "src/foo.ts",
        lines: "42",
        replyText: "noticed this",
        intent: "comment",
        rationale: "this leaks a handle",
        suggestedFix: "close(fd)",
        confidence: "high",
      },
      { fetchFn },
    );

    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body).toEqual({
      worktreePath: "/repo",
      target: "line",
      file: "src/foo.ts",
      lines: "42",
      body: "noticed this",
      intent: "comment",
      rationale: "this leaks a handle",
      suggestedFix: "close(fd)",
      confidence: "high",
    });
  });
});

describe("agent identity headers", () => {
  it("is a valid UUID", () => {
    expect(AGENT_USER_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("sends both identity headers on handlePostReviewComment", async () => {
    const { fetchFn, calls } = makeFetch(jsonResponse({ id: "x" }));

    await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "fixed it",
        intent: "respond",
      },
      { fetchFn },
    );

    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["X-Shippable-User-Id"]).toBe(AGENT_USER_ID);
    expect(headers["X-Shippable-User-Role"]).toBe("ai");
  });

  it("sends both identity headers on every poll of handleWaitForWork", async () => {
    const { fetchFn, calls } = makeSequenceFetch([
      jsonResponse({ item: null, payload: null }),
      jsonResponse({ item: null, payload: null }),
      jsonResponse({
        item: { requestType: "interaction", payload: {} },
        payload: "<reviewer-feedback>hi</reviewer-feedback>",
      }),
    ]);

    await handleWaitForWork(
      { worktreePath: "/repo" },
      { fetchFn, sleepFn: async () => {}, nowFn: () => 0 },
    );

    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      const headers = call.init?.headers as Record<string, string>;
      expect(headers["X-Shippable-User-Id"]).toBe(AGENT_USER_ID);
      expect(headers["X-Shippable-User-Role"]).toBe("ai");
    }
  });

  it("sends the same user id across different tool calls within the process", async () => {
    const wait = makeFetch(
      jsonResponse({
        item: { requestType: "interaction", payload: {} },
        payload: "x",
      }),
    );
    await handleWaitForWork(
      { worktreePath: "/repo" },
      { fetchFn: wait.fetchFn },
    );

    const post = makeFetch(jsonResponse({ id: "x" }));
    await handlePostReviewComment(
      {
        worktreePath: "/repo",
        parentInteractionId: "c1",
        replyText: "x",
        intent: "respond",
      },
      { fetchFn: post.fetchFn },
    );

    const waitHeaders = wait.calls[0]!.init?.headers as Record<string, string>;
    const postHeaders = post.calls[0]!.init?.headers as Record<string, string>;
    expect(waitHeaders["X-Shippable-User-Id"]).toBe(
      postHeaders["X-Shippable-User-Id"],
    );
  });
});
