// Handlers for /api/interactions — GET by changeset, POST upsert,
// POST enqueue/unenqueue, DELETE. This is the HTTP edge over interaction-store.ts.
// Validation lives here (trust the boundary); the store is not re-validated.

import type { IncomingMessage, ServerResponse } from "node:http";
import { writeJson, readJson } from "../http.ts";
import {
  isValidInteractionPair,
  isInteractionTarget,
  isInteractionIntent,
  isAuthorRole,
  isAskIntent,
} from "../agent-queue.ts";
import { recordStatOnce } from "../stats/record.ts";
import { getRequestIdentity } from "../identity.ts";
import {
  upsertInteraction,
  existingAuthorId,
  getChangesetIdById,
  getInteractionsByChangeset,
  deleteInteraction,
  enqueueToWorktree,
  unenqueueFromWorktree,
  type StoredInteraction,
} from "./interaction-store.ts";
import {
  deletePendingByInteractionId,
  enqueueInteraction,
} from "./queue-store.ts";
import { emit } from "../sse.ts";

// Known optional payload fields. Unknown keys are dropped — no pass-through of
// arbitrary caller data into storage.
const PAYLOAD_FIELDS = [
  "anchorPath",
  "anchorHash",
  "anchorContext",
  "anchorLineNo",
  "originSha",
  "originType",
  "external",
  "runRecipe",
  // Set on replies to an agent comment — the parent's interaction id, so the
  // agent channel can link a reply back to the comment it answers.
  "parentId",
] as const;

const THREAD_KINDS = ["annotation", "summary", "comment"];

function isThreadKind(v: unknown): v is string {
  return typeof v === "string" && THREAD_KINDS.includes(v);
}

// ─── Handlers ────────────────────────────────────────────────────────────────

/** GET /api/interactions?changesetId=<id> → { interactions: StoredInteraction[] } */
export async function handleInteractionsGet(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const url = new URL(req.url ?? "", "http://localhost");
  const changesetId = url.searchParams.get("changesetId");
  if (!changesetId) {
    writeJson(res, origin, 400, { error: "missing required query param: changesetId" });
    return;
  }
  const interactions = getInteractionsByChangeset(changesetId);
  writeJson(res, origin, 200, { interactions });
}

/** POST /api/interactions — upsert one interaction. Body is the full interaction shape. */
export async function handleInteractionsUpsert(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  if (typeof b.id !== "string" || b.id === "") {
    writeJson(res, origin, 400, { error: "id must be a non-empty string" });
    return;
  }
  if (typeof b.changesetId !== "string" || b.changesetId === "") {
    writeJson(res, origin, 400, { error: "changesetId must be a non-empty string" });
    return;
  }
  if (!isInteractionTarget(b.target)) {
    writeJson(res, origin, 400, { error: "invalid target" });
    return;
  }
  if (!isInteractionIntent(b.intent)) {
    writeJson(res, origin, 400, { error: "invalid intent" });
    return;
  }
  if (!isValidInteractionPair(b.target, b.intent)) {
    writeJson(res, origin, 400, {
      error: "invalid (target, intent) pair: response intents only attach to reply targets",
    });
    return;
  }
  if (!isAuthorRole(b.authorRole)) {
    writeJson(res, origin, 400, { error: "invalid authorRole" });
    return;
  }
  if (typeof b.author !== "string" || b.author === "") {
    writeJson(res, origin, 400, { error: "author must be a non-empty string" });
    return;
  }
  // The reviewer's acknowledge toggle writes accept/respond rows with no
  // authored text — allow empty body for those intents.
  const bodyless = b.intent === "accept" || b.intent === "respond";
  if (typeof b.body !== "string" || (b.body === "" && !bodyless)) {
    writeJson(res, origin, 400, { error: "body must be a non-empty string" });
    return;
  }

  // Author integrity (docs/plans/v1-incremental-migration.md): once a row is
  // owned, only that identity may rewrite it — a headerless request counts as
  // a different identity. No await between this check and the upsert, so the
  // pair can't interleave with another request in this single-process server.
  const owner = existingAuthorId(b.id);
  const callerId = getRequestIdentity(req)?.userId ?? null;
  if (owner != null && owner !== callerId) {
    writeJson(res, origin, 409, {
      error: "author mismatch: interaction belongs to another identity",
    });
    return;
  }

  // Collect known optional payload fields; ignore the rest.
  const payload: Record<string, unknown> = {};
  for (const key of PAYLOAD_FIELDS) {
    if (b[key] !== undefined) payload[key] = b[key];
  }

  const ix: StoredInteraction = {
    id: b.id,
    changesetId: b.changesetId,
    target: b.target,
    intent: b.intent,
    author: b.author,
    authorRole: b.authorRole,
    body: b.body,
    threadKey: typeof b.threadKey === "string" ? b.threadKey : null,
    createdAt:
      typeof b.createdAt === "string"
        ? b.createdAt
        : new Date().toISOString(),
    // A comment authored in a worktree session belongs to that worktree from
    // birth — the client sends `worktreePath` so it's stamped at creation,
    // not only on enqueue. The UPSERT's ON CONFLICT clause leaves the column
    // untouched, so this never resets an already-enqueued row.
    worktreePath:
      typeof b.worktreePath === "string" && b.worktreePath.length > 0
        ? b.worktreePath
        : null,
    agentQueueStatus: null,
    // Stamped from the request's resolved identity (see identity.ts), not
    // from the request body — a caller can't spoof authorship by sending an
    // authorId field. Null when the request carried no identity headers.
    authorId: getRequestIdentity(req)?.userId ?? null,
    payload,
    // Derived client-side, where the diff is, and stored opaque. A hot column
    // rather than a payload field because the migrate phase queries it. Shape
    // is checked only far enough to keep non-objects out of the column;
    // validating the full Anchor union here would duplicate the client's types
    // for no gain while threadKey is still what readers use.
    anchor:
      typeof b.anchor === "object" && b.anchor !== null && !Array.isArray(b.anchor)
        ? b.anchor
        : null,
    // Closed vocabulary, unlike the anchor above — checking it here means no
    // reader downstream has to handle a kind that isn't one of the four.
    kind: isThreadKind(b.kind) ? b.kind : null,
  };

  upsertInteraction(ix);
  emit(b.changesetId, "interaction.upsert", ix);
  // Dedup on the interaction id so an upsert counts a distinct comment once,
  // not on every re-save or edit.
  if (isAskIntent(b.intent) && b.authorRole === "human") {
    recordStatOnce("comment-posted-user", ix.id);
  }
  writeJson(res, origin, 200, { ok: true });
}

/** POST /api/interactions/enqueue — body: { id, worktreePath } */
export async function handleInteractionsEnqueue(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  if (typeof b.id !== "string" || b.id === "") {
    writeJson(res, origin, 400, { error: "id must be a non-empty string" });
    return;
  }
  if (typeof b.worktreePath !== "string" || b.worktreePath === "") {
    writeJson(res, origin, 400, { error: "worktreePath must be a non-empty string" });
    return;
  }

  const found = enqueueToWorktree(b.id, b.worktreePath);
  if (!found) {
    writeJson(res, origin, 404, { error: "interaction not found" });
    return;
  }
  // Delivery rides the durable queue (step 6): the worktree stamp above
  // anchors agent-side reads; this row is what a wait-for-work claim drains.
  enqueueInteraction({
    interactionId: b.id,
    channelPath: b.worktreePath,
    changesetId: getChangesetIdById(b.id) ?? null,
    requestedBy: getRequestIdentity(req)?.userId ?? null,
  });
  writeJson(res, origin, 200, { ok: true });
}

/** POST /api/interactions/unenqueue — body: { id }. Returns 404 if no pending row matched. */
export async function handleInteractionsUnenqueue(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const raw = await readJson(req);
  if (!raw || typeof raw !== "object") {
    writeJson(res, origin, 400, { error: "invalid JSON body" });
    return;
  }
  const b = raw as Record<string, unknown>;

  if (typeof b.id !== "string" || b.id === "") {
    writeJson(res, origin, 400, { error: "id must be a non-empty string" });
    return;
  }

  // The pending gate lives in the queue: nothing pending (unknown id, or the
  // claim already happened) is a 404, and a claimed delivery can't be
  // un-sent. Only a real removal also clears the worktree stamp.
  const removed = deletePendingByInteractionId(b.id);
  if (!removed) {
    writeJson(res, origin, 404, {
      error: "no pending interaction found for that id",
    });
    return;
  }
  unenqueueFromWorktree(b.id);
  writeJson(res, origin, 200, { ok: true });
}

/** DELETE /api/interactions?id=<id> → { deleted: boolean } */
export async function handleInteractionsDelete(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string | null,
): Promise<void> {
  const url = new URL(req.url ?? "", "http://localhost");
  const id = url.searchParams.get("id");
  if (!id) {
    writeJson(res, origin, 400, { error: "missing required query param: id" });
    return;
  }
  // The changeset routing has to resolve before the row is gone.
  const changesetId = getChangesetIdById(id);
  const deleted = deleteInteraction(id);
  if (deleted && changesetId) {
    emit(changesetId, "interaction.deleted", { id });
  }
  writeJson(res, origin, 200, { deleted });
}
