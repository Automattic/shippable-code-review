// Typed client for /api/interactions. Wraps getJson/postJson/deleteJson from
// apiClient — no fetch plumbing here. ApiError is thrown on non-2xx; callers
// can check err.status === 404 to distinguish "not found" from other failures.

import { getJson, postJson, deleteJson } from "./apiClient";
import { anchorFromInteraction } from "./interactionAnchor";
import { threadKindFromKey } from "./interactionKind";
import type { Anchor } from "./primitives/anchor";
import type { ChangeSet, Interaction, ThreadKind } from "./types";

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
    // null = stored without a thread anchor; "" groups it separately —
    // consumers must not treat "" as "no thread". Revisit if thread grouping
    // changes (the next task rewires this).
    threadKey: row.threadKey ?? "",
    target: row.target as Interaction["target"],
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
): Promise<{ interactions: Interaction[]; unanchored: Set<string> }> {
  const { interactions } = await getJson<{ interactions: StoredInteraction[] }>(
    `/api/interactions?changesetId=${encodeURIComponent(changeset.id)}`,
  );
  const rows = interactions.map(storedToInteraction);
  // Which rows arrived incomplete is not recoverable once the missing halves
  // are derived, and `backfillAnchors` needs it to avoid rewriting every row
  // on every load. A row can carry one field and not the other — anything
  // written between the two expand commits does — so the anchor alone can't
  // decide membership.
  const unanchored = new Set(
    rows.filter((ix) => !ix.anchor || !ix.kind).map((ix) => ix.id),
  );
  return {
    interactions: rows.map((ix) => ({
      ...ix,
      anchor: ix.anchor ?? anchorFromInteraction(ix, changeset),
      kind: ix.kind ?? threadKindFromKey(ix.threadKey),
    })),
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
  interactions: Interaction[],
  changeset: ChangeSet,
  unanchored: Set<string>,
): Promise<void> {
  const pending = interactions.filter(
    (ix) => unanchored.has(ix.id) && (ix.anchor || ix.kind),
  );
  const wtPath = changeset.worktreeSource?.worktreePath;
  await Promise.all(
    pending.map((ix) =>
      upsertInteraction(ix, changeset, wtPath).catch(() => undefined),
    ),
  );
}

/** Persist (insert or update) one interaction. The server collects optional
 *  fields into payload itself, so we send everything flat plus changesetId.
 *  `worktreePath` is passed when the changeset is worktree-backed, so the
 *  comment is stamped to that worktree at creation — not only on enqueue.
 *
 *  Takes the whole changeset, not just its id, because the anchor is derived
 *  here: this is the one boundary every persisted interaction crosses, so
 *  deriving at the call sites instead would make it forgettable. Null when the
 *  thread key no longer resolves against the diff — better an un-anchored row
 *  than an invented position. */
export async function upsertInteraction(
  interaction: Interaction,
  changeset: ChangeSet,
  worktreePath?: string,
): Promise<void> {
  // Spread sends transient fields like enqueueError over the wire; the server's
  // PAYLOAD_FIELDS allowlist silently drops anything it doesn't recognise, so
  // this is safe and no explicit omission is needed here.
  await postJson<{ ok: true }>("/api/interactions", {
    ...interaction,
    changesetId: changeset.id,
    anchor: anchorFromInteraction(interaction, changeset),
    // A kind already on the interaction wins: re-deriving from the key would
    // undo a deliberate change once keys stop carrying one.
    kind: interaction.kind ?? threadKindFromKey(interaction.threadKey),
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
