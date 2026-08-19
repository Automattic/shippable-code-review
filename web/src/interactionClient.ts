// Typed client for /api/interactions. Wraps getJson/postJson/deleteJson from
// apiClient — no fetch plumbing here. ApiError is thrown on non-2xx; callers
// can check err.status === 404 to distinguish "not found" from other failures.

import { getJson, postJson, deleteJson } from "./apiClient";
import { anchorFromInteraction } from "./interactionAnchor";
import { threadKindFromKey } from "./interactionKind";
import type { Anchor } from "./primitives/anchor";
import type { ChangeSet, Interaction, InteractionTarget, ThreadKind } from "./types";
import { isResponseIntent } from "./types";

// Server shape returned by GET /api/interactions. Mirrors StoredInteraction
// from server/src/db/interaction-store.ts — kept local to avoid a shared
// package dep; keep in sync if the server shape changes.
interface StoredInteraction {
  id: string;
  threadKey: string | null;
  target: string;
  intent: string;
  author: string;
  authorRole: string;
  body: string;
  createdAt: string;
  changesetId: string | null;
  worktreePath: string | null;
  agentQueueStatus: "pending" | "delivered" | null;
  payload: Record<string, unknown>;
  anchor: Anchor | null;
  kind: ThreadKind | null;
}

// Map a server row → web Interaction. The server stores optional fields
// (anchorPath, anchorHash, etc.) in a nested `payload` object; flatten them
// back out. `agentQueueStatus` is preserved — the pip reads it. The other
// storage-only columns (changesetId, worktreePath) carry no web meaning.
function storedToInteraction(row: StoredInteraction): Interaction {
  return {
    id: row.id,
    agentQueueStatus: row.agentQueueStatus,
    intent: row.intent as Interaction["intent"],
    author: row.author,
    authorRole: row.authorRole as Interaction["authorRole"],
    body: row.body,
    createdAt: row.createdAt,
    // Spread before `anchor` so a stale payload key could never shadow the
    // column the migrate phase will read.
    //
    // Safe to spread payload directly and cast the whole object: the server's
    // PAYLOAD_FIELDS allowlist (interaction-endpoints.ts) constrains exactly
    // which keys can land in payload, so none of them collide with the hot
    // columns above. Revisit if payload scope expands beyond that allowlist.
    ...row.payload,
    anchor: row.anchor ?? null,
    kind: row.kind ?? null,
  } as Interaction;
}

/** Fetch all interactions for a changeset, oldest-first.
 *
 *  Rows written before the cutover have no stored anchor; one is derived here
 *  so callers see a positioned interaction either way. A *stored* anchor is
 *  never recomputed — it records where the comment was written, and re-deriving
 *  it against today's diff would silently move it. Same for a stored kind.
 *  Deriving is pure; use `backfillAnchors` to make the derived ones durable. */
export async function fetchInteractions(
  changeset: ChangeSet,
): Promise<{
  interactions: Array<{ threadKey: string; interaction: Interaction }>;
  unanchored: Set<string>;
}> {
  const { interactions } = await getJson<{ interactions: StoredInteraction[] }>(
    `/api/interactions?changesetId=${encodeURIComponent(changeset.id)}`,
  );
  // Which rows arrived incomplete is not recoverable once the missing halves
  // are derived, and `backfillAnchors` needs it to avoid rewriting every row
  // on every load. A row can carry one field and not the other — anything
  // written between the two expand commits does — so the anchor alone can't
  // decide membership.
  const unanchored = new Set(
    interactions.filter((row) => !row.anchor || !row.kind).map((row) => row.id),
  );
  return {
    interactions: interactions.map((row) => {
      // null = stored without a thread anchor; "" groups it separately —
      // consumers must not treat "" as "no thread".
      const threadKey = row.threadKey ?? "";
      const ix = storedToInteraction(row);
      // A stored reply carries the id of what it answers — that is its
      // anchor. Heads derive a position from the key.
      const parentId = row.payload.parentId;
      const derived: Anchor | null =
        typeof parentId === "string" && parentId.length > 0
          ? { type: "interaction", interactionId: parentId }
          : anchorFromInteraction(ix, threadKey, changeset);
      return {
        threadKey,
        interaction: {
          ...ix,
          anchor: ix.anchor ?? derived,
          kind: ix.kind ?? threadKindFromKey(threadKey),
        },
      };
    }),
    unanchored,
  };
}

/** Persist anchors derived by `fetchInteractions` for rows that had none.
 *
 *  `unanchored` is the set of ids that came back without a stored anchor —
 *  passed in rather than re-derived so this can't rewrite a row that already
 *  had one. Rows still unresolvable are skipped: the thread key names a hunk
 *  this diff no longer has, and inventing a position is worse than leaving the
 *  row un-anchored for the contract step to report.
 *
 *  Failures are swallowed. A 409 means the row belongs to another identity and
 *  the server is refusing correctly; anything else leaves the row for the next
 *  load to retry. Neither is worth interrupting a review over. */
export async function backfillAnchors(
  interactions: Array<{ threadKey: string; interaction: Interaction }>,
  changeset: ChangeSet,
  unanchored: Set<string>,
): Promise<void> {
  const pending = interactions.filter(
    ({ interaction: ix }) => unanchored.has(ix.id) && (ix.anchor || ix.kind),
  );
  const wtPath = changeset.worktreeSource?.worktreePath;
  await Promise.all(
    pending.map(({ threadKey, interaction }) =>
      upsertInteraction(interaction, threadKey, changeset, wtPath).catch(
        () => undefined,
      ),
    ),
  );
}

/** Persist (insert or update) one interaction. The server collects optional
 *  fields into payload itself, so we send everything flat plus changesetId.
 *  `worktreePath` is passed when the changeset is worktree-backed, so the
 *  comment is stamped to that worktree at creation — not only on enqueue.
 *
 *  `threadKey`, `target`, and `parentId` are storage/wire concerns the domain
 *  type no longer carries: the key is the thread's id in the store, and the
 *  other two are derived here from intent and anchor — a response or an
 *  interaction-anchored row is a reply, a multi-line block anchor a block,
 *  everything else a line. */
export async function upsertInteraction(
  interaction: Interaction,
  threadKey: string,
  changeset: ChangeSet,
  worktreePath?: string,
): Promise<void> {
  const anchor = interaction.anchor ?? null;
  const target: InteractionTarget =
    isResponseIntent(interaction.intent) || anchor?.type === "interaction"
      ? "reply"
      : anchor?.type === "block" && anchor.lo !== anchor.hi
        ? "block"
        : "line";
  const parentId =
    anchor?.type === "interaction" ? anchor.interactionId : undefined;
  // Spread sends transient fields like enqueueError over the wire; the server's
  // PAYLOAD_FIELDS allowlist silently drops anything it doesn't recognise, so
  // this is safe and no explicit omission is needed here.
  await postJson<{ ok: true }>("/api/interactions", {
    ...interaction,
    threadKey,
    target,
    ...(parentId ? { parentId } : {}),
    changesetId: changeset.id,
    anchor,
    // A kind already on the interaction wins: re-deriving from the key would
    // undo a deliberate change once keys stop carrying one.
    kind: interaction.kind ?? threadKindFromKey(threadKey),
    ...(worktreePath ? { worktreePath } : {}),
  });
}

/** Delete one interaction by id. Returns true if a row was removed. */
export async function deleteInteraction(id: string): Promise<boolean> {
  const { deleted } = await deleteJson<{ deleted: boolean }>(
    `/api/interactions?id=${encodeURIComponent(id)}`,
  );
  return deleted;
}

/** Mark an existing interaction as pending for a worktree agent.
 *  Throws ApiError (status 404) if the id is not found. */
export async function enqueueInteraction(
  id: string,
  worktreePath: string,
): Promise<void> {
  await postJson<{ ok: true }>("/api/interactions/enqueue", { id, worktreePath });
}

/** Remove a pending interaction from the worktree queue without deleting it.
 *  Throws ApiError (status 404) if no pending row is found for that id. */
export async function unenqueueInteraction(id: string): Promise<void> {
  await postJson<{ ok: true }>("/api/interactions/unenqueue", { id });
}
