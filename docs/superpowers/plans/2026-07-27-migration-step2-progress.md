# Migration step 2 — server-side progress state

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development
> (or superpowers:executing-plans). Tasks use `- [ ]` checkboxes.
> **Status: APPROVED 2026-07-27 — all questions signed off. Q-S1 = A,
> Q-E5 = A, rest as recommended (Q-U2 confirmed after clarification).
> Deviations from recommendations are folded into the body below.**

**Goal:** review progress — read lines, file sign-offs, changeset sign-offs — moves
to server SQLite as the source of truth, written through the API per gesture/batch
and read back on changeset load. `prefs` lands as a per-user k/v table and **all
durable prefs move into it** (Q-S1 = A), seeded from their current localStorage
values so nobody's selections reset. localStorage's review snapshot contracts
to cursor/drafts/dismissals/quiz. Step 4's parent chain gets its first reader:
unmodified files carry read lines (and file sign-offs, Q-U1) forward to the child
changeset server-side.

**Spec:** `product-analysis/v1-architecture.md` §2.3 (walk semantics), §3.1 (DDL —
with known paper bugs, fixed below), §5 (coverage inputs), §6 (sign-off tiers),
amended by `docs/plans/v1-incremental-migration.md` step 2 and the sign-offs
pending in "Open questions". Current behavior contract:
`docs/features/sign-off.md` + `docs/concepts/review-state.md`.

## What success looks like

Reading lines, ticking files with `Shift+M`, and signing off a changeset with
`Shift+S` all survive a browser-profile wipe and land in rows an agent could query
tomorrow — and the review feels exactly as it did yesterday, including marks
reappearing on unchanged files after a refresh.

## Inspection notes (what's true on main today)

- Client progress state (`web/src/state.ts`): `readLines: Record<hunkId,
  Set<lineIdx>>` (lineIdx = index into the hunk's `lines` array, written by
  `MARK_LINES_READ/UNREAD` and implicitly by every cursor move via `addLine`);
  `reviewedFiles: Set<fileId>`; `reviewedChangesets: Record<csId, reviewToken[]>`
  with `getChangesetReviewToken` = `wt:<sha>:<dirtyHash|->` / `pr:<base>:<head>` /
  `null` (state.ts:1675). Ids embed the changeset id: `fileId = ${csId}/${path}`,
  `hunkId = ${csId}/${path}#h${n}` (parseDiff.ts:159,237) — so every client key
  projects losslessly onto `(changesetId, path, …)`.
- Persistence (`web/src/persist.ts`): single v8 snapshot. Progress slices:
  `readLines`, `hunkKeys`, `reviewedFiles`, `fileKeys`, `reviewedChangesets`.
  Staying-local slices: `cursor`, `drafts`, `dismissedGuides`, `quiz`.
  Content keys (`hunkContentKey`/`fileContentKey`) re-key marks onto new ids when
  the changeset id churns — today's carry-forward mechanism, id-agnostic and
  cross-session. Whatever replaces it must not regress the overnight case
  (commit → new sha → new cs id, loaded fresh with **no** `parentChangesetId`).
- `hasProgress()` (persist.ts:225) gates boot resume on the progress slices +
  cursor + drafts; consumers: `App.tsx:89`.
- Identity: `apiClient.ts`'s three helpers attach `X-Shippable-User-Id` on every
  call; `getUserId()` (userId.ts) is infallible (mints in memory on storage
  failure) — a web request without an id header cannot happen through these
  helpers. Raw-`fetch` call sites elsewhere don't send it; any new write path
  must go through `apiClient`. Server side: `identityFrom` → per-request
  `WeakMap` (identity.ts), `upsertUser` on every identified call.
- Server: `SCHEMA_HEAD = 5`; stores are plain prepared-statement functions;
  `adapter.ts` has `transaction()`; **no FK clauses anywhere** (deliberate,
  step-4 Q-D3). `changesets.source_json` carries `workdir`/`branch`/
  `identifier`/`dirty`; `diff_files` rows are `(changeset_id, path, status,
  file_json)` — `file_json` byte-equality is a sound "file diff unchanged"
  test between parent and child.
- Endpoint precedent: `interaction-endpoints.ts` — validate at the edge, store
  trusts. Handler tests requiring sockets live in the default tier and are
  verified out-of-sandbox (`identity-flow.test.ts` convention).
- §3.1 paper bugs confirmed (same class step 4 fixed): `read_lines` declares
  `PRIMARY KEY (user_id, changeset_id, file)` over columns it doesn't have (it
  has `diff_file_id`, an FK to a synthetic `diff_files.id` that step 4 removed);
  `sign_offs` has a missing comma, a backtick-quoted `type` column folding both
  tiers into one table while the ERD lists `reviewed_changesets` separately, and
  a `PRIMARY KEY … file` column that doesn't exist; `reviewed_changesets` has
  **no DDL at all**; `prefs` lacks `user_id` despite the ERD's `users → prefs`
  edge. Per step-4 precedent, the ERD wins over the DDL.
- localStorage keys today, sorted by fate (Q-S1 = A): **→ `prefs` this step,
  seeded from current values** — `shippable:theme`, `shippable:sidebar-width`,
  `shippable:inspector-width`, `shippable:ligatures`,
  `shippable:inline-comments`, `shippable:show-inspector`,
  `shippable:hide-non-active-comments`, `shippable:liveReload:v1`,
  `shippable:githubTrustedHosts:v1` (nine keys). **Stay client:**
  `shippable:recents:v1` (embeds full ChangeSets — deferred, Q-S2);
  `shippable:anthropic:skip` (a dismissal, per the plan's dismissals bucket);
  user prompts in `promptStore.ts` (content, not a pref — noted for the step-5
  pile alongside the server `prompts` table); `userId`, `review:v1` remainder,
  detach-bridge keys (by design). Boot-render prefs (theme, widths, toggles)
  are read synchronously at first paint today — moving them means one fetch's
  worth of default flash on boot; accepted at sign-off.
- Detached windows route mutations through the parent's dispatch
  (`detachBridge`), so a dispatch-wrapper sync sees every gesture once. Verify
  during Task 4, not assumed.

## Data model

Concrete rows first (user `u-romina…` reads most of `web/src/state.ts`, ticks it,
signs off the changeset, then refreshes after one commit that touched only
`server/src/index.ts`):

```
read_lines
──────────
user_id       'c0ffee42-…'                     -- client-minted UUID (users.id)
changeset_id  'wt-3f8c2a19b0d4'
path          'web/src/state.ts'
ranges_json   '{"new":[[10,44],[102,160]],"old":[[31,31]]}'
updated_at    '2026-07-27T09:14:02.311Z'

sign_offs                                       reviewed_changesets
─────────                                       ───────────────────
user_id       'c0ffee42-…'                      user_id       'c0ffee42-…'
changeset_id  'wt-3f8c2a19b0d4'                 changeset_id  'wt-3f8c2a19b0d4'
path          'web/src/state.ts'                review_token  'wt:3f8c2a19…:-'
signed_at     '2026-07-27T09:20:44.902Z'        signed_at     '2026-07-27T09:21:10.550Z'

-- after the refresh (child 'wt-77aa01bc23de', parent link from step 4):
-- read_lines + sign_offs rows for 'web/src/state.ts' are COPIED to the child at
-- ingest (file_json unchanged); nothing copies for 'server/src/index.ts';
-- reviewed_changesets never copies (token semantics already scope it).

prefs
─────
user_id     'c0ffee42-…'
key         'liveReload'
value_json  '{"/Users/rominasuarez/RadicalSpeedMonth/shippable-ekat":false}'
updated_at  '2026-07-27T08:59:31.774Z'
```

Migration v5→v6 (`SCHEMA_HEAD` → 6), §3.1 paper bugs fixed, ERD wins:

```sql
CREATE TABLE read_lines (
  user_id      TEXT NOT NULL,
  changeset_id TEXT NOT NULL,
  path         TEXT NOT NULL,
  ranges_json  TEXT NOT NULL,   -- {"new":[[lo,hi],…],"old":[[lo,hi],…]} merged, sorted
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, changeset_id, path)
);
CREATE TABLE sign_offs (
  user_id      TEXT NOT NULL,
  changeset_id TEXT NOT NULL,
  path         TEXT NOT NULL,
  signed_at    TEXT NOT NULL,
  PRIMARY KEY (user_id, changeset_id, path)
);
CREATE TABLE reviewed_changesets (
  user_id      TEXT NOT NULL,
  changeset_id TEXT NOT NULL,
  review_token TEXT NOT NULL,
  signed_at    TEXT NOT NULL,
  PRIMARY KEY (user_id, changeset_id, review_token)
);
CREATE TABLE prefs (
  user_id      TEXT NOT NULL,
  key          TEXT NOT NULL,
  value_json   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
```

- **Dual-sided ranges (Q-D1).** Removed lines have no new-side number; a flat
  new-only `[lo,hi][]` (§3.1's shape) would silently unread every deletion on
  reload. `new` holds newNo for context/add lines, `old` holds oldNo for
  remove lines only. The client projects `Record<hunkId, Set<lineIdx>>` ↔
  per-file dual ranges through the loaded changeset in both directions — pure
  functions, no server knowledge of hunks.
- **`review_token` column (Q-D2).** Changeset sign-off is revision-scoped
  (docs/features/sign-off.md): a branch view's content churns under a stable id
  (uncommitted edits move `dirtyHash`, not HEAD), and round-tripping back to a
  signed revision must restore the tick. Rows are (user, cs, token); toggle-off
  deletes only the current token's row.
- **No FK clauses, no new indexes** — PKs cover every query pattern
  (all lookups are by `(user_id, changeset_id)` prefix or exact PK).

## Write / read semantics

- **Identity is required.** All progress/prefs endpoints 400 without a resolved
  `X-Shippable-User-Id` (Q-E1). The role header is irrelevant here; agents have
  no progress surface in v1 (§5/§6: no MCP exposure).
- **Read lines: batch + debounce, replace-per-file.** Client flushes dirty files
  every ~1.5s (§2.3) with full merged ranges per file; the server replaces the
  row (`INSERT OR REPLACE`), deletes it when both sides are empty. Idempotent;
  last write wins; no server-side merging. Flush also fires before a
  refresh/changeset switch so copy-at-ingest sees current data.
- **Sign-offs: immediate per gesture** (§2.3). Toggle-on inserts (OR REPLACE),
  toggle-off deletes. On write failure the client reverts the toggle and raises
  the existing toast — no silent divergence (anti-pattern 4).
- **Changeset existence is not checked.** GitHub PR reviews produce progress
  under `pr`-derived ids with no `changesets` row — same contract as
  `interactions.changeset_id` (no FK, rows accepted). Carry-forward simply never
  applies to them.
- **Carry-forward: copy at ingest (Q-E2/Q-E3/Q-U1).** When step 4's
  `persistIngestedChangeset` inserts a child changeset, for every file whose
  `file_json` is byte-identical between child and carry source, copy that file's
  `read_lines` and `sign_offs` rows (all users) to the child, inside the same
  transaction. Carry source = the surviving parent link; when the request names
  no parent (fresh load, e.g. next morning), fall back to the latest prior
  changeset with the same `source_json` workdir + branch — carry-forward only,
  the stored `parent_changeset_id` is untouched (step-4 semantics stand).
  Copy-at-ingest runs exactly once per changeset by construction (first write
  wins), so un-marking a carried row sticks — no tombstones, no marker table.
  `reviewed_changesets` never copies.
- **Reads: server is the source of truth.** On changeset load the client GETs
  progress and overlays it (`APPLY_SERVER_PROGRESS`); the localStorage progress
  slices are gone from the v9 snapshot. One-time seed bridge for v8 data: see
  Q-E5.

## Inputs / outputs

All JSON, all through `apiClient` helpers (identity header coverage for free):

- `GET  /api/progress?changesetId=…` →
  `{ readLines: [{path, newRanges, oldRanges}], fileSignOffs: [path…],
     reviewedTokens: [token…] }`
- `POST /api/progress/read-lines` — `{ changesetId, files: [{path, newRanges,
  oldRanges}] }` → `{ ok: true }`. Replaces each listed path; unlisted paths
  untouched; both-empty ranges delete the row.
- `POST /api/progress/file-sign-off` — `{ changesetId, path, signedOff }` →
  `{ ok: true }`
- `POST /api/progress/changeset-sign-off` — `{ changesetId, reviewToken,
  signedOff }` → `{ ok: true }`
- `GET  /api/prefs` → `{ prefs: Record<key, unknown> }` (parsed `value_json`)
- `POST /api/prefs` — `{ key, value }` → `{ ok: true }`; `value: null` deletes.

Validation bounds (G1 — external input): `changesetId`/`reviewToken` strings
≤ 200; `path` ≤ 1024; ranges are arrays of `[lo, hi]` integer pairs, `0 ≤ lo ≤
hi ≤ 10_000_000`, ≤ 2000 pairs per side, ≤ 500 files per batch; pref `key` ≤ 128,
serialized `value` ≤ 16 KB. Anything outside → 400. Prepared statements only.

No SSE (step 8), no MCP exposure, no coverage endpoint (§5 lands when something
reads it). GitHub PR / paste flows keep working — their progress stores under
their ids with no carry-forward.

## Global constraints

- Quality gates before each commit: server `npm run test` + `npm run typecheck`;
  web `npm run test` + `npm run lint` + `npm run build` (vitest does NOT
  typecheck) — in every package touched.
- Sandbox gating: socket tests fail environmentally in the CC sandbox; the flow
  test follows the `changeset-persist-flow.test.ts` convention (default tier)
  and Romina runs it out-of-sandbox before merge. In-sandbox coverage =
  store/unit/in-process tests + typecheck.
- Conventional-ish commits; NEVER a Co-Authored-By line; pushing is Romina's.
- G2 untouched (CORS/single-port). `ReviewState` persisted shape changes are
  versioned (v8 → v9).
- Expand/contract: the v8 seed bridge and the legacy content-key rekey code it
  uses land with removal scheduled in step 5 (one release of coexistence).

## File map

- Modify: `server/src/db/schema.ts` (+ `schema.test.ts`) — migration v6, head 5→6
- Create: `server/src/db/progress-store.ts` (+ test) — read_lines / sign_offs /
  reviewed_changesets CRUD + `copyForwardProgress(childId, sourceId, paths)`
- Create: `server/src/db/prefs-store.ts` (+ test)
- Modify: `server/src/changeset-ingest.ts` (+ test) — carry-forward copy inside
  the ingest transaction; fallback-source resolution
- Create: `server/src/progress-endpoints.ts` (+ test) — the six handlers
- Modify: `server/src/index.ts` — route wiring
- Create: `web/src/readLineRanges.ts` (+ test) — pure hunk-state ↔ dual-range
  projection (React-free)
- Create: `web/src/progressClient.ts` (+ test) — thin `apiClient` wrappers
- Create: `web/src/useProgressSync.ts` (+ test) — debounced read-line flush +
  sign-off interception (composes with `useInteractionSync`'s wrapper) + revert
  on failure
- Modify: `web/src/state.ts` (+ test) — `APPLY_SERVER_PROGRESS` action
- Modify: `web/src/persist.ts` (+ test) — v9 snapshot; `readLegacyProgress()`
  (v8) for the seed bridge; `hasProgress` over the surviving slices
- Modify: `web/src/App.tsx` — load-time GET + overlay + seed bridge
- Create: `web/src/prefs.ts` (+ test) — boot-hydrated in-memory prefs cache:
  sync reads after hydration, write-through to `/api/prefs`, one-time seed of
  any key present locally but absent server-side (Q-S1 = A)
- Modify: the nine pref owners — `web/src/tokens.ts` (theme),
  `web/src/sidebarWidths.ts`, `web/src/ligatures.ts`,
  `web/src/inlineComments.ts`, `web/src/inspectorVisibility.ts`,
  `web/src/commentVisibility.ts`, `web/src/persist.ts` (liveReload accessors),
  `web/src/githubHostTrust.ts` — read/write through the prefs cache
- Create: `server/src/progress-flow.test.ts` — socket-level end-to-end proof
- Modify: `docs/plans/v1-incremental-migration.md`, `docs/features/sign-off.md`,
  `docs/concepts/review-state.md`, `docs/concepts/local-session-persistence.md`

---

### Task 1: migration v6 + progress & prefs stores

**Files:** `server/src/db/schema.ts`(+test), `server/src/db/progress-store.ts`(+test),
`server/src/db/prefs-store.ts`(+test).

- [x] Migration v5→v6 per the DDL above; `SCHEMA_HEAD` → 6; fresh db migrates
      0→6; a v5 db migrates preserving all rows.
- [x] `progress-store.ts`: `replaceReadLines`, `getProgress(userId, changesetId)`,
      `setFileSignOff`, `setChangesetSignOff`,
      `copyForwardProgress(childId, sourceId, paths)` (transaction-aware).
- [x] `prefs-store.ts`: `getPrefs(userId)`, `setPref(userId, key, valueJson|null)`.
- [x] Tests: round-trips; replace vs delete on empty ranges; toggle idempotence;
      token-scoped changeset sign-off; copy-forward copies only named paths and
      only rows that exist; per-user isolation throughout.
- [x] Commit: `feat(server): progress + prefs tables and stores (migration v6)`

### Task 2: carry-forward at ingest

**Files:** `server/src/changeset-ingest.ts` (+ test).

- [x] In `persistIngestedChangeset`, after the child inserts: resolve carry
      source (surviving parent link, else latest same-workdir+branch changeset
      by `ingested_at`, else none); diff `file_json` byte-equality per path;
      `copyForwardProgress` for equal paths, same transaction.
- [x] Branch-switch guard interaction: a parent dropped by the guard falls
      through to the fallback source, which the same branch condition filters —
      test both.
- [x] Tests (in-process): unchanged file carries read_lines + sign_offs; changed
      file doesn't; reviewed_changesets never; fallback source when no parent
      sent; no source → no copy; re-ingest of existing id copies nothing
      (first write wins).
- [x] Commit: `feat(server): carry review progress forward to unchanged files at ingest`

### Task 3: HTTP endpoints

**Files:** `server/src/progress-endpoints.ts` (+ test), `server/src/index.ts`.

- [x] Six handlers per Inputs/outputs, `interaction-endpoints.ts` style:
      identity required (400), full G1 validation, stores trusted.
- [x] In-process handler tests via mock req/res where the existing suite has
      precedent; socket-level behavior deferred to Task 6.
- [x] Commit: `feat(server): progress and prefs endpoints`

### Task 4: web write path

**Files:** `web/src/readLineRanges.ts`(+test), `web/src/progressClient.ts`(+test),
`web/src/useProgressSync.ts`(+test).

- [x] `readLineRanges.ts`: `toFileRanges(readLines, changeset)` /
      `fromFileRanges(fileRanges, changeset)` — dual-sided, merged, sorted;
      property: round-trip is identity for any subset of a changeset's lines.
- [x] `useProgressSync`: dispatch wrapper intercepting `TOGGLE_FILE_REVIEWED` /
      `TOGGLE_CHANGESET_REVIEWED` (immediate, revert + toast on failure) + a
      ~1.5s debounced diff-flush of dirty read-line files; flush-on-unload and
      flush-before-refresh; verify detached-window gestures arrive exactly once
      through the parent dispatch.
- [x] Commit: `feat(web): write review progress through the server API`

### Task 5: web read path + localStorage contraction

**Files:** `web/src/state.ts`, `web/src/persist.ts`, `web/src/App.tsx` (+tests).

- [x] `APPLY_SERVER_PROGRESS` overlays fetched progress for a loaded changeset
      (replaces that changeset's slices; other changesets' state untouched).
- [x] Load flow: changeset load → `GET /api/progress` → overlay. Seed bridge
      (Q-E5 = A): when the GET is empty for that changeset and the legacy v8
      snapshot resolves matching progress (existing id/content-key hydration),
      overlay the legacy data and let the flusher persist it — then write v9.
- [x] persist.ts: snapshot v9 = cursor/drafts/dismissedGuides/quiz;
      `hasProgress` reduced to surviving slices; v8 kept read-only for the seed.
- [ ] Full web gates + manual end-to-end in the browser (read marks, Shift+M,
      Shift+S, refresh carry-forward, PR load).
- [x] Commit: `feat(web): serve review progress from the server; contract localStorage to UI state`

### Task 6: prefs move (Q-S1 = A)

**Files:** `web/src/prefs.ts` (+test), the nine pref owners (see File map),
call sites.

- [x] `prefs.ts` cache: hydrate once at boot (post-health-gate) from
      `GET /api/prefs`; for each of the nine keys absent server-side but
      present in localStorage, POST the local value (one-time seed — current
      selections survive, per sign-off); after a successful seed/hydrate,
      reads come from the cache and writes go cache-first + POST; the
      localStorage copies are deleted once seeded.
- [x] Convert the nine owners to the cache. Pre-hydration reads return
      defaults — the accepted boot flash; theme is the visible one, so
      hydrate as early as the health gate allows.
- [x] Pref write failure: keep the cache value and `console.warn` — prefs are
      cosmetic/durable-nice-to-have, not review evidence; next successful
      write converges. (Contrast Q-U2: sign-offs are the review record, so
      they revert loudly.)
- [ ] Full web gates + manual pass: theme/widths/toggles survive reload via
      server; fresh profile gets defaults; second profile doesn't inherit.
- [x] Commit: `feat(web): move durable prefs to server-side per-user storage`

### Task 7: end-to-end proof + docs

**Files:** `server/src/progress-flow.test.ts`, docs.

- [x] Flow test (socket, throwaway git repo, out-of-sandbox): (1) ingest → POST
      read-lines/sign-offs with identity → GET round-trips; (2) commit + re-ingest
      with parent → unchanged file's rows carried, changed file's absent;
      (3) fresh ingest same workdir, no parent → fallback carry; (4) identity-less
      request → 400; (5) second user sees none of user one's progress; (6) prefs
      round-trip incl. delete-on-null and per-user isolation.
- [x] Docs: migration plan step-2 line + decisions recorded (ranges shape, token
      column, carry-forward-at-ingest, §6 amendment, prefs scope); sign-off.md
      Persistence section rewritten; review-state.md / local-session-persistence.md
      updated; seed-bridge removal noted in the step-5 pile.
- [x] Commit: `test(server): progress persistence end-to-end proof; docs: mark step 2 done`

---

## Exit criteria

- All gates green; flow test green out-of-sandbox (Romina).
- Fresh db migrates 0→6; a v5 db migrates 5→6 losslessly.
- Browser behavior parity: read rail, `Shift+M`, `Shift+S`, refresh with
  unchanged files, PR loads, sign-off round-trip to a prior revision — all
  behave as on main, with localStorage progress slices gone.
- A second browser profile (fresh userId) starts with zero progress on the same
  changeset — per-user isolation is real.

## Open questions — grouped, with recommendations and 2026-07-27 answers

**Scope**

- **Q-S1.** Which prefs move now? (A) All durable localStorage. It's fine if we have a quick flash of defaults as long as we can preserve their current selections through migration IMO. **ANSWER: A — Task 6 carries the nine-key move with the one-time localStorage seed.**
- **Q-S2.** Recents embed whole ChangeSets and are really a cache of the
  not-yet-existing changeset read path — moving them needs step 5's serving
  cutover. **Recommend: stay in localStorage; note in the step-5 pile.
  ANSWER: as recommended.**
- **Q-S3.** No SSE, no coverage endpoint, no MCP exposure this step (steps 8 /
  "when something reads it" / v1-none per §5–§6). **Recommend: yes.
  ANSWER: as recommended.**

**Data shape**

- **Q-D1.** `ranges_json` is dual-sided (`{"new":…, "old":…}`), not §3.1's flat
  `[lo,hi][]` — removed lines have no new-side number and losing their read
  state on reload is a visible regression (j/k walks deletions too). Recorded
  as a paper-bug-class fix. **Recommend: dual-sided. ANSWER: as recommended.**
- **Q-D2.** `reviewed_changesets` gets a `review_token` column, PK (user, cs,
  token) — encodes the shipped revision-scoped semantics (sign-off.md); §3.1
  has no DDL for this table and its `sign_offs.type` fold conflicts with the
  ERD. ERD wins + token added. **Recommend: yes. ANSWER: as recommended.**
- **Q-D3.** `sign_offs` keys by `path`, not §3.1's `diff_file_id` — the
  synthetic diff_files id no longer exists (step 4 Q-D1). **Recommend: path.
  ANSWER: as recommended.**
- **Q-D4.** `prefs` is per-user `(user_id, key)` per the ERD; §3.1's DDL lacks
  the column. **Recommend: ERD. ANSWER: as recommended.**

**Edge cases**

- **Q-E1.** Identity-less progress/prefs requests: the web client can't produce
  one (`getUserId` is infallible + `apiClient`-only paths), so where would the
  data go — a null-user bucket nobody reads back? **Recommend: 400 at the
  boundary; no anonymous progress. ANSWER: as recommended — no anonymous
  progress.**
- **Q-E2.** Carry-forward runs as **copy-at-ingest** inside step 4's insert
  transaction — one-shot by construction (first write wins), so unmarking a
  carried row sticks without tombstones or a seeded-marker table; read-time
  chain-walking has the un-mark-then-recarry bug. Cost: copies for all users at
  ingest (trivial single-user), and progress flushed to the parent *after* the
  child's ingest doesn't carry (client flushes before refreshing; stale-tab
  writes accepted as lost-for-carry). **Recommend: copy-at-ingest.
  ANSWER: as recommended.**
- **Q-E3.** The overnight case — fresh load, no `parentChangesetId` sent: today
  content keys carry marks across sessions; without a fallback this step would
  regress it. Fallback carry source = latest prior changeset with same
  `source_json` workdir + branch; stored parent linkage untouched (step-4
  Decision stands: linkage is client-declared). **Recommend: yes, fallback.
  ANSWER: as recommended, "ok for now" — revisit if the heuristic misfires.**
- **Q-E4.** Progress for changesets with no `changesets` row (GitHub PR loads,
  pre-step-4 ids): accepted verbatim, like `interactions.changeset_id` — no
  existence check, no carry-forward. **Recommend: accept.
  ANSWER: as recommended.**
- **Q-E5.** Existing localStorage progress: (A) seed-on-first-load — reuse the
  existing v8 hydration (incl. content-key rekey) once per changeset whose
  server progress is empty, flush through the new path, then write v9; bridge +
  legacy rekey code removed in step 5. (B) Start empty, one release-note line.
  A preserves every in-flight review at the cost of a bounded bridge.
  **Recommend: A. ANSWER: A — preserve.**

**UX / behavior**

- **Q-U1.** File sign-offs on unchanged files: today's content-key rekey keeps
  them ticked across a refresh; spec §6 says nothing carries forward and the
  user re-signs. Following §6 is a visible regression (an untouched file you
  ticked yesterday un-ticks itself); an unchanged file has no "changes" to
  re-review. **Recommend: carry file sign-offs for byte-identical files (same
  mechanics as read lines); changeset-level never carries (§6 stands there);
  record as a §6 amendment in the migration plan.
  ANSWER: as recommended — carry file sign-offs.**
- **Q-U2.** Sign-off write failure: revert the toggle + existing toast event —
  visible failure, state converges with the server. (Read-line flush failures
  just retry on the next tick; the pending diff isn't dropped.)
  **Recommend: revert + toast. ANSWER: as recommended, confirmed after
  clarification.**
