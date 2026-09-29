# Agents guide

Shippable (name will change) is an early **prototype** of an AI-assisted code review tool. While we tell users not to trust it yet because we're prototyping quickly, the experience matters, and the architecture should not paint us into corners that we could never implement for a product. Read `IDEA.md` once for the *why* and `README.md` for the *how to run*.

## How we work

We rely heavily on **git worktrees**. Most non-trivial work happens in a separate worktree so several agents — and humans — can move in parallel without stepping on each other. The convention:

- One worktree per task. Branch named after the task (e.g. `feat/docs-automation`, `security/sandbox-php`).
- Sandbox worktrees that an agent owns live under `.claude/worktrees/<name>` (see `docs/plans/auto-mode-sandbox.md`); longer-lived ones sit next to the repo as siblings (`../shippable-<task>/`).
- `git worktree list` is the source of truth. Don't guess what's active — list it.
- Don't delete or `git worktree remove` someone else's tree. If one looks stale, ask.
- Coming back to `main`? `git status` first. Don't assume the working tree is the one you left.

Within each worktree, agents can explore, run things, make commits, test new features.

## Layout

- `web/` — React + Vite + TypeScript. The UI, the diff parser, the review state machine. Entry points: `/` and `/detached.html` (multi-window detached view).
- `server/` — tiny Node HTTP server. Required in every shape; the web app probes `/api/health` at boot via `ServerHealthGate` and refuses to load without it. AI features (plan, streaming review) need an Anthropic key; everything else (worktrees, prompt library, rule-based plan) works without one. Compiled into the desktop sidecar via `bun build --compile`.
- `src-tauri/` — Tauri 2 shell that wraps the web app + sidecar into a macOS `.dmg`.
- `library/prompts/` — markdown prompts shipped with the product (`explain-this-hunk`, `security-review`, etc.).
- `docs/` — architecture, roadmap, plans, per-feature notes (see "Where ideas live" below).
- `scripts/` — repo-level build glue (e.g. `build-dmg.mjs`).

`docs/architecture.md` is the canonical map of modules and data flow. Read it before non-trivial changes.

## Quality checks

- `npm run build` in `web/` must pass.
- `npm run lint` in `web/` must pass.
- `npm run test` (vitest) — run if you touched `parseDiff`, `state`, or anything with adjacent tests.
- `npm run typecheck` in `server/`.
- For UI work, open it in the browser. Don't claim a feature works because the build passed, test it end to end.

Before writing or reviewing tests, read `docs/plans/test-strategy.md` — principles, the integration-tier pattern (real `createApp()` in-process), and the anti-pattern catalog with file:line examples.

There is no CI yet.

### Seeing what a subsystem is supposed to do

`npm run states <pattern>` (repo root) lists test names across both packages,
grouped by file and describe — the asserted behaviour of a subsystem, read as
prose. Add `--run` to check them rather than just list them.

```sh
npm run states carry-forward     # what re-ingest does to review progress
npm run states -- --run sign-off # …and whether it still holds
```

It's `vitest list` underneath, so there is no catalogue to maintain and it
can't drift. Reach for it before reading a 2900-line test file. It also means
test names are the documentation: write them as full sentences describing the
behaviour, the way `changeset-ingest.test.ts` and `reviewedChangesets.test.ts`
(the `Want (W1–W6)` / `Don't want (D1–D6)` pattern) already do.

## Code style

Prefer simple over clever. Boring solutions that work in production and can be understood beat complex ones that don't.

- **Succinct.** Deep modules, short comments, short PR descriptions. If a comment explains *what* the code does, delete it; if it explains *why*, keep it.
- **No premature abstraction.** Three similar lines is fine. Two call sites does not justify a helper.
- **No backwards-compat shims for internal code.** If nothing outside this repo imports it, change the thing and update its callers in the same commit
- **Trust the boundary.** Validate at user input / external API edges; don't re-validate internal calls.
- **Naming over commenting.** Well-named identifiers carry the load. Don't reference issue numbers, callers, or "added for X" — that rots.
- **Evidence over claims** is a product principle (`docs/concepts/evidence-model.md`) and also a code-review one. If you say "this is fine," point at the line.
- **Ask if you don't know.** When you are writing code, prefer asking the human in the loop over making assumptions.

## Where ideas and plans live

We document in the repo, not in chat. If you propose something non-trivial, write it down where the next agent will find it.

- `docs/ROADMAP.md` — what we're building, in rough order. 0.1.0 first, then 0.2.0, then "maybe."
- `docs/plans/` — design plans for bigger features (worktrees ingest, AI plan, symbol navigation, auto-mode sandbox). These are living documents; update them as the design moves.
- `docs/concepts/` — how individual subsystems work (review plan model, evidence model, theme tokens, etc.). Reach for these when you're about to touch one.
- `docs/features/` — per-feature notes.
- `IDEA.md` — the original problem statement. Don't edit lightly.

When you finish a chunk of work that changes how something is built or used, leave a paper trail in the right `docs/` folder. The `.meta/` folder is for personal/draft notes — read but don't depend on.

## Deployment modes (don't forget these exist)

The local Node backend in `server/` is a **hard dependency** in every shape we ship — dev, the Tauri desktop sidecar, anything else. Worktree ingest, the prompt library, plans, the agent queue, and review progress all live there. The web app probes `/api/health` at boot and shows a “server unreachable” gate if it can’t reach it; there is no browser-only fallback. Don’t reintroduce one.

**v1 is worktree-only (migration decision D2).** The server reads the diff from a worktree on disk, and agents read that same worktree with their own filesystem tools — no diff bytes cross the MCP boundary. Server-side features may assume a checkout on the host’s disk.

Two modes are **deferred past v1, not dropped** (`product-analysis/v1-architecture.md` §18). Don’t build for them speculatively, and don’t foreclose them: “where the source comes from” stays behind the ChangeSet source, never baked into a feature.

- **PR ingest without a local checkout (v1.5)** — the server fetches the diff from the GitHub API instead of the filesystem. Needs a way for a watching agent to read content it can’t pull from a worktree.
- **Memory-only / can’t-clone-to-disk** — contexts (finance/healthcare/defense audit) where a checkout can’t be materialised on the host. The server would stream content over the wire and analyse in memory.

A pasted diff, or a PR loaded without a local worktree behind it, still opens in the UI today. It has no worktree, so everything that needs one hides itself.

Features hide via **capabilities** — never render disabled (`docs/concepts/capabilities.md`). The server reports what this host can do (`GET /api/capabilities`), the ChangeSet source narrows it, and a flag flipping off unmounts its consumers. **The flags describe workspace capabilities, not server presence — server presence is assumed.**

## Things that have bitten us

- The `Origin: null` / opaque-origin case in `server/src/index.ts` — there's a comment; read it before touching CORS.
- Shipping the Tauri DMG via the built-in step (Finder AppleScript). We use `hdiutil` instead — see `scripts/build-dmg.mjs`.
- If you change `ReviewState` or any other internal shape that will be stored, version it.

## Tauri/Wry constraints

- `window.confirm()`, `window.alert()`, and blob-URL `<a target="_blank">` downloads do NOT work in Wry/WKWebView. Use in-app modals/lightboxes instead.
- The sidecar inherits parent shell env vars (e.g., `ANTHROPIC_API_KEY`) during `tauri dev` — verify behavior in a packaged DMG, not just dev, before claiming an env-handling change works.

## Git etiquette

- Conventional-ish commit messages. Look at `git log` for the local style; match it.
- Never use co-authored-by attribution to Claude unless explicitly asked, we avoid this as a reminder that the accountable party is the human, even if most of our work is AI assisted these days. 
- Be explicit when pushing: `git push origin <branch>`, never bare `git push`. 
- Don't force-push.
- Don't `git worktree remove` what you didn't create.
- Prefer rebase.

## Pointers

- `README.md` — running it (web, server, desktop).
- `docs/overview.md` — what the product does today and what it doesn't.
- `docs/architecture.md` — module map and data model.
- `docs/ROADMAP.md` — what's next.
- `docs/plans/` — design docs for bigger features.
- `docs/plans/test-strategy.md` — testing principles, layers, anti-patterns. Read before writing or reviewing tests.
- `docs/concepts/` — how the existing subsystems work.
