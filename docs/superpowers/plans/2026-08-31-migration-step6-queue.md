# Migration step 6 — `agent_queue` + `shippable_wait_for_work`

Status: **implementation complete 2026-09-01.** All commits landed (the
planned migrate/contract pair merged into one — see the amendment under
Commit shape); in-sandbox gates green at every commit. The out-of-sandbox
socket rerun executed 2026-09-02: 9 files, 265 passed — including the
ported claim suite (single-consumer race over real sockets) at `dac74c2`.
The in-app pass executed 2026-09-02 against the dev servers on
`wt-3fdbe1cc11a7` (this branch's own diff): a comment authored in the UI
landed as a pending `agent_queue` row (identity stamped, changeset
linked), the claim endpoint returned it `done` with `claimedBy` and the
rendered envelope, the derived `agentQueueStatus` flipped pending →
delivered, the delivered panel picked it up within a poll, and the
"Agent is watching" indicator lit from the claim's presence stamp. The
v12 seed rows (step-5-era pending comments) were confirmed present in
the production DB. **Both merge gates are done.** Branch
`feat/migration-step6-queue`, cut from `feat/migration-step5-anchors` at
`4419ad8`.

Definition of done is **full contraction**: the step is not complete while
`agent_queue_status` still exists in the interactions write path or the old
check/watch tools still answer. One durable delivery mechanism replaces
three (status column + in-memory watch markers + delivered-list reads).

Authority: `docs/plans/v1-incremental-migration.md` step 6; design source
`product-analysis/v1-architecture.md` §7b (schema, lifecycle, presence). Where
this doc records a dated decision, it amends §7b in place.

## What success looks like

An agent connects once, loops on one tool, and every reviewer action that
needs agent attention arrives as a claimed, durable queue item. The
inspector's "Queue is in-memory — server restart drops unpulled comments"
warning becomes obsolete: restart the server mid-review and the pending work
is still there.

## Goal + non-goals

**Goal** — expand/migrate/contract:

1. **Expand.** New `agent_queue` table (schema v12) per §7b, with all four
   `request_type` values in the schema. New `shippable_wait_for_work` MCP
   tool lands beside the existing check/watch tools, backed by a server
   endpoint with an atomic single-consumer claim.
2. **Migrate.** Producers move: the web's enqueue path inserts `interaction`
   queue rows instead of flipping `interactions.agent_queue_status`; existing
   `pending` rows seed `agent_queue` inside the v12 migration (per-entity
   migrate, not start-empty). Boot sweep marks stale `in_progress` rows
   `failed` (`error_msg = 'server restarted while in flight'`).
3. **Contract.** `shippable_check_review_comments` and
   `shippable_watch_review_comments` retire; `agent_queue_status` contracts
   out of the interactions write path. `shippable_post_review_comment` stays —
   it is the reply path, not delivery.

**Non-goals.**

- `plan` / `review` / `prompt` **producers** — plans move server-side in
  step 7; the prompts table is a separate step-5 leftover. The schema carries
  all four types now so later steps add producers, not migrations.
- SSE (step 8); the polling surface keeps polling, re-pointed at the queue.
- Real auth / role correction (§18).

## Data model

Example row — the only type produced in this step:

```json
{
  "id": "q-1788190000000-x1y2z3",
  "request_type": "interaction",
  "channel_path": "/Users/romina/…/worktrees/migration-step6-queue",
  "changeset_id": "wt-a6863bd09690",
  "status": "pending",
  "requested_at": "2026-08-31T14:00:00.000Z",
  "requested_by": "77f2f265-…",
  "claimed_at": null,
  "claimed_by": null,
  "completed_at": null,
  "payload_json": "{\"interactionId\":\"r-1788181805602-6ds4ce\"}",
  "result_id": null,
  "error_msg": null
}
```

DDL per §7b with one correction: the architecture's `agent_queue_pending`
index names a `type` column that does not exist — the column is
`request_type`. Fix the doc alongside this branch.

Status is a closed vocabulary (`pending | in_progress | done | failed`) with
type-checked guards on both sides of the wire, same style as the interaction
vocabularies. `interaction` rows never enter `in_progress` (claim is the
ack), so the boot sweep cannot eat them.

## Inputs / outputs + edge cases

- `shippable_wait_for_work({timeout?, types?, channels?, identity?})` —
  long-poll, clamped 1–300s like today's watch tool. Returns the claimed item
  with type-specific context inlined; for `interaction` that is the existing
  `<reviewer-feedback>` XML envelope (reuse `renderInteraction` — trust
  boundary and CDATA handling unchanged). Timeout with no work returns a
  clean "no work" result; the agent re-calls.
- **Claim** is one SQLite `UPDATE … WHERE status='pending' … RETURNING`
  transaction — first watcher wins; two watchers on one channel are
  redundancy, not parallelism.
- **Presence** stays in-memory per `(userId, channelPath)` — ephemeral by
  nature; the UI's existing "watching" indicator re-points at it.
- Empty `channels` defaults to the caller's cwd worktree, mirroring today's
  tools.
- v12 seed: every `interactions` row with `agent_queue_status = 'pending'`
  becomes one `agent_queue` row (`request_type='interaction'`,
  `requested_by` from the row's `author_id`, else the migration's
  latest-seen-human rule from v10).

## Decisions (2026-08-31, sign-off)

Judged against the migration's twofold goal: a simpler and more reliable
system, and a clean migration.

- **`changeset_id` is a nullable soft reference — amends §7b's
  `NOT NULL REFERENCES`.** The DB provably holds interactions whose
  changesets have no row (pre-step-4 data, `wt-dirty:*` orphans), so a hard
  FK makes v12 a migration that can fail on real data. Routing runs on
  `channel_path`; `changeset_id` is metadata. Shape-validate at the HTTP
  boundary only.
- **Subprocess id persistence is in scope; GC is not.** The MCP subprocess
  persists its UUID next to the DB and reuses it on boot — deletes the
  orphan-`users` growth at the source, no janitor logic, and makes
  `claimed_by`/presence stable across restarts. Lands before the
  wait_for_work commits.
- **Old tools retire in this branch, no deprecation alias.** The subprocess
  and server ship from one checkout; tool lists are re-discovered per
  session. An alias release would keep all three delivery mechanisms alive —
  the dual-path unreliability this step exists to delete.
- **Auto-enqueue is deferred to its own follow-up branch.** Step 6
  re-plumbs the existing explicit producer onto the new table — same
  behavior, new rails. §7b's watcher-present firehose is a product-behavior
  change; it lands separately (with an `autoQueueInteraction` pref,
  consistent with `autoQueuePlan`/`autoQueueReview`) so reverting it never
  touches a schema version.

## Commit shape

Each commit green through the full gates (server typecheck, web lint, both
suites, web build). TDD: failing test first.

**Amendment (2026-09-01):** commits 6 and 7 landed as one
(`919d12c`) — the dual-write transition glue (status-column coherence
writes in both directions, plus tests) would have existed for exactly one
commit before the contract deleted it; churn with no shipped state between
the two. The socket suite's port to the claim model became its own commit
(`e44a56b`).

1. **v12 expand** — `agent_queue` table + seed of `pending`
   `agent_queue_status` rows; rewind-and-replay migration tests.
2. **Agent-id persistence** — mcp-server persists/reuses its UUID.
3. **Queue store** — insert/claim/complete/sweep on the new table; atomic
   single-consumer claim; `interaction` rows `pending → done` on claim;
   boot sweep of `in_progress`.
4. **wait-for-work endpoint** — long-poll `/api/agent/wait-for-work` with
   presence stamping; inject-harness integration tests.
5. **MCP tool** — `shippable_wait_for_work` beside the old tools.
6. **Producer migrate** — web enqueue inserts queue rows; delivered-state
   reads re-point at the queue.
7. **Contract** — retire `shippable_check_review_comments` /
   `shippable_watch_review_comments`; `agent_queue_status` out of the write
   path; docs updated.
8. **Docs** — step-6 entry in `docs/plans/v1-incremental-migration.md`;
   §7b index/nullability corrections in `v1-architecture.md`.
