/**
 * Denied-party screening: the gate that runs before a contractor can be contacted.
 *
 * US sanctions are strict liability — dealing with a designated party is a violation regardless of
 * intent or diligence — so this is deliberately the least forgiving gate in the pipeline:
 *
 *   - **Fail closed.** A contractor that has never been screened cannot be contacted. There is no
 *     "probably fine" default (migration 0008, `contractor_screening_ok`).
 *   - **A clear result expires when the lists move.** Screening against yesterday's list says
 *     nothing about today's designations, so loading a new snapshot invalidates every earlier clear
 *     result and everyone must be re-screened before the next send.
 *   - **Only an exact or identifier match blocks; weaker evidence goes to review.** Both stop
 *     outreach, because the gate requires a `clear` verdict — the difference is what a human is
 *     asked to do. A near match is never silently resolved in either direction.
 *
 * Matching is deterministic: normalised exact names, suffix-stripped names, and identifiers (tax
 * number, VAT, registration, LEI). Transliteration and phonetic variants are where screening gets
 * genuinely hard, and a scored engine for them belongs behind the same `review` verdict — never
 * `clear`. See the manual ingestion spec for how the cached lists are populated; nothing here
 * fetches anything, so the matcher has no network dependency on a sanctions authority.
 */
import type { Pool, PoolClient } from "pg";

/** Keep equal to the `max_age` default of `contractor_screening_ok` in migration 0008. */
export const SCREENING_MAX_AGE_DAYS = 30;

export type ScreeningDecision = "clear" | "blocked" | "review";

export type MatchBasis = "name_exact" | "alias_exact" | "core_name_exact" | "tax_id" | "lei" | "name_similarity";

export interface ScreeningMatch {
  partyId: string;
  listSource: string;
  partyName: string;
  programs: string[];
  basis: MatchBasis;
  score: number;
}

export interface ScreeningResult {
  contractorId: string;
  decision: ScreeningDecision;
  screenedName: string;
  match: ScreeningMatch | null;
  /** The snapshots in force when this ran; empty means no list is loaded at all. */
  snapshotIds: string[];
  screeningId: string;
}

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * SQL predicate for the matcher's candidate queries: contractors without a current clear screening
 * are never scored, so no copy is generated for someone who cannot lawfully be contacted.
 */
export function screeningClearPredicate(alias: string): string {
  return `contractor_screening_ok(${alias}.id)`;
}

/**
 * An identifier match is conclusive; so is an exact name or alias. A suffix-stripped name match is
 * suggestive but not proof ("ACME TRADING" vs "ACME TRADING CO" can be two firms), so it goes to a
 * human. Either way the contractor is not contacted until the question is settled.
 */
export function decisionFor(basis: MatchBasis | null): ScreeningDecision {
  if (basis === null) return "clear";
  if (basis === "core_name_exact" || basis === "name_similarity") return "review";
  return "blocked";
}

const MATCH_QUERY = `
  WITH target AS (
    SELECT c.id,
           coalesce(nullif(btrim(c.legal_name), ''), c.company_name) AS screened_name,
           nullif(btrim(c.tax_identifier), '') AS tax_identifier,
           nullif(btrim(c.lei), '') AS lei
      FROM contractors c
     WHERE c.id = $1::uuid
  ),
  current_parties AS (
    SELECT p.id, p.list_source, p.primary_name, p.programs
      FROM cached_denied_parties p
      JOIN sanctions_list_snapshots s ON s.id = p.snapshot_id AND s.superseded_at IS NULL
  ),
  hits AS (
    -- Exact name, on the primary name or any alias.
    SELECT n.denied_party_id AS party_id,
           CASE WHEN n.name_type = 'primary' THEN 'name_exact' ELSE 'alias_exact' END AS basis,
           1.000::numeric AS score
      FROM cached_denied_party_names n
      JOIN target t ON n.normalized_name = normalize_party_name(t.screened_name)
     WHERE n.denied_party_id IN (SELECT id FROM current_parties)
    UNION ALL
    -- Same name once a trailing legal form is removed: suggestive, not conclusive.
    SELECT n.denied_party_id, 'core_name_exact', 0.900::numeric
      FROM cached_denied_party_names n
      JOIN target t ON n.core_name = strip_entity_suffix(normalize_party_name(t.screened_name))
     WHERE n.denied_party_id IN (SELECT id FROM current_parties)
       AND n.core_name IS NOT NULL
    UNION ALL
    -- Identifiers: no collisions to worry about, so these are conclusive.
    SELECT i.denied_party_id, 'tax_id', 1.000::numeric
      FROM cached_denied_party_identifiers i
      JOIN target t ON i.normalized_value = normalize_identifier(t.tax_identifier)
     WHERE i.denied_party_id IN (SELECT id FROM current_parties)
       AND i.id_type IN ('tax_id', 'vat', 'registration')
       AND t.tax_identifier IS NOT NULL
    UNION ALL
    SELECT i.denied_party_id, 'lei', 1.000::numeric
      FROM cached_denied_party_identifiers i
      JOIN target t ON i.normalized_value = normalize_identifier(t.lei)
     WHERE i.denied_party_id IN (SELECT id FROM current_parties)
       AND i.id_type = 'lei'
       AND t.lei IS NOT NULL
  )
  SELECT h.party_id, h.basis, h.score, p.list_source, p.primary_name, p.programs,
         (SELECT screened_name FROM target) AS screened_name,
         (SELECT tax_identifier FROM target) AS tax_identifier,
         (SELECT lei FROM target) AS lei
    FROM hits h
    JOIN current_parties p ON p.id = h.party_id
   ORDER BY h.score DESC, h.basis, h.party_id
   LIMIT 1
`;

interface MatchRow {
  party_id: string;
  basis: MatchBasis;
  score: string;
  list_source: string;
  primary_name: string;
  programs: string[];
  screened_name: string;
  tax_identifier: string | null;
  lei: string | null;
}

export class ContractorNotFoundError extends Error {
  constructor(contractorId: string) {
    super(`Contractor not found: ${contractorId}`);
    this.name = "ContractorNotFoundError";
  }
}

/**
 * Screen one contractor against the currently loaded lists and record the result.
 *
 * Recording is the point: the result is the evidence that screening happened, and the gate reads it
 * rather than re-deriving a verdict at send time. A blocked or review result also withdraws anything
 * already queued for that contractor (trigger in 0008).
 */
export async function screenContractor(
  db: Queryable,
  contractorId: string,
  options: { decidedBy?: string; note?: string } = {},
): Promise<ScreeningResult> {
  // Handed a pool, run in a transaction of our own so the lock on the current list snapshots (below)
  // is held until the result is written. Handed a client, the caller's transaction already is one.
  const pool = db as Partial<Pick<Pool, "connect">>;
  if (typeof pool.connect === "function") {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await screenContractorLocked(client, contractorId, options);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return screenContractorLocked(db, contractorId, options);
}

async function screenContractorLocked(
  db: Queryable,
  contractorId: string,
  options: { decidedBy?: string; note?: string },
): Promise<ScreeningResult> {
  const nameRow = await db.query<{ screened_name: string; tax_identifier: string | null; lei: string | null }>(
    `SELECT coalesce(nullif(btrim(legal_name), ''), company_name) AS screened_name,
            nullif(btrim(tax_identifier), '') AS tax_identifier,
            nullif(btrim(lei), '') AS lei
       FROM contractors WHERE id = $1::uuid`,
    [contractorId],
  );
  if (nameRow.rows.length === 0) throw new ContractorNotFoundError(contractorId);
  const screened = nameRow.rows[0];

  // FOR SHARE, not a plain read. A list refresh supersedes the old snapshot before it installs the
  // new one, and that update needs the row exclusively. So a screening in flight makes the refresh
  // wait until the result is written (and the new list is stamped later than it), and a refresh in
  // flight makes this wait and then read the new list. Without the lock a contractor could be
  // matched against the old list but stamped after the new one, which the gate reads as current.
  const snapshots = await db.query<{ id: string }>(
    "SELECT id FROM sanctions_list_snapshots WHERE superseded_at IS NULL ORDER BY list_source FOR SHARE",
  );
  const snapshotIds = snapshots.rows.map((row) => row.id);

  const { rows } = await db.query<MatchRow>(MATCH_QUERY, [contractorId]);
  const hit = rows[0] ?? null;
  const basis = hit?.basis ?? null;
  const decision = decisionFor(basis);

  const inserted = await db.query<{ id: string }>(
    `INSERT INTO contractor_screening_results
       (contractor_id, decision, screened_name, screened_tax_identifier, screened_lei,
        matched_party_id, match_basis, match_score, snapshot_ids, decided_by, note)
     VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, $7, $8::numeric, $9::uuid[], $10, $11)
     RETURNING id`,
    [
      contractorId,
      decision,
      screened.screened_name,
      screened.tax_identifier,
      screened.lei,
      hit?.party_id ?? null,
      basis,
      hit?.score ?? null,
      snapshotIds,
      options.decidedBy ?? "automatic",
      options.note ?? null,
    ],
  );

  return {
    contractorId,
    decision,
    screenedName: screened.screened_name,
    snapshotIds,
    screeningId: inserted.rows[0].id,
    match: hit
      ? {
          partyId: hit.party_id,
          listSource: hit.list_source,
          partyName: hit.primary_name,
          programs: hit.programs,
          basis: hit.basis,
          score: Number(hit.score),
        }
      : null,
  };
}

/** Screen every contractor whose latest result would no longer satisfy the gate. */
export async function screenStaleContractors(
  db: Queryable,
  options: { limit?: number; decidedBy?: string } = {},
): Promise<ScreeningResult[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT c.id
       FROM contractors c
      WHERE c.is_active
        AND NOT contractor_screening_ok(c.id)
      ORDER BY c.id
      LIMIT $1`,
    [options.limit ?? 500],
  );
  const results: ScreeningResult[] = [];
  for (const row of rows) results.push(await screenContractor(db, row.id, { decidedBy: options.decidedBy }));
  return results;
}

/**
 * A human's verdict on a `review`, recorded the same way as an automatic one. Clearing a review
 * requires a named person: that is the accountable act the review exists to force.
 */
export async function recordManualScreening(
  db: Queryable,
  input: {
    contractorId: string;
    decision: ScreeningDecision;
    decidedBy: string;
    note: string;
    matchedPartyId?: string | null;
    matchBasis?: MatchBasis | null;
  },
): Promise<string> {
  if (!input.decidedBy.trim()) throw new Error("recordManualScreening requires a named decider");
  if (!input.note.trim()) throw new Error("recordManualScreening requires a note explaining the decision");
  const screened = await db.query<{ screened_name: string }>(
    `SELECT coalesce(nullif(btrim(legal_name), ''), company_name) AS screened_name
       FROM contractors WHERE id = $1::uuid`,
    [input.contractorId],
  );
  if (screened.rows.length === 0) throw new ContractorNotFoundError(input.contractorId);

  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO contractor_screening_results
       (contractor_id, decision, screened_name, matched_party_id, match_basis, snapshot_ids, decided_by, note)
     SELECT $1::uuid, $2, $3, $4::uuid, $5, coalesce(array_agg(s.id), '{}'), $6, $7
       FROM sanctions_list_snapshots s
      WHERE s.superseded_at IS NULL
     RETURNING id`,
    [
      input.contractorId,
      input.decision,
      screened.rows[0].screened_name,
      input.decision === "clear" ? null : (input.matchedPartyId ?? null),
      input.decision === "clear" ? null : (input.matchBasis ?? "name_similarity"),
      input.decidedBy,
      input.note,
    ],
  );
  return rows[0].id;
}

export interface ListFreshness {
  listSource: string;
  publishedAt: Date;
  retrievedAt: Date;
  recordCount: number;
  ageHours: number;
}

/**
 * Which lists are loaded and how old they are. A list the publisher updates daily but we retrieved a
 * week ago is the quiet failure mode of any screening system, so this is reported rather than assumed.
 */
export async function listFreshness(db: Queryable): Promise<ListFreshness[]> {
  const { rows } = await db.query<{
    list_source: string;
    source_published_at: Date;
    retrieved_at: Date;
    record_count: number;
    age_hours: string;
  }>(
    `SELECT list_source, source_published_at, retrieved_at, record_count,
            (EXTRACT(EPOCH FROM (clock_timestamp() - retrieved_at)) / 3600)::numeric(10,2) AS age_hours
       FROM sanctions_list_snapshots
      WHERE superseded_at IS NULL
      ORDER BY list_source`,
  );
  return rows.map((row) => ({
    listSource: row.list_source,
    publishedAt: row.source_published_at,
    retrievedAt: row.retrieved_at,
    recordCount: row.record_count,
    ageHours: Number(row.age_hours),
  }));
}

export interface ScreeningPosture {
  lists: ListFreshness[];
  staleLists: string[];
  activeContractors: number;
  clearedContractors: number;
  blockedContractors: number;
  reviewContractors: number;
  neverScreened: number;
  /**
   * Active contractors whose last result no longer counts: a `clear` older than the current list
   * snapshot or past its age limit. They are in none of the other buckets, so without this the
   * four numbers do not add up to the active total and the gap is invisible.
   */
  lapsed: number;
}

/** One call for an operator dashboard or a pre-dispatch check. */
export async function screeningPosture(db: Queryable, maxListAgeHours = 24): Promise<ScreeningPosture> {
  const lists = await listFreshness(db);
  const { rows } = await db.query<{
    active: string;
    cleared: string;
    blocked: string;
    review: string;
    never_screened: string;
  }>(
    `SELECT count(*) FILTER (WHERE c.is_active) AS active,
            count(*) FILTER (WHERE c.is_active AND contractor_screening_ok(c.id)) AS cleared,
            count(*) FILTER (WHERE c.is_active AND s.decision = 'blocked') AS blocked,
            count(*) FILTER (WHERE c.is_active AND s.decision = 'review') AS review,
            count(*) FILTER (WHERE c.is_active AND s.contractor_id IS NULL) AS never_screened
       FROM contractors c
       LEFT JOIN contractor_latest_screening s ON s.contractor_id = c.id`,
  );
  const counts = rows[0];
  return {
    lists,
    staleLists: lists.filter((list) => list.ageHours > maxListAgeHours).map((list) => list.listSource),
    activeContractors: Number(counts.active),
    clearedContractors: Number(counts.cleared),
    blockedContractors: Number(counts.blocked),
    reviewContractors: Number(counts.review),
    neverScreened: Number(counts.never_screened),
    lapsed: Math.max(
      0,
      Number(counts.active) -
        Number(counts.cleared) -
        Number(counts.blocked) -
        Number(counts.review) -
        Number(counts.never_screened),
    ),
  };
}
