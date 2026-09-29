# The changeset stream

How live changes reach the web app since migration step 8: one SSE stream
per open changeset, one reducer funnel, no polling loop in the changeset
data path. Design history and amendments live in
`docs/superpowers/plans/2026-09-04-migration-step8-sse.md` (design source
`product-analysis/v1-architecture.md` §4.3 and §14).

## Server side

- **Bus** (`server/src/sse.ts`) — in-memory, per-changeset: a subscriber
  registry plus a 256-event replay ring with monotonic ids. Deliberately
  not durable: SQLite is the source of truth, the stream is delivery. A
  restart drops the rings and reconnecting clients recover via `resync`.
- **Endpoint** — `GET /api/changesets/:id/stream` (404 for unknown ids).
  Standard `text/event-stream`: `id:`-stamped frames, a comment flushed
  immediately so `EventSource.onopen` fires, a heartbeat comment every
  30s (proxy keep-alive + dead-connection probe), unsubscribe on close.
  `Last-Event-Id` replays from the ring; a gap the ring can't bridge —
  id predates retention, or belongs to a previous server run — gets a
  `resync` frame carrying the current latest id, telling the client to
  refetch its snapshots (and parking its cursor so reconnects don't loop
  on resync).
- **Emits** — every write path emits as it writes:

  | event | emitted on |
  |---|---|
  | `interaction.upsert` | reviewer upsert (stored-row shape), agent reply/top-level post (agent-reply wire shape) |
  | `interaction.deleted` | reviewer delete |
  | `plan.created` | `insertPlan` — rule floor at ingest and agent posts alike |
  | `agent_queue.created` / `agent_queue.updated` | enqueue / claim, complete, fail, boot sweep |
  | `sign_off.changed`, `changeset_sign_off.changed` | progress sign-off writes |
  | `capability.changed` | `{ key, cap }` — today only `ai.mcp`, the channel's watcher presence: sent un-stamped as the first frame of every subscribe (the snapshot), then on each flip, including the pushed flip to unavailable when the watch TTL lapses. Replaced step 8's `presence.changed` in step 9. |

- **Channel-path routing** — agent posts and presence know a worktree
  path, not a changeset id. The endpoint binds each subscribed changeset
  to its `source.workdir` at subscribe time (`bindChannelPath`), and
  `emitToChannelPath` fans out over the bound changesets. Events written
  to a path before any binding exist only in the DB; the client's
  snapshot fetch on changeset load covers that window.

## Client side

- **`useChangesetStream`** (`web/src/useChangesetStream.ts`) — opens the
  stream for the active worktree changeset (pasted diffs have no server
  row, so no stream). Reconnects are the platform `EventSource`'s job.
  Known events dispatch `APPLY_EXTERNAL_UPDATE`; plan/queue/capability
  events go to typed callbacks the workspace wires into `PlanProvider`,
  the StatusBar review-job chip, the delivered surface, and
  `CapabilityProvider` (`docs/concepts/capabilities.md`).
- **`APPLY_EXTERNAL_UPDATE`** (`web/src/state.ts`) — the single reducer
  funnel for state written by other actors (§14). Kinds today:
  `interaction.upsert` (agent posts, idempotent by id — a snapshot echo
  of a streamed post merges to a no-op) and `changeset.loaded`
  (externally-fetched changeset-level data; the PR overlay/interaction
  merge paths use it). The old `MERGE_AGENT_REPLIES` / `MERGE_PR_*`
  actions are gone.
- **Plan wait** — `regenerate` queues the job and stops. `plan.created`
  flips the cache entry ready, a claim event shows "agent working…", a
  failed job surfaces its `error_msg`. There is deliberately no timeout.
- **Snapshots stay** — `useDelivered` fetches the delivered/replies
  snapshot once per worktree and refreshes when a queue event (or
  `resync`) says to (it no longer carries the watching flag — that is
  the `ai.mcp` capability, seeded by the stream's first frame); `ServerHealthGate` (connectivity) and
  `useWorktreeLiveReload` (git HEAD drift, not changeset state) keep
  their own polls by design.

## Testing

The bus and reducer are pure units; write-path emits are asserted through
the inject harness (`server/src/sse-emit.inject.test.ts`); the hook runs
against a fake `EventSource`. The open-stream behavior needs a real
socket and lives in `server/src/sse-stream.test.ts` — part of the
out-of-sandbox pile (sandboxed agent sessions can't `listen()`).
