import { getDb } from "./index.ts";
import { emit, emitToChannelPath } from "../sse.ts";

// Data-access layer for the `agent_queue` table (v12) — the durable
// reviewer↔agent inbox that replaces `interactions.agent_queue_status`.
// v1-architecture §7b, amended by the step-6 plan
// (docs/superpowers/plans/2026-08-31-migration-step6-queue.md):
// `changeset_id` and `requested_by` are nullable soft references.

export type AgentQueueRequestType = "plan" | "review" | "interaction" | "prompt";
export type AgentQueueRowStatus = "pending" | "in_progress" | "done" | "failed";

const REQUEST_TYPES: readonly AgentQueueRequestType[] = [
  "plan",
  "review",
  "interaction",
  "prompt",
];

export function isAgentQueueRequestType(
  v: unknown,
): v is AgentQueueRequestType {
  return (
    typeof v === "string" &&
    REQUEST_TYPES.includes(v as AgentQueueRequestType)
  );
}

/** Public shape — camelCase, payload parsed. */
export interface AgentQueueItem {
  id: string;
  requestType: AgentQueueRequestType;
  channelPath: string;
  changesetId: string | null;
  status: AgentQueueRowStatus;
  requestedAt: string;
  requestedBy: string | null;
  claimedAt: string | null;
  claimedBy: string | null;
  completedAt: string | null;
  payload: Record<string, unknown>;
  resultId: string | null;
  errorMsg: string | null;
}

/** Raw DB row shape (snake_case). */
interface QueueRow {
  id: string;
  request_type: string;
  channel_path: string;
  changeset_id: string | null;
  status: string;
  requested_at: string;
  requested_by: string | null;
  claimed_at: string | null;
  claimed_by: string | null;
  completed_at: string | null;
  payload_json: string | null;
  result_id: string | null;
  error_msg: string | null;
}

function rowToItem(row: QueueRow): AgentQueueItem {
  return {
    id: row.id,
    requestType: row.request_type as AgentQueueRequestType,
    channelPath: row.channel_path,
    changesetId: row.changeset_id,
    status: row.status as AgentQueueRowStatus,
    requestedAt: row.requested_at,
    requestedBy: row.requested_by,
    claimedAt: row.claimed_at,
    claimedBy: row.claimed_by,
    completedAt: row.completed_at,
    payload: row.payload_json
      ? (JSON.parse(row.payload_json) as Record<string, unknown>)
      : {},
    resultId: row.result_id,
    errorMsg: row.error_msg,
  };
}

/** `q-` mirrors the `r-`/`a-` interaction id prefixes; the random suffix
 *  guards against two enqueues in the same millisecond. */
function newQueueId(): string {
  return `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Every row transition emits here (step 8): onto the changeset's stream
 *  when the soft reference is set, else routed by the channel path. */
function emitQueueEvent(
  event: "agent_queue.created" | "agent_queue.updated",
  item: AgentQueueItem,
): void {
  if (item.changesetId) emit(item.changesetId, event, item);
  else emitToChannelPath(item.channelPath, event, item);
}

/**
 * Inserts a pending `interaction` row. Idempotent per interaction: while a
 * pending row for the same interaction exists, re-enqueueing returns that
 * row's id instead of stacking a duplicate delivery.
 */
export function enqueueInteraction(opts: {
  interactionId: string;
  channelPath: string;
  changesetId?: string | null;
  requestedBy?: string | null;
  requestedAt?: string;
}): string {
  const db = getDb();
  return db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT id FROM agent_queue
          WHERE request_type = 'interaction' AND status = 'pending'
            AND json_extract(payload_json, '$.interactionId') = ?`,
      )
      .get(opts.interactionId) as { id: string } | undefined;
    if (existing) return existing.id;
    const id = newQueueId();
    const item: AgentQueueItem = {
      id,
      requestType: "interaction",
      channelPath: opts.channelPath,
      changesetId: opts.changesetId ?? null,
      status: "pending",
      requestedAt: opts.requestedAt ?? new Date().toISOString(),
      requestedBy: opts.requestedBy ?? null,
      claimedAt: null,
      claimedBy: null,
      completedAt: null,
      payload: { interactionId: opts.interactionId },
      resultId: null,
      errorMsg: null,
    };
    db.prepare(
      `INSERT INTO agent_queue
         (id, request_type, channel_path, changeset_id, status, requested_at,
          requested_by, payload_json)
       VALUES (?, 'interaction', ?, ?, 'pending', ?, ?, ?)`,
    ).run(
      id,
      item.channelPath,
      item.changesetId,
      item.requestedAt,
      item.requestedBy,
      JSON.stringify(item.payload),
    );
    emitQueueEvent("agent_queue.created", item);
    return id;
  });
}

/**
 * Inserts a pending `plan` or `review` job (§7b producers). Idempotent per
 * (type, channel, changeset): while a matching pending job exists,
 * re-requesting returns its id instead of stacking a duplicate claim.
 */
export function enqueueJob(opts: {
  requestType: "plan" | "review";
  channelPath: string;
  changesetId: string | null;
  requestedBy?: string | null;
  requestedAt?: string;
}): string {
  const db = getDb();
  return db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT id FROM agent_queue
          WHERE request_type = ? AND status = 'pending'
            AND channel_path = ? AND changeset_id IS ?`,
      )
      .get(opts.requestType, opts.channelPath, opts.changesetId) as
      | { id: string }
      | undefined;
    if (existing) return existing.id;
    const id = newQueueId();
    const item: AgentQueueItem = {
      id,
      requestType: opts.requestType,
      channelPath: opts.channelPath,
      changesetId: opts.changesetId,
      status: "pending",
      requestedAt: opts.requestedAt ?? new Date().toISOString(),
      requestedBy: opts.requestedBy ?? null,
      claimedAt: null,
      claimedBy: null,
      completedAt: null,
      payload: {},
      resultId: null,
      errorMsg: null,
    };
    db.prepare(
      `INSERT INTO agent_queue
         (id, request_type, channel_path, changeset_id, status, requested_at,
          requested_by)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(
      id,
      item.requestType,
      item.channelPath,
      item.changesetId,
      item.requestedAt,
      item.requestedBy,
    );
    emitQueueEvent("agent_queue.created", item);
    return id;
  });
}

/**
 * Marks the claimed plan job for a changeset done with the posted plan's id
 * (§7 lifecycle 2). No claimed job is fine — regenerate is agent-initiated
 * and posts without one. Returns how many rows completed (0 or 1 by the
 * enqueue idempotency).
 */
export function completePlanJobForChangeset(
  changesetId: string,
  resultId: string,
  now: string = new Date().toISOString(),
): number {
  const db = getDb();
  return db.transaction((): number => {
    const ids = db
      .prepare(
        `SELECT id FROM agent_queue
          WHERE request_type = 'plan' AND status = 'in_progress'
            AND changeset_id = ?`,
      )
      .all(changesetId) as Array<{ id: string }>;
    const changes = db
      .prepare(
        `UPDATE agent_queue
            SET status = 'done', completed_at = ?, result_id = ?
          WHERE request_type = 'plan' AND status = 'in_progress'
            AND changeset_id = ?`,
      )
      .run(now, resultId, changesetId).changes;
    for (const { id } of ids) {
      const row = db
        .prepare("SELECT * FROM agent_queue WHERE id = ?")
        .get(id) as QueueRow;
      emitQueueEvent("agent_queue.updated", rowToItem(row));
    }
    return changes;
  });
}

export type CompleteJobResult = "done" | "failed" | "not_found" | "not_claimed";

/**
 * The agent's explicit completion for claimed plan/review jobs (§7b
 * lifecycle). Only an `in_progress` row transitions — completing a job
 * that was never claimed is a caller error, not a repair path.
 */
export function completeJob(opts: {
  id: string;
  ok: boolean;
  errorMsg?: string | null;
  now?: string;
}): CompleteJobResult {
  const db = getDb();
  return db.transaction((): CompleteJobResult => {
    const row = db
      .prepare("SELECT status FROM agent_queue WHERE id = ?")
      .get(opts.id) as { status: string } | undefined;
    if (!row) return "not_found";
    if (row.status !== "in_progress") return "not_claimed";
    const status = opts.ok ? "done" : "failed";
    db.prepare(
      `UPDATE agent_queue
          SET status = ?, completed_at = ?, error_msg = ?
        WHERE id = ?`,
    ).run(
      status,
      opts.now ?? new Date().toISOString(),
      opts.ok ? null : (opts.errorMsg ?? "agent reported failure"),
      opts.id,
    );
    const updated = db
      .prepare("SELECT * FROM agent_queue WHERE id = ?")
      .get(opts.id) as QueueRow;
    emitQueueEvent("agent_queue.updated", rowToItem(updated));
    return status;
  });
}

/** Removes the pending queue row for an interaction (the reviewer's undo).
 *  Returns false when nothing was pending — already claimed or never sent. */
export function deletePendingByInteractionId(interactionId: string): boolean {
  return (
    getDb()
      .prepare(
        `DELETE FROM agent_queue
          WHERE request_type = 'interaction' AND status = 'pending'
            AND json_extract(payload_json, '$.interactionId') = ?`,
      )
      .run(interactionId).changes > 0
  );
}

/**
 * Queue-derived delivery state for the given interactions: `pending` while a
 * pending row exists, `delivered` once a claim completed one. Feeds the
 * changeset read so the UI's pip works without the retired status column.
 */
export function queueStatusForInteractionIds(
  ids: string[],
): Map<string, "pending" | "delivered"> {
  const out = new Map<string, "pending" | "delivered">();
  if (ids.length === 0) return out;
  const slots = ids.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(
      `SELECT json_extract(payload_json, '$.interactionId') AS interaction_id, status
         FROM agent_queue
        WHERE request_type = 'interaction'
          AND status IN ('pending', 'done')
          AND json_extract(payload_json, '$.interactionId') IN (${slots})`,
    )
    .all(...ids) as Array<{ interaction_id: string; status: string }>;
  for (const row of rows) {
    // A pending re-send outranks an older completed delivery.
    if (out.get(row.interaction_id) === "pending") continue;
    out.set(
      row.interaction_id,
      row.status === "pending" ? "pending" : "delivered",
    );
  }
  return out;
}

/** Completed interaction deliveries for a channel: which interaction, when. */
export function listCompletedInteractions(
  channelPath: string,
): Array<{ interactionId: string; completedAt: string }> {
  const rows = getDb()
    .prepare(
      `SELECT json_extract(payload_json, '$.interactionId') AS interaction_id,
              completed_at
         FROM agent_queue
        WHERE request_type = 'interaction' AND status = 'done'
          AND channel_path = ?
        ORDER BY completed_at, id`,
    )
    .all(channelPath) as Array<{
    interaction_id: string | null;
    completed_at: string | null;
  }>;
  return rows.flatMap((r) =>
    typeof r.interaction_id === "string" && typeof r.completed_at === "string"
      ? [{ interactionId: r.interaction_id, completedAt: r.completed_at }]
      : [],
  );
}

/**
 * Atomically claims the oldest pending row in the watched channels —
 * single-consumer: first caller wins, inside one transaction so two
 * concurrent polls can't both see the same row. `interaction` rows jump
 * straight to `done` (§7b: claim is the ack); the other types go
 * `in_progress` and are completed by an explicit agent transition.
 */
export function claimNext(opts: {
  channels: string[];
  types?: AgentQueueRequestType[];
  claimedBy: string | null;
  now?: string;
}): AgentQueueItem | null {
  if (opts.channels.length === 0) return null;
  const types = opts.types ?? [...REQUEST_TYPES];
  if (types.length === 0) return null;
  const now = opts.now ?? new Date().toISOString();
  const db = getDb();
  return db.transaction(() => {
    const channelSlots = opts.channels.map(() => "?").join(", ");
    const typeSlots = types.map(() => "?").join(", ");
    const row = db
      .prepare(
        `SELECT * FROM agent_queue
          WHERE status = 'pending'
            AND channel_path IN (${channelSlots})
            AND request_type IN (${typeSlots})
          ORDER BY requested_at, id
          LIMIT 1`,
      )
      .get(...opts.channels, ...types) as QueueRow | undefined;
    if (!row) return null;
    const isAck = row.request_type === "interaction";
    db.prepare(
      `UPDATE agent_queue
          SET status = ?, claimed_at = ?, claimed_by = ?, completed_at = ?
        WHERE id = ?`,
    ).run(
      isAck ? "done" : "in_progress",
      now,
      opts.claimedBy,
      isAck ? now : null,
      row.id,
    );
    const item = rowToItem({
      ...row,
      status: isAck ? "done" : "in_progress",
      claimed_at: now,
      claimed_by: opts.claimedBy,
      completed_at: isAck ? now : null,
    });
    emitQueueEvent("agent_queue.updated", item);
    return item;
  });
}

/**
 * Boot-time recovery (§7b): anything still `in_progress` was in flight when
 * the server died. Marks them failed rather than re-running — local
 * dev/desktop restarts often, and clean failure beats janitor logic.
 * Returns the number of rows swept.
 */
export function sweepInFlight(now: string = new Date().toISOString()): number {
  const db = getDb();
  return db.transaction((): number => {
    const ids = db
      .prepare("SELECT id FROM agent_queue WHERE status = 'in_progress'")
      .all() as Array<{ id: string }>;
    const changes = db
      .prepare(
        `UPDATE agent_queue
            SET status = 'failed',
                error_msg = 'server restarted while in flight',
                completed_at = ?
          WHERE status = 'in_progress'`,
      )
      .run(now).changes;
    for (const { id } of ids) {
      const row = db
        .prepare("SELECT * FROM agent_queue WHERE id = ?")
        .get(id) as QueueRow;
      emitQueueEvent("agent_queue.updated", rowToItem(row));
    }
    return changes;
  });
}
