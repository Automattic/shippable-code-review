# AI Annotations

## What it is
AI-authored review signals on the diff — comments, questions, blockers, and summaries — modelled as `Interaction`s with `authorRole: "ai"`.

## What it does
- Per-line AI notes are ordinary `Interaction`s with a `block` anchor (lo = hi), `authorRole: "ai"`, `kind: "annotation"`, and ask intents (`"comment" | "question" | "blocker"`). Severity is intent-derived: blocker → warning, question → question, comment → info. If the annotation carries a verifier affordance, it lives in `runRecipe`.
- Replies to AI notes use the same unified reply shape as every other reply: a `respond`/`accept`/`reject` intent with an `interaction` anchor to what they answer. The acknowledge toggle is append-only `accept`/`respond` pairs.
- Hunk-level AI summaries are threads of `kind: "summary"` whose anchor spans the hunk.
- The dialogue agent shares the `"ai"` role. The ingest-derived head is told apart structurally (`isIngestHead`: the one non-reply row on a thread of ingest kind), not by role.
- Every author (human, AI) emits `Interaction`s into the same store, keyed by opaque thread ids, so local reviewer comments, AI annotations, and agent post-backs all live in one map. See `docs/architecture.md § Review interactions`.

## Shape constraints worth remembering

- Position and reply-ness live on `anchor`; what a thread is lives in `kind` (`annotation | summary | comment`). Thread ids are opaque — nothing parses them.
- `InteractionAuthorRole` is `"human" | "ai"`. `human` covers all human actors including imported PR reviewers; `ai` covers both the static pipeline and the live dialogue agent.
- An AI-finding thread is unresolved until a verdict reply exists (`threadResolution`); an AI question resolves by being answered.
- Persist strips ingest-derived interactions and rebuilds them from ingest on reload, so AI annotations are part of the live review model but not durable local reviewer state.
