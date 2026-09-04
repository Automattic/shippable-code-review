# Migration step 7 — AI via MCP (D1)

Status: **complete — both merge gates executed.** The socket rerun passed
out of sandbox 2026-09-04 (all nine files). The in-app pass ran 2026-09-04
against the dev servers on `wt-091a98becf50` (this branch's own diff):
the server rule floor rendered (source `rule`, headline from the tip
commit, 169 files, no key anywhere); with no watcher the overlay showed
the connect-an-agent banner and no job buttons; a wait-for-work poll
flipped the header to the watching chip with regenerate + queue-AI-review
within one poll cycle; regenerate queued a real `plan` job that the agent
claimed as an in-progress `<work-item>` envelope; the posted plan
(`shippable_post_plan` wire) replaced the floor in the overlay within a
poll, and the queue row finished `done` with `result_id` pointing at it —
rule and ai generations sitting append-only in `plans`. Two stale strings
the pass surfaced (the regenerate confirm's send-to-Claude copy, the
loading status) were fixed in the same sweep. Branch
`feat/migration-step7-ai-via-mcp`, cut from `feat/migration-step6-queue`
at `00437d5`.

Authority: `docs/plans/v1-incremental-migration.md` step 7; design source
`product-analysis/v1-architecture.md` §7 (plan as a document), §7b (queue
lifecycle), §4.2 (`shippable_post_plan`), and the D1 decisions at :428/:946.
Judged against the migration's twofold goal (simpler + more reliable; clean
migration).

## What success looks like

Opening a worktree changeset always shows a plan — the rule plan, written
server-side at ingest, no API key anywhere in the path. With an agent
watching, an AI plan arrives through the queue and replaces it, and
"regenerate" queues a fresh job instead of calling Anthropic from the
server.

## Goal + non-goals

**Goal** — expand/migrate/deprecate:

1. **Expand.** `plans` table (schema v13, append-only, latest-wins);
   ingest writes the rule plan synchronously (`source='rule'`); a `plan`
   queue row auto-inserts at ingest when a watcher is present and
   `autoQueuePlan` is on (default on); `GET /api/plans?changesetId` serves
   the latest; `shippable_wait_for_work` inlines plan-job context;
   `shippable_post_plan` (tool + endpoint) inserts the AI plan atomically
   and completes the queue row with `result_id`; a generic queue-transition
   endpoint lets an agent fail/complete `review` jobs.
2. **Migrate.** The web's `PlanProvider` reads plans from the server (rule
   floor immediately; AI plan lands by refetch while a plan job is
   pending); the regenerate button inserts a `plan` queue row; the
   no-watcher state shows the rule plan with the "connect an agent" banner
   (§7b); the "Run AI review" affordance inserts a `review` row
   (`autoQueueReview` default off).
3. **Deprecate, not delete.** `POST /api/plan` and `POST /api/review` keep
   working for one release with a deprecation warning (response header +
   server log); the migration plan schedules their **removal** for the
   release after — that deletion is a follow-up commit on `main`, not this
   branch. The Zod schemas move to wire-validation on `post_plan`.

**Non-goals.**

- `prompt` queue jobs and the `prompts` table — the prompt-library
  workstream (step-5 leftover); the queue schema already carries the type.
- Quiz (§12): `questions` on `shippable_post_plan` and the rule-quiz floor
  are step 9; the tool schema ships without the field.
- SSE (step 8): plan arrival reaches the UI via the existing poll cadence.

## Data model

Example rows:

```json
{ "id": "p-1788360000000-a1b2c3", "changeset_id": "wt-3fdbe1cc11a7",
  "source": "rule", "headline": "Record the executed socket rerun…",
  "structure_json": "{…StructureMap…}", "claims_json": "[…]",
  "entry_points_json": "[…]", "generated_by": null,
  "created_at": "2026-09-02T14:00:00.000Z" }

{ "id": "p-1788360004321-x9y8z7", "changeset_id": "wt-3fdbe1cc11a7",
  "source": "ai", "generated_by": "step6-pass-agent", "…": "…" }
```

DDL per §7 with the step-6 precedent applied: `changeset_id` is `NOT NULL`
but carries no enforced FK (soft reference — same rationale as v12), and
`generated_by` is a nullable soft reference. Append-only: no UPDATE or
DELETE path exists; the reader is `ORDER BY created_at DESC LIMIT 1`.

Wire validation at the `post_plan` boundary (the surviving Zod schemas):
`claims[*].references` non-empty per claim; `entryPoints` truncated
server-side to the first 3; `headline` single-line plain text.

## Inputs / outputs + edge cases

- **Ingest**: rule plan insert rides the existing persist transaction; the
  plan-job auto-enqueue fires only when `agentQueue.isWatching(channel)`
  and the pref is on — no watcher, no orphan job.
- **`shippable_post_plan({changesetId, headline, structure, claims,
  entryPoints})`** → inserts `plans` row (`source='ai'`, `generated_by`
  from the identity header), marks the claimed `plan` job `done` with
  `result_id`; posting with no claimed job still inserts (regenerate is
  agent-initiated per §7 lifecycle 4).
- **Failure**: a `plan`/`review` job the agent explicitly fails (or the
  boot sweep catches) leaves the previous visible plan in place; the UI
  shows it with the retry affordance.
- **`GET /api/plans?changesetId`** → `{ plan: Plan | null }` (latest);
  null only for changesets never persisted (pre-step-4 loads, pasted
  diffs) — the web falls back to its client-side rule plan there, which
  also keeps the paste path alive until its planned removal.

## Decisions (2026-09-02, sign-off)

- **Deprecate, then delete.** `/api/plan` and `/api/review` warn for one
  release; removal is a post-release follow-up. The plan's own schedule,
  and deleting now would strand the server-key flow with no release
  between.
- **Queue-transition endpoint in scope.** `POST /api/agent/queue/complete`
  `{id, ok, errorMsg?}` — review jobs need an explicit done, and explicit
  failure beats waiting for a restart's boot sweep.
- **Plan ids `p-<ts>-<rand>`**, matching the `q-`/`r-`/`a-` family.
- **Rule plan generator imported from `web/src/plan.ts`**, not copied —
  one source of truth; the server already imports web modules.
- **Regenerate disables when no watcher is present**, alongside the
  connect-an-agent banner — never queue a job nothing will claim.

## Commit shape

Each commit green through the full gates; TDD, failing test first.

1. **v13 expand** — `plans` table; rewind-safe (idempotent forms).
2. **plan-store + rule plan at ingest** — insert/latest; ingest writes the
   rule floor and auto-enqueues a `plan` job (watcher + pref gated).
3. **Read + transition endpoints** — `GET /api/plans`,
   `POST /api/agent/queue/complete`.
4. **post-plan endpoint** — wire validation (non-empty claim references,
   entry-point truncation), atomic insert + job completion.
5. **MCP tool** — `shippable_post_plan`; `wait_for_work` inlines plan-job
   context.
6. **Web migrate** — PlanProvider on server plans; regenerate/review
   buttons queue jobs; no-watcher banner.
7. **Deprecation** — warnings on `/api/plan` + `/api/review`.
8. **Docs** — step-7 entry; architecture deltas.
