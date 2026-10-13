/**
 * Embedding provenance — which model and composition produced a stored vector (migration 0005).
 *
 * Cosine similarity is only meaningful between vectors from the same *space*: the same model and
 * the same canonical weight. Comparing a composite signal vector against a legacy raw-text
 * contractor vector produces a number, but not one the match threshold was calibrated for.
 */
import type { Pool } from "pg";

export interface EmbeddingSpace {
  model: string;
  /** Configured EMBEDDING_CANONICAL_WEIGHT. Stored at the column's precision (3 decimal places). */
  canonicalWeight: number;
}

export type EmbeddedTable = "contractors" | "macro_signals" | "regulatory_policies";

export const EMBEDDED_TABLES: readonly EmbeddedTable[] = ["contractors", "macro_signals", "regulatory_policies"];

/** Round to the NUMERIC(4,3) column so an in-memory weight compares equal to its stored value. */
export function storedWeight(weight: number): number {
  return Math.round(weight * 1000) / 1000;
}

/**
 * SQL predicate for a row whose vector is missing or was not produced in `space`.
 * `$model` / `$weight` are the placeholder numbers the caller binds the space to.
 */
export function staleEmbeddingPredicate(modelParam: number, weightParam: number): string {
  return `(embedding IS NULL
        OR embedded_at IS NULL
        OR embedding_model IS DISTINCT FROM $${modelParam}::text
        OR embedding_canonical_weight IS DISTINCT FROM round($${weightParam}::numeric, 3))`;
}

/**
 * SQL predicate: `alias`'s vector exists and belongs to the space bound at `$modelParam`/`$weightParam`.
 * The exact complement of `staleEmbeddingPredicate`. Used by the matcher so that it only ever scores
 * vectors from one space against each other.
 */
export function inEmbeddingSpacePredicate(alias: string, modelParam: number, weightParam: number): string {
  return `(${alias}.embedding IS NOT NULL
        AND ${alias}.embedding_model = $${modelParam}::text
        AND ${alias}.embedding_canonical_weight = round($${weightParam}::numeric, 3))`;
}

/** TypeScript twin of `inEmbeddingSpacePredicate`, for a row already fetched. */
export function isInEmbeddingSpace(
  row: { model: string | null; canonicalWeight: number | null },
  space: EmbeddingSpace,
): boolean {
  return row.model === space.model && row.canonicalWeight === storedWeight(space.canonicalWeight);
}

/** Human-readable name of a vector's space, for error messages and logs. */
export function describeSpace(row: { model: string | null; canonicalWeight: number | null }): string {
  return row.model === null ? "no recorded space (legacy or synthetic)" : `${row.model} at weight ${row.canonicalWeight}`;
}

export interface SpaceReportRow {
  table: EmbeddedTable;
  /** `null` when rows carry no provenance (legacy, seeded or directly written vectors). */
  model: string | null;
  canonicalWeight: number | null;
  rows: number;
  /** True when these rows match `current` — i.e. are comparable with freshly embedded vectors. */
  current: boolean;
}

/** Row counts per (table, model, weight): the answer to "is the vector space uniform?". */
export async function embeddingSpaceReport(pool: Pool, current: EmbeddingSpace): Promise<SpaceReportRow[]> {
  const report: SpaceReportRow[] = [];
  for (const table of EMBEDDED_TABLES) {
    const { rows } = await pool.query<{ model: string | null; weight: string | null; rows: number }>(
      `SELECT CASE WHEN embedding IS NULL THEN NULL ELSE embedding_model END AS model,
              CASE WHEN embedding IS NULL THEN NULL ELSE embedding_canonical_weight::text END AS weight,
              count(*)::int AS rows
         FROM ${table}
        GROUP BY 1, 2
        ORDER BY 1 NULLS FIRST, 2`,
    );
    for (const row of rows) {
      const weight = row.weight === null ? null : Number(row.weight);
      report.push({
        table,
        model: row.model,
        canonicalWeight: weight,
        rows: row.rows,
        current: row.model === current.model && weight === storedWeight(current.canonicalWeight),
      });
    }
  }
  return report;
}

/** True when every stored vector in every table belongs to `current`. */
export function isUniform(report: readonly SpaceReportRow[]): boolean {
  return report.every((row) => row.current);
}
