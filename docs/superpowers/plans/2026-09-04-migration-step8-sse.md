# Migration step 8 — SSE + one external-update path

Status: **landed 2026-09-07** on `feat/migration-step8-sse` (cut from
`feat/migration-step7-ai-via-mcp` at `e0368f5`). Subsystem note:
`docs/concepts/changeset-stream.md`. One addition beyond the commit
shape below: a resync-recovery commit (refetch plan + delivered
snapshots, clear the review-job chip) between commits 7 and 8.

Authority: `docs/plans/v1-incremental-migration.md` step 8 (including the
two symptoms noted 2026-09-04); design source
`product-analysis/v1-architecture.md` §4.3 (SSE per-ChangeSet), §4.4
(mutation latency), §14/:890 (`APPLY_EXTERNAL_UPDATE` shape), §15
invariants. Judged against the migration's twofold goal (simpler + more
reliable; clean migration).

## What success looks like

Queue a plan job and the plan appears the moment the agent posts it — no
90-second timeout to outlive. Queue a review and you watch it happen: the
job shows claimed, comments land one by one, done clears it. No polling
loop anywhere in the changeset data path.

## Goal + non-goals

**Goal** — expand/migrate/contract, surface by surface:

1. **Expand.** `GET /api/changesets/:id/stream` (EventSource): per-changeset
   subscriber registry + in-memory event ring (monotonic ids, ~256 events);
   heartbeat comment every 30s; `Last-Event-Id` replay from the ring, and a
   `resync` event when the id predates the ring (client refetches the
   snapshot). Write paths emit: interactions (upsert/delete), plan insert,
   queue enqueue/claim/complete/fail, sign-off writes, watcher presence.
2. **Migrate.** One reducer action `APPLY_EXTERNAL_UPDATE` (discriminated
   by `kind` per §14) absorbs `MERGE_AGENT_REPLIES`, `MERGE_PR_OVERLAY`,
   `MERGE_PR_INTERACTIONS`; a `useChangesetStream` hook feeds it. The plan
   wait moves to `plan.created` (kills the 90s cap); queue transitions gain
   a visible surface (the noted review-feedback gap); delivered comments,
   agent replies, and the watching flag move off `useDeliveredPolling`.
3. **Contract.** Delete `useDeliveredPolling`'s interval, `PlanProvider`'s
   bounded poll, and the three `MERGE_*` action types — same branch, once
   each surface is on the stream.

**Non-goals.**

- **Optimistic insert + clientNonce reconcile (§4.4)** — a behavior change,
  not a migration; today's POST-then-refetch stays. Echoes of your own
  writes are no-ops because the reducer upserts by id.
- `capability.changed` events — step 9 owns capabilities.
- Server-push for worktree HEAD drift — `useWorktreeLiveReload` (3s) polls
  git, not changeset state; it stays, as does `ServerHealthGate` (connectivity)
  and the agent-context panel's on-demand slice fetch.
- Durable event log — the ring is in-memory; a server restart drops it and
  reconnecting clients get `resync` → snapshot refetch. SQLite already
  holds all state; the stream is delivery, not storage.
- Detached windows — they keep receiving snapshots from the main window
  via the detach bridge; only the main window subscribes to the stream.

## Event model

Wire shape: `id: <monotonic int>`, `event: <type>`, `data: <JSON>`.

| event | data | emitted on |
|---|---|---|
| `interaction.upsert` | full interaction (renderInteraction shape) | POST /api/interactions, agent post, ack/status changes |
| `interaction.deleted` | `{ id }` | DELETE /api/interactions |
| `plan.created` | full plan (wire shape from GET /api/plans) | insertPlan (rule + ai) |
| `agent_queue.created` | full queue row | enqueueJob / enqueueInteraction |
| `agent_queue.updated` | full queue row | claim, complete, fail, boot sweep |
| `sign_off.changed` | `{ userId, file, signedAt \| null }` | file sign-off write |
| `changeset_sign_off.changed` | `{ userId, signedAt \| null }` | changeset sign-off write |
| `presence.changed` | `{ watching: boolean }` | watcher presence flip for the changeset's channel |
| `resync` | `{}` | Last-Event-Id predates the ring; client refetches |

Amendments to §4.3 recorded here: `interaction.created`/`updated` collapse
into one `interaction.upsert` (the write path is an upsert and the client
reducer is idempotent by id — two event types would encode a distinction no
consumer uses); `presence.changed` is added (§4.3 has no presence event,
but the watching flag currently rides the delivered poll — without it a
poll survives); `capability.changed` deferred to step 9.

Recorded at commit 2: `interaction.upsert` carries whichever wire shape
the client already consumes for that row's fetch path — the stored
interaction (GET /api/interactions rows) for reviewer-side writes, the
agent-reply wire item (GET /api/agent/replies rows, `postedAt` present)
for agent posts. The reducer discriminates the same way its two merge
paths do today; unifying the shapes is a candidate cleanup, not step-8
scope. Channel-path-routed events (agent posts, presence) reach only
changesets whose stream has bound the worktree path this server run —
anything earlier is covered by the snapshot fetch on changeset load.

## Inputs / outputs + edge cases

- **Subscribe:** `GET /api/changesets/:id/stream` → `text/event-stream`.
  Unknown changeset id: 404 (stream never opens). Multiple tabs: each gets
  its own subscription; fan-out is a for-loop over response writers.
- **Reconnect:** EventSource auto-reconnects; server honors
  `Last-Event-Id` from the ring or sends `resync`. The client's resync
  refetches interactions + plan + queue state and dispatches
  `changeset.loaded` — re-anchoring runs once, in the one place (§14).
- **Server restart:** ring gone, ids restart; every reconnect gets
  `resync`. tsx-watch restarts in dev behave the same.
- **Backpressure/cleanup:** dead connections detected on write error and
  on heartbeat; subscriber removed, response destroyed.
- **Presence scope:** presence is per channel (worktree path); the stream
  is per changeset. The server resolves the changeset's channel at
  subscribe time and emits flips for that channel only.
- **CORS/opaque origin:** the endpoint goes through the same CORS handling
  as the rest of `/api` (the `Origin: null` comment in `server/src/index.ts`
  applies; read it before touching).
- **Vite dev proxy:** SSE must pass through unbuffered; verify early in
  commit 1 against the running dev proxy (known http-proxy support,
  config risk only). Same for the Tauri sidecar during the in-app pass —
  EventSource in WKWebView is standard but gets verified, not assumed.

## Decisions (recommendations, pending sign-off)

- **One `interaction.upsert` event**, not created/updated — see amendments.
- **In-memory ring, resync fallback** — restart-safe because SQLite is the
  source of truth; a durable event log would be machinery the prototype
  doesn't need (twofold goal: simpler).
- **Queue feedback UI kept minimal:** a status line in the plan overlay
  header ("plan job claimed — agent working…") and a StatusBar chip while
  a review job for the active changeset is pending/in_progress; a failed
  job surfaces its `error_msg` where the fallback message shows today.
  Anything richer waits for real use.
- **The plan wait loses its timeout entirely** — status shows "agent
  working" from `agent_queue.updated` (claimed) and clears on
  `plan.created` or job failure. No 90s cap to tune.
- **`MERGE_PR_*` consolidation is reducer-internal** — PR overlay fetch
  paths keep their one-shot fetches and dispatch
  `APPLY_EXTERNAL_UPDATE{kind:"interaction.upsert"|"changeset.loaded"}`;
  no PR wire changes.

## Testing

The stream endpoint holds a socket open — it cannot run under the inject
harness and joins the out-of-sandbox socket pile (one new
`sse-stream.test.ts`). Everything else tests in-sandbox: the event
bus/ring (pure unit), emit calls from write paths (inject harness asserts
bus effects), `APPLY_EXTERNAL_UPDATE` (pure reducer tests), and
`useChangesetStream` against a fake EventSource.

## Commit shape

Each commit green through the full gates; TDD, failing test first.

1. **Event bus + stream endpoint** — registry, ring, heartbeat,
   Last-Event-Id/resync; socket test; dev-proxy verification.
2. **Emit from write paths** — interactions, plans, queue, sign-offs,
   presence.
3. **Web stream client + reducer skeleton** — `useChangesetStream`,
   `APPLY_EXTERNAL_UPDATE`; `MERGE_AGENT_REPLIES` absorbed first.
4. **Plan surface** — PlanProvider on `plan.created` +
   `agent_queue.updated`; the bounded poll deleted.
5. **Queue feedback** — StatusBar chip + overlay status from queue events.
6. **Delivered + presence surface** — inspector/delivered + watching flag
   on the stream; `useDeliveredPolling` interval deleted.
7. **Reducer contract** — `MERGE_PR_*` absorbed; `MERGE_*` types deleted.
8. **Docs** — step-8 entry, architecture deltas, concepts note.
