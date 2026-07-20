# Migration step 4 — persist changesets

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development
> (or superpowers:executing-plans). Tasks use `- [ ]` checkboxes.
> **Status: APPROVED 2026-07-20 — all open questions signed off as recommended.**

**Goal:** `changesets` + `diff_files` rows written at worktree ingest, with the parent
chain (`parent_changeset_id`) linked on refresh. Purely expand-phase: per-request
recompute stays the serving path; nothing reads the new tables except tests and future
steps. The one wire addition is additive — the changeset response gains a
server-minted `changesetId`, and the request body accepts an optional
`parentChangesetId`.

**Spec:** `product-analysis/v1-architecture.md` §1.3 (ChangeSet, id derivation,
immutability + parentChangesetId) and §3.1 (DDL — with known paper bugs, fixed below),
amended by `docs/plans/v1-incremental-migration.md` step 4 and the sign-offs pending
in "Open questions".

## What success looks like

Loading a worktree review leaves a durable snapshot row (plus one row per diffed file)
in SQLite; hitting refresh after new commits leaves a second snapshot pointing at the
first — and the app looks and behaves exactly as it did yesterday.

## Inspection notes (what's true on main today)

- Changesets are computed per-request in `server/src/worktrees.ts` (four shapes:
  branch view, single ref, dirty-only, range) and returned as raw diff text +
  metadata by `POST /api/worktrees/changeset` (`server/src/index.ts:575`). Nothing
  is persisted.
- **The client mints the changeset id**, in `web/src/worktreeChangeset.ts:123`:
  - range loads: `wt-range-${fromRef.slice(0,7)}-${json.sha.slice(0,7)}${includeDirty ? "-d" : ""}`
  - everything else: `wt-${json.sha.slice(0,12)}` (where `json.sha` may be
    `dirty:<hash16>` for dirty views)
  Interactions carry these `wt-*` strings in `interactions.changeset_id`, and
  localStorage review state (read lines, sign-offs, reviewedChangesets) is keyed by
  them. This is **not** the v1 `worktree:{workdir}@{identifier}` derivation — see
  open question S1.
- Every input the client derivation uses (`fromRef`, `includeDirty`, resolved `sha`)
  is available server-side in the same request, so the server can mint the identical
  string.
- §3.1 DDL paper bugs confirmed: `UNIQUE KEY (changeset_id, path)` is MySQL syntax;
  and §3.1 gives `diff_files` a synthetic `id TEXT PRIMARY KEY` while the ERD says
  `PK(changeset_id, path)` — they conflict.
- The server already imports web modules (`server/src/worktrees.ts` imports
  `web/src/codeGraph.ts`), so importing `web/src/parseDiff.ts` follows precedent.
- Migration framework head is 4; stores are plain functions over `getDb()` with
  prepared statements (`user-store.ts`, `interaction-store.ts`); `adapter.ts` has a
  `transaction()` helper. Existing tables carry **no** FK constraints.
- Test tiers: `server/vitest.config.ts` includes `src/**/*.test.ts`, excludes only
  `*.e2e.test.ts`. `identity-flow.test.ts` is real-HTTP (socket-binding) but lives in
  the **default tier** — it runs on `npm run test` on a normal machine and fails
  environmentally in the CC sandbox. The new flow test follows the same convention.

## Data model

Concrete rows first (a branch-view load of the `ekat` worktree, then a refresh after
one new commit):

```
changesets
──────────
id                   'wt-3f8c2a19b0d4'
parent_changeset_id  NULL                              -- first load
source_type          'worktree'
source_json          '{"workdir":"/Users/rominasuarez/RadicalSpeedMonth/shippable-ekat",
                       "branch":"ekat","identifier":"3f8c2a19b0d4…40hex","dirty":false}'
ingested_at          '2026-07-16T14:02:11.512Z'

id                   'wt-77aa01bc23de'
parent_changeset_id  'wt-3f8c2a19b0d4'                 -- refresh links back
…

diff_files
──────────
changeset_id  'wt-3f8c2a19b0d4'
path          'web/src/state.ts'
status        'modified'
file_json     '{"language":"typescript","hunks":[{"header":"@@ -10,6 +10,8 @@",
                "oldStart":10,"oldCount":6,"newStart":10,"newCount":8,
                "lines":[{"kind":"context","text":"…","oldNo":10,"newNo":10},…]}]}'
```

Migration v4→v5 (`SCHEMA_HEAD` → 5), with the §3.1 paper bugs fixed:

```sql
CREATE TABLE changesets (
  id                   TEXT PRIMARY KEY,
  parent_changeset_id  TEXT,              -- self-reference by convention; no FK (Q-D3)
  source_type          TEXT NOT NULL,     -- 'worktree' (only value in v1)
  source_json          TEXT NOT NULL,     -- ChangeSetSource variant blob
  ingested_at          TEXT NOT NULL
);

CREATE TABLE diff_files (
  changeset_id  TEXT NOT NULL,
  path          TEXT NOT NULL,
  status        TEXT NOT NULL,            -- added | modified | deleted | renamed
  file_json     TEXT NOT NULL,            -- parse-level facts: language + hunks/lines
  PRIMARY KEY (changeset_id, path)
);
```

- `source_json` matches `web/src/primitives/changeset.ts`'s `ChangeSetSource`
  (`workdir`, `branch`, `identifier`, `dirty`), plus `range: {fromRef, toRef,
  includeDirty}` on range loads so the id inputs stay recoverable. `identifier` is
  `result.sha` verbatim (a commit sha, or `dirty:<hash>`); `dirty` is
  `result.state.dirty` — honest about the branch-view wart where `sha` is HEAD but
  the diff includes uncommitted work (pre-existing prototype behavior, not this
  step's to fix). `branch` (null on detached HEAD) is snapshot metadata, not
  identity: the id is sha-derived, so a same-sha ingest from another
  directory/branch is a first-write-wins no-op and the row keeps the first
  ingest's workdir/branch.
- `file_json` stores what the diff *is*, not view enrichment: `language` plus hunks
  with `header/oldStart/oldCount/newStart/newCount/lines`. Synthetic `DiffFile.id`
  (v1 collapses fileId to path), `postChangeText`, `fullContent`, and the
  symbol/graph annotations are all excluded — they're derived, and the serving path
  recomputes them anyway.

## Write semantics

- **Immutable, first write wins.** `INSERT OR IGNORE` on `changesets`; `diff_files`
  written only when the changeset row was actually inserted, all inside one
  `transaction()`. Re-ingest of the same id (even with a different
  `parentChangesetId`) is a no-op.
- **Best-effort at the handler.** A persistence failure logs `console.warn` and the
  request still succeeds — recompute is the serving path; this mirrors step 3's
  best-effort identity upsert.
- **Empty diffs are not persisted.** The client throws `EmptyDiffError` and no review
  ever exists for them; a row would be noise.
- **Parent chain is client-declared.** Refresh flows send `parentChangesetId` (the id
  of the changeset being replaced) in the POST body. It's external input: must be a
  string ≤ 200 chars or the request 400s like any other malformed body field. Stored
  verbatim on first insert; a parent id whose row doesn't exist (session predating
  this step) is stored anyway (Q-E1).

## Inputs / outputs

- `POST /api/worktrees/changeset` request: existing fields + optional
  `parentChangesetId?: string`.
- Response: existing fields + `changesetId: string` — server-minted, byte-identical
  to what `worktreeChangeset.ts` derives today. The client switches to using the
  returned value (single source of truth; no fallback derivation left behind —
  web and server ship together, single port).
- No new read endpoints. `changeset-store.ts` exposes reads for tests and later steps.
- GitHub PR loads, demo fixtures, paste: untouched — worktree ingest only (D2).
- MCP: untouched.

## Global constraints

- Quality gates before each commit: server `npm run test` + `npm run typecheck`; web
  `npm run test` + `npm run lint` + `npm run build` (vitest does NOT typecheck;
  `tsc -b` via build is the real check) — in every package touched.
- Sandbox gating: socket-binding tests (`startTestServer`) fail environmentally in the
  CC sandbox — the flow test is written to the identity-flow convention and verified
  out-of-sandbox by Romina before merge. In-sandbox coverage = store/unit tests +
  typecheck.
- Conventional-ish commits matching `git log`; NEVER a Co-Authored-By line.
- Trust boundary (G1): `parentChangesetId` is external input — bound its length,
  prepared statements only. No new deps. CORS/single-port behavior untouched (G2).

## File map

- Modify: `server/src/db/schema.ts` (+ `schema.test.ts`) — migration v5, head 4 → 5
- Create: `server/src/db/changeset-store.ts` (+ `changeset-store.test.ts`)
- Create: `server/src/changeset-ingest.ts` (+ `changeset-ingest.test.ts`) — id
  derivation + diff→file_json projection + persist orchestration
- Modify: `server/src/index.ts` — `handleWorktreeChangeset`: accept
  `parentChangesetId`, mint + return `changesetId`, persist best-effort
- Modify: `web/src/worktreeChangeset.ts` (+ new `worktreeChangeset.test.ts`) — adopt
  server id, plumb `parentChangesetId`
- Modify: refresh call sites — `web/src/App.tsx:405`,
  `web/src/components/ReviewWorkspace.tsx:1815,1840,2220` (each classified: only
  true refresh-of-current-view flows send the parent; a re-pick of a different
  slice is a new view, not a refresh)
- Create: `server/src/changeset-persist-flow.test.ts` — socket-level end-to-end proof
- Modify: `docs/plans/v1-incremental-migration.md` — step 4 line + decision record

---

### Task 1: migration v5 + changeset store

**Files:** `server/src/db/schema.ts`, `server/src/db/schema.test.ts`,
`server/src/db/changeset-store.ts`, `server/src/db/changeset-store.test.ts`.

- [ ] Migration v4→v5 creating `changesets` + `diff_files` per the DDL above;
      `SCHEMA_HEAD` → 5.
- [ ] `changeset-store.ts`, matching the existing store style (plain functions,
      camelCase public shapes, snake_case rows, prepared statements):

```ts
export interface StoredChangeset {
  id: string;
  parentChangesetId: string | null;
  sourceType: "worktree";
  source: Record<string, unknown>;   // parsed source_json
  ingestedAt: string;
}
export interface StoredDiffFile {
  changesetId: string;
  path: string;
  status: string;
  file: Record<string, unknown>;     // parsed file_json
}
/** Transactional; INSERT OR IGNORE on the changeset row. Returns true when the
 *  row (and its files) were inserted, false when the id already existed —
 *  in which case diff_files are NOT touched (first write wins). */
export function insertChangeset(cs: ..., files: ...): boolean;
export function getChangeset(id: string): StoredChangeset | undefined;
export function listDiffFiles(changesetId: string): StoredDiffFile[];
```

- [ ] Tests: fresh db migrates 0→5; a v4 db migrates to 5 preserving interaction +
      user rows; insert/read round-trip incl. null and set parent; re-insert same id
      returns false and changes nothing (different parent included); files keyed by
      `(changeset_id, path)`; empty files array inserts a changeset with zero file
      rows.
- [ ] Commit: `feat(server): changesets + diff_files tables and store (migration v5)`

### Task 2: ingest module — id derivation + projection + persist

**Files:** `server/src/changeset-ingest.ts`, `server/src/changeset-ingest.test.ts`.

- [ ] `deriveChangesetId({ fromRef?, includeDirty?, sha })` reproducing the client
      scheme exactly (see Inspection notes). Unit tests pin the literal strings for:
      branch view, single ref, dirty view (`sha = "dirty:<hash>"`), range, range
      with `-d` suffix — expected values copied from what
      `web/src/worktreeChangeset.ts` produces today.
- [ ] `persistIngestedChangeset({ worktreePath, requestOpts, parentChangesetId, result })`:
      parses `result.diff` with web's `parseDiff`, projects each file to
      `{path, status, file_json}` (exclusion list per Data model), builds
      `source_json`, calls `insertChangeset`. Returns the derived id. Skips
      persistence entirely (still returns the id) when the parsed diff has zero
      files. Throws on failure — the handler owns the best-effort catch.
- [ ] Tests (in-process, no sockets — runnable in-sandbox): projection strips
      `id`/`postChangeText`/`fullContent`/symbol annotations; source_json shape for
      plain and range loads; empty diff persists nothing; parent stored; idempotent
      second call.
- [ ] Commit: `feat(server): derive changeset ids and persist parsed diffs at ingest`

### Task 3: wire the handler

**Files:** `server/src/index.ts`.

- [ ] `handleWorktreeChangeset`: validate optional `parentChangesetId` (string,
      ≤ 200 chars; wrong type/oversized → 400 alongside the existing body
      validation); after computing `result`, derive the id, attempt persistence in
      a try/catch (`console.warn` on failure, request unaffected), and include
      `changesetId` in the JSON response on every success path.
- [ ] Handler-level behavior is proven in Task 5's flow test (needs a real git dir
      + socket); this task's gate is `npm run typecheck` + existing tests green.
- [ ] Commit: `feat(server): persist changesets at worktree ingest; return changesetId`

### Task 4: web adopts the server id + links refreshes

**Files:** `web/src/worktreeChangeset.ts`, `web/src/worktreeChangeset.test.ts` (new),
`web/src/App.tsx`, `web/src/components/ReviewWorkspace.tsx`,
`web/src/useWorktreeLoader.ts` (only if its signature must carry the parent through).

- [ ] `fetchWorktreeChangeset(wt, opts?, parentChangesetId?)`: sends the parent in
      the body when given; uses `json.changesetId` as the ChangeSet id and deletes
      the local derivation. (Byte-identical ids ⇒ no behavior change; localStorage
      keys and existing interactions still line up.)
- [ ] Classify the four refresh call sites; live-reload refreshes of the
      currently-open view pass the current `cs.id` as parent; loads that open a
      different slice/worktree don't. Document the classification in the PR
      description.
- [ ] Branch-switch guard (2026-07-20 sign-off discussion; placement amended
      during implementation): the parent chain means "new revision of the same
      work". A refresh accepted after someone switched branches in the reviewed
      checkout (main checkout included) must NOT link. Client-side comparison
      turned out unimplementable — the new branch is only knowable from the same
      response that must carry the parent in its request (`/api/worktrees/state`
      has no branch field), so the guard is enforced server-side in
      `persistIngestedChangeset`: when the request names a parent whose stored
      row exists and whose `source.branch` differs from the freshly resolved
      `result.branch`, persist with a null parent (new root). A missing parent
      row stays stored verbatim per Q-E1 (nothing to compare). The refresh flow
      client-side always sends its current changeset id; the server decides
      linkage.
- [ ] Tests: mocked `postJson` asserts the body carries `parentChangesetId` when
      passed and omits it otherwise; the returned `changesetId` becomes `cs.id`;
      the branch-switch guard drops the parent when branches differ.
- [ ] Web gates: `npm run test`, `npm run lint`, `npm run build`.
- [ ] Commit: `feat(web): adopt server-minted changeset ids; link refreshes to their parent`

### Task 5: end-to-end proof + docs

**Files:** `server/src/changeset-persist-flow.test.ts`,
`docs/plans/v1-incremental-migration.md`.

- [ ] Flow test to the identity-flow convention (`startTestServer`, throwaway git
      repo, default tier, **out-of-sandbox verification**): (1) branch-view load →
      `changesets` row + `diff_files` rows match the returned diff, response carries
      `changesetId`; (2) POST /api/interactions with that `changesetId` → the
      interaction's `changeset_id` matches the persisted row (the line-up proof);
      (3) commit a change, reload with `parentChangesetId` → second row linked to
      the first; (4) reload the same state → still exactly one row per snapshot;
      (5) a load with no identity/parent extras behaves as today plus the new
      response field.
- [ ] `docs/plans/v1-incremental-migration.md`: mark step 4 done; record the id-scheme
      decision (Q-S1) under Decisions with its contract step; note anything punted.
- [ ] Commit: `test(server): changeset persistence end-to-end proof; docs: mark step 4 done`

---

## Exit criteria

- All gates green (server test+typecheck, web test+lint+build); flow test green
  out-of-sandbox.
- Fresh db migrates 0→5; a v4 db migrates 4→5 losslessly.
- Serving path unchanged: diff content, parse, and review behavior byte-identical;
  the only wire deltas are the additive `changesetId` response field and the
  optional `parentChangesetId` request field.
- New `interactions.changeset_id` values match a persisted `changesets.id` for
  worktree reviews loaded after this step.

## Open questions — ALL SIGNED OFF 2026-07-20 (as recommended)

**Scope — SIGNED OFF 2026-07-20 (as recommended)**

- **Q-S1 (decides the step).** Persisted ids keep today's client scheme
  (`wt-<sha12>` / `wt-range-…`), minted server-side and returned in the response —
  NOT §1.3's `worktree:{workdir}@{identifier}`. Changeset identity is how a reload
  re-finds its review: switching schemes orphans every prior review on next load
  (comments fetched under the new id miss old rows; localStorage
  read-lines/sign-offs reset) — there is no natural "new reviews only" boundary
  without a remap or a dual-read bridge. The cutover is cheaper *after* this step:
  `source_json` preserves workdir + identifier + range inputs, so old→new becomes
  a pure SQL pass over everything ingested post-step-4, plus a one-time client
  localStorage key remap. Pre-step-4 interactions mostly lack a workdir and are
  equally unmigratable now or later. What the v1 scheme fixes — same-sha ids
  colliding across worktrees (whose branch-view diffs can differ via their own
  base resolution) — is accepted until then. §1.3's derivation also has no
  encoding for range picks yet; that extension is part of the cutover, not this
  step. **Recommend: keep `wt-*` now; schedule the id cutover as a step-5 contract
  item (extend derivation to range/dirty, SQL-remap changesets.id +
  interactions.changeset_id from source_json, client localStorage remap on first
  load), recorded as a Decision in the migration plan per the expand/contract
  rule.**
- **Q-S2.** No read endpoint this step; recompute serves everything. **Recommend: yes.**
- **Q-S3.** GitHub PR / demo / paste loads are not persisted (worktree-only, D2).
  **Recommend: yes.**

**Data shape**

- **Q-D1.** `diff_files` key: `PRIMARY KEY (changeset_id, path)`, no synthetic id —
  the ERD wins over §3.1's conflicting `id TEXT PRIMARY KEY`. **Recommend: ERD.**
- **Q-D2.** `file_json` = parse-level facts only (language + hunks/lines);
  enrichments and synthetic ids excluded. **Recommend: yes.**
- **Q-D3.** No FK/REFERENCES clauses — consistent with every existing table, and
  SQLite doesn't enforce them by default anyway; enforcement is a later, deliberate
  decision. **Recommend: omit.**

**Edge cases**

- **Q-E1.** Dangling parent (refresh in a session whose original load predates this
  step): store the client-sent parent id even though no row exists for it — honest
  audit data, harmless without FK enforcement. Alternative: null it out.
  **Recommend: store.**
- **Q-E2.** Same id re-ingested with a different parent: first write wins, silently.
  **Recommend: yes (immutability).**

**Integration**

- **Q-I1.** Server imports `web/src/parseDiff.ts` (precedent: `worktrees.ts` already
  imports `web/src/codeGraph.ts`). `parseDiff` internally runs the regex code-graph
  pass — wasted CPU at ingest, but ingest is a user action, not a hot loop.
  **Recommend: accept; revisit only if profiles complain.**
