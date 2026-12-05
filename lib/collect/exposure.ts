/**
 * Recording what was shown (migration 0031). Collection only; called from `lib/collect/surfaces.ts`.
 *
 * `logExposure` takes a whole ranked list so position and list size are derived from the order,
 * never typed in by a caller who could get them wrong.
 */
import type { Pool } from "pg";

export interface ExposedItem {
  itemType: string;
  itemId: string;
  /** Why it ranked there, in a sentence a reviewer could check. */
  rankBasis: string;
  /** Only for items chosen by exploration. Leave out when ordered deterministically. */
  selectionProbability?: number;
}

export interface ExposureContext {
  surface: string;
  viewer: string;
  rankerVersion: string;
}

export async function logExposure(pool: Pool, context: ExposureContext, ranked: readonly ExposedItem[]): Promise<number> {
  if (ranked.length === 0) return 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [index, item] of ranked.entries()) {
      await client.query(
        `INSERT INTO exposure_log
           (surface, item_type, item_id, viewer, rank_position, list_size, rank_basis, ranker_version, selection_probability)
         VALUES ($1::text, $2::text, $3::uuid, $4::text, $5::int, $6::int, $7::text, $8::text, $9::numeric)`,
        [context.surface, item.itemType, item.itemId, context.viewer, index + 1, ranked.length, item.rankBasis, context.rankerVersion, item.selectionProbability ?? null],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return ranked.length;
}
