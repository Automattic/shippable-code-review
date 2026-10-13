# v1 incremental migration — plan

**Status:** active (2026-07-14). Supersedes the one-shot-branch strategy in
`product-analysis/rebuild-sequence.md` (branch `rebuild/plan-on-main`, unmerged).
The *target design* is unchanged: `product-analysis/v1-architecture.md` —
vendored onto this branch from `rebuild/plan-on-main@a00d8d5` — remains the
design tie-breaker; only the execution strategy changed.

**Goal:** reach the v1 four-primitive architecture — `Anchor`, `Interaction`,
`ChangeSet`, `Capability`; server SQLite as system of record; AI via MCP only;
worktree-only ingest — as a sequence of steps that each merge to `main` and
leave it shippable.

**Why incremental (D3 revised):** `main` already has the pieces the one-shot
plan assumed had to be rebuilt — a SQLite store with a forward-migration
framework (`server/src/db/schema.ts`), a unified `Interaction` type
(`web/src/types.ts`), the interaction trust boundary
(`server/src/agent-queue.ts`), and a working agent queue + MCP bridge. The
remaining delta is a model swap behind an insulated view boundary, not a rewrite.
Meanwhile this repo has already demonstrated the one-shot failure mode:
`refactor/unify-interactions-seam` died of branch rot while `main` moved on.

## Decisions

- **D1 — AI via MCP only.** End state unchanged: the server holds no Anthropic
  key and imports no LLM SDK. Rollout revised: the MCP path must work
  end-to-end *before* the server key path is removed, with one deprecation
  release carrying both plus a "connect an agent" banner.
- **D2 — worktree-only, diff read from disk.** Unchanged.
- **D3 — incremental steps to `main`.** Revised from "one-shot branch";
  rationale above.

## Guards — every step

- **G1** — interaction trust boundary: `source="local|external"` and the
  `<untrusted-quoted-content>` wrapping survive every step.
- **G2** — single-port `npm start` static-serve + same-origin CORS exception.
- Quality gates: web `build`/`lint`/`test`, server `typecheck`. Every step
  leaves `main` working end-to-end in the browser.
- Expand/contract discipline: any compatibility bridge lands with its removal
  step scheduled. No long-lived shims (AGENTS.md).

## Steps

One worktree/branch per step; normal PR to `main`.

1. **Primitives** *(additive)* — `web/src/primitives/`: `Anchor`+`BlockOrigin`,
   `Checks`, `Interaction` + write-time validator, `ChangeSet`, `Capability`.
   TDD plan: `docs/superpowers/plans/2026-07-08-rebuild-primitives.md`.
   Touches no existing code.
2. **Server-side progress state** — migrations for `read_lines`, `sign_offs`,
   `reviewed_changesets`, `prefs`; client writes through; localStorage keeps
   only cursor/drafts/dismissals.
   **Done 2026-07-30** (plan: `docs/superpowers/plans/2026-07-27-migration-step2-progress.md`).
   Decisions: `ranges_json` is dual-sided (`{"new":…,"old":…}` — §3.1's flat
   shape would unread every deletion on reload); `reviewed_changesets`
   carries a `review_token` column encoding the shipped revision-scoped
   semantics; carry-forward is copy-at-ingest inside step 4's insert
   transaction (surviving parent link, else latest same-workdir+branch
   fallback), and **file sign-offs carry for content-identical files — a §6
   amendment** (changeset sign-off never carries). The carry bar is content
   identity (`kind|text`, the old client content-key rule), not byte
   identity, and read lines carry per HUNK — hunks matched by content, ranges
   remapped through (hunkIdx, lineIdx) space (`remapFileRanges`) — matching
   the client re-key's granularity, so an edit touching one hunk no longer
   reset the whole file's read state (the sign-off tick still needs
   whole-file identity); and a same-id re-ingest
   refreshes the stored diff_files snapshot — branch-view ids only churn
   with HEAD, so mid-review edits would otherwise leave carry-forward
   comparing against the first load (committing a fully-read file dropped
   it to 0%). All nine durable
   localStorage prefs moved to per-user `prefs` rows with a one-time seed.
   localStorage contracted to snapshot v9 (`shippable:review:v2`); the v8
   blob stays read-only as the Q-E5 seed bridge until step 5.
3. **Users + identity** — `users` table; client-minted UUID +
   `X-Shippable-User-Id`/`-Role` headers upsert a user and stamp the new
   `interactions.author_id` expand column on write. Display-name resolution
   and rendering (still the hardcoded `"you"`/`"agent"` labels) are deferred.
   **Done 2026-07-15.**
4. **Persist changesets** — `changesets` + `diff_files` written at ingest with
   the parent chain; per-request recompute stays as fallback until stable.
   **Done 2026-07-20.** Server-minted `wt-*` ids returned at ingest; changesets
   + diff_files persisted with the cross-branch parent guard; recompute still
   the serving path.
5. **Anchor cutover** *(expand/migrate/contract; depends on 1)* — dual-write
   `anchor_json` beside `threadKey` in `payload_json`; adapt the
   `interactions.ts`/`view.ts` boundary; thread via `resolveRootAnchor`; then
   contract `threadKey`/`target`/`parentId` out of the client,
   `renderInteraction`, and the MCP tool together.
   **Done 2026-08-20** (`feat/migration-step5-anchors`; decisions and
   checkpoints in `docs/superpowers/plans/2026-08-04-migration-step5-anchors.md`).
   All five workstreams: anchors are the sole positioning field and thread
   ids are opaque (contract at `f2072dd`); intent remap to
   `comment|question|blocker` / `accept|reject|respond` with migration v9 —
   an *agent's* ack ("no commitment either way") migrated to `respond`, not
   `accept`, splitting the blanket rule by `author_role`; role remap to
   `human|ai` with v10 (`author_id` backfill to the latest-seen human +
   canonical `shippable-ai`; synthesised all-"no" checks on pre-checks agent
   rows); `deriveChangesetId` covers dirty/range-dirty forms with v11
   re-pointing stored ids from `source_json` (the client key remap proved
   vacuous — wt-* stayed, only ephemeral dirty-form ids changed);
   resolution semantics via `threadResolution` driving `n`/`N` and the
   StatusBar's unresolved count.
   Still in this step's pile, not done here: remove step 2's v8 seed bridge
   (blocked until a release ships with step 2 in it); recents off embedded
   ChangeSets (step-2 Q-S2); prompts into the server `prompts` table.
6. **agent_queue + wait_for_work** *(depends on 3)* — new `agent_queue` table
   (`plan`/`review`/`interaction`/`prompt`, channel-scoped);
   `shippable_wait_for_work` lands beside the old check/watch tools; producers
   migrate; old tools retire.
   **Done 2026-09-01** (`feat/migration-step6-queue`; decisions and commit
   shape in `docs/superpowers/plans/2026-08-31-migration-step6-queue.md`).
   The durable queue replaced the three-way delivery mechanism (status
   column + in-memory watch markers + delivered-list reads) with one table
   and one atomic single-consumer claim; v12 seeds pending deliveries.
   Amendments recorded at sign-off: `changeset_id`/`requested_by` are
   nullable soft references (§7b's hard FKs would fail on real data), and
   the MCP subprocess now persists its UUID next to the DB (amends §13's
   mint-per-process rule; kills the orphan-`users` growth, no GC needed).
   The migrate+contract landed as one commit — the dual-write glue would
   have lived exactly one commit. Auto-enqueue-on-watcher (§7b's firehose)
   deliberately deferred to its own follow-up branch with an
   `autoQueueInteraction` pref. `plan`/`review`/`prompt` producers are
   steps 7+; the schema already carries all four types.
7. **AI via MCP (D1)** *(depends on 6)* — rule plan moves server-side;
   plan/review become queue jobs; the server Anthropic path is removed after
   one deprecation release.
   **Done 2026-09-02** (`feat/migration-step7-ai-via-mcp`; decisions and
   commit shape in
   `docs/superpowers/plans/2026-09-02-migration-step7-ai-via-mcp.md`).
   `plans` table (v13, append-only latest-wins, soft references per the
   step-6 precedent); the rule floor is written at ingest from the
   client's own `planReview` (one source of truth) with a plan job
   auto-queued when a watcher is present (`autoQueuePlan` default on);
   the AI plan arrives via `shippable_post_plan` (the old Zod schemas
   surviving as wire validation — an unbacked claim is unstorable), and
   `shippable_complete_work` is the explicit review-job transition. The
   web reads plans from the server and its regenerate / queue-AI-review
   buttons insert queue jobs, refused server-side when no agent watches
   the channel. `/api/plan` + `/api/review` are stamped Deprecation for
   one release; their removal is the scheduled follow-up on main. Quiz
   `questions` on post_plan wait for step 9; prompt jobs stay with the
   prompt-library workstream.
8. **SSE + one external-update path** — per-changeset SSE replaces polling
   surface-by-surface; the `MERGE_*` reducers consolidate into a single
   `APPLY_EXTERNAL_UPDATE`.
   Noted 2026-09-04 (step-7 in-app use): queueing a `review` job gives no
   UI feedback today — findings just appear via polling, and a review that
   finds nothing is indistinguishable from a click that did nothing. Queue
   row transitions (pending/claimed/done/failed) belong among the
   SSE-pushed surfaces so the user can see the review happening. Same
   session: a plan job that took ~2min hit the overlay's 90s poll cap and
   showed the fallback while the plan was still coming — the timeout is a
   polling artifact that `plan.created` removes outright.
   **Done 2026-09-07** (`feat/migration-step8-sse`; decisions and commit
   shape in `docs/superpowers/plans/2026-09-04-migration-step8-sse.md`;
   subsystem note in `docs/concepts/changeset-stream.md`).
   `GET /api/changesets/:id/stream` serves an in-memory per-changeset bus
   (256-event replay ring, Last-Event-Id, `resync` + snapshot refetch
   when a gap can't be bridged — SQLite stays the source of truth, the
   stream is delivery). Every write path emits: interactions, plans,
   queue transitions, sign-offs, and watcher presence (pushed
   `watching:false` on TTL expiry included). Client-side, one
   `APPLY_EXTERNAL_UPDATE` action absorbed all three `MERGE_*` types;
   the plan wait rides `plan.created` (90s cap deleted), queue
   transitions surface as the overlay's "agent working" line and a
   StatusBar review-job chip (both noted symptoms closed), and the
   delivered/replies/watching surface is one snapshot fetch per worktree
   refreshed by stream events — `useDeliveredPolling`'s 2s interval and
   `PlanProvider`'s bounded poll are gone. Amendments recorded at
   sign-off and during the build live in the step-8 plan doc (one
   `interaction.upsert` event; `presence.changed` added to §4.3 (replaced
   by `capability.changed` in step 9); wire
   shapes per fetch path; channel-path binding at subscribe). §4.4
   optimistic insert/clientNonce stayed out of scope.
9. **Capabilities, quiz, guards, polish** — `Capability` context; quiz
   tables/UI; React-free-core ESLint + test guard; AGENTS.md deployment-modes
   update per D2.
   **Done 2026-09-29** (`feat/migration-step9-capabilities`; decisions and
   commit shape in
   `docs/superpowers/plans/2026-09-28-migration-step9-capabilities.md`;
   subsystem note in `docs/concepts/capabilities.md`).
   Capabilities: `GET /api/capabilities` serves the base set, fetched by
   `ServerHealthGate` before mount and on its heartbeat; the client
   narrows by ChangeSet source; `CapabilityProvider` exposes the
   effective set and consumers hide. `capability.changed` for `ai.mcp`
   **replaced** step 8's `presence.changed` (with a subscribe-time
   snapshot frame), which took `watching` off the replies wire and out of
   `useDelivered`. Deleted along the way: `GET /api/definition/
   capabilities` and its client types (the def chip reads the context),
   and `useWorktreeLoader`'s own `/api/health` probe with the Welcome
   drop-zone layout it selected.
   Quiz: dark since step 7, revived on server data — questions on the
   plan row (v14 `plans.questions_json`), answers in `quiz_responses`
   keyed by plan, served through the progress snapshot; localStorage
   snapshot v12 keeps only the quiz's `active`/`asked`, keyed by plan.
   Amendments to the design source, decided at sign-off: key set trimmed
   to `lsp.typescript | lsp.php | ai.mcp | picker.directory` (§1.4 —
   runner/python/quiz keys had nothing to compute them); `Capability`'s
   unavailable variant carries `setup?` (§1.4); `capability.changed`
   reaches a provider through the stream callback, not
   `APPLY_EXTERNAL_UPDATE` (§14); no `quizzes` table (§3.1) and answers
   ride `/api/progress` (§4.1); **no rule-based quiz floor** — a quiz
   with no agent connected was rejected, not deferred (§12);
   `acceptableAnswers[]` became a single `expectedAnswer`, renamed from
   `claudeAnswer` because the product is neutral to which AI posts (§12);
   `Question.target` is an `Anchor` as §12 says, with the block `origin`
   derived client-side from a wire shape that omits it. Recorded during
   the build: `GET /api/plans` also returns the visible `quiz`, because
   the latest plan is usually a rule floor that carries none.
   Not done here: the in-app browser pass (the build sandbox cannot bind
   localhost) and the Playwright quiz journey, which has mocked a dead
   endpoint since step 7 — both listed in the step-9 plan doc.
10. **Agent-connection ergonomics** — noted 2026-09-28, the first real use
    from a second repo. The channel is the worktree path and
    `shippable_wait_for_work` binds to the agent's cwd, which makes two
    silent failure modes easy to hit:
    - **Wrong directory.** The reviewed changeset came from a nested
      `.claude/worktrees/<x>` worktree, but the agent session runs in the
      parent repo. Comments queue on the worktree channel, the agent polls
      the parent path, nothing ever matches — jobs sit `pending` forever
      and neither side shows an error. The server can detect exactly this
      (it sees both the queue rows' `channel_path` and the paths being
      watch-polled) and should push a mismatch nudge over the step-8
      stream: "agent watching `/a`, but this changeset's comments queue on
      `/b` — run the agent there, or ask it to watch that path."
      `wait_for_work` could warn symmetrically when its resolved channel
      matches no known changeset channel but a parent/prefix of one does.
    - **Project-scoped install.** The panel's install affordance emits a
      bare `claude mcp add shippable -- …` (`resolveInstallCommand`,
      `server/src/mcp-status.ts`), which is project-scoped when run inside
      a repo — the registration doesn't follow the user into worktrees or
      other repos. The generated command should carry `--scope user`.
    Both are nudges, not new machinery: the connect instructions in the
    Agent context panel and plan overlay already exist and should name the
    exact worktree path the active changeset's channel expects.

Steps 1–4 are order-flexible; dependencies as noted.

## Decision — intent vocabulary (2026-07-14; amends v1-architecture §1.2)

`ResponseIntent = "accept" | "reject" | "respond"`. The spec's two-verdict
vocabulary gains one neutral reply intent; everything else in §1.2 stands.

- **Why.** With verdicts only, any reply that exchanges information — an agent
  answering "why does `validateToken` return null?", a human posting "fixed in
  abc123, look again" — has no honest intent. Forcing a ✓/✗ label on
  non-verdict replies corrupts the verdict record, which is the data this tool
  exists to produce. `respond` is the honest label for both.
- **The forcing function moves, it doesn't disappear.** Clean accept/reject
  existed to force decisions. That now lives in *resolution semantics*: a
  thread rooted in a `blocker` (or any AI finding) counts as **unresolved
  until a verdict reply exists** — `respond`s never resolve it, `n`/`N`
  navigation and the sign-off surface keep counting it. `question`-rooted
  threads resolve by being answered. Pressure stays; dishonest labels go.
- **Unchanged:** the ask⇔code / response⇔interaction biconditional. Asks
  (`comment | question | blocker`) still cannot anchor on interactions — an
  ask is a claim about code and must carry its own code anchor (the
  evidence-mandatory rule). If a mid-thread message needs its own position,
  it is a new ask on code, not a reply. `respond` was chosen over widening
  replies to the full ask set precisely to keep claims anchored and
  intent-keyed projections free of anchor-type conditionals.
- **Encoded now:** `web/src/primitives/interaction.ts` carries the widened
  union as of this branch (step 1), so later steps build on the decided shape.
- **Step-5 remap targets:** `request → comment`, `ack → accept`, historical
  asks-on-interactions → `respond`.

## Decision — explicit role header (2026-07-15; amends v1-architecture §13)

§13 has role implied by route (`/api/agent/*` ⇒ `'ai'`, everything else ⇒
`'human'`). Step 3 landed an explicit `X-Shippable-User-Role` header instead —
`identityFrom` reads it and defaults to `'human'` when absent — because the
MCP subprocess already sends both headers on every call and a route-implied
rule would need every current and future agent route enumerated to stay
correct. First-sight role is sticky (`user-store.ts`'s upsert never updates
`role` on conflict), so a later request can't flip it either way.

`interactions.author_id` landed as the expand column: nullable, populated
from the resolved request identity on write, untouched on conflict so a
re-sync without headers can't clear it. Old rows read back `null`. Contract
(backfill or NOT NULL) is a step 5/6 decision, not this step's.

## Decision — author integrity on upsert (2026-07-16)

One identity must never rewrite another identity's row. Nothing legitimate
needs it: the web client mirrors only rows it authored
(`useInteractionSync`'s `shouldMirror`), and the MCP path writes only agent
rows. Today's `POST /api/interactions` allows it purely by omission — the id
is client-supplied and the conflict clause trusts the caller, overwriting
`body`/`author` while preserving `author_id`. Enforcement landed on this
branch (pulled forward from step 5 at review): `POST /api/interactions` 409s
an upsert whose resolved identity differs from the row's non-null
`author_id` — a headerless request counts as a different identity. Rows
whose `author_id` is null (pre-identity data, or a headerless write) adopt
the first identified writer rather than staying unowned forever.

## Decision — role vocabulary (2026-07-16)

Unify, don't map. `users.role`'s `human | ai` is the vocabulary; the legacy
`interactions.author_role` values remap in step 5's migration
(`user → human`, `agent → ai`).

## Decision — changeset id scheme (2026-07-20)

Persisted ids keep the client's existing `wt-*` scheme (`wt-<sha12>` /
`wt-range-…`), now minted server-side and returned in the response — not
§1.3's `worktree:{workdir}@{identifier}` derivation. Changeset identity is how
a reload re-finds its review: switching schemes orphans every prior review on
next load — comments fetched under the new id miss the old rows, and
localStorage read-lines/sign-offs reset. There's no natural "new reviews
only" boundary without a remap or a dual-read bridge, and the cutover is
cheaper after this step than during it: `source_json` preserves workdir,
identifier, and range inputs for exactly this purpose, so old→new becomes a
pure SQL pass over everything ingested post-step-4, plus a one-time client
localStorage key remap. Pre-step-4 interaction rows mostly lack a workdir and
are equally unmigratable now or later, so they stay unmigrated.

Contract step, scheduled for step 5: extend `deriveChangesetId` to cover
range/dirty forms, SQL-remap `changesets.id` and `interactions.changeset_id`
from `source_json`, and ship the client localStorage key remap on first load.

Also decided here: the branch-switch guard. A parent link means "new
revision of the same work" — `persistIngestedChangeset` drops it at ingest
when the named parent's stored branch differs from the fresh load's branch,
even though the client always sends its current changeset id as the parent
on refresh.

## Open questions (decide before step 5)

- **`unack` remap. Decided 2026-08-20, as the candidate rule:** historical
  `unack` rows migrated to `respond` (v9), and a `respond` *after* a verdict
  withdraws it — `deriveCurrentResponse` rolls up the latest surviving
  verdict per author, and the acknowledge toggle writes append-only
  `accept`/`respond` pairs.
- **Role correction path.** `users.role` is first-sight-sticky and the
  headers are unauthenticated, so a wrong first claim (buggy script sending
  `-Role: ai` with a human's id, or vice versa) is permanent — there is no
  correction path, not even manual. Not exploitable on a single-user
  127.0.0.1 bind: anyone positioned to squat a role can already edit the
  SQLite file directly. It becomes real exactly when localhost stops meaning
  "just me" — forwarded ports to shared dev hosts, or multi-user v1.x —
  where a pre-claimed id would mislabel a person's comments with the agent
  badge forever. Decide alongside §18's real-auth work; a manual
  `UPDATE users SET role` escape hatch may be enough until then.
- **Header boundary width.** Only `apiClient`'s three helpers send the identity
  header today. ~15 web modules still call raw `fetch` — harmless right now
  because all interaction writes route through `apiClient`, but don't assume
  full coverage without checking call sites first.

## Noted for steps 5/6 (accepted costs, not blocking)

- `upsertUser` fires a SQLite write on every identified `/api/*` call purely
  to bump `last_seen_at` — including every poll of the MCP watch loop.
  Throttle per-id if it ever shows up in profiles.
- The MCP subprocess mints a fresh agent id per process, so every restart
  inserts a `users` row that's never referenced again. Unbounded by design in
  the expand phase; GC (or subprocess id persistence, §18) needs a home in
  step 6.
- Changeset ingest runs web's `parseDiff`, whose regex code-graph pass is
  computed and discarded per ingest — accepted (Q-I1), revisit only if
  profiling complains.

## Data migration

The one-shot's "drop all prototype data at merge" is replaced by per-entity
moves through the existing migration framework. Each entity either migrates or
consciously starts empty as a last resort, announced as one release-note line per step.
