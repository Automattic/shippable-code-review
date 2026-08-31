# Migration step 5 — interaction model cutover

Status: **all nine commits complete 2026-08-20; both merge gates executed.**
The nine socket-binding server suites ran out of sandbox 2026-08-24 (9 files,
267 passed), and the in-app browser pass ran 2026-08-31 against the dev
servers — all five checklist items verified (results under the checklist).
Branch `feat/migration-step5-anchors`, cut from `feat/migration-step2-progress`
at `d53cc8c`.

Authority: `docs/plans/v1-incremental-migration.md`. Where it carries a dated
decision, that wins over `product-analysis/v1-architecture.md`, which it amends
in place.

## What success looks like

A comment knows what it's attached to as typed data, not a parsed string; the
intent and role vocabularies are the ones v1 actually uses; a changeset keeps
its identity across range and dirty loads; and a blocker stays visibly
unresolved until somebody renders a verdict.

## Goal + non-goals

**Goal.** All five workstreams the plan schedules for step 5, on one branch.

**Non-goals.**
- **v8 seed bridge removal — blocked.** The plan puts it here "after one
  release of coexistence"; `v0.1.6` (2026-07-16) predates step 2, which is
  still unmerged. Removing it now strands review progress for anyone upgrading
  from v0.1.6 whose only copy lives in `localStorage["shippable:review:v1"]`.
  Five-line deletion once a release ships with step 2 in it.
- Recents off embedded ChangeSets; prompts into the server `prompts` table.
  Listed under the same step, unrelated work.
- `symbol` anchors; context re-anchoring / FNV fingerprinting (primitives plan
  defers to phases 6 and 9). Display-name resolution (deferred from step 3).

## Already decided — implement, don't relitigate

| Decision | Source |
|---|---|
| `request → comment`, `ack → accept`, historical asks-on-interactions → `respond` | plan `:137` |
| `ResponseIntent = accept \| reject \| respond`; primitives already carry it | plan `:112-135` |
| Roles unify to `human \| ai`; remap `user → human`, `agent → ai` | plan `:169-173` |
| No `hunk` anchor — "once parsed, ranges are sufficient" | arch `§1.1:39` |
| No `threadKey`, `target`, or `parentId` — anchor is the sole positioning field | arch `§1.2:101-102` |
| Asks root on code/changeset; responses root on an interaction | arch `§1.2:90-91` |
| Changeset ids keep the `wt-*` scheme | plan `:176` |

## Decided in this session (2026-08-04)

- **`unack` → `respond`**, `ack` → `accept`. The ack/unack toggle becomes
  accept/respond. Closes the plan's open question at `:200-206`.
- **Mixed-side block selections anchor to the head sha**, with the deleted
  lines treated as context. A selection spanning a `-old`/`+new` pair covers
  lines that co-exist in no single file version; `LineSelection` is
  `{hunkId, anchor, head}` over the unified `hunk.lines` (`types.ts:249`), so
  this is the common case, not an edge. No §1.1 amendment — flat `lo`/`hi`
  stands, and the **origin sha disambiguates the side**: del-line comments and
  deletion-only hunks (`@@ -1,3 +0,0 @@`, real: `parseDiff.edges.test.ts:122`)
  anchor to the base sha, everything else to the head.
- **There is one AI role, not two.** Verified: nothing outside tests produces
  `authorRole: "ai"` — every producer sets `agent` (`state.ts:1383,1427,1446,1467`,
  `agent-queue.ts:398,410`), and the only `"ai"` readers are
  `interactions.ts:153,161` and `ReplyThread.tsx:71`. The live AI path is MCP,
  already sending `X-Shippable-User-Role: ai` (`mcp-server/src/handler.ts:14`).
  So `user | ai | agent` collapses to `human | ai` with no information loss.
- **Migrated rows get synthesised checks.** Pre-checks agent rows can't satisfy
  `validateInteractionWrite`'s complete-`Checks` requirement. Backfill every
  `CheckKey` as `{result: "no", note: "migrated from pre-checks data"}` and
  `rationale: "migrated"`. **"no", not "yes"** — this product's whole premise is
  evidence over claims, and a synthesised "yes" would be a fabricated one.
- **`author_id` backfill collapses to two identities.** Human-authored rows →
  the single local human user; AI-authored rows → one canonical AI user. Note
  this also absorbs the plan's `:225-228` concern that MCP mints a fresh agent
  id per process, leaving orphan `users` rows — for attribution purposes they
  collapse here rather than waiting for step 6's GC.

## The five workstreams

### 1. Anchor cutover

Seven live threadKey kinds (`types.ts:710-717`) → `Anchor`:

| threadKey | → Anchor |
|---|---|
| `user:<hunk>:<lineIdx>:<id>` | `block` lo=hi, origin from payload |
| `block:<hunk>:<lo>:<hi>:<id>` | `block` lo..hi, origin from payload |
| `userFile:<fileId>:<newNo>` | `block` lo=hi (already file coords) |
| `blockFile:<fileId>:<lo>:<hi>` | `block` lo..hi (already file coords) |
| `note:<hunk>:<lineIdx>` | `block` lo=hi, origin `committed{changeset sha}` |
| `hunkSummary:<hunk>` | `block` spanning the hunk, same origin |
| `teammate:<hunk>` | `block` spanning the hunk, same origin |
| reply (`parentId`) | `interaction`, resolved via `resolveRootAnchor` |

`payload_json` already carries `anchorPath/anchorHash/anchorContext/
anchorLineNo/originSha/originType` (`interaction-store.ts:32-34`), so
user-authored rows build an origin directly. `authorRole !== "user"` rows are
stripped on persist and regenerated from ingest (`types.ts:583-585`); they take
`committed{sha}` from the changeset they were generated against.

Blast radius ~30 files: `state.ts` (50 hits), `view.ts` (38),
`interactions.ts` (14), `interaction-store.ts` (5), 12 components, the detach
bridge, `agent-queue.ts`'s `renderInteraction`. Contraction turns each into a
compile error — `tsc` enumerates the work.

### 2. Intent remap

Per plan `:137` plus this session's `unack → respond`.
`deriveCurrentResponse` (`interactions.ts:222-240`) implements per-author
`unack` cancellation today; with `unack` gone, that logic folds into
workstream 5 rather than surviving.

### 3. Role remap + `author_id` contract

`user → human`, `agent → ai` over `interactions.author_role`, plus the
two-identity `author_id` backfill above.

**Ordering hazard.** `selectIngestSignals` finds annotations via
`authorRole === "ai"` — a filter that matches *nothing* today. The moment
`agent → ai` lands, it starts matching every agent row, so an agent's reply on
a `note:` thread could render as the annotation itself. Workstream 1 rewrites
that function anyway; the role remap must not land before it does. Reflected in
the commit order below.

### 4. Changeset id contract

Per plan `:190-197`:
- extend `deriveChangesetId` to cover range and dirty forms;
- SQL-remap `changesets.id` and `interactions.changeset_id` from `source_json`
  (pure pass over everything ingested post-step-4; pre-step-4 rows mostly lack
  a workdir and stay unmigrated by explicit decision);
- client localStorage key remap on first load.

Riskiest workstream — it rewrites primary keys on two tables. Own commit, own
rollback note.

### 5. Resolution semantics

Per plan `:122-127`. A thread rooted in a `blocker` (or any AI finding) is
**unresolved until a verdict reply exists**; `respond` never resolves it;
`question`-rooted threads resolve by being answered. Drives `n`/`N` navigation
and the sign-off surface. The one workstream with visible behaviour change —
exercise it in the browser before merge, not just in tests.

## Decided in implementation (2026-08-14)

- **Threads are keyed by a minted thread id.** `mintCommentId()` already runs
  at draft time (`ReviewWorkspace.tsx:694,699`) and becomes the trailing `c1`
  segment of a `user:`/`block:` key. Post-contract it *is* the key. Chosen over
  a serialized anchor, which would re-collapse two comments on one line — the
  bug the id segment was added to fix — and over the root interaction id, which
  does not exist yet while a comment is still a draft.
- **Base sha for shaless changesets is `<id>^`.** A pasted diff has no shas, so
  a deleted line and the head line sharing its number produced identical
  anchors and the comment resolved onto the wrong line. Amends §1.1's flat
  `lo`/`hi` only in that the origin of a base-side position on a shaless
  changeset is git parent notation rather than a sha. **Deletable once paste
  support goes** (below).
- **Dirty origins capture their context window at derive time** when the row
  carries none. AI rows are stripped of `anchorHash`/`anchorContext` on persist
  and regenerated from ingest, so they reached the dirty variant — a content
  snapshot — with nothing to weld. A *stored* capture always wins: it is the
  snapshot from when the comment was written. Revisit if ingest turns out to be
  guaranteed to run before any anchor read, which would make the empty snapshot
  unreachable and this unnecessary.

## Decided in implementation (2026-08-14, readers switch)

- **Thread *kind* needed its own field.** `threadKey` encoded three things —
  position, identity, and kind (the `note:`/`hunkSummary:`/`teammate:`/`user:`
  prefix). Anchors replace position and a minted id replaces identity, but kind
  is underivable: an AI annotation and a human comment on the same line anchor
  identically, and on a one-line hunk so does a summary. `ThreadKind =
  annotation | summary | verdict | comment` on `Interaction`, column `kind` in
  v8, derived from the key at the persist boundary for rows written before it.
- **Three-tier position resolution, in this order:** the thread's own block
  anchor → the draft's anchor → the key. A reply's `{type:"interaction"}`
  anchor makes no positioning claim and is skipped past; a *block* anchor
  decides **even when it resolves to nothing** — the thread's position is gone
  and the key's is no fresher, so falling back there invents one.
- **The reload pass has to move anchors, not just keys.** `reloadChangeset`
  rewrites a thread's key to where its content ended up; with readers on
  anchors, leaving the anchor behind renders the thread at its old position.
  The moved anchor's origin is re-derived from the *new* changeset: lo/hi are
  in its coordinates now, and the origin is what says which side they read.
- **Gaps found while characterising readers** (each had zero coverage before):
  - a range comment has never lit the gutter glyph — preserved, worth fixing
    separately;
  - `blockFile:` threads rendered on no surface at all; anchor routing puts
    them on the file-line surface, where the `userFile:` ones already were;
  - `selectIngestSignals` read across every changeset, not the one on screen.
- **Still key-shaped, and can only go at contract:** the `commentThreadSpan`
  key fallback; `firstTargetForKey`/`replyTarget` (they compute `target`, which
  contract deletes); `reloadChangeset`'s own `rekey`. **Drafts are done** — see
  below.
- **A persisted draft carries its own anchor** (snapshot v10). A draft is a
  comment that hasn't been sent, so it is positioned the way a comment is:
  `drafts` is `key → {body, anchor}` and the load-time prune resolves the
  anchor rather than parsing the key. Considered and rejected: making drafts
  memory-only (they would stop surviving a refresh, and batched GitHub-style
  review would want them back as first-class objects), and keeping the map
  string-shaped with no prune (it grows for the life of the browser profile).
  Reading v9 still works — a draft string becomes a body with no anchor.
  This also fixed two live bugs in `replyKeyTargetsValidHunk`: it stripped
  only the trailing segment, so `user:<hunk>:<lineIdx>:<id>` compared as
  `<hunk>:<lineIdx>` and **every user comment draft was dropped on load**;
  and it had no file-line case, so a draft on an unchanged line was dropped
  every time as well.
- **Socket suites cannot run in the agent sandbox.** `listen EPERM` on
  127.0.0.1, so all 7 HTTP-binding server suites (60 tests, including
  `interaction-endpoints.test.ts`) time out at 10s. They need a run outside it;
  everything else — server typecheck, 570 server unit tests, the web suite,
  lint, build — is green.

## `target` cannot be deleted at contract (2026-08-17)

Attempted and reverted. `target` is not redundant with the anchor, and not
redundant with the intent either.

Two rows are indistinguishable without it:

| row | `target` | `intent` | anchor |
|---|---|---|---|
| ack on an AI annotation — a **reply** | `reply` | `ack` | block, on the annotated line |
| teammate approval — a thread **head** | `block` | `ack` | block, spanning the hunk |

Both carry a response-vocabulary intent and a block anchor. `interactions.ts:192`
reads the second as `verdict: teammate.intent === "ack" ? "approve" : "comment"`,
so the intent is load-bearing there; and `state.ts:465` gives the first a block
anchor because it is positioned on the line it annotates. A predicate over
(intent, anchor) classifies the teammate head as a reply and breaks
`selectIngestSignals` — caught by *projects a teammate approval as verdict:
approve*.

Note this also contradicts `types.ts:682`'s stated validity rule, which says a
`block` target implies an ask intent. The teammate approval head violates it.

**Two ways out, both outside contract:**
1. **Intent remap (workstream 2).** `ack → accept` for the annotation reply,
   and the teammate approval head needs an intent that isn't a response —
   it asserts something about code, it does not answer an interaction. Decide
   this when designing the remap, not before.
2. **Acks root on the annotation** (`interaction` anchor), per arch §1.2:90-91.
   Blocked today: at TOGGLE_ACK time the AI note is not yet a stored
   interaction in `state.interactions`, so there is no id to root on. A stale
   id across reloads would be harmless — nothing positions off a reply anchor —
   but an absent one is fatal.

**Amended commit order.** Contract (3) deletes `threadKey` and `parentId`.
`target` moves to the intent remap (4), which is where its replacement gets
designed.

## Contract needs no data migration (2026-08-17)

`fetchInteractions` already derives `anchor` and `kind` for **every** row it
loads, against the changeset it is loading them for, and `backfillAnchors`
makes that durable. So the client boundary — not a schema migration — is what
guarantees an anchor. A server-side backfill was considered and is unnecessary;
`diff_files.file_json` would have supported one, at the cost of a second copy
of `spanFor`/`originFor`/`parseReplyKey` in the server package.

**What contract actually changes.** `threadKey`, `target` and `parentId` stay
in the DB and on the wire (`StoredInteraction`); they come off the *domain*
type. `fetchInteractions` is the one place that reads them, to derive the
anchor and the thread kind for rows written before the cutover.

**Thread identity needs no re-key either.** Post-contract a thread id is an
opaque string. For a legacy thread, the old `threadKey` *is* that string — it
is unique per thread and simply stops being parsed. New threads take the
minted `c1` id. Nothing has to be rewritten.

**A row whose anchor won't derive becomes detached**, rather than falling back
to a key that names the same missing hunk. That is what `detachedInteractions`
is for, and the key fallback was never recovering anything the anchor couldn't.

**The key fallback is now fixture-only.** Removing `commentThreadSpan`'s
fallback leaves 14 failures, all in `view.test.ts` / `detachBridge.test.ts`
fixtures that build interactions by hand without anchors. The last live path —
an open-but-empty reply composer, which had `anchor: null` until the first
keystroke — is fixed (c0b1094). Deleting the fallback is a fixture-update job,
not a behaviour change; the fixtures should run through `anchorFromInteraction`
the way `anchorEach`/`anchored` already do elsewhere.

## Where this stands (checkpoint 2026-08-19)

Branch `feat/migration-step5-anchors`, pushed through `42cf63e`; local
commits beyond that finish the key-fallback deletions (`0b5643c`..`c18b662`).
Gates on every commit: 1051 web tests, `eslint`, `vite build`, server `tsc`.
Server socket suites can't run in the agent sandbox (`listen EPERM`); they were
run outside it and pass.

### Done

**Commit 1 (expand) and commit 2 (migrate) are complete.** No reader derives a
position from a thread key any more. The readers that moved, in order:
ingest signals · comment rows · full-file threads · drafts · creation stamping ·
sidebar comment counts · gutter glyph · `n`/`N` comment stops · file-line
threads · acked notes · the reload re-anchor pass.

Also landed, each found while migrating a reader:

- **Reload moves anchors, not just keys.** `reloadChangeset` rewrote a thread's
  key to where its content went but left the anchor behind, so a thread that
  survived a reload rendered at its old position. Origin is re-derived from the
  new changeset.
- **Drafts carry an anchor** (snapshot v10, `{body, anchor}`). Fixed two live
  bugs: the key filter compared `<hunk>:<lineIdx>` against hunk ids, so *every*
  user comment draft was dropped on load; and it had no file-line case, so a
  draft on an unchanged line was dropped too.
- **A reply composer is anchored when it opens**, not on first keystroke.
- **The teammate verdict surface is deleted** — nothing produced one; the only
  writer was the Gallery dev-stub fixtures (removed in `4951d92`).
- **`isReply(ix)`** derives head-vs-reply from intent and anchor;
  `target` survives only as its pre-cutover fallback.

**All four key fallbacks are deleted** (`0b5643c`..`c18b662`, 2026-08-19).
`view.ts` no longer imports `parseReplyKey` at all. What the deletion turned
up, in order:

- **`MERGE_PR_INTERACTIONS` was the last producer of anchorless rows** —
  pr-load.ts builds PR interactions server-side with no anchor, so PR review
  comments positioned purely by key. The reducer now stamps position and kind
  on install (`stampPosition`), like every other creation path. Found by
  auditing producers before trusting the fixture list; the neuter-and-run
  experiment only surfaces test dependencies, not runtime ones.
- The eight `commentThreadSpan` fixtures plus six more for the other three
  fallbacks got derived anchors via `anchorEach` (now top-level in both
  `view.test.ts` and `state.test.ts`). Tests asserting a fallback itself were
  flipped to assert the new behaviour: a thread with no block anchor counts
  nothing, seats no stop, lights no glyph.
- The dedup test in `buildCommentStops` would have gone silently vacuous —
  with the fallback gone its anchorless live comment seated no stop, and the
  detached stop alone satisfied the assertion. Anchored, not just kept green.
- The `userFile:` stop fixture named a line *inside* its only hunk —
  a position a real file-line thread can never hold. Renumbered outside.
- Deleted with the parsing they guarded: the commentCount colon-regression
  and malformed-key tests (`parseReplyKey`'s colon handling stays covered in
  `types.test.ts`).

Still parsing keys, each deliberate: `anchorFromInteraction` (the creation
shim — dies with `threadKey` itself), `threadKindFromKey` (kind fallback for
pre-cutover rows), `reloadChangeset`'s re-key pass, and `selectAckedNotes`'s
no-changeset branch.

**Contract is complete** (`f2072dd`, 2026-08-19): `threadKey`, `target`, and
`parentId` are gone from the domain `Interaction`. The thread's id is the map
key it is filed under; position and reply-ness live on the anchor. Decisions
made there:

- **The wire still carries all three.** The server requires `target` on POST
  and the agent queue formats `target`/`parentId` into agent messages, so
  `upsertInteraction(ix, threadKey, cs)` derives them at the boundary:
  response intent or interaction anchor → `reply` (+ `parentId` from the
  anchor), multi-line block anchor → `block`, else `line`. No caller plumbing.
- **`fetchInteractions` returns `{threadKey, interaction}` pairs** and reads a
  stored reply's `parentId` into an interaction anchor. `backfillAnchors`
  takes the pairs.
- **Reload restamping must skip replies** — their interaction anchor is the
  link to what they answer. The old `parentId` guard in
  `anchorFromInteraction` had been doing this silently; the existing reload
  test caught its loss.
- Deleted with the fields: the reducer's `isValidInteractionPair` guard (the
  invalid pair is no longer expressible), `firstTargetForKey`/`replyTarget`,
  and `isReply`'s target fallback.
- `server/src/github/pr-load.ts` builds the contracted shape; the thread key
  rides only as the `prInteractions` record key.

**Contract verified end to end** (2026-08-20): all nine socket suites were
re-run outside the sandbox after the contract commit — 267/267, including
`db/interaction-endpoints.test.ts` (44), which exercises the POST validation
path now fed by *derived* `target`/`parentId`.

**Commit 4 (intent remap) is complete** (2026-08-20). The v1 vocabulary —
`AskIntent = comment | question | blocker`, `ResponseIntent = accept | reject
| respond` — is now the only one, across web, server, and mcp-server. The
schema migration is **v9**, not the v7 the plan predicted: expand took v7
(`anchor_json`) and the kind column took v8. Decisions made here:

- **The blanket `ack → accept` remap was wrong for agents.** The reviewer's
  toggle-ack acknowledges a finding — that is `accept`. The agent's ack was
  documented as "saw it, no commitment either way" — mapping that to `accept`
  would fabricate a verdict, the same trap the synthesised-checks decision
  avoids. The v9 migration splits on `author_role`: `user` acks → `accept`,
  everything else → `respond`. Asks on reply targets → `respond` (before the
  `request → comment` pass, so request-replies land on `respond`).
- **Replies now carry `respond` at creation.** `handleSubmitReply` writes
  `head ? "respond" : "comment"` — a message into an existing thread is a
  response, the first message on a fresh thread is its ask. Matches the
  ask⇔code / response⇔interaction rule by construction.
- **The acknowledge toggle writes `accept`/`respond`** (per the 2026-08-04
  decision); `isAckedByMe`/`selectAckedNotes` read the author's latest
  *response* intent and count only `accept` as acked. Consequence: a text
  reply (now `respond`) after an accept reads as withdrawing it. Defensible —
  revisit at resolution semantics (commit 8) if it grates.
- **`currentResponse` is now a verdict rollup.** `deriveCurrentResponse`
  skips `respond` the way it used to skip `unack`; a thread with only
  responds resolves to null. This is the shape commit 8 builds on.
- **`warning` severity now rides only `blocker`.** With `request` gone,
  `intentToSeverity` demotes historical request rows (migrated to `comment`)
  to info. Consequence of the decided `request → comment` remap; agents that
  mean "must fix" say `blocker`, everything else is a comment.
- **Bodyless writes are `accept`/`respond`** (the toggle's rows), replacing
  the ack/unack exemption in the interactions POST validation.
- The agent reply endpoint and MCP tool now accept `accept | reject |
  respond`; tool descriptions updated (respond = an answer or anything with
  no commitment either way; comment absorbs the non-blocking change request).

**Commit 5 (role remap + `author_id`) is complete** (2026-08-20). One role
vocabulary — `human | ai` — across web, server, and the DB, via the **v10**
migration. Decisions made here:

- **`isIngestHead(ix)` is the discriminator the collapse required.** Four
  readers used `agent` vs `ai` to tell the dialogue agent from the static
  pipeline; post-collapse the ingest head is structural: the one non-reply
  row on a thread of kind annotation/summary. Switched: ReplyThread's
  don't-render-twice filter (now "ingest-kind thread → replies only"), the
  sidebar comment counts, `selectIngestSignals`' head find (an agent reply
  alone on an annotation thread must not render as the annotation — the
  plan's original ordering hazard, now pinned by a test), the agent-row
  split in `reconcileAgentInteractions`, and `agentStartedThreads`.
- **v10 backfill rules.** `author_role`: user → human, agent → ai. Human
  rows with a null `author_id` take the latest-seen human users row (none
  exists → stays null; nothing is fabricated). Every AI-authored row
  collapses to a canonical `shippable-ai` users row, created by the
  migration when needed — this absorbs MCP's fresh-id-per-process orphans
  for attribution. Former agent rows gain synthesised checks (every
  CheckKey `{result: "no", note: "migrated from pre-checks data"}`) and
  `rationale: "migrated"` where absent, in payload_json, while the role
  still says `agent`.
- `postAgentInteraction` writes `ai`; `listAgentReplies` selects
  `author_role = 'ai'` — safe because static-pipeline rows are never
  persisted, so a stored ai row is the dialogue agent's.
- The socket suites carry the updated vocabulary but still need their
  out-of-sandbox run.

**Commit 6 (`deriveChangesetId` extension) is complete** (2026-08-20).
Grounded in §1.3 before changing anything: dirty identity is *meant* to be
content-addressed — "identifier is the commit sha, or computed identifier in
case of uncommitted changes"; reload creates a new ChangeSet linked by
`parentChangesetId`, and carry-forward moves progress. So the defect was
form, not stability:

- A dirty view's `dirty:<hash>` sha fell through the plain branch as
  `wt-dirty:123456` — a colon in the id and six hash chars. Now
  `wt-dirty-<hash12>`.
- A range over a dirty tree sliced the raw sha into `wt-range-<from7>-dirty:1-d`
  — one hash character of identity. Now `wt-range-<from7>-<hash7>-d`.
- Ids stay opaque everywhere (verified: nothing outside the derivation
  parses `wt-*`), so commit 7's SQL remap from `source_json.identifier` —
  which stores the full `dirty:<hash>` — is what re-points old rows.

**Commit 7 (changeset-id remap) is complete** (2026-08-20). The **v11**
migration recomputes each changesets row's id from `source_json` under the
extended derivation and re-points every referencing table —
`parent_changeset_id`, `diff_files`, `interactions`, `read_lines`,
`sign_offs`, `reviewed_changesets`. Decisions made here:

- **The derivation is inlined in the migration, not imported.** A migration
  is a historical record; calling the live `deriveChangesetId` would let a
  future edit silently change what v11 did.
- **Interactions with no changesets row stay unmigrated** (pre-step-4 rows:
  no source_json to recompute from) — the plan's explicit decision. A
  collision with an existing id also leaves the row untouched.
- **The client localStorage key remap is vacuous and was not written.** The
  plan scheduled it when a wholesale scheme switch (wt-* →
  `worktree:{workdir}@{identifier}`) was on the table. Decided outcome: wt-*
  stays, so only the *dirty-form* ids changed — and client-side nothing
  durable keys on those: progress moved to the server in step 2, drafts
  position by anchor since v10, and recents (the one store embedding old
  ids) can't recompute the new form (the old id holds six hash chars, the
  new needs twelve) and is documented as "nice-to-have, never load-bearing".
  A stale dirty recent re-loads fresh from its worktree source.

**Commit 8 (resolution semantics) is complete** (2026-08-20). The forcing
function lives in `threadResolution(list)` (interactions.ts):

- **blocker-rooted, or rooted in any AI finding** → unresolved until the
  verdict rollup (`deriveCurrentResponse`) is non-null. `respond` never
  resolves; a respond *after* a verdict withdraws it and reopens the thread
  (the acknowledge toggle writes exactly that pair).
- **question-rooted** (either author) → resolved once any reply exists — an
  AI question genuinely asks the human something; answering it is the
  resolution, chosen over the AI-finding rule when both could claim it.
- **human comment threads** → `"none"`: no resolution pressure, ever.

Where it drives behaviour: `buildCommentStops` skips *resolved* threads —
n/N walks unresolved findings and every human conversation, and an accepted
AI note finally drops out of the walk (it never did before). The StatusBar
gains an "N unresolved" cell (`countUnresolvedThreads`, seated-on-changeset
threads only), and the ⇧S sign-off nudge holds until the count reaches zero
— it points at n/N instead. Sign-off itself is not hard-blocked; nothing in
the plan asked for that.

**Commit 9 (docs) is complete** (2026-08-20). `docs/architecture.md`'s
interactions section now describes the post-cutover model (opaque thread
ids, anchors, `kind`, the new vocabularies, thread resolution);
`docs/concepts/ai-annotations.md` and `review-state.md` follow;
`docs/plans/v1-incremental-migration.md` marks step 5 done with its
residuals and resolves the `unack`-remap open question as the candidate
rule.

### Outstanding before merge

- **Browser pass** (dev server required; the sandbox can't bind ports): the
  AI-note path that went live at the role remap, and the resolution
  behaviour — the plan wants both exercised in the app, not only in tests.
  Checklist below. The client↔server seam it would exercise is already
  executed in-sandbox: `step5-roundtrip.inject.test.ts` runs the *real web
  client* (`upsertInteraction`/`fetchInteractions`) against the *real
  server handlers* by bridging fetch into the inject harness — derived
  wire fields stored, anchors and reply `parentId` round-tripped, the
  toggle's bodyless pair persisted and read back. What the in-app pass
  adds on top is the rendered surface, which the jsdom component tests
  cover with the real reducer.
- **Socket suites** (nine files, `listen EPERM` in the sandbox): re-run
  outside it against the post-`f2072dd` commits — they carry the updated
  vocabulary and expectations:
  `cd server && npx vitest run src/index.test.ts src/identity-flow.test.ts src/mcp-status.test.ts src/auth/endpoints.test.ts src/changeset-persist-flow.test.ts src/db/interaction-endpoints.test.ts src/progress-endpoints.test.ts src/progress-flow.test.ts src/stats/endpoints.test.ts`
  The step-5 endpoint deltas themselves are already integration-verified
  in-sandbox: `step5-vocabulary.inject.test.ts` drives the real
  `createApp()` request listener with synthetic streams — same production
  routing, one layer below the socket — covering the intent/role
  vocabulary, the bodyless accept/respond rule, the (target, intent) pair,
  the agent reply intents, and the `ai` author role on stored agent posts.
  The TCP rerun is a confirmation pass, not the only coverage.
- The step's pile items that were never this branch's work: v8 seed bridge
  removal (blocked), recents off embedded ChangeSets, prompts table.

### Browser pass checklist

**Executed 2026-08-31** on `wt-a6863bd09690` (this worktree's own diff), with
an AI note seeded through the production `POST /api/interactions` upsert and an
agent thread posted through `POST /api/agent/replies`. All five items passed:
the note rendered anchored at its line (✦ marker, "AI concerns" panel, jump);
the agent's ask stayed the thread head with its ❓ glyph while the agent's
`respond` reply rendered below it with ↩; `a` wrote the bodyless
`accept`/`respond` pair (confirmed in SQLite) and flipped the acked state and
the "N unresolved" cell both ways; a resolved question thread correctly did not
count as unresolved while the verdict-less AI note did; and a fresh
thread's first message stored `intent: comment, kind: comment` with a block
anchor. (The full-read-coverage ⇧S-nudge branch was not driven by hand — 146
files — it stays covered by `view.test.ts`.) A wire probe of the old `ack`
reply intent returned 400.

With `npm run dev` (web) + the server running, on a worktree changeset that
has AI annotations:

1. **Annotations render** — AI notes appear at their lines with the right
   severity glyph (blocker !, question ?, comment i). This is
   `selectIngestSignals` live under the collapsed `ai` role.
2. **An agent reply never becomes the annotation** — post a reply through
   the MCP tool (or the reply composer) into a note thread; the note stays
   the note, the reply renders in the thread below it.
3. **The acknowledge toggle** — `a` on a note shows ✓ acked and the note
   drops out of the `n`/`N` walk; `a` again reopens it and the stop comes
   back. The stored pair is `accept` then `respond` (check the DB or the
   thread, not just the glyph).
4. **Unresolved count** — with unacked notes present, the StatusBar shows
   "N unresolved"; at full read coverage the hint points at n/N instead of
   nudging ⇧S; acking everything flips the hint to the ⇧S nudge.
5. **A reply carries `respond`** — reply to a comment thread; the reply row
   renders with the ↩ glyph, and a fresh thread's first message stays a
   `comment`.

### Still to exercise in a browser

`selectIngestSignals`'s AI-note path is dormant in production — nothing outside
tests sets `authorRole: "ai"`. It wakes at the `agent → ai` remap, which is why
that remap must land after the anchor cutover. Exercise it there, in the app,
not only in tests.

## Direction: drop pasted-diff support

Decided 2026-08-14, **not step 5 work**. Paste is the only source with no shas,
and it is what forces `<id>^`, the `cs.id` origin fallback, and the shaless
branches in `originFor`/`hunkLineForAnchor`. Removing it deletes all of them.
Own workstream — touches the load modal, recents, `deriveChangesetId`, and the
parse entry points.

## Commit shape

Nine commits, each green:

1. expand: dual-write `anchor_json` beside `threadKey`
2. migrate: backfill anchors; readers switch
3. contract: delete `threadKey`/`target`/`parentId`
4. intent remap + migration
5. role remap + `author_id` backfill *(after 1–3, per the ordering hazard)*
6. `deriveChangesetId` extension
7. changeset-id SQL remap + client key remap
8. resolution semantics
9. plan/docs update — record the step-5 decisions, mark the step done

## Migrations

Step 2 took v6. Workstreams 3 and 4 need real schema work (v7). The anchor
backfill is data-only inside `payload_json` unless `anchor_json` should be an
indexed column — open, and cheap to defer.

## Verification

`npm run states` over `anchor`, `intent`, `interaction`, and `sign-off` before
and after, so the behaviour delta is legible rather than inferred. Full gates
per AGENTS.md: server typecheck, web lint, both suites, web build. Socket
suites need an out-of-sandbox run.
