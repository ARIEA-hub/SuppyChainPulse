/**
 * Canonicalise trade values already stored in the database, using the full TypeScript lexicon.
 *
 * Migration 0005 can only map mechanical variants in SQL ("Liquid Cooling"); colloquial values
 * ("sparkies") need `lib/pipeline/normalizer.ts`. Run this (`npm run trades:normalize`) before 0005
 * on a database with legacy data; it is equally safe to run after, when it finds nothing to change.
 *
 * Values that cannot be mapped are reported, never guessed and never deleted — a human decides.
 */
import type { Pool } from "pg";
import { canonicalizeTradeList } from "@/lib/pipeline/normalizer";

interface TradeColumn {
  table: "contractors" | "macro_signals" | "regulatory_policies";
  column: string;
  kind: "scalar" | "array";
}

const TRADE_COLUMNS: readonly TradeColumn[] = [
  { table: "contractors", column: "primary_trade", kind: "scalar" },
  { table: "contractors", column: "secondary_trades", kind: "array" },
  { table: "contractors", column: "standardized_category", kind: "array" },
  { table: "macro_signals", column: "required_trades", kind: "array" },
  { table: "macro_signals", column: "standardized_category", kind: "array" },
  { table: "regulatory_policies", column: "affected_trades", kind: "array" },
];

export interface UnmappedTrade {
  table: string;
  column: string;
  id: string;
  value: string | string[];
  reason: string;
}

export interface TradeBackfillReport {
  /** Rows whose stored value changed (or would, in a dry run). */
  changed: Array<{ table: string; column: string; id: string; from: string | string[]; to: string | string[] }>;
  unmapped: UnmappedTrade[];
  dryRun: boolean;
}

function sameArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function existingColumns(pool: Pool): Promise<Set<string>> {
  const { rows } = await pool.query<{ key: string }>(
    `SELECT table_name || '.' || column_name AS key
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name IN ('contractors', 'macro_signals', 'regulatory_policies')`,
  );
  return new Set(rows.map((row) => row.key));
}

export async function normalizeStoredTrades(pool: Pool, options: { dryRun?: boolean } = {}): Promise<TradeBackfillReport> {
  const dryRun = options.dryRun ?? false;
  const report: TradeBackfillReport = { changed: [], unmapped: [], dryRun };
  const columns = await existingColumns(pool);

  for (const { table, column, kind } of TRADE_COLUMNS) {
    // Columns added by later migrations may not exist yet on the database being upgraded.
    if (!columns.has(`${table}.${column}`)) continue;

    const { rows } = await pool.query<{ id: string; value: string | string[] | null }>(
      `SELECT id::text, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL ORDER BY id`,
    );

    for (const row of rows) {
      const current = row.value as string | string[];
      const values = kind === "scalar" ? [current as string] : (current as string[]);
      const { categories, unknown } = canonicalizeTradeList(values);

      if (unknown.length > 0) {
        report.unmapped.push({ table, column, id: row.id, value: current, reason: `unknown: ${unknown.join(", ")}` });
        continue;
      }

      let next: string | string[];
      if (kind === "scalar") {
        if (categories.length !== 1) {
          report.unmapped.push({
            table,
            column,
            id: row.id,
            value: current,
            reason: `maps to ${categories.length} trades (${categories.join(", ")}); a primary trade must be exactly one`,
          });
          continue;
        }
        next = categories[0];
        if (next === current) continue;
      } else {
        // An array that canonicalises to nothing would violate required_trades' non-empty CHECK.
        if (categories.length === 0 && values.length > 0) {
          report.unmapped.push({ table, column, id: row.id, value: current, reason: "maps to no trade" });
          continue;
        }
        next = categories;
        if (sameArray(next, current as string[])) continue;
      }

      report.changed.push({ table, column, id: row.id, from: current, to: next });
      if (!dryRun) await pool.query(`UPDATE ${table} SET ${column} = $1 WHERE id = $2`, [next, row.id]);
    }
  }
  return report;
}
