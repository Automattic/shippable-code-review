import { getDb } from "./index.ts";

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

/** Inserts a pending `interaction` row. Returns the queue row id. */
export function enqueueInteraction(opts: {
  interactionId: string;
  channelPath: string;
  changesetId?: string | null;
  requestedBy?: string | null;
  requestedAt?: string;
}): string {
  const id = newQueueId();
  getDb()
    .prepare(
      `INSERT INTO agent_queue
         (id, request_type, channel_path, changeset_id, status, requested_at,
          requested_by, payload_json)
       VALUES (?, 'interaction', ?, ?, 'pending', ?, ?, ?)`,
    )
    .run(
      id,
      opts.channelPath,
      opts.changesetId ?? null,
      opts.requestedAt ?? new Date().toISOString(),
      opts.requestedBy ?? null,
      JSON.stringify({ interactionId: opts.interactionId }),
    );
  return id;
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
    return rowToItem({
      ...row,
      status: isAck ? "done" : "in_progress",
      claimed_at: now,
      claimed_by: opts.claimedBy,
      completed_at: isAck ? now : null,
    });
  });
}

/**
 * Boot-time recovery (§7b): anything still `in_progress` was in flight when
 * the server died. Marks them failed rather than re-running — local
 * dev/desktop restarts often, and clean failure beats janitor logic.
 * Returns the number of rows swept.
 */
export function sweepInFlight(now: string = new Date().toISOString()): number {
  return getDb()
    .prepare(
      `UPDATE agent_queue
          SET status = 'failed',
              error_msg = 'server restarted while in flight',
              completed_at = ?
        WHERE status = 'in_progress'`,
    )
    .run(now).changes;
}
