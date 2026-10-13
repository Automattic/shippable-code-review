# Architecture

A snapshot of how the code is laid out, alongside `docs/overview.md`.

## Packages

- `web/` — React + Vite, Node 22, TypeScript. HTML entry points: `/` (live app) and `/detached.html` (multi-window detached view). The live app accepts `?cs=<id>` to re-open a changeset from recents (multi-window handoff).
- `server/` — tiny Node http server, `tsx watch` in dev. **Required** in every deployment shape: hosts worktree ingest, the prompt library, the streaming review, and the AI plan. The web app refuses to load if `/api/health` doesn't respond.
- `src-tauri/` — Tauri 2 shell. Wraps the web app for the desktop build. The server is compiled to a standalone binary via `bun build --compile` and bundled as a sidecar.
- `library/prompts/` — markdown prompts (`explain-this-hunk`, `security-review`, `suggest-tests`, `summarise-for-pr`).

## Backend endpoints (`server/src/index.ts`)

- `POST /api/plan` — `{ changeset } → { plan }`. Default model `claude-sonnet-4-6`.
- `POST /api/review` — streams a review. Per-IP rate limit, default 30/60s.
- `GET  /api/library/prompts` — list prompts.
- `POST /api/library/refresh` — gated by `SHIPPABLE_ADMIN_TOKEN` (or `SHIPPABLE_DEV_MODE=1`).
- `GET  /api/capabilities` — the server's base capability set (`lsp.typescript`, `lsp.php`, `picker.directory`, and an `ai.mcp` placeholder; step 9). Fetched by `ServerHealthGate` before the app mounts and on its heartbeat; narrowed client-side by ChangeSet source. See `docs/concepts/capabilities.md`.
- `POST /api/definition` — TS/JS via `typescript-language-server`, PHP via `intelephense`/`phpactor`. Per-language module shape in `server/src/languages/`; shared `LspClient` lives in `server/src/lspClient.ts`. Availability is an `lsp.*` capability.
- `GET  /api/plans?changesetId=<id>` — `{ plan, quiz }`: the latest plan, and the visible quiz (the questions of the newest plan that carried any, with that plan's id).
- `POST /api/agent/plans` — the edge behind `shippable_post_plan`; optional `questions` carry the comprehension quiz.
- `GET  /api/progress?changesetId=<id>`, `POST /api/progress/{read-lines, file-sign-off, changeset-sign-off, quiz-response}` — per-user review progress, quiz answers included.
- `POST /api/code-graph` — derives diagram edges via real LSP `documentSymbol` + `references`, falling back to the regex builder per language. Implementation in `server/src/codeGraph.ts`; per-file LRU keyed on `(workspaceRoot, ref, language, file, contentHash)`.
- `GET  /api/interactions?changesetId=<id>` — list all interactions for a changeset.
- `POST /api/interactions` — upsert an interaction (creates or updates by id).
- `POST /api/interactions/enqueue` — set `worktree_path` + `agent_queue_status = 'pending'` on an existing interaction row.
- `POST /api/interactions/unenqueue` — clear `agent_queue_status` on an interaction row.
- `DELETE /api/interactions?id=<id>` — delete an interaction.
- `GET  /api/changesets/:id/stream` — per-changeset SSE feed (step 8). Every server-side write to a changeset's data — interactions, plans, agent-queue transitions, sign-offs, and the `ai.mcp` capability (watcher presence) — is pushed as an event; the web client funnels them into one `APPLY_EXTERNAL_UPDATE` reducer action instead of polling. In-memory replay ring + `resync` on unbridgeable gaps; see `docs/concepts/changeset-stream.md`.
- `GET  /api/health` — returns `{ ok: true, db: { status: "ok" | "error", error?: string } }`. `db.status: "error"` triggers a hard-fail boot gate in `ServerHealthGate`.
- Origin allowlist with explicit handling of opaque origins (`Origin: null`) and `Sec-Fetch-Site`. The "null"-origin case has bitten us before; see comment in source.

## Credential flow

One pattern serves the Anthropic API key and per-host GitHub PATs:

- **Tauri Keychain** is the durable store. The Rust shell exposes `keychain_get/set/remove` Tauri commands with a small allowlist (`ANTHROPIC_API_KEY`, `GITHUB_TOKEN:<host>`). The server never reads OS credential storage.
- **Server-side `auth/store.ts`** holds the runtime cache, keyed by a flat string (`anthropic` or `github:<host>`).
- **Web orchestrator (`useCredentials`)** drives a boot rehydrate: it reads Keychain via the Tauri commands and pushes hits to `POST /api/auth/set`. The same hook handles user-initiated rotate / clear from the Settings panel and the reactive GitHub-token modal.
- **Boot prompt** (Anthropic only) appears on first run if the credential is missing and the user hasn't dismissed it; the skip choice persists in `localStorage["shippable:anthropic:skip"]`.
- **Hosted-backend future** (`AGENTS.md` deployment-shape note): the same pattern degrades cleanly — without a Tauri shell, the web app simply has no Keychain hits to push, and the user enters credentials via the Settings panel.

## Core data model (`web/src/types.ts`)

- `ChangeSet` → `DiffFile[]` → `Hunk[]` → `DiffLine[]`. Hunks carry symbol metadata and expand-above/below context. AI annotations and teammate reviews used to ride inline on `DiffLine`/`Hunk`; under the typed-review-interactions migration they ship as `Interaction[]` instead (see § Review interactions).
- `ReviewPlan` = `headline` + `intent: Claim[]` + `StructureMap` + `entryPoints` (max 3). Every claim carries `EvidenceRef[]`. The UI refuses to render a claim with no evidence.
- `ReviewState` tracks: cursor, per-hunk read lines, explicitly reviewed files (Shift+M, single verdict gesture), dismissed guides, active skills, expand levels, line selection, plus `interactions` and `detachedInteractions` (see § Review interactions).
- Persistence: **interactions**, **review progress** (read lines, sign-offs, quiz answers), **plans** (with their quiz questions) and **prefs** live in a server-owned SQLite database (`server/src/db/`). localStorage (`persist.ts`, snapshot v12) keeps only client-side UI state: cursor, drafts, dismissed guides, and which quiz question is up / has been surfaced (keyed by plan).
- The core — `state.ts`, `parseDiff.ts`, `types.ts`, `view.ts`, `anchor.ts` and everything they import — is React-free (the "TUI door"); an ESLint rule and `web/src/core-react-free.test.ts` guard it.

## Review interactions

One primitive — `Interaction` — replaces every prior per-author shape (`Reply`, `AiNote`, `AgentReply`, `teammateReview`, `ackedNotes`). Every author (user, AI, teammate, agent) emits Interactions; they live in one store, are read through one seam, and travel over one wire envelope. The full design is in `docs/plans/typed-review-interactions.md`; this section is the architectural map.

### Data flow

```mermaid
%%{init: {'theme':'neutral'}}%%
graph TB
    classDef ingest fill:#fef3c7,stroke:#b45309,color:#1f2937
    classDef store fill:#dbeafe,stroke:#1d4ed8,color:#1f2937
    classDef seam fill:#fce7f3,stroke:#be185d,color:#1f2937
    classDef consumer fill:#dcfce7,stroke:#15803d,color:#1f2937
    classDef wire fill:#ede9fe,stroke:#6d28d9,color:#1f2937

    subgraph PRODUCERS["Producers — emit Interactions"]
        UI["User composer<br/><i>c · r · a · Cmd+Enter</i><br/>authorRole: user"]:::ingest
        AI["AI annotation pipeline<br/><i>per-line + per-hunk, at ingest</i><br/>authorRole: ai"]:::ingest
        TM["Teammate-review ingest<br/>authorRole: teammate"]:::ingest
        AG["Agent poll<br/><i>/api/agent/replies → DB rows</i><br/>authorRole: agent"]:::ingest
        PR["GitHub PR ingest<br/><i>pr-load.ts</i><br/>authorRole: user<br/>external.source: pr"]:::ingest
        GHIN["GitHub re-pull<br/><i>sentinel-tagged inbound</i>"]:::wire
    end

    Store["<b>state.interactions</b><br/>Record&lt;threadId, Interaction[]&gt;<br/><br/>+ detachedInteractions<br/>+ interactionsRevision (monotonic counter)"]:::store

    Seam["<b>selectInteractions(state)</b><br/>—— the only read seam ——<br/><br/>{ all, byIntent, byThreadKey, threads }<br/>thread.{ currentAsk, originalAsk, currentResponse }<br/><br/><i>memo: (changesetId, interactionsRevision)</i>"]:::seam

    subgraph CONSUMERS["Consumers — read through the seam"]
        DV["DiffView<br/><i>per-line glyph via byThreadKey</i>"]:::consumer
        IN["Inspector<br/><i>thread cards via byThreadKey</i>"]:::consumer
        SB["Sidebar<br/><i>aggregate / per-intent counts</i>"]:::consumer
        WALK["n / N walk<br/><i>threads in file order</i>"]:::consumer
        INBOX["Inbox view<br/><i>byIntent.request &middot; byIntent.blocker</i>"]:::consumer
        AGOUT["Agent push<br/><i>&lt;interaction&gt; envelope</i>"]:::wire
        GHOUT["GitHub push<br/><i>visible glyph + HTML sentinel footer</i>"]:::wire
        VRDCT["PR-level verdict<br/><i>open blocker → REQUEST_CHANGES</i>"]:::wire
    end

    UI --> Store
    AI --> Store
    TM --> Store
    AG --> Store
    PR --> Store
    GHIN --> Store
    Store --> Seam
    Seam --> DV
    Seam --> IN
    Seam --> SB
    Seam --> WALK
    Seam --> INBOX
    Seam --> AGOUT
    Seam --> GHOUT
    Seam --> VRDCT

    style PRODUCERS fill:#fffbeb
    style CONSUMERS fill:#f0fdf4
```

Key invariants:
- **One store.** `state.interactions: Record<threadId, Interaction[]>` is canonical for the active session. The map key is an opaque thread id (a legacy `threadKey` string simply *is* that id — it is never parsed); position lives on each interaction's `anchor`, and what a thread is lives in `kind`. `DiffLine`/`Hunk` carry no annotation fields; ingest pipelines emit Interactions at load time.
- **Server DB is the persistence layer.** All interactions — user, AI, teammate, agent — persist to the server-owned SQLite `interactions` table. The client upserts ingest-produced interactions on changeset load, then GETs the full set back from `/api/interactions?changesetId=…`. There is no `localStorage` fallback; a DB-unavailable condition hard-fails boot. Persistence is upsert-by-id; every producer supplies a stable id.
- **One seam.** Every consumer — diff glyphs, sidebar count, inbox, agent wire, GitHub push — reads through `selectInteractions`. There is no second read path.
- **Memo invalidation.** `interactionsRevision` increments on every reducer write to `state.interactions`. The seam memoises on `(changesetId, interactionsRevision)`.

### Interaction structure

```mermaid
%%{init: {'theme':'neutral'}}%%
graph LR
    classDef header fill:#1f2937,stroke:#1f2937,color:#f9fafb
    classDef ask fill:#ddd6fe,stroke:#6d28d9,color:#1f2937
    classDef resp fill:#bbf7d0,stroke:#15803d,color:#1f2937
    classDef role fill:#fef08a,stroke:#a16207,color:#1f2937
    classDef target fill:#fed7aa,stroke:#c2410c,color:#1f2937

    IX["<b>Interaction</b><br/>id · intent · kind<br/>author · authorRole · body · createdAt<br/>anchor · (external? · runRecipe? · enqueue*)"]:::header

    subgraph ASKS["AskIntent — heads of threads"]
        A1["comment"]:::ask
        A2["question"]:::ask
        A4["blocker"]:::ask
    end

    subgraph RESPS["ResponseIntent — replies only, never on code"]
        R3["accept"]:::resp
        R4["reject"]:::resp
        R5["respond"]:::resp
    end

    subgraph ROLES["authorRole"]
        RL1["human"]:::role
        RL2["ai"]:::role
    end

    subgraph ANCHORS["anchor — what the interaction attaches to"]
        T1["block (file · lo..hi · origin)"]:::target
        T2["interaction (parent id)"]:::target
    end

    IX -.->|intent| ASKS
    IX -.->|intent| RESPS
    IX -.->|authorRole| ROLES
    IX -.->|anchor| ANCHORS

    style ASKS fill:#f5f3ff
    style RESPS fill:#f0fdf4
    style ROLES fill:#fefce8
    style ANCHORS fill:#fff7ed
```

**Validity rule.** Asks root on code — a `block` anchor; responses root on the interaction they answer — an `interaction` anchor. `accept`/`reject` are the typed verdict record; `respond` is the neutral reply (an answer, "fixed, look again", the acknowledge toggle's withdrawal). The wire still carries `target`/`parentId`/`threadKey` for the server and agent envelope; `upsertInteraction` derives them at the boundary from intent + anchor — no caller supplies them.

### Thread derivations

Every thread has three derived states the seam computes on read:

- **`originalAsk`** = `thread[0].intent` (always an ask; responses can't start threads).
- **`currentAsk`** = intent of the latest ask-intent entry.
- **`currentResponse`** = thread-level rollup of the latest verdict per author. A `respond` withdraws its author's earlier verdict without rendering a new one; the surviving latest verdict across all authors wins.
- **`threadResolution`** = the forcing function. A thread rooted in a `blocker` — or in any AI finding — is unresolved until a verdict reply exists (`respond` never resolves it); a `question` resolves by being answered; a human comment thread carries no resolution pressure. `n`/`N` skip resolved threads, and the StatusBar counts unresolved ones, holding the sign-off nudge until they reach zero.

### Thread identity

The store key is an opaque thread id, minted at draft time (`mintCommentId`).
Nothing parses it: position comes from anchors, reply-ness from the
`interaction` anchor, and what a thread *is* from `kind`
(`annotation | summary | comment`) — an AI annotation and a human comment on
the same line anchor identically, which is why kind is its own field. Legacy
`note:`/`user:`/`block:`-style keys survive as plain ids; `fetchInteractions`
derives anchor and kind for rows written before the cutover.

### Thread rendering — panel vs inline

Thread cards are rendered by `InlineThreadStack`, a presentation-only component
holding the interaction-thread body (AI-note cards, user-comment threads, hunk
summary, teammate verdict, detached threads, composer). It takes the
cursor-scoped `InspectorViewModel` and is hosted in two places, chosen by the
persisted `interactionViewMode` (`panel | inline`, `web/src/interactionViewMode.ts`):

- **panel** — `Inspector` is the side-panel chrome wrapping `InlineThreadStack`.
- **inline** — the cursor file's `DiffView` hosts `InlineThreadStack`: line-anchored
  threads beneath the cursor line, hunk-level threads in the cursor hunk's header.

Both modes consume the same view-model, so parity is structural. The mode toggles
via `SettingsModal`, a topbar action, and the `i` keybind.

### Wire envelope (agent ↔ shippable)

```xml
<interaction id="cmt_3f7a91" target="block" intent="comment"
             author="@romina" authorRole="human"
             file="server/src/queue.ts" lines="72-79"
             htmlUrl="..."?>
  <!-- body -->
</interaction>
```

`target` carries topology; `intent` carries the typed signal. The agent reads structured intent — no prose parsing.

### GitHub round-trip

- **Push:** visible glyph (`🚧 🔧 ❓ ✓ ✗`) when intent ≠ comment, plus a mandatory HTML-comment sentinel footer (`<!-- sp:v1 intent=… id=… -->`). Sentinel is the parser source-of-truth.
- **Pull:** sentinel present → use the tagged intent; absent → `intent: comment`, body verbatim. No heuristic guessing.
- **PR-level verdict:** ≥1 open thread with `currentAsk: blocker` and no `accept` response → `REQUEST_CHANGES`; otherwise `COMMENT`. `APPROVE` is reserved for an explicit reviewer action.

## Ingest paths

A `ChangeSet` can enter the app five ways:

1. **URL** — paste a `.diff` URL; the server fetches and parses it.
2. **File upload** — drag a `.diff` or `.patch` into LoadModal; parsed client-side.
3. **Paste** — raw unified diff text; parsed client-side.
4. **Worktree** — `POST /api/worktrees/changeset` diffs HEAD against the working tree on disk.
5. **GitHub PR by URL** — paste a PR URL (`https://<host>/<owner>/<repo>/pull/<n>`); the server authenticates with a per-host PAT, fetches diff + metadata + review comments from the GitHub API, and assembles a `ChangeSet` with `prSource` provenance. Worktrees whose branch resolves to an open upstream PR surface an opt-in overlay pill that merges `prSource` and PR comments into the existing local-diff `ChangeSet` without displacing `worktreeSource` — both fields can be set simultaneously. See `docs/sdd/gh-connectivity/spec.md` for the full design.

## In-browser code runner

`web/src/runner/` runs JS/TS and PHP hunks in web workers. AI notes can hand a snippet to the runner for one-click verify.

## UI surfaces

`web/src/components/`: DiffView, Sidebar, Inspector, InlineThreadStack, StatusBar, ReviewPlanView, GuidePrompt, ReplyThread, PromptPicker, PromptEditor, PromptRunsPanel, CodeRunner, CodeText, CopyButton, RichText, Reference, CredentialsPanel, SettingsModal, ServerHealthGate, GitHubTokenModal, LoadModal, HelpOverlay, ThemePicker, SyntaxBlock/Showcase.

## Other front-end modules

Beyond components, the load-bearing modules in `web/src/`:

- `promptRun.ts` + `promptStore.ts` — prompt-run state machine and persistence; what `PromptRunsPanel` renders.
- `symbols.ts` — symbol metadata attached to hunks; basis for the symbol-navigation work tracked in `docs/plans/plan-symbols.md`.
- `parseDiff.ts`, `highlight.ts`, `tokens.ts` — diff parsing and Shiki-based highlighting feeding `DiffView`.
- `codeGraph.ts`, `codeGraphClient.ts` — regex graph builder used as the fallback path; the client wrapper that POSTs to `/api/code-graph` for the LSP-resolved version when a worktree is attached. Paste-load callers stay on the regex path.
- `persist.ts` — localStorage round-trip for review *progress* fields of `ReviewState` (cursor, readLines, reviewedFiles, dismissedGuides, drafts). Interactions are no longer stored here; they live in the server SQLite DB.

## Themes

Light, dark, Dollhouse, Dollhouse Noir.
