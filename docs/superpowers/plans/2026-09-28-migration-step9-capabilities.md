# Migration step 9 — capabilities, quiz, guards, polish

Status: **landed 2026-09-29** on `feat/migration-step9-capabilities`.
Subsystem note: `docs/concepts/capabilities.md`. What the build changed
or left undone is recorded at the end of this document. Branch
`feat/migration-step9-capabilities`, cut from `feat/migration-step8-sse`
at `448ce82`.

Authority: `docs/plans/v1-incremental-migration.md` step 9; design source
`product-analysis/v1-architecture.md` §1.4 (Capability), §3b (`ai.mcp`
reports watcher presence), §4.3 (`capability.changed`), §12 (Quiz), §14
(client state), §15 (TUI door, "disabled is worse than absent"); AGENTS.md
"Deployment modes". Deferred items that point here: the step-8 plan's
`capability.changed` non-goal, the step-7 plan's `questions` on
`shippable_post_plan`. Judged against the migration's twofold goal
(simpler + more reliable; clean migration — delete machinery, defer
behavior changes).

## What success looks like

Load a pasted diff and the worktree-only affordances are simply gone — no
greyed-out buttons, no "def: worktree only" chip to hover. Connect an agent
and the AI buttons appear; stop it and the regenerate confirm you left open
closes by itself. When an agent posts a plan with questions, the
comprehension quiz comes back (it has been dead since step 7), and your
answers survive a reload because they live in the server DB with the rest
of your review progress.

## Goal + non-goals

**Goal** — four workstreams, each expand/migrate/contract where a bridge
exists:

1. **Capability context.** Typed `CapabilityKey`/`Capability` (the step-1
   primitive, amended); the server's base set is served by
   `GET /api/capabilities` (§4.1); the client narrows by ChangeSet source; a React context exposes the
   effective set. Consumers hide when unavailable — never render disabled.
   `ai.mcp` replaces `presence.changed` on the step-8 stream as
   `capability.changed`. Boundary-level machinery deleted along the way:
   `useDelivered.watching`/`applyPresence`, the `watching` field on
   `GET /api/agent/replies`, and `useWorktreeLoader`'s own `/api/health`
   re-probe (server presence is assumed — AGENTS.md).
2. **Quiz.** Questions ride `shippable_post_plan` (`questions?`) and are
   stored on the plan row; per-user answers move to a `quiz_responses`
   table served through the progress snapshot; localStorage contracts to
   the two client-only slices (`active`, `asked`).
3. **React-free-core guard.** ESLint `no-restricted-imports` on the five
   core files (direct imports) + a test that walks their transitive import
   closure (today: 16 modules, zero React edges — verified, so the test
   lands green and guards).
4. **AGENTS.md deployment modes** rewritten per D2.

**Non-goals.**

- Step 10 (agent-connection ergonomics), §4.4 optimistic inserts, and the
  follow-ups at the end of the migration plan.
- **Rule-based quiz floor at ingest (§12).** Rejected at sign-off
  (2026-09-29), not deferred: a quiz with no agent connected is a bad
  idea. A rule generator can write a prompt but not the answer the reveal
  step compares against; a quiz whose reveal is blank breaks the "check
  your understanding" framing (`docs/plans/comprehension-quiz.md`). Amends
  §12: a quiz exists only when an agent has posted one.
- MCP-readable quiz responses ("has the human responded?"). No consumer
  asks today; the rows exist, the read tool waits for a use.
- `runner.js` / `runner.php` / `lsp.python` / `quiz.enabled` keys. See
  "Decisions".
- Removal of `/api/plan` + `/api/review` (still the scheduled post-release
  follow-up); `server/src/plan.ts` only loses the question schema, which
  moves to `plan-wire.ts` so both callers share it.

## Data model

### Capability (web/src/primitives/capability.ts, amended)

```ts
export type CapabilityKey =
  | "lsp.typescript" | "lsp.php"   // one per server language module
  | "ai.mcp"                       // an agent is watching the active worktree channel
  | "picker.directory";            // host-native folder chooser (osascript, macOS)

export type Capability =
  | { available: true }
  | { available: false; reason: string; setup?: CapabilitySetup[] };

/** How to make an unavailable capability available — the def chip's
 *  install hint. Same shape as the language modules' recommendedSetup. */
export type CapabilitySetup = { label: string; command: string; notes?: string };

export type Capabilities = Record<CapabilityKey, Capability>;
```

`setup` is the one widening of §1.4's type (decided 2026-09-29): it lets
the def chip keep its install hint from the capability alone, so
`GET /api/definition/capabilities` and the web's `DefinitionCapabilities`
type + `findCapabilityForLanguage` helper are deleted this step rather
than surviving beside the context.

Example base set as `GET /api/capabilities` reports it on a Mac with
`typescript-language-server` on PATH:

```json
{ "lsp.typescript":   { "available": true },
  "lsp.php":          { "available": false, "reason": "intelephense not found on PATH (…)",
                        "setup": [{ "label": "npm (global)", "command": "npm i -g intelephense" }] },
  "ai.mcp":           { "available": false, "reason": "no worktree loaded" },
  "picker.directory": { "available": true } }
```

`lsp.*` reasons come from the existing `unavailableReason(module)` and
`setup` from `module.recommendedSetup`; the key↔module mapping is an
explicit two-entry table in `server/src/capabilities.ts` (module ids are
`ts`/`php`, keys follow §1.4), with a test asserting every `LANGUAGES`
entry has a key. The client needs the inverse for the def chip — which
`lsp.*` key a `file.language` maps to — as a small table in
`web/src/capabilities.ts` (`ts|tsx|js|jsx|typescript|javascript →
lsp.typescript`, `php → lsp.php`), replacing the server-supplied
`languageIds` lists.

### Effective set (client)

`effective = base ∩ narrowing(source)` where the narrowing is a pure
function in `web/src/capabilities.ts` (React-free):

| source / condition | narrows |
|---|---|
| no worktree path (`paste`, or `pr` without a worktree overlay) | `lsp.*` → "load this diff from a local worktree", `ai.mcp` → "AI via MCP needs a worktree changeset" |
| no changeset loaded (Welcome) | `ai.mcp` → "no worktree loaded" |
| base not yet received | every key → "checking capabilities" (the gate fetches before mount, so this window is zero — see wire) |

"Has a worktree path" is today's rule from the def chip
(`currentSource.kind === "worktree" ? path : cs.worktreeSource?.worktreePath`),
computed once in ReviewWorkspace and handed to the provider, the same way
`setActivePlanCs(cs, wtPath)` hands PlanProvider its channel.

### Quiz — `plans.questions_json` (v14 expand) + `quiz_responses`

Questions are part of the plan document: one `shippable_post_plan` call
carries both (§12, §7b), so the row does too. `questions_json` is NULL on
rule plans and on AI plans posted without the field; `[]` when the agent
posted an empty list. Latest quiz = latest plan whose `questions_json IS
NOT NULL`.

```sql
ALTER TABLE plans ADD COLUMN questions_json TEXT;   -- Question[] | NULL

CREATE TABLE quiz_responses (
  plan_id      TEXT NOT NULL,   -- soft reference to plans.id (step-6 precedent)
  question_id  TEXT NOT NULL,   -- Question.id within that plan
  user_id      TEXT NOT NULL,   -- soft reference to users.id
  answer       TEXT NOT NULL,
  self_eval    TEXT,            -- 'got_it' | 'expected_wrong' | 'missed' | NULL
  submitted_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, question_id, user_id)
);
```

Example rows:

```json
{ "id": "p-1790000000000-k3j2h1", "changeset_id": "wt-3fdbe1cc11a7", "source": "ai",
  "questions_json": "[{\"id\":\"q-cs\",\"type\":\"q1\",\"target\":{\"kind\":\"changeset\"},\"prompt\":\"What does this change do end to end?\",\"expectedAnswer\":\"Moves watcher presence onto the capability event…\"}]" }

{ "plan_id": "p-1790000000000-k3j2h1", "question_id": "q-cs",
  "user_id": "3f9c…-romina", "answer": "replaces presence.changed with capability.changed",
  "self_eval": "got_it", "submitted_at": "2026-09-28T15:04:00.000Z" }
```

Upsert on the primary key: submit writes `answer`/`submitted_at`; a later
self-eval updates `self_eval` on the same row. Responses to a superseded
plan's questions stay in the table (the plan row stays too — §15
append-only) and are simply never read again.

`Question` (`id`, `type: q1|q2|q3`, `target`, `prompt`, `expectedAnswer`)
changes in two ways decided at sign-off:

- **`claudeAnswer` → `expectedAnswer`** (2026-09-28). The design is
  neutral to which AI posts the plan, and this commit is the only cheap
  moment to rename — it defines the wire and the column. §12's
  `acceptableAnswers[]` is not adopted: it implies several answers and a
  list UI that doesn't exist.
- **`target` is an `Anchor`** (2026-09-29, §12 as written): questions
  point at code the way everything else does. Client type
  `QuestionTarget = Exclude<Anchor, { type: "interaction" }>` — a
  question is a claim about code, never about a comment (the §1.2
  ask⇔code rule). The `hunk` variant of the old `EvidenceRef`-style
  union goes: agents never see hunk ids (the plan-job envelope carries
  the visible plan, not the parse), so it was unpostable; a `block` with
  head-side line numbers is what an agent reading the diff from disk can
  actually produce, and it is the same `{file, lines}` vocabulary
  `shippable_post_review_comment` already uses.

  **Wire vs domain.** `BlockOrigin` is derived where the diff is — that is
  how agent comments get theirs today (`anchorFromInteraction`), and the
  server would need the web's `ChangeSet` to compute it. So the wire and
  the stored JSON carry `QuestionTargetWire`: the same four variants with
  `origin` omitted on `block`:

  ```ts
  type QuestionTargetWire =
    | { type: "changeset" }
    | { type: "file"; file: string }
    | { type: "symbol"; file: string; symbol: string }
    | { type: "block"; file: string; lo: number; hi: number };  // head-side line numbers
  ```

  PlanProvider turns each into an `Anchor` against the loaded changeset
  when it stores the server plan's questions (`blockAnchorForHunkLines`
  after locating the hunk that holds `hi`; a block outside every hunk
  takes the file-anchored `originFor(…, "head", null)` path, the same two
  cases `anchorFromInteraction` handles). Questions are re-derived from
  the server plan on every load, so nothing stale is ever persisted.

  **Surfacing rules shrink.** Every non-changeset anchor carries `.file`,
  so `eligibleQuestionsForFile` is `target.type !== "changeset" &&
  target.file === file.path` — the three-way `path/hunkId/definedIn`
  switch in `quiz.ts` goes, as does the `hunk` arm of QuizPanel's label
  (`block` labels as `About: <file>:<lo>-<hi>`).

The Zod `QuestionSchema` is written fresh in `plan-wire.ts` for the new
shape. `server/src/plan.ts` is not touched: its schema serves only the
deprecated `/api/plan`, which nothing on the web calls since step 7 and
which is already scheduled for deletion.

### ReviewState.quiz — in memory unchanged, snapshot contracts

The reducer's `QuizState` (`questions`, `answers`, `active`, `asked`) and
every quiz action stay as they are. What changes is where each slice comes
from and what persists:

| slice | source after step 9 | in localStorage v11 |
|---|---|---|
| `questions[csId]` | the server plan (`ServerPlan.questions`) via PlanProvider → `STORE_QUESTIONS`, exactly as before step 7 | no |
| `answers[qId]` | `GET /api/progress` snapshot → `APPLY_SERVER_PROGRESS.quizResponses`; writes mirrored by `useProgressSync` | no |
| `active` | client | yes |
| `asked` | client | yes |

localStorage snapshot v10 → v11: `quiz: { active, asked }`. A v10
snapshot hydrates `active`/`asked` and drops the rest (answers already in
localStorage are prototype data that consciously starts empty — one
release-note line, per the plan's data-migration rule).

*Amended 2026-10-13:* `questions[csId]` is `{ planId, questions }` and
`answers`/`asked` key by `planId:questionId` (`quiz.ts` `quizKey`) — ids
are only unique within one post and both slices are shared across
changesets. Snapshot v12; a v11 `asked` was unscoped and is dropped on
load.

## Wire shapes

- **`GET /api/capabilities`** → `Capabilities` (§4.1). `/api/health` is
  untouched — liveness and DB status only. `ai.mcp` in this body is always
  `{available:false, reason:"no worktree loaded"}`; the per-channel value
  rides the stream (next bullet). `ServerHealthGate` fetches it after
  health succeeds and before children mount (alongside `hydratePrefs()`),
  and refetches it on its existing 30-second heartbeat tick so the static
  keys refresh mid-session (an LSP binary installed while the app is open
  shows up within 30s; no filesystem watcher). Two local requests per
  tick, by decision.
- **`capability.changed`** on `GET /api/changesets/:id/stream`, data
  `{ key: CapabilityKey, cap: Capability }` (§14's nested shape, not
  §4.3's flattened one — the type is reused as-is). Emitted:
  - **as the first frame after subscribe**, direct to that subscriber (no
    ring id): `ai.mcp` = `isWatching(source.workdir)`. This is the
    snapshot-on-connect that lets `watching` leave the replies fetch.
  - **on every presence flip**, via `emitToChannelPath` where
    `presence.changed` fires today (`markWatchPoll`, TTL expiry).
  - `presence.changed` is deleted, not aliased (no shim).
- **`GET /api/agent/replies`** → `{ replies }` (the `watching` field goes).
- **`POST /api/agent/plans`** body gains `questions?: Question[]` with
  `target: QuestionTargetWire`; validation: ids unique within the post,
  `prompt`/`expectedAnswer` non-empty, `target` one of the four variants,
  `block` with `1 ≤ lo ≤ hi`. *Amended 2026-10-13:* a target naming a
  file the changeset doesn't hold is rejected (400, naming each question
  and file). The first design stored it on the reasoning that the client
  never surfaces it; the in-app pass showed what that looks like — a quiz
  counting "0 / 5" that is never asked. Response unchanged.
- **`shippable_post_plan`** gains the optional `questions` input with the
  count rubric from `docs/plans/comprehension-quiz.md` compressed into the
  description (2–10, ≤ files+1, one changeset-level Q1, the rest file-level
  Q1s plus 0–2 block/symbol Q2s) and the four target shapes spelled out.
- **`GET /api/plans`** → `plan` gains `questions: Question[] | null`.
  `plan.created` stream data carries it too (same `StoredPlan` shape).
- **`GET /api/progress?changesetId`** gains
  `quizResponses: Array<{ planId, questionId, answer, selfEval, submittedAt }>`
  for the latest quiz-bearing plan of that changeset (empty when none).
- **`POST /api/progress/quiz-response`** body
  `{ changesetId, planId, questionId, answer, selfEval? }` → `{ ok: true }`;
  identity required like every progress write; 400 on shape, 404 when
  `planId` is not a plan of `changesetId`. `selfEval` alone (no `answer`)
  updates the existing row; 404 when there is none.

## Inputs / outputs + edge cases

**Capabilities**

- `CapabilityProvider` mounts in `main.tsx` inside `ServerHealthGate`,
  seeded from the gate's capabilities fetch (the gate already waits for
  `hydratePrefs()` before mounting children; capabilities are the same
  class of boot data). Each heartbeat refetch re-seeds it. `useCapability(key)`
  returns the effective `Capability`; `useApplyCapabilityEvent()` is the
  stream callback, mirroring `useApplyPlanStreamEvent`.
- **Hide, never disable.** A `<WhenCapable key="…">` wrapper renders
  children only when available, so a flip-off unmounts consumers and any
  dialog rendered inside them. Dialogs whose open-state lives in a parent
  (the regenerate `ConfirmModal`, `showRegenConfirm`) get a one-line
  effect: unavailable → close.
- Consumers switched this step: the Welcome/LoadModal "choose folder…"
  button (`picker.directory` — today it renders on every platform and
  errors on click off macOS); the plan overlay's regenerate/AI-review
  affordances and the `watching` props on `ReviewPlanView`/`Inspector`
  (`ai.mcp`); the def chip and its `canUseServerDefinitions` gate
  (`lsp.*`). The chip becomes a pure consumer of the context: its states
  collapse to worktree-only (narrowing reason), unavailable (reason +
  `setup` in the tooltip), unsupported language (no `lsp.*` key for
  `file.language`), and available. The resolver binary name leaves the
  working-state tooltip; the install hint stays. `/api/definition/
  capabilities`, its handler and tests, `DefinitionCapabilities`,
  `findCapabilityForLanguage`, `fetchDefinitionCapabilities`, and the
  `ReviewWorkspace.test.tsx` mock of it are deleted. `getDefinitionCapabilities`
  itself survives as the function `server/src/capabilities.ts` reads.
- **Welcome with no server-side data:** `useWorktreeLoader.serverAvailable`
  and the drop-zone branch it selects are deleted — after the gate the
  probe can only answer true.
- **Detached windows** receive `watching` through `detachBridge` today; it
  becomes the `ai.mcp` capability value on the same bridge field (rename,
  no protocol change beyond the field).
- **Reconnect/resync:** the first-frame emit repeats on every
  (re)subscribe, so `ai.mcp` is right after a server restart without any
  snapshot refetch. The static keys ride the next heartbeat.
- **Paste changeset:** no stream, no worktree path → `ai.mcp` and `lsp.*`
  narrowed off client-side with the reasons above.

**Quiz**

- PlanProvider stops hardcoding `questions: []`. On `trigger`/`refetch`/
  `plan.created`, `questions: null` keeps the entry's previous questions
  (an omitted field never wipes answered work); `[]` replaces them with
  none (the agent cleared the quiz deliberately); an array replaces them.
  The existing `STORE_QUESTIONS` effect in ReviewWorkspace then works
  unchanged. Server side, the progress snapshot reads responses for the
  latest plan whose `questions_json IS NOT NULL` — the same rule.
- `useProgressSync` mirrors `SUBMIT_QUIZ_ANSWER` and `SET_QUIZ_SELF_EVAL`
  to `POST /api/progress/quiz-response` with the same revert-and-toast
  path as sign-offs (quiz answers are review evidence, like sign-offs;
  not cosmetic like prefs). It needs the plan id → the provider exposes it
  alongside `questions` (`usePlan(cs).planId`).
- Hydration order: `APPLY_SERVER_PROGRESS` may land before
  `STORE_QUESTIONS`; the reducer already tolerates answers for unknown
  question ids (they're dormant until the questions arrive).
- A `block` target whose file is in the changeset but whose lines fall
  outside every hunk still resolves (file-anchored origin) and still
  surfaces on that file's mark — it names unchanged context, which is a
  legitimate thing to ask about. A target naming a file not in the
  changeset is rejected at post time (amended 2026-10-13, above).
- Old `v: 10` snapshot: `active`/`asked` carried, `questions`/`answers`
  dropped, re-written as v11 on the next flush. Anything older boots empty
  (existing policy).
- `server/src/plan.ts` (deprecated `/api/plan`) keeps returning
  `questions` for one more release using the moved schema; nothing else
  there changes.

**Guard**

- ESLint: a config block for `src/{state,parseDiff,types,view,anchor}.ts`
  with `no-restricted-imports` on `react`, `react-dom`, `react/jsx-runtime`.
- Test `web/src/core-react-free.test.ts`: reads the five files, walks
  relative `import`/`export … from` and dynamic `import()` specifiers,
  asserts the closure contains no `.tsx` file and no React specifier.
  Names the bug class: a helper under `state.ts` grows a `useMemo`. Runs
  green today (closure of 16 modules).

## Decisions (recommendations, pending sign-off)

- **Dedicated `GET /api/capabilities`, as §4.1 lists** (decided
  2026-09-29 over my health-payload recommendation). Health stays a
  liveness probe; capabilities are a separate concern, and a second local
  request at boot and per heartbeat costs nothing worth coupling the two
  payloads for. The gate still owns both fetches, so there is no
  hidden-then-shown flash and no new poll.
- **`capability.changed` replaces `presence.changed`; `ai.mcp` is the
  watching flag.** Step 8 added `presence.changed` only because the
  watching flag rode the delivered poll. Two events for one fact is the
  kind of shim the guards forbid. The snapshot-on-subscribe frame lets the
  `watching` field leave `GET /api/agent/replies` and `useDelivered` in
  the same commit.
- **Stream callback, not the reducer.** The migration plan says "add the
  kind to `APPLY_EXTERNAL_UPDATE` / `useChangesetStream`"; I recommend the
  `useChangesetStream` callback only, following the step-8 precedent for
  plan/queue/presence events. Capabilities are not review state
  (`ReviewState` is versioned and persisted; the reducer is React-free
  core), and §14 places them in the server-state cache, which here is the
  provider. `ExternalUpdate` gains no kind.
- **Key set trimmed to what the server computes.** `runner.js`/`runner.php`
  would be constant `true` (the runner is in-browser, works in every
  source — §9), `lsp.python` has no language module, `quiz.enabled` would
  be constant `true` on worktree sources. A flag that can't flip gates
  nothing; keys return when something can compute them. Amends §1.4/§12
  and the step-1 primitive (internal, no shim).
- **Questions on the plan row, not a `quizzes` table.** One post, one
  row, one `plan.created` event; latest-wins already implemented. §3.1's
  `quizzes` sketch also folded answers into the same row as questions,
  which conflicts with §13's per-user `quiz_responses` — that half is
  kept as its own table. Amends §3.1/§12.
- **Answers via the progress snapshot + a progress write**, not §4.1's
  `/api/changesets/{id}/quiz/responses`: the progress endpoints already
  require identity, already hydrate per changeset through
  `APPLY_SERVER_PROGRESS`, and `useProgressSync` already owns
  mirror-and-revert. Amends §4.1.
- **No rule quiz floor. `Question.target` is an `Anchor`, derived
  client-side from a wire shape without `origin`** — see non-goals and
  data model.
- **`Capability` unavailable variant gains `setup?`; the def chip's own
  endpoint is deleted** (decided 2026-09-29 over my keep-it recommendation).
  The only rich field anyone needed was the install hint; carrying it on
  the capability removes a second endpoint, a second fetch, and a
  parallel type instead of leaving them for a follow-up.

## Testing

- Server (inject harness, in-sandbox): `GET /api/capabilities` shape,
  `setup` carried from `recommendedSetup`, and the language-module↔key
  table; `definitions.test.ts` loses its `getDefinitionCapabilities`
  HTTP cases (the function's own tests stay); `capability.changed` emitted on
  `markWatchPoll`/expiry in place of `presence.changed`
  (`sse-emit.inject.test.ts` amended); post_plan `questions` validation
  and storage; v14 migration rewind-safe; `quiz_responses` upsert and the
  progress snapshot read; write endpoint validation/404s.
- **Out-of-sandbox pile (socket):** the subscribe-time `ai.mcp` frame in
  `sse-stream.test.ts`.
- Web (vitest): `narrowCapabilities` and the `file.language → lsp.*`
  table (pure); `CapabilityProvider` +
  `useCapability` against a seeded base and applied events, including
  unmount-on-flip of a `<WhenCapable>` child; `useChangesetStream`
  `capability.changed` → callback (fake EventSource, existing pattern);
  persist v11 round-trip + v10 carry of `active`/`asked`;
  `quiz.ts` eligibility on `Anchor` targets (block inside a hunk, block
  outside every hunk, symbol, file, changeset) and the wire→`Anchor`
  derivation in PlanProvider;
  `APPLY_SERVER_PROGRESS.quizResponses` in the reducer; `useProgressSync`
  mirroring the two quiz actions with revert on failure; PlanProvider
  entries carrying server questions; the React-free-core guard.
- MCP server: `handlePostPlan` forwards `questions`.
- In-app pass in the browser before the docs commit: paste vs worktree
  affordances, agent connect/disconnect closing the regenerate confirm,
  quiz round-trip across a reload.

## Commit shape

Each commit green through server typecheck, web lint, both test suites,
web build (mcp-server suite on commits touching it). TDD, failing test
first.

1. **Spec** — this document, signed off.
2. **`GET /api/capabilities`** — primitive amended,
   `server/src/capabilities.ts`, endpoint.
3. **`capability.changed` replaces `presence.changed`** — emit sites,
   subscribe-time frame, `watching` off the replies wire.
4. **Capability context (web)** — provider seeded by the gate, narrowing,
   `useCapability`/`WhenCapable`, stream callback, `useDelivered`
   contraction; `watching` consumers on `ai.mcp`.
5. **Hide, never disable** — choose-folder on `picker.directory`, def
   chip on `lsp.*` with `/api/definition/capabilities` and its client
   types deleted, regenerate confirm auto-close; `serverAvailable` probe
   and drop-zone branch deleted.
6. **Quiz server** — v14 (`plans.questions_json`, `quiz_responses`),
   `QuestionSchema` into `plan-wire.ts`, post_plan `questions`, MCP tool
   input, progress snapshot + write endpoint.
7. **Quiz web** — PlanProvider carries questions, persist v11,
   `useProgressSync` mirrors answers/self-eval, `APPLY_SERVER_PROGRESS`
   hydrates them.
8. **React-free-core guard** — ESLint block + closure test.
9. **Docs** — AGENTS.md deployment modes per D2, migration-plan step-9
   entry with amendments, `docs/architecture.md` deltas,
   `docs/concepts/changeset-stream.md` event table,
   `docs/plans/comprehension-quiz.md` server-side update, a
   `docs/concepts/capabilities.md` note.

## Open questions

**Data shape**

1. ~~`Question.claudeAnswer` — keep or rename?~~ **Decided 2026-09-28:
   rename to `expectedAnswer`** — Shippable is neutral to which AI posts
   the plan, and the wire-defining commit is the cheap moment.
2. ~~`quiz_responses` keyed by `plan_id` vs `changeset_id`?~~ **Decided
   2026-09-29: `plan_id`** — the quiz is part of the plan document, and
   question ids are only unique within one post.

**Scope**

3. ~~Defer the rule quiz floor and the `Anchor` re-target?~~ **Decided
   2026-09-29.** Rule floor: rejected, not deferred — a quiz with no agent
   connected is a bad idea; §12's "quiz always exists" is amended out.
   `Anchor` re-target: **adopted** — anchors are already how everything
   targets code; wire shape and client derivation in the data model.
4. ~~Trim the key set to four, or keep §1.4's seven with constant values?~~
   **Decided 2026-09-29: trim** to `lsp.typescript`, `lsp.php`, `ai.mcp`,
   `picker.directory`. A key that cannot flip gates nothing; runner keys
   return when a workspace runner (§18) gives them something to compute.
5. ~~`useWorktreeLoader.serverAvailable` + the Welcome drop-zone branch:
   delete now or later?~~ **Decided 2026-09-29: delete in this step** —
   the "server presence is assumed" rule made literal. Verify first (via
   the failing test) that the paste entry point survives the hero swap.

**Edge cases**

6. ~~A regenerated AI plan posted without `questions`: keep or clear?~~
   **Decided 2026-09-29: keep on NULL, clear on `[]`.** The quiz reader is
   "latest plan whose `questions_json IS NOT NULL`"; an omitted field
   never wipes answered work, and an agent clears deliberately by posting
   an empty array. The tool description says so in one sentence.

**Integration**

7. ~~Capabilities on `/api/health` vs a dedicated endpoint?~~ **Decided
   2026-09-29: dedicated `GET /api/capabilities`** — split the concerns;
   two requests to a local server are not worth coupling for. The gate
   fetches both at boot and on its heartbeat.
8. ~~`capability.changed` through the stream callback only, or also
   `APPLY_EXTERNAL_UPDATE`?~~ **Decided 2026-09-29: callback only.**
   Capabilities are not review state; the reducer stays React-free and
   the `ExternalUpdate` union gains no kind. §14's listing is amended.

**UX / behavior**

9. ~~Def chip keeps its detail fetch, or read the capability only?~~
   **Decided 2026-09-29: the middle path** — widen the unavailable variant
   with `setup?`, the chip reads the context alone, and
   `/api/definition/capabilities` + its client types are deleted now.

## Recorded during the build (2026-09-29)

**Amendments to this spec.**

- **`GET /api/plans` also returns `quiz`** — `{ planId, questions } | null`,
  the newest plan that carried questions. The spec had the quiz riding
  `plan.questions` only; but the latest plan is usually a rule floor (one
  lands on every ingest), so after a reload the client would never see
  the quiz that "omitted questions keep the previous quiz" promises.
  `PlanProvider` tracks the quiz apart from the plan entry for the same
  reason.
- **A failed answer write toasts and keeps the text; it does not revert.**
  The spec said "the same revert-and-toast path as sign-offs". A sign-off
  reverts by re-dispatching its toggle; an answer has no toggle, and
  dropping what the reviewer just typed is worse than keeping it for the
  session. The toast says it won't survive a reload.
- **Quiz actions carry `planId`** (`SUBMIT_QUIZ_ANSWER`,
  `SET_QUIZ_SELF_EVAL`). The spec had `useProgressSync` reading the plan
  id from `usePlan`; the sync wrapper lives in `App`, above
  `PlanProvider`, so the action carries what the mirror needs.
- **The capability scope is the workspace root**, not only
  `cs.worktreeSource` — the rule the def chip already used (a worktree
  load's own path, else the worktree a PR overlay sits on).
- **`server/src/plan.ts` gained a local `Question` type.** The spec said
  it would not be touched; it imported the web's `Question`, which
  changed shape. Its behavior is unchanged.
- **No-identity progress writes are 400**, the existing convention of
  `requireIdentity`, not 401.
- **`CapabilityProvider` gained `useCapabilities()`** for the def chip's
  computed key.

**Commit shape as landed.** Nine commits, as planned:
`26d034e` spec · `e7358a3` `GET /api/capabilities` · `8637691`
`capability.changed` replaces `presence.changed` · `2731a8b` capability
context · `7ef3923` hide, never disable · `b580588` quiz server ·
`e47e559` quiz web · `691e430` React-free-core guard · docs.

**TDD, honestly.** Every behavior change has a test that was written
first. The red step was watched for the capability endpoint, the stream
event, the provider, the hide-never-disable consumers, the quiz store and
endpoints, the Anchor-targeted quiz model, and the reducer/provider/sync
changes. It was *not* watched for persist v11, for the `GET /api/plans`
`quiz` field, or for the mechanical fixture migrations — those tests and
their implementation were written in one step.

**Gates.** Web lint, the full web suite (1142 tests at the last code
commit) and the web build were run green at every code commit; server and
mcp-server typecheck likewise. The server suite was run in full at the
commit-2/3 tree and the commit-6 tree, and by affected file otherwise.

**Out-of-sandbox pile** — socket-bound, `listen EPERM` here; run in a
terminal. Two of these were edited in this step; both now pass
out-of-sandbox (see the run notes below):

- `server/src/sse-stream.test.ts` — **edited**: new test for the
  subscribe-time `ai.mcp` frame, and every existing test re-indexed for
  that leading frame.
- `server/src/index.test.ts` — **edited**: the `watching`-on-replies test
  was deleted with the field.
- Unchanged, failing only for the socket: `auth/endpoints.test.ts`,
  `changeset-persist-flow.test.ts`, `db/interaction-endpoints.test.ts`,
  `identity-flow.test.ts`, `progress-flow.test.ts`,
  `stats/endpoints.test.ts`.

**First out-of-sandbox run (2026-09-29, 894 of 902 passing).** It found
two mistakes in tests edited blind, both fixed in the follow-up commit:
`sse-stream.test.ts` reset the agent queue in `beforeEach` right after
`startTestServer` — that reset also closes the DB, so every test in the
file failed at its first insert (the reset moved to `afterEach`); and
`progress-flow.test.ts` (5) still expected a progress snapshot without
`quizResponses`. A second run confirmed both files green on a real
socket (13 of 13), which is also the first real execution of the
subscribe-time `ai.mcp` frame test and the re-indexed stream tests.

**Found in the in-app pass (2026-09-29).**

- *Install commands listed twice.* The `lsp.*` reason reused
  `unavailableReason`, which folds the setup commands into its message,
  and `setup` carried them again. The reason is now one sentence and
  `describeUnavailable` renders reason + setup once.
- *Install commands could be read but not copied.* A tooltip is not
  selectable, and with the old endpoint gone the chip is the only place
  the app shows them. The unavailable chip is now a button that opens
  `CapabilitySetupModal`: one row per option, command, copy button, notes.
  An unavailable capability with no setup stays a plain chip.
- Confirmed in the app: `GET /api/capabilities`, the Welcome layout, and
  the chip turning green after `typescript-language-server` was installed.

**The loader showed a different changeset than the agent saw
(2026-10-01).** Outside step 9's scope, fixed on this branch at the
reviewer's request because it broke the first real quiz. A repo whose
trunk is called `trunk` matched none of the loader's hardcoded base
names, so `branchChangeset` skipped every tracked change — committed and
uncommitted — and showed only the 3 untracked files. The agent, reading
the same worktree from disk, planned and wrote its quiz about the real
work in `lib/`; four of five questions targeted files the reviewer could
not see. The loader now asks git for the remote's default branch
(`origin/HEAD`) before the hardcoded names, and falls back to HEAD when
no base resolves, so uncommitted work is never dropped. Run against that
worktree, it returns 59 files instead of 3.

**Fixed after the pass (2026-10-13),** on the reviewer's call:

- *Quiz targets outside the changeset are rejected* at `POST
  /api/agent/plans` (400 naming each question and file); the MCP tool
  description states the rule. Reverses the "stored, never surfaces"
  decision above.
- *`answers`/`asked` key by plan* (`quizKey(planId, questionId)`), with
  `questions[csId] = { planId, questions }`. A new plan landing over the
  question that is up drops it. Snapshot v12; v11 `asked` is dropped.
- *Self-eval finishes the question.* A Shift+S sequence advances, a
  single closes; before, the panel hid the question but left it active
  until Escape, blocking the next file mark. Re-grading from the list
  leaves whatever is up alone.
- *The panel says when questions are asked* while some are pending and
  none is up.
- *`claude_wrong` → `expected_wrong`*, button "Expected answer's off".
  Schema v15 rewrites stored rows.

**Not done.**

- **The rest of the in-app browser pass.** The build sandbox cannot bind
  localhost, so it is being run by hand. Still to check: paste vs worktree affordances; `choose folder…`
  absent off macOS; the def chip's three states; an agent connecting and
  disconnecting (the regenerate confirm should close); a quiz posted by
  an agent, answered, reloaded.
- **`web/e2e/journey-quiz.spec.ts`.** Stale since step 7 — it mocks
  `/api/plan`, which the web no longer calls, and the old question shape.
  Left untouched rather than rewritten unrun.

**Open, for a decision.** Nothing at the moment.

