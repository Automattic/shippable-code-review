import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IncomingMessage, ServerResponse, type Server } from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { initDb, resetForTests } from "./db/index.ts";

// Socket-free integration pass over the endpoints the step-5 vocabulary
// cutover changed. The full socket suites cover the same surface over real
// TCP; this file exists because sandboxed agent sessions cannot bind
// 127.0.0.1 (`listen EPERM`), and the intent/role deltas still need an
// in-sandbox check against the *production* routing — so it drives the real
// createApp() request listener directly with synthetic req/res streams, one
// layer below the socket, same handler code path.

// A git checkout containing this file — the agent-reply endpoints
// require worktreePath to be a real git dir.
const REPO_WORKTREE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

let server: Server;
let handle: (req: IncomingMessage, res: ServerResponse) => void;

async function inject(opts: {
  method: string;
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new IncomingMessage(new Socket());
  req.method = opts.method;
  req.url = opts.url;
  req.headers = {
    host: "127.0.0.1",
    "content-type": "application/json",
    ...(opts.headers ?? {}),
  };

  const res = new ServerResponse(req);
  return new Promise((resolve, reject) => {
    let status = 0;
    let payload = "";
    res.writeHead = ((code: number) => {
      status = code;
      return res;
    }) as typeof res.writeHead;
    res.write = ((chunk: unknown) => {
      payload += String(chunk);
      return true;
    }) as typeof res.write;
    res.end = ((chunk?: unknown) => {
      if (chunk !== undefined && chunk !== null) payload += String(chunk);
      try {
        resolve({
          status: status || res.statusCode,
          body: payload ? JSON.parse(payload) : {},
        });
      } catch (err) {
        reject(err);
      }
      return res;
    }) as typeof res.end;

    handle(req, res);
    if (opts.body !== undefined) req.push(JSON.stringify(opts.body));
    req.push(null);
  });
}

function makeInteraction(overrides: Record<string, unknown> = {}) {
  return {
    id: "ix-001",
    changesetId: "cs-abc",
    target: "line",
    intent: "comment",
    author: "alice",
    authorRole: "human",
    body: "looks good",
    ...overrides,
  };
}

beforeEach(async () => {
  const { createApp } = await import("./index.ts");
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
  server = createApp();
  handle = server.listeners("request")[0] as typeof handle;
});

afterEach(() => {
  server.closeAllConnections?.();
  resetForTests();
});

describe("POST /api/interactions — step-5 vocabulary", () => {
  it("accepts every v1 intent and rejects every legacy one", async () => {
    for (const [i, intent] of ["comment", "question", "blocker"].entries()) {
      const r = await inject({
        method: "POST",
        url: "/api/interactions",
        body: makeInteraction({ id: `ask-${i}`, intent }),
      });
      expect(r.status, intent).toBe(200);
    }
    for (const [i, intent] of ["accept", "reject", "respond"].entries()) {
      const r = await inject({
        method: "POST",
        url: "/api/interactions",
        body: makeInteraction({ id: `resp-${i}`, target: "reply", intent }),
      });
      expect(r.status, intent).toBe(200);
    }
    for (const intent of ["ack", "unack", "request"]) {
      const r = await inject({
        method: "POST",
        url: "/api/interactions",
        body: makeInteraction({ target: "reply", intent }),
      });
      expect(r.status, intent).toBe(400);
      expect(String(r.body.error)).toMatch(/intent/i);
    }
  });

  it("allows an empty body only on accept/respond — the toggle's rows", async () => {
    for (const [i, intent] of ["accept", "respond"].entries()) {
      const r = await inject({
        method: "POST",
        url: "/api/interactions",
        body: makeInteraction({ id: `b-${i}`, target: "reply", intent, body: "" }),
      });
      expect(r.status, intent).toBe(200);
    }
    const r = await inject({
      method: "POST",
      url: "/api/interactions",
      body: makeInteraction({ target: "reply", intent: "reject", body: "" }),
    });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toMatch(/body/i);
  });

  it("accepts human/ai author roles and rejects the legacy ones", async () => {
    const ok = await inject({
      method: "POST",
      url: "/api/interactions",
      body: makeInteraction({ id: "role-ok", authorRole: "human" }),
    });
    expect(ok.status).toBe(200);
    for (const authorRole of ["user", "agent"]) {
      const r = await inject({
        method: "POST",
        url: "/api/interactions",
        body: makeInteraction({ authorRole }),
      });
      expect(r.status, authorRole).toBe(400);
      expect(String(r.body.error)).toMatch(/authorRole/i);
    }
  });

  it("still rejects a response intent on a code target", async () => {
    const r = await inject({
      method: "POST",
      url: "/api/interactions",
      body: makeInteraction({ target: "line", intent: "respond" }),
    });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toMatch(/pair/i);
  });
});

describe("POST /api/agent/replies — step-5 vocabulary", () => {
  async function postTopLevel(overrides: Record<string, unknown> = {}) {
    return inject({
      method: "POST",
      url: "/api/agent/replies",
      body: {
        worktreePath: REPO_WORKTREE,
        target: "line",
        file: "src/a.ts",
        lines: "12",
        body: "noticed this",
        intent: "comment",
        rationale: "matters",
        ...overrides,
      },
    });
  }

  it("accepts a comment top-level and rejects the retired request intent", async () => {
    const ok = await postTopLevel();
    expect(ok.status).toBe(200);
    expect(typeof ok.body.id).toBe("string");

    const legacy = await postTopLevel({ intent: "request" });
    expect(legacy.status).toBe(400);
    expect(String(legacy.body.error)).toMatch(/comment \| question \| blocker/);
  });

  it("accepts accept/reject/respond replies and rejects ack", async () => {
    const head = await postTopLevel();
    const parentId = head.body.id as string;

    for (const intent of ["accept", "reject", "respond"]) {
      const r = await inject({
        method: "POST",
        url: "/api/agent/replies",
        body: { worktreePath: REPO_WORKTREE, parentId, body: "re", intent },
      });
      expect(r.status, intent).toBe(200);
    }
    const legacy = await inject({
      method: "POST",
      url: "/api/agent/replies",
      body: { worktreePath: REPO_WORKTREE, parentId, body: "re", intent: "ack" },
    });
    expect(legacy.status).toBe(400);
  });

  it("stores agent posts under the ai author role", async () => {
    await postTopLevel();
    const list = await inject({
      method: "GET",
      url: `/api/agent/replies?worktreePath=${encodeURIComponent(REPO_WORKTREE)}`,
    });
    expect(list.status).toBe(200);
    const replies = list.body.replies as Array<Record<string, unknown>>;
    expect(replies).toHaveLength(1);
    expect(replies[0].authorRole).toBe("ai");
  });
});
