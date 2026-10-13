import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initDb, resetForTests } from "./db/index.ts";
import { attachRequestIdentity, type RequestIdentity } from "./identity.ts";
import { getProgress, setFileSignOff } from "./db/progress-store.ts";
import { getPrefs, setPref } from "./db/prefs-store.ts";
import { insertPlan } from "./db/plan-store.ts";
import {
  handleProgressGet,
  handleProgressReadLines,
  handleProgressFileSignOff,
  handleProgressChangesetSignOff,
  handlePrefsGet,
  handlePrefsSet,
  handleProgressQuizResponse,
  validateId,
  validatePath,
  validateRanges,
  validateReadLineFiles,
  validateBoolean,
  validatePrefKey,
  validatePrefValue,
} from "./progress-endpoints.ts";

// This suite has two tiers:
//
// 1. Pure validation-helper unit tests — no I/O, no mocks.
// 2. In-process handler tests against a mock IncomingMessage/ServerResponse
//    (same pattern as review.test.ts's mockRes) plus a real in-memory DB.
//    No socket is bound — sockets can't be bound in this sandbox (see
//    interaction-endpoints.test.ts, which relies on startTestServer() and
//    fails here). Socket-level proof is Task 6/7's job.

// ─── Mock req/res, modeled on review.test.ts's mockRes() ──────────────────

function mockReq(opts: { method?: string; url?: string; body?: string } = {}): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = opts.method ?? "GET";
  req.url = opts.url ?? "/";
  req.headers = {};
  queueMicrotask(() => {
    if (opts.body !== undefined) req.emit("data", Buffer.from(opts.body));
    req.emit("end");
  });
  return req;
}

type MockRes = ServerResponse & { statusCode: number; jsonBody: unknown };

function mockRes(): MockRes {
  const res = new EventEmitter() as unknown as MockRes;
  res.setHeader = (() => res) as unknown as MockRes["setHeader"];
  res.writeHead = ((status: number) => {
    res.statusCode = status;
    return res;
  }) as unknown as MockRes["writeHead"];
  res.end = ((data?: string) => {
    res.jsonBody = data ? JSON.parse(data) : undefined;
    return res;
  }) as unknown as MockRes["end"];
  return res;
}

function identifyAs(req: IncomingMessage, userId: string, role: RequestIdentity["role"] = "human") {
  attachRequestIdentity(req, { userId, role });
}

// ─── Pure validation helpers ────────────────────────────────────────────────

describe("validateId", () => {
  it("accepts a non-empty string within the length bound", () => {
    expect(validateId("cs-1", "changesetId")).toEqual({ ok: true, value: "cs-1" });
  });

  it("rejects an empty string", () => {
    const r = validateId("", "changesetId");
    expect(r.ok).toBe(false);
  });

  it("rejects a non-string", () => {
    const r = validateId(42, "changesetId");
    expect(r.ok).toBe(false);
  });

  it("rejects null (missing query param)", () => {
    const r = validateId(null, "changesetId");
    expect(r.ok).toBe(false);
  });

  it("accepts exactly 200 characters", () => {
    expect(validateId("x".repeat(200), "changesetId").ok).toBe(true);
  });

  it("rejects 201 characters", () => {
    expect(validateId("x".repeat(201), "changesetId").ok).toBe(false);
  });
});

describe("validatePath", () => {
  it("accepts a non-empty string within the length bound", () => {
    expect(validatePath("src/foo.ts")).toEqual({ ok: true, value: "src/foo.ts" });
  });

  it("rejects an empty string", () => {
    expect(validatePath("").ok).toBe(false);
  });

  it("accepts exactly 1024 characters", () => {
    expect(validatePath("x".repeat(1024)).ok).toBe(true);
  });

  it("rejects 1025 characters", () => {
    expect(validatePath("x".repeat(1025)).ok).toBe(false);
  });
});

describe("validateRanges", () => {
  it("accepts an empty array", () => {
    expect(validateRanges([], "newRanges")).toEqual({ ok: true, value: [] });
  });

  it("accepts valid [lo, hi] pairs", () => {
    expect(validateRanges([[0, 5], [10, 10]], "newRanges")).toEqual({
      ok: true,
      value: [[0, 5], [10, 10]],
    });
  });

  it("rejects a non-array", () => {
    expect(validateRanges("nope", "newRanges").ok).toBe(false);
  });

  it("rejects a pair with lo > hi", () => {
    expect(validateRanges([[5, 3]], "newRanges").ok).toBe(false);
  });

  it("rejects a negative lo", () => {
    expect(validateRanges([[-1, 3]], "newRanges").ok).toBe(false);
  });

  it("rejects hi above the 10_000_000 bound", () => {
    expect(validateRanges([[0, 10_000_001]], "newRanges").ok).toBe(false);
  });

  it("accepts hi exactly at the 10_000_000 bound", () => {
    expect(validateRanges([[0, 10_000_000]], "newRanges").ok).toBe(true);
  });

  it("rejects non-integer entries", () => {
    expect(validateRanges([[0.5, 3]], "newRanges").ok).toBe(false);
  });

  it("rejects a pair that isn't length 2", () => {
    expect(validateRanges([[0, 1, 2]], "newRanges").ok).toBe(false);
  });

  it("accepts exactly 2000 pairs", () => {
    const pairs = Array.from({ length: 2000 }, () => [0, 1]);
    expect(validateRanges(pairs, "newRanges").ok).toBe(true);
  });

  it("rejects 2001 pairs", () => {
    const pairs = Array.from({ length: 2001 }, () => [0, 1]);
    expect(validateRanges(pairs, "newRanges").ok).toBe(false);
  });
});

describe("validateReadLineFiles", () => {
  it("accepts a valid file list", () => {
    const r = validateReadLineFiles([
      { path: "a.ts", newRanges: [[0, 1]], oldRanges: [] },
    ]);
    expect(r).toEqual({
      ok: true,
      value: [{ path: "a.ts", newRanges: [[0, 1]], oldRanges: [] }],
    });
  });

  it("rejects a non-array", () => {
    expect(validateReadLineFiles({}).ok).toBe(false);
  });

  it("rejects more than 500 files", () => {
    const files = Array.from({ length: 501 }, () => ({
      path: "a.ts",
      newRanges: [],
      oldRanges: [],
    }));
    expect(validateReadLineFiles(files).ok).toBe(false);
  });

  it("accepts exactly 500 files", () => {
    const files = Array.from({ length: 500 }, () => ({
      path: "a.ts",
      newRanges: [],
      oldRanges: [],
    }));
    expect(validateReadLineFiles(files).ok).toBe(true);
  });

  it("propagates a bad path inside a file entry", () => {
    const r = validateReadLineFiles([{ path: "", newRanges: [], oldRanges: [] }]);
    expect(r.ok).toBe(false);
  });

  it("propagates bad ranges inside a file entry", () => {
    const r = validateReadLineFiles([
      { path: "a.ts", newRanges: [[5, 1]], oldRanges: [] },
    ]);
    expect(r.ok).toBe(false);
  });
});

describe("validateBoolean", () => {
  it("accepts true and false", () => {
    expect(validateBoolean(true, "signedOff").ok).toBe(true);
    expect(validateBoolean(false, "signedOff").ok).toBe(true);
  });

  it("rejects non-booleans", () => {
    expect(validateBoolean("true", "signedOff").ok).toBe(false);
    expect(validateBoolean(1, "signedOff").ok).toBe(false);
    expect(validateBoolean(undefined, "signedOff").ok).toBe(false);
  });
});

describe("validatePrefKey", () => {
  it("accepts a non-empty string within bound", () => {
    expect(validatePrefKey("theme").ok).toBe(true);
  });

  it("rejects empty string", () => {
    expect(validatePrefKey("").ok).toBe(false);
  });

  it("accepts exactly 128 characters", () => {
    expect(validatePrefKey("x".repeat(128)).ok).toBe(true);
  });

  it("rejects 129 characters", () => {
    expect(validatePrefKey("x".repeat(129)).ok).toBe(false);
  });
});

describe("validatePrefValue", () => {
  it("accepts null as the delete sentinel", () => {
    expect(validatePrefValue(null)).toEqual({ ok: true, value: null });
  });

  it("rejects undefined (field omitted)", () => {
    expect(validatePrefValue(undefined).ok).toBe(false);
  });

  it("serializes a plain value to JSON", () => {
    expect(validatePrefValue("dark")).toEqual({ ok: true, value: '"dark"' });
  });

  it("serializes an object value to JSON", () => {
    expect(validatePrefValue({ a: 1 })).toEqual({ ok: true, value: '{"a":1}' });
  });

  it("rejects a value that serializes above 16KB", () => {
    const big = "x".repeat(16 * 1024 + 1);
    expect(validatePrefValue(big).ok).toBe(false);
  });

  it("accepts a value that serializes at exactly 16KB", () => {
    // "x".repeat(n) serializes to n + 2 bytes (surrounding quotes).
    const atLimit = "x".repeat(16 * 1024 - 2);
    expect(validatePrefValue(atLimit).ok).toBe(true);
  });
});

// ─── Handlers (in-process, mock req/res, real in-memory DB) ────────────────

beforeEach(async () => {
  await initDb({ SHIPPABLE_DB_PATH: ":memory:" });
});

afterEach(() => {
  resetForTests();
});

describe("GET /api/progress", () => {
  it("returns 400 identity required when no identity is attached", async () => {
    const req = mockReq({ url: "/api/progress?changesetId=cs-1" });
    const res = mockRes();
    await handleProgressGet(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toEqual({ error: "identity required" });
  });

  it("returns 400 when changesetId is missing", async () => {
    const req = mockReq({ url: "/api/progress" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressGet(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toMatchObject({ error: expect.stringMatching(/changesetId/) });
  });

  it("returns an empty snapshot for a changeset with no progress", async () => {
    const req = mockReq({ url: "/api/progress?changesetId=cs-1" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressGet(req, res, null);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody).toEqual({ readLines: [], fileSignOffs: [], reviewedTokens: [], quizResponses: [] });
  });

  it("returns stored progress for the caller's identity", async () => {
    setFileSignOff("u1", "cs-1", "a.ts", true);
    const req = mockReq({ url: "/api/progress?changesetId=cs-1" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressGet(req, res, null);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody).toEqual({
      readLines: [],
      fileSignOffs: ["a.ts"],
      reviewedTokens: [],
      quizResponses: [],
    });
  });

  it("scopes progress to the caller's identity — another user's data is invisible", async () => {
    setFileSignOff("other-user", "cs-1", "a.ts", true);
    const req = mockReq({ url: "/api/progress?changesetId=cs-1" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressGet(req, res, null);
    expect(res.jsonBody).toEqual({ readLines: [], fileSignOffs: [], reviewedTokens: [], quizResponses: [] });
  });
});

describe("POST /api/progress/read-lines", () => {
  it("returns 400 identity required when no identity is attached", async () => {
    const req = mockReq({ body: JSON.stringify({ changesetId: "cs-1", files: [] }) });
    const res = mockRes();
    await handleProgressReadLines(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toEqual({ error: "identity required" });
  });

  it("returns 400 on invalid JSON", async () => {
    const req = mockReq({ body: "not json" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressReadLines(req, res, null);
    expect(res.statusCode).toBe(400);
  });

  it("returns 400 when changesetId is missing", async () => {
    const req = mockReq({ body: JSON.stringify({ files: [] }) });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressReadLines(req, res, null);
    expect(res.statusCode).toBe(400);
  });

  it("returns 400 when a file entry has invalid ranges", async () => {
    const req = mockReq({
      body: JSON.stringify({
        changesetId: "cs-1",
        files: [{ path: "a.ts", newRanges: [[5, 1]], oldRanges: [] }],
      }),
    });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressReadLines(req, res, null);
    expect(res.statusCode).toBe(400);
  });

  it("stores ranges verbatim, retrievable via GET /api/progress", async () => {
    const req = mockReq({
      body: JSON.stringify({
        changesetId: "cs-1",
        files: [{ path: "a.ts", newRanges: [[0, 5]], oldRanges: [[1, 2]] }],
      }),
    });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressReadLines(req, res, null);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody).toEqual({ ok: true });

    expect(getProgress("u1", "cs-1").readLines).toEqual([
      { path: "a.ts", newRanges: [[0, 5]], oldRanges: [[1, 2]] },
    ]);
  });

  it("deletes a file's row when both ranges are empty", async () => {
    const seed = mockReq({
      body: JSON.stringify({
        changesetId: "cs-1",
        files: [{ path: "a.ts", newRanges: [[0, 5]], oldRanges: [] }],
      }),
    });
    identifyAs(seed, "u1");
    await handleProgressReadLines(seed, mockRes(), null);

    const clear = mockReq({
      body: JSON.stringify({
        changesetId: "cs-1",
        files: [{ path: "a.ts", newRanges: [], oldRanges: [] }],
      }),
    });
    identifyAs(clear, "u1");
    await handleProgressReadLines(clear, mockRes(), null);

    expect(getProgress("u1", "cs-1").readLines).toEqual([]);
  });

  it("leaves unlisted paths untouched", async () => {
    const seed = mockReq({
      body: JSON.stringify({
        changesetId: "cs-1",
        files: [
          { path: "a.ts", newRanges: [[0, 5]], oldRanges: [] },
          { path: "b.ts", newRanges: [[0, 5]], oldRanges: [] },
        ],
      }),
    });
    identifyAs(seed, "u1");
    await handleProgressReadLines(seed, mockRes(), null);

    const updateOne = mockReq({
      body: JSON.stringify({
        changesetId: "cs-1",
        files: [{ path: "a.ts", newRanges: [[0, 9]], oldRanges: [] }],
      }),
    });
    identifyAs(updateOne, "u1");
    await handleProgressReadLines(updateOne, mockRes(), null);

    const paths = getProgress("u1", "cs-1").readLines.map((f) => f.path).sort();
    expect(paths).toEqual(["a.ts", "b.ts"]);
  });
});

describe("POST /api/progress/file-sign-off", () => {
  it("returns 400 identity required when no identity is attached", async () => {
    const req = mockReq({
      body: JSON.stringify({ changesetId: "cs-1", path: "a.ts", signedOff: true }),
    });
    const res = mockRes();
    await handleProgressFileSignOff(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toEqual({ error: "identity required" });
  });

  it("returns 400 when signedOff is not a boolean", async () => {
    const req = mockReq({
      body: JSON.stringify({ changesetId: "cs-1", path: "a.ts", signedOff: "yes" }),
    });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressFileSignOff(req, res, null);
    expect(res.statusCode).toBe(400);
  });

  it("signs off a file and unsigns it, idempotently", async () => {
    const on = mockReq({
      body: JSON.stringify({ changesetId: "cs-1", path: "a.ts", signedOff: true }),
    });
    identifyAs(on, "u1");
    const onRes = mockRes();
    await handleProgressFileSignOff(on, onRes, null);
    expect(onRes.statusCode).toBe(200);
    expect(getProgress("u1", "cs-1").fileSignOffs).toEqual(["a.ts"]);

    const off = mockReq({
      body: JSON.stringify({ changesetId: "cs-1", path: "a.ts", signedOff: false }),
    });
    identifyAs(off, "u1");
    const offRes = mockRes();
    await handleProgressFileSignOff(off, offRes, null);
    expect(offRes.statusCode).toBe(200);
    expect(getProgress("u1", "cs-1").fileSignOffs).toEqual([]);
  });
});

describe("POST /api/progress/changeset-sign-off", () => {
  it("returns 400 identity required when no identity is attached", async () => {
    const req = mockReq({
      body: JSON.stringify({ changesetId: "cs-1", reviewToken: "tok-1", signedOff: true }),
    });
    const res = mockRes();
    await handleProgressChangesetSignOff(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toEqual({ error: "identity required" });
  });

  it("returns 400 when reviewToken is missing", async () => {
    const req = mockReq({
      body: JSON.stringify({ changesetId: "cs-1", signedOff: true }),
    });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressChangesetSignOff(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toMatchObject({ error: expect.stringMatching(/reviewToken/) });
  });

  it("signs off a changeset under a token, retrievable via GET /api/progress", async () => {
    const req = mockReq({
      body: JSON.stringify({ changesetId: "cs-1", reviewToken: "tok-1", signedOff: true }),
    });
    identifyAs(req, "u1");
    const res = mockRes();
    await handleProgressChangesetSignOff(req, res, null);
    expect(res.statusCode).toBe(200);
    expect(getProgress("u1", "cs-1").reviewedTokens).toEqual(["tok-1"]);
  });
});

describe("GET /api/prefs", () => {
  it("returns 400 identity required when no identity is attached", async () => {
    const req = mockReq({ url: "/api/prefs" });
    const res = mockRes();
    await handlePrefsGet(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toEqual({ error: "identity required" });
  });

  it("returns an empty prefs object for a user with no prefs", async () => {
    const req = mockReq({ url: "/api/prefs" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsGet(req, res, null);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody).toEqual({ prefs: {} });
  });

  it("parses value_json for each stored pref", async () => {
    setPref("u1", "theme", '"dark"');
    setPref("u1", "density", '{"level":2}');
    const req = mockReq({ url: "/api/prefs" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsGet(req, res, null);
    expect(res.jsonBody).toEqual({ prefs: { theme: "dark", density: { level: 2 } } });
  });

  it("skips a row whose value_json fails to parse", async () => {
    setPref("u1", "theme", '"dark"');
    setPref("u1", "corrupt", "{not json");
    const req = mockReq({ url: "/api/prefs" });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsGet(req, res, null);
    expect(res.jsonBody).toEqual({ prefs: { theme: "dark" } });
  });
});

describe("POST /api/prefs", () => {
  it("returns 400 identity required when no identity is attached", async () => {
    const req = mockReq({ body: JSON.stringify({ key: "theme", value: "dark" }) });
    const res = mockRes();
    await handlePrefsSet(req, res, null);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toEqual({ error: "identity required" });
  });

  it("returns 400 when key is missing", async () => {
    const req = mockReq({ body: JSON.stringify({ value: "dark" }) });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsSet(req, res, null);
    expect(res.statusCode).toBe(400);
  });

  it("returns 400 when value is omitted entirely", async () => {
    const req = mockReq({ body: JSON.stringify({ key: "theme" }) });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsSet(req, res, null);
    expect(res.statusCode).toBe(400);
  });

  it("sets a pref value, retrievable via GET /api/prefs", async () => {
    const req = mockReq({ body: JSON.stringify({ key: "theme", value: "dark" }) });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsSet(req, res, null);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody).toEqual({ ok: true });
    expect(getPrefs("u1")).toEqual({ theme: '"dark"' });
  });

  it("deletes the pref when value is null", async () => {
    setPref("u1", "theme", '"dark"');
    const req = mockReq({ body: JSON.stringify({ key: "theme", value: null }) });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsSet(req, res, null);
    expect(res.statusCode).toBe(200);
    expect(getPrefs("u1")).toEqual({});
  });

  it("returns 400 when the serialized value exceeds 16KB", async () => {
    const req = mockReq({
      body: JSON.stringify({ key: "theme", value: "x".repeat(20_000) }),
    });
    identifyAs(req, "u1");
    const res = mockRes();
    await handlePrefsSet(req, res, null);
    expect(res.statusCode).toBe(400);
  });
});

describe("handleProgressQuizResponse", () => {
  function quizPlan(changesetId = "wt-abc"): string {
    return insertPlan({
      changesetId,
      source: "ai",
      headline: "h",
      structure: { files: [], symbols: [] },
      claims: [],
      entryPoints: [],
      questions: [{ id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "?", expectedAnswer: "!" }],
    });
  }

  async function post(body: unknown, userId: string | null = "u-romina") {
    const req = mockReq({ method: "POST", url: "/api/progress/quiz-response", body: JSON.stringify(body) });
    if (userId) identifyAs(req, userId);
    const res = mockRes();
    await handleProgressQuizResponse(req, res, null);
    return res;
  }

  it("requires identity — no anonymous quiz answers (400, like every progress write)", async () => {
    const res = await post({ changesetId: "wt-abc", planId: "p-1", questionId: "q-cs", answer: "x" }, null);
    expect(res.statusCode).toBe(400);
  });

  it("stores an answer and reads it back in the progress snapshot", async () => {
    const planId = quizPlan();
    const res = await post({ changesetId: "wt-abc", planId, questionId: "q-cs", answer: "moves presence" });
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody).toEqual({ ok: true });
    const snap = getProgress("u-romina", "wt-abc");
    expect(snap.quizResponses).toHaveLength(1);
    expect(snap.quizResponses[0]).toMatchObject({ planId, questionId: "q-cs", answer: "moves presence", selfEval: null });
    expect(typeof snap.quizResponses[0].submittedAt).toBe("string");
  });

  it("a self-eval alone updates the existing row", async () => {
    const planId = quizPlan();
    await post({ changesetId: "wt-abc", planId, questionId: "q-cs", answer: "moves presence" });
    const res = await post({ changesetId: "wt-abc", planId, questionId: "q-cs", selfEval: "expected_wrong" });
    expect(res.statusCode).toBe(200);
    expect(getProgress("u-romina", "wt-abc").quizResponses[0].selfEval).toBe("expected_wrong");
  });

  it("404s a self-eval with no answer to evaluate", async () => {
    const planId = quizPlan();
    const res = await post({ changesetId: "wt-abc", planId, questionId: "q-cs", selfEval: "missed" });
    expect(res.statusCode).toBe(404);
  });

  it("404s a plan that is not a plan of that changeset", async () => {
    const planId = quizPlan("wt-other");
    const res = await post({ changesetId: "wt-abc", planId, questionId: "q-cs", answer: "x" });
    expect(res.statusCode).toBe(404);
  });

  it("400s a body with neither answer nor selfEval, or an unknown selfEval", async () => {
    const planId = quizPlan();
    expect((await post({ changesetId: "wt-abc", planId, questionId: "q-cs" })).statusCode).toBe(400);
    expect((await post({ changesetId: "wt-abc", planId, questionId: "q-cs", selfEval: "meh" })).statusCode).toBe(400);
    expect((await post({ changesetId: "wt-abc", planId, questionId: "q-cs", answer: "" })).statusCode).toBe(400);
    expect((await post({ changesetId: "wt-abc", questionId: "q-cs", answer: "x" })).statusCode).toBe(400);
  });
});
