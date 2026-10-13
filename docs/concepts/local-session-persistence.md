# Local Session Persistence

## What it is
The app’s local snapshot model for restoring the client-side slice of a
review session.

## What it does
- Serializes cursor, drafts, dismissed guides, and the quiz's client
  slices (`active`, `asked`) into one schema-versioned localStorage record
  (`shippable:review:v2`, snapshot v12). Quiz questions and answers are the
  server's as of migration step 9; v9–v11 snapshots still load and drop
  theirs, plus the pre-v12 `asked` list, whose ids were not plan-scoped.
- Review progress (read lines, sign-offs) moved to the server DB in
  migration step 2 and is fetched per-changeset, like interactions —
  neither rides in this snapshot anymore. Durable prefs (theme, widths,
  toggles) moved to server-side per-user storage in the same step
  (`web/src/prefs.ts`).
- The pre-step-2 v8 blob stays read-only at `shippable:review:v1` as a
  one-time seed: when the server has no progress for a changeset, its
  legacy marks (including content-key re-keys across id churn) are overlaid
  and persisted through the normal write paths. Bridge and blob are removed
  in migration step 5.
- Stays intentionally local instead of pretending to be sync or collaboration.
