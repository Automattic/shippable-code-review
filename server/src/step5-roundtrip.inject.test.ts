import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetForTests } from "./db/index.ts";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";

// The real web client against the real server handlers, socket-free: the
// client↔server seam the in-app pass exercises, minus the pixels. global
// fetch is bridged into the inject harness, so upsertInteraction's *derived*
// wire fields (threadKey/target/parentId) hit the production validation and
// storage, and fetchInteractions re-derives the domain shape from what was
// actually stored.

import {
  fetchInteractions,
  upsertInteraction,
} from "../../web/src/interactionClient.ts";
import { anchorFromInteraction } from "../../web/src/interactionAnchor.ts";
import { threadKindFromKey } from "../../web/src/interactionKind.ts";
import {
  lineNoteReplyKey,
  userCommentKey,
  type ChangeSet,
  type Interaction,
} from "../../web/src/types.ts";

const HUNK_ID = "cs-rt/src/a.ts#h1";

function makeChangeset(): ChangeSet {
  return {
    id: "cs-rt",
    title: "t",
    author: "a",
    branch: "head",
    base: "base",
    createdAt: "2026-08-20T00:00:00.000Z",
    description: "",
    files: [
      {
        id: "cs-rt/src/a.ts",
        path: "src/a.ts",
        language: "ts",
        status: "modified",
        hunks: [
          {
            id: HUNK_ID,
            header: "@@ -1,3 +1,3 @@",
            oldStart: 1,
            oldCount: 3,
            newStart: 1,
            newCount: 3,
            lines: [
              { kind: "context", text: "a", oldNo: 1, newNo: 1 },
              { kind: "add", text: "b", newNo: 2 },
              { kind: "context", text: "c", oldNo: 2, newNo: 3 },
            ],
          },
        ],
      },
    ],
  };
}

let app: InjectedApp;

beforeEach(async () => {
  app = await startInjectedApp();
  // The web client fetches relative /api/* paths (non-Tauri branch of
  // apiUrl); route them straight into the injected app.
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const r = await app.inject({
      method: init?.method ?? "GET",
      url: String(url),
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(
          ([k, v]) => [k.toLowerCase(), v],
        ),
      ),
      body: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined,
    });
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
    } as Response;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  app.close();
  resetForTests();
});

describe("client ↔ server round-trip after the cutover", () => {
  it("a comment and its reply survive the wire and come back positioned", async () => {
    const cs = makeChangeset();
    const key = userCommentKey(HUNK_ID, 1, "c1");
    const base: Interaction = {
      id: "r-head-1",
      intent: "comment",
      author: "you",
      authorRole: "human",
      body: "why this?",
      createdAt: "2026-08-20T01:00:00.000Z",
    };
    const head: Interaction = {
      ...base,
      anchor: anchorFromInteraction(base, key, cs),
      kind: threadKindFromKey(key),
    };
    await upsertInteraction(head, key, cs);

    const reply: Interaction = {
      id: "r-reply-1",
      intent: "respond",
      author: "you",
      authorRole: "human",
      body: "because",
      createdAt: "2026-08-20T02:00:00.000Z",
      anchor: { type: "interaction", interactionId: head.id },
      kind: threadKindFromKey(key),
    };
    await upsertInteraction(reply, key, cs);

    const { interactions, unanchored } = await fetchInteractions(cs);
    expect(unanchored.size).toBe(0);
    expect(interactions).toHaveLength(2);
    const [gotHead, gotReply] = interactions;
    expect(gotHead.threadKey).toBe(key);
    expect(gotReply.threadKey).toBe(key);
    expect(gotHead.interaction.anchor).toMatchObject({
      type: "block",
      file: "src/a.ts",
      lo: 2,
      hi: 2,
    });
    expect(gotHead.interaction.kind).toBe("comment");
    expect(gotReply.interaction.anchor).toEqual({
      type: "interaction",
      interactionId: head.id,
    });
  });

  it("the wire fields the caller no longer supplies are derived and stored", async () => {
    const cs = makeChangeset();
    const key = userCommentKey(HUNK_ID, 1, "c1");
    const base: Interaction = {
      id: "r-head-2",
      intent: "comment",
      author: "you",
      authorRole: "human",
      body: "head",
      createdAt: "2026-08-20T01:00:00.000Z",
    };
    const head: Interaction = {
      ...base,
      anchor: anchorFromInteraction(base, key, cs),
      kind: threadKindFromKey(key),
    };
    await upsertInteraction(head, key, cs);
    await upsertInteraction(
      {
        id: "r-reply-2",
        intent: "respond",
        author: "you",
        authorRole: "human",
        body: "re",
        createdAt: "2026-08-20T02:00:00.000Z",
        anchor: { type: "interaction", interactionId: head.id },
        kind: threadKindFromKey(key),
      },
      key,
      cs,
    );

    const raw = await app.inject({
      method: "GET",
      url: `/api/interactions?changesetId=${encodeURIComponent(cs.id)}`,
    });
    const rows = raw.body.interactions as Array<Record<string, unknown>>;
    const storedHead = rows.find((r) => r.id === "r-head-2")!;
    const storedReply = rows.find((r) => r.id === "r-reply-2")!;
    expect(storedHead.target).toBe("line");
    expect(storedHead.threadKey).toBe(key);
    expect(storedReply.target).toBe("reply");
    expect((storedReply.payload as Record<string, unknown>).parentId).toBe(
      head.id,
    );
  });

  it("the acknowledge toggle's bodyless accept/respond pair round-trips", async () => {
    const cs = makeChangeset();
    const key = lineNoteReplyKey(HUNK_ID, 1);
    for (const [i, intent] of (["accept", "respond"] as const).entries()) {
      const base: Interaction = {
        id: `ack-${i}`,
        intent,
        author: "you",
        authorRole: "human",
        body: "",
        createdAt: `2026-08-20T0${i + 1}:00:00.000Z`,
      };
      await upsertInteraction(
        {
          ...base,
          anchor: anchorFromInteraction(base, key, cs),
          kind: threadKindFromKey(key),
        },
        key,
        cs,
      );
    }
    const { interactions } = await fetchInteractions(cs);
    expect(interactions.map((p) => p.interaction.intent)).toEqual([
      "accept",
      "respond",
    ]);
    expect(interactions.every((p) => p.threadKey === key)).toBe(true);
  });
});
