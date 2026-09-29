import { getDb } from "./index.ts";
import { emit } from "../sse.ts";
import type { QuestionWire } from "../plan-wire.ts";

// Data-access layer for the `plans` table (v13) — plan-as-a-document,
// v1-architecture §7. Append-only: each generation inserts a new row and
// the reader picks the latest; no update or delete exists on purpose.

export type PlanSource = "rule" | "ai";

/** Public shape — camelCase, JSON columns parsed. */
export interface StoredPlan {
  id: string;
  changesetId: string;
  source: PlanSource;
  headline: string;
  structure: unknown;
  claims: unknown[];
  entryPoints: unknown[];
  /** The quiz posted with this plan (§12): null when the post carried no
   *  `questions` (rule plans always), [] when the agent cleared it. */
  questions: QuestionWire[] | null;
  generatedBy: string | null;
  createdAt: string;
}

interface PlanRow {
  id: string;
  changeset_id: string;
  source: string;
  headline: string;
  structure_json: string;
  claims_json: string;
  entry_points_json: string;
  questions_json: string | null;
  generated_by: string | null;
  created_at: string;
}

function fromRow(row: PlanRow): StoredPlan {
  return {
    id: row.id,
    changesetId: row.changeset_id,
    source: row.source as PlanSource,
    headline: row.headline,
    structure: JSON.parse(row.structure_json),
    claims: JSON.parse(row.claims_json) as unknown[],
    entryPoints: JSON.parse(row.entry_points_json) as unknown[],
    questions:
      row.questions_json === null ? null : (JSON.parse(row.questions_json) as QuestionWire[]),
    generatedBy: row.generated_by,
    createdAt: row.created_at,
  };
}

/** `p-` mirrors the q-/r-/a- id family. */
function newPlanId(): string {
  return `p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Inserts one plan generation. Enforces §7's write-time invariant here —
 * `entryPoints` beyond the first three are truncated — so no reader ever
 * has to. Returns the plan id.
 */
export function insertPlan(opts: {
  changesetId: string;
  source: PlanSource;
  headline: string;
  structure: unknown;
  claims: unknown[];
  entryPoints: unknown[];
  questions?: QuestionWire[] | null;
  generatedBy?: string | null;
  createdAt?: string;
}): string {
  const id = newPlanId();
  const plan: StoredPlan = {
    id,
    changesetId: opts.changesetId,
    source: opts.source,
    headline: opts.headline,
    structure: opts.structure,
    claims: opts.claims,
    entryPoints: opts.entryPoints.slice(0, 3),
    questions: opts.questions ?? null,
    generatedBy: opts.generatedBy ?? null,
    createdAt: opts.createdAt ?? new Date().toISOString(),
  };
  getDb()
    .prepare(
      `INSERT INTO plans
         (id, changeset_id, source, headline, structure_json, claims_json,
          entry_points_json, questions_json, generated_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      plan.changesetId,
      plan.source,
      plan.headline,
      JSON.stringify(plan.structure),
      JSON.stringify(plan.claims),
      JSON.stringify(plan.entryPoints),
      plan.questions === null ? null : JSON.stringify(plan.questions),
      plan.generatedBy,
      plan.createdAt,
    );
  emit(plan.changesetId, "plan.created", plan);
  return id;
}

/** The visible plan: newest generation for the changeset, or null. */
export function latestPlanForChangeset(changesetId: string): StoredPlan | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM plans WHERE changeset_id = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(changesetId) as PlanRow | undefined;
  return row ? fromRow(row) : null;
}

/** The visible quiz: the newest plan that carried `questions` at all —
 *  an omitted field never wipes answered work, an explicit [] does clear
 *  it (step-9 decision). Null when no plan ever carried questions. */
export function latestQuizPlanForChangeset(changesetId: string): StoredPlan | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM plans WHERE changeset_id = ? AND questions_json IS NOT NULL
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(changesetId) as PlanRow | undefined;
  return row ? fromRow(row) : null;
}

export function getPlan(id: string): StoredPlan | null {
  const row = getDb().prepare("SELECT * FROM plans WHERE id = ?").get(id) as PlanRow | undefined;
  return row ? fromRow(row) : null;
}
