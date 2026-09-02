import { getDb } from "./index.ts";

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
  generated_by: string | null;
  created_at: string;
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
  generatedBy?: string | null;
  createdAt?: string;
}): string {
  const id = newPlanId();
  getDb()
    .prepare(
      `INSERT INTO plans
         (id, changeset_id, source, headline, structure_json, claims_json,
          entry_points_json, generated_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.changesetId,
      opts.source,
      opts.headline,
      JSON.stringify(opts.structure),
      JSON.stringify(opts.claims),
      JSON.stringify(opts.entryPoints.slice(0, 3)),
      opts.generatedBy ?? null,
      opts.createdAt ?? new Date().toISOString(),
    );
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
  if (!row) return null;
  return {
    id: row.id,
    changesetId: row.changeset_id,
    source: row.source as PlanSource,
    headline: row.headline,
    structure: JSON.parse(row.structure_json),
    claims: JSON.parse(row.claims_json) as unknown[],
    entryPoints: JSON.parse(row.entry_points_json) as unknown[],
    generatedBy: row.generated_by,
    createdAt: row.created_at,
  };
}
