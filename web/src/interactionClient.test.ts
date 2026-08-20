// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  backfillAnchors,
  fetchInteractions,
  upsertInteraction,
  deleteInteraction,
  enqueueInteraction,
  unenqueueInteraction,
} from "./interactionClient";
import { ApiError } from "./apiClient";
import type { ChangeSet, Interaction } from "./types";

vi.mock("./apiUrl", () => ({
  apiUrl: (path: string) => Promise.resolve(path),
}));

function makeFetch(ok: boolean, status: number, body: unknown) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    json: () => Promise.resolve(body),
  });
}

// ─── fetchInteractions ────────────────────────────────────────────────────────

describe("fetchInteractions", () => {
  it("sends GET to /api/interactions?changesetId=<id>", async () => {
    const stub = makeFetch(true, 200, { interactions: [] });
    vi.stubGlobal("fetch", stub);

    await fetchInteractions(changeset());

    expect(stub).toHaveBeenCalledOnce();
    const [url] = stub.mock.calls[0] as [string];
    expect(url).toBe("/api/interactions?changesetId=cs-1");
  });

  it("returns an empty array when server returns no interactions", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [] }));
    const { interactions: result } = await fetchInteractions(changeset());
    expect(result).toEqual([]);
  });

  it("returns the thread key beside the interaction, not on it", async () => {
    const serverRow = {
      id: "ix-0",
      threadKey: "user:cs-1/foo.ts#h1:1:c1",
      target: "line",
      intent: "comment",
      author: "alice",
      authorRole: "human",
      body: "b",
      createdAt: "2026-01-01T00:00:00.000Z",
      changesetId: "cs-1",
      worktreePath: null,
      agentQueueStatus: null,
      payload: {},
    };
    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [serverRow] }));
    const { interactions: [pair] } = await fetchInteractions(changeset());
    expect(pair.threadKey).toBe("user:cs-1/foo.ts#h1:1:c1");
    expect(pair.interaction).not.toHaveProperty("threadKey");
    expect(pair.interaction).not.toHaveProperty("target");
  });

  it("flattens payload fields onto the Interaction and drops storage-only columns", async () => {
    const serverRow = {
      id: "ix-1",
      threadKey: "note:abc",
      target: "line",
      intent: "comment",
      author: "alice",
      authorRole: "human",
      body: "looks good",
      createdAt: "2026-01-01T00:00:00.000Z",
      changesetId: "cs-1",       // storage-only — must be dropped
      worktreePath: "/tmp/wt",   // storage-only — must be dropped
      agentQueueStatus: "pending", // preserved — the pip reads it
      payload: {
        anchorPath: "src/foo.ts",
        anchorHash: "abc123",
        anchorLineNo: 42,
        external: { source: "pr", htmlUrl: "https://github.com/o/r/pull/1#discussion_r1" },
      },
    };

    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [serverRow] }));
    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    // Hot fields pass through.
    expect(ix.id).toBe("ix-1");
    expect(ix.intent).toBe("comment");
    expect(ix.author).toBe("alice");
    expect(ix.authorRole).toBe("human");
    expect(ix.body).toBe("looks good");
    expect(ix.createdAt).toBe("2026-01-01T00:00:00.000Z");

    // Payload fields flattened to top level.
    expect(ix.anchorPath).toBe("src/foo.ts");
    expect(ix.anchorHash).toBe("abc123");
    expect(ix.anchorLineNo).toBe(42);
    expect(ix.external).toEqual({ source: "pr", htmlUrl: "https://github.com/o/r/pull/1#discussion_r1" });

    // agentQueueStatus is preserved — the pip needs it.
    expect(ix.agentQueueStatus).toBe("pending");

    // The other storage-only columns are absent.
    expect(ix).not.toHaveProperty("changesetId");
    expect(ix).not.toHaveProperty("worktreePath");
    expect(ix).not.toHaveProperty("payload");
  });

  it("carries the stored anchor back onto the Interaction", async () => {
    const anchor = {
      type: "block",
      file: "src/foo.ts",
      lo: 11,
      hi: 14,
      origin: { type: "committed", sha: "abc1230000000000" },
    };
    const serverRow = {
      id: "ix-a",
      threadKey: "user:h1:3:c1",
      target: "line",
      intent: "comment",
      author: "alice",
      authorRole: "human",
      body: "looks good",
      createdAt: "2026-01-01T00:00:00.000Z",
      changesetId: "cs-1",
      worktreePath: null,
      agentQueueStatus: null,
      payload: {},
      anchor,
    };

    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [serverRow] }));
    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.anchor).toEqual(anchor);
  });

  it("leaves anchor null for a row stored before the cutover", async () => {
    const serverRow = {
      id: "ix-b",
      threadKey: "user:h1:3:c1",
      target: "line",
      intent: "comment",
      author: "alice",
      authorRole: "human",
      body: "looks good",
      createdAt: "2026-01-01T00:00:00.000Z",
      changesetId: "cs-1",
      worktreePath: null,
      agentQueueStatus: null,
      payload: {},
      anchor: null,
    };

    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [serverRow] }));
    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.anchor).toBeNull();
  });

  it("handles an empty payload (no optional fields)", async () => {
    const serverRow = {
      id: "ix-2",
      threadKey: "note:xyz",
      target: "line",
      intent: "comment",
      author: "bob",
      authorRole: "human",
      body: "nit",
      createdAt: "2026-01-02T00:00:00.000Z",
      changesetId: "cs-1",
      worktreePath: null,
      agentQueueStatus: null,
      payload: {},
    };

    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [serverRow] }));
    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.id).toBe("ix-2");
    expect(ix.anchorPath).toBeUndefined();
    expect(ix.external).toBeUndefined();
  });

  it("coerces null threadKey to empty string", async () => {
    const serverRow = {
      id: "ix-3",
      threadKey: null,
      target: "line",
      intent: "comment",
      author: "carol",
      authorRole: "human",
      body: "test",
      createdAt: "2026-01-03T00:00:00.000Z",
      changesetId: "cs-1",
      worktreePath: null,
      agentQueueStatus: null,
      payload: {},
    };

    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [serverRow] }));
    const { interactions: [pair] } = await fetchInteractions(changeset());
    expect(pair.threadKey).toBe("");
  });

  it("encodes a PR-style changesetId containing colons in the URL", async () => {
    const stub = makeFetch(true, 200, { interactions: [] });
    vi.stubGlobal("fetch", stub);

    await fetchInteractions({ ...changeset(), id: "pr:github.com:owner:repo:42" });

    const [url] = stub.mock.calls[0] as [string];
    expect(url).toBe(
      "/api/interactions?changesetId=pr%3Agithub.com%3Aowner%3Arepo%3A42",
    );
  });

  it("throws ApiError on non-2xx", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 400, { error: "missing required query param: changesetId" }));
    await expect(fetchInteractions({ ...changeset(), id: "" })).rejects.toBeInstanceOf(ApiError);
  });
});

// Minimal worktree-backed changeset: one file, one hunk, one added line at 11.
function changeset() {
  return {
    id: "cs-1",
    files: [
      {
        id: "cs-1/foo.ts",
        path: "foo.ts",
        hunks: [
          {
            id: "cs-1/foo.ts#h1",
            lines: [
              { kind: "context", text: "ctx", oldNo: 10, newNo: 10 },
              { kind: "add", text: "added", newNo: 11 },
            ],
          },
        ],
      },
    ],
    worktreeSource: {
      worktreePath: "/Users/me/wt",
      commitSha: "abc1230000000000",
      branch: "head",
    },
  } as unknown as ChangeSet;
}

describe("fetchInteractions anchor backfill", () => {
  function row(over: Record<string, unknown> = {}) {
    return {
      id: "ix-1",
      threadKey: "user:cs-1/foo.ts#h1:1:c1",
      target: "line",
      intent: "comment",
      author: "alice",
      authorRole: "human",
      body: "looks good",
      createdAt: "2026-01-01T00:00:00.000Z",
      changesetId: "cs-1",
      worktreePath: null,
      agentQueueStatus: null,
      payload: {},
      anchor: null,
      ...over,
    };
  }

  const DERIVED = {
    type: "block",
    file: "foo.ts",
    lo: 11,
    hi: 11,
    origin: { type: "committed", sha: "abc1230000000000" },
  };

  it("derives an anchor for a row stored before the cutover", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [row()] }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.anchor).toEqual(DERIVED);
  });

  // A stored anchor records where the comment was written. Recomputing it
  // from the thread key against today's diff would silently move it.
  it("keeps a stored anchor rather than recomputing it", async () => {
    const stored = { ...DERIVED, lo: 99, hi: 99 };
    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [row({ anchor: stored })] }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.anchor).toEqual(stored);
  });

  it("leaves the anchor null when the thread key no longer resolves", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [row({ threadKey: "user:cs-1/gone.ts#h9:1:c1" })],
    }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.anchor).toBeNull();
  });

  // A stored reply carries the id of what it answers; anchoring it to the
  // code would duplicate the head's position and let the two drift apart.
  it("derives a reply anchor from the stored parentId, not from the key", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [row({ payload: { parentId: "ix-head" } })],
    }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.anchor).toEqual({ type: "interaction", interactionId: "ix-head" });
  });
});

describe("fetchInteractions backfill set", () => {
  it("reports which rows arrived without a stored anchor", async () => {
    const base = {
      target: "line", intent: "comment", author: "alice", authorRole: "human",
      body: "b", createdAt: "2026-01-01T00:00:00.000Z", changesetId: "cs-1",
      worktreePath: null, agentQueueStatus: null, payload: {},
      threadKey: "user:cs-1/foo.ts#h1:1:c1", kind: "comment",
    };
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [
        { ...base, id: "stored", anchor: { type: "block", file: "foo.ts", lo: 1, hi: 1, origin: { type: "committed", sha: "s" } } },
        { ...base, id: "missing", anchor: null },
      ],
    }));

    const { unanchored } = await fetchInteractions(changeset());

    expect([...unanchored]).toEqual(["missing"]);
  });
});

describe("fetchInteractions kind backfill", () => {
  function row(over: Record<string, unknown> = {}) {
    return {
      id: "ix-1",
      threadKey: "note:cs-1/foo.ts#h1:1",
      target: "line",
      intent: "comment",
      author: "ai",
      authorRole: "ai",
      body: "watch out",
      createdAt: "2026-01-01T00:00:00.000Z",
      changesetId: "cs-1",
      worktreePath: null,
      agentQueueStatus: null,
      payload: {},
      anchor: null,
      kind: null,
      ...over,
    };
  }

  it("derives a kind for a row stored before the cutover", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { interactions: [row()] }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.kind).toBe("annotation");
  });

  it("keeps a stored kind rather than re-deriving it from the key", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [row({ kind: "verdict" })],
    }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.kind).toBe("verdict");
  });

  // The kind is a property of the thread, not of the position — it survives a
  // key that no longer names a hunk in this diff.
  it("derives the kind even when the anchor does not resolve", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [row({ threadKey: "note:cs-1/gone.ts#h9:1" })],
    }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.anchor).toBeNull();
    expect(ix.kind).toBe("annotation");
  });

  it("leaves the kind null for a key shape that carries none", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [row({ threadKey: "agent-detached:a-1" })],
    }));

    const { interactions: [{ interaction: ix }] } = await fetchInteractions(changeset());

    expect(ix.kind).toBeNull();
  });

  // A row written between the anchor commit and the kind commit has one and
  // not the other. It still needs a backfill pass, so the anchor alone can't
  // decide who is in the set.
  it("reports a row that has an anchor but no kind as needing backfill", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [row({
        id: "half",
        anchor: { type: "block", file: "foo.ts", lo: 11, hi: 11, origin: { type: "committed", sha: "s" } },
        kind: null,
      })],
    }));

    const { unanchored } = await fetchInteractions(changeset());

    expect([...unanchored]).toEqual(["half"]);
  });

  it("leaves a row that has both out of the backfill set", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, {
      interactions: [row({
        anchor: { type: "block", file: "foo.ts", lo: 11, hi: 11, origin: { type: "committed", sha: "s" } },
        kind: "annotation",
      })],
    }));

    const { unanchored } = await fetchInteractions(changeset());

    expect([...unanchored]).toEqual([]);
  });
});

describe("backfillAnchors", () => {
  const DERIVED = {
    type: "block" as const,
    file: "foo.ts",
    lo: 11,
    hi: 11,
    origin: { type: "committed" as const, sha: "abc1230000000000" },
  };

  function fetched(over: Partial<Interaction> = {}) {
    return {
      threadKey: "user:cs-1/foo.ts#h1:1:c1",
      interaction: {
        id: "ix-1",
        intent: "comment",
        author: "alice",
        authorRole: "human",
        body: "looks good",
        createdAt: "2026-01-01T00:00:00.000Z",
        ...over,
      } as Interaction,
    };
  }

  it("persists a derived anchor for a row that had none stored", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await backfillAnchors([fetched({ anchor: DERIVED })], changeset(), new Set(["ix-1"]));

    expect(stub).toHaveBeenCalledOnce();
    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    const sent = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sent.id).toBe("ix-1");
    expect(sent.threadKey).toBe("user:cs-1/foo.ts#h1:1:c1");
    expect(sent.anchor).toEqual(DERIVED);
  });

  it("writes nothing for rows that already had a stored anchor", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await backfillAnchors([fetched({ anchor: DERIVED })], changeset(), new Set());

    expect(stub).not.toHaveBeenCalled();
  });

  it("writes nothing for a row whose key still does not resolve", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await backfillAnchors([fetched({ anchor: null })], changeset(), new Set(["ix-1"]));

    expect(stub).not.toHaveBeenCalled();
  });

  // A row owned by another identity 409s on rewrite. That is the server
  // refusing correctly, not a failure worth surfacing or retrying.
  it("resolves despite a 409 on a row owned by another identity", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 409, { error: "author mismatch" }));

    await expect(
      backfillAnchors([fetched({ anchor: DERIVED })], changeset(), new Set(["ix-1"])),
    ).resolves.toBeUndefined();
  });
});

// ─── upsertInteraction ────────────────────────────────────────────────────────

describe("upsertInteraction", () => {
  it("sends POST to /api/interactions with flat body including changesetId", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    const ix = {
      id: "ix-1",
      intent: "comment" as const,
      author: "alice",
      authorRole: "human" as const,
      body: "looks good",
      createdAt: "2026-01-01T00:00:00.000Z",
      anchorPath: "src/foo.ts",
    };

    await upsertInteraction(ix, "note:abc", changeset());

    expect(stub).toHaveBeenCalledOnce();
    const [url, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/interactions");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sent.id).toBe("ix-1");
    expect(sent.changesetId).toBe("cs-1");
    expect(sent.anchorPath).toBe("src/foo.ts");
  });

  it("includes worktreePath in the body when the changeset is worktree-backed", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    const ix = {
      id: "ix-1",
      intent: "comment" as const,
      author: "alice",
      authorRole: "human" as const,
      body: "looks good",
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    await upsertInteraction(ix, "note:abc", changeset(), "/Users/me/wt");

    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    const sent = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sent.worktreePath).toBe("/Users/me/wt");
  });

  it("omits worktreePath for a non-worktree changeset", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    const ix = {
      id: "ix-1",
      intent: "comment" as const,
      author: "alice",
      authorRole: "human" as const,
      body: "looks good",
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    await upsertInteraction(ix, "note:abc", changeset());

    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    const sent = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sent).not.toHaveProperty("worktreePath");
  });

  it("resolves to void on success", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { ok: true }));
    const ix = {
      id: "ix-1",
      intent: "comment" as const,
      author: "alice",
      authorRole: "human" as const,
      body: "test",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await expect(upsertInteraction(ix, "note:abc", changeset())).resolves.toBeUndefined();
  });

  it("throws ApiError on non-2xx", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 400, { error: "invalid target" }));
    const ix = {
      id: "ix-1",
      intent: "comment" as const,
      author: "alice",
      authorRole: "human" as const,
      body: "test",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await expect(upsertInteraction(ix, "note:abc", changeset())).rejects.toBeInstanceOf(ApiError);
  });
});

// ─── deleteInteraction ────────────────────────────────────────────────────────

describe("deleteInteraction", () => {
  it("sends DELETE to /api/interactions?id=<id>", async () => {
    const stub = makeFetch(true, 200, { deleted: true });
    vi.stubGlobal("fetch", stub);

    await deleteInteraction("ix-1");

    expect(stub).toHaveBeenCalledOnce();
    const [url, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/interactions?id=ix-1");
    expect(init.method).toBe("DELETE");
  });

  it("returns true when the server reports deleted: true", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { deleted: true }));
    expect(await deleteInteraction("ix-1")).toBe(true);
  });

  it("returns false when the server reports deleted: false", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { deleted: false }));
    expect(await deleteInteraction("ix-missing")).toBe(false);
  });

  it("encodes a colon-containing id in the URL", async () => {
    const stub = makeFetch(true, 200, { deleted: true });
    vi.stubGlobal("fetch", stub);

    await deleteInteraction("pr:github.com:owner:repo:42");

    const [url] = stub.mock.calls[0] as [string];
    expect(url).toBe("/api/interactions?id=pr%3Agithub.com%3Aowner%3Arepo%3A42");
  });

  it("throws ApiError on non-2xx", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 400, { error: "missing required query param: id" }));
    await expect(deleteInteraction("")).rejects.toBeInstanceOf(ApiError);
  });
});

// ─── enqueueInteraction ───────────────────────────────────────────────────────

describe("enqueueInteraction", () => {
  it("sends POST to /api/interactions/enqueue with { id, worktreePath }", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await enqueueInteraction("ix-1", "/tmp/wt");

    expect(stub).toHaveBeenCalledOnce();
    const [url, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/interactions/enqueue");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sent).toEqual({ id: "ix-1", worktreePath: "/tmp/wt" });
  });

  it("resolves to void on success", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { ok: true }));
    await expect(enqueueInteraction("ix-1", "/tmp/wt")).resolves.toBeUndefined();
  });

  it("throws ApiError with status 404 when id is not found", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 404, { error: "interaction not found" }));
    await expect(enqueueInteraction("missing", "/tmp/wt")).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 404,
    );
  });
});

// ─── unenqueueInteraction ─────────────────────────────────────────────────────

describe("unenqueueInteraction", () => {
  it("sends POST to /api/interactions/unenqueue with { id }", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await unenqueueInteraction("ix-1");

    expect(stub).toHaveBeenCalledOnce();
    const [url, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/interactions/unenqueue");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sent).toEqual({ id: "ix-1" });
  });

  it("resolves to void on success", async () => {
    vi.stubGlobal("fetch", makeFetch(true, 200, { ok: true }));
    await expect(unenqueueInteraction("ix-1")).resolves.toBeUndefined();
  });

  it("throws ApiError with status 404 when no pending row found", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 404, { error: "no pending interaction found for that id" }));
    await expect(unenqueueInteraction("ix-1")).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 404,
    );
  });
});

describe("upsertInteraction wire fields", () => {
  const KEY = "user:cs-1/foo.ts#h1:1:c1";
  const BLOCK = {
    type: "block" as const,
    file: "foo.ts",
    lo: 11,
    hi: 11,
    origin: { type: "committed" as const, sha: "abc1230000000000" },
  };
  const ix = {
    id: "ix-1",
    intent: "comment" as const,
    author: "alice",
    authorRole: "human" as const,
    body: "looks good",
    createdAt: "2026-01-01T00:00:00.000Z",
    anchor: BLOCK,
  };

  async function sentFor(over: Partial<Interaction>, key = KEY) {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);
    await upsertInteraction({ ...ix, ...over }, key, changeset());
    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    return JSON.parse(init.body as string) as Record<string, unknown>;
  }

  it("sends the anchor the interaction carries beside the thread key", async () => {
    const sent = await sentFor({});
    expect(sent.anchor).toEqual(BLOCK);
    expect(sent.threadKey).toBe(KEY);
    expect(sent.changesetId).toBe("cs-1");
  });

  it("sends a null anchor when the interaction carries none", async () => {
    const sent = await sentFor({ anchor: null });
    expect(sent.anchor).toBeNull();
  });

  // The domain type no longer carries target/parentId — the wire derives
  // them: a response or interaction-anchored row is a reply, a multi-line
  // block anchor a block, everything else a line.
  it("derives target line for a single-line block anchor", async () => {
    const sent = await sentFor({});
    expect(sent.target).toBe("line");
    expect(sent).not.toHaveProperty("parentId");
  });

  it("derives target block for a multi-line block anchor", async () => {
    const sent = await sentFor({ anchor: { ...BLOCK, hi: 14 } });
    expect(sent.target).toBe("block");
  });

  it("derives target reply for a response intent", async () => {
    const sent = await sentFor({ intent: "respond" });
    expect(sent.target).toBe("reply");
  });

  it("derives target reply and parentId from an interaction anchor", async () => {
    const sent = await sentFor({
      anchor: { type: "interaction", interactionId: "ix-head" },
    });
    expect(sent.target).toBe("reply");
    expect(sent.parentId).toBe("ix-head");
  });
});

describe("upsertInteraction kind dual-write", () => {
  const ix = {
    id: "ix-1",
    intent: "comment" as const,
    author: "alice",
    authorRole: "human" as const,
    body: "looks good",
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  async function sentFor(over: Partial<Interaction>, key = "user:cs-1/foo.ts#h1:1:c1") {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);
    await upsertInteraction({ ...ix, ...over }, key, changeset());
    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    return JSON.parse(init.body as string) as Record<string, unknown>;
  }

  it("derives the kind from the thread key prefix", async () => {
    expect((await sentFor({})).kind).toBe("comment");
    expect((await sentFor({}, "note:cs-1/foo.ts#h1:1")).kind).toBe("annotation");
    expect((await sentFor({}, "hunkSummary:cs-1/foo.ts#h1")).kind).toBe("summary");
  });

  // A kind already on the interaction is what the caller meant. Re-deriving it
  // from the key would undo any deliberate change once keys stop carrying one.
  it("prefers a kind already on the interaction over the key prefix", async () => {
    expect((await sentFor({ kind: "summary" })).kind).toBe("summary");
  });

  it("sends a null kind for a key shape that carries none", async () => {
    expect((await sentFor({}, "agent-detached:a-1")).kind).toBeNull();
  });
});
