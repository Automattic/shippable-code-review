# Review State

## What it is
The local state model for an in-progress review session.

## What it does
- Tracks the current cursor position inside the diff tree.
- Separates read progress from explicit sign-off. Cursor/read coverage means
  "I have been here"; file/changeset sign-off means "I am explicitly willing
  to mark this scope reviewed." Those are different signals on purpose.
- Tracks dismissed guide suggestions, expand levels, and block selection.
- Stores every per-author signal — human comments and replies, AI notes, agent responses, acknowledge toggles — as `Interaction`s in `state.interactions: Record<threadId, Interaction[]>`. The key is an opaque thread id; position rides each interaction's `anchor`. See `docs/architecture.md § Review interactions`.
- Review progress (read lines, file sign-offs, changeset sign-offs) is
  server-owned as of migration step 2: gestures write through
  `/api/progress/*` (`useProgressSync`), changeset load overlays the
  server's rows (`APPLY_SERVER_PROGRESS`), and unchanged files carry their
  progress forward server-side at ingest. Quiz answers joined them in
  step 9 (`POST /api/progress/quiz-response`); quiz questions arrive with
  the server plan. What stays purely local is UI state: cursor, drafts,
  dismissed guides, and which quiz question is up or already surfaced.

## Sign-off

Two independent fields carry sign-off: `reviewedFiles: Set<fileId>` and `reviewedChangesets: Record<changesetId, reviewToken[]>`. Behavior, keybindings, the review-token derivation, and what is and isn't in scope are documented in [docs/features/sign-off.md](../features/sign-off.md). They're kept independent on purpose — per-file ticks and "I've read this as a whole" carry different information, and neither cascades into the other.
