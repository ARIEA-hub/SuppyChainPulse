/**
 * The queue between an official register and a live policy.
 *
 * Polling writes candidates. A person promotes one into `regulatory_policies` by saying which
 * trades it affects and which jurisdiction it binds, or dismisses it with a reason. There is no
 * third path, and in particular there is no automatic one.
 *
 * That is not caution for its own sake. A Federal Register rule states an agency and a CFR title
 * and part; it does not state `hvac`. The vocabulary already refuses to accept a trade phrase it
 * does not recognise — `upsertPolicy` throws `PolicyTradeError` rather than storing free text —
 * because a policy whose `affected_trades` are wrong does not fail loudly: it matches the wrong
 * contractors, and they get email about a rule that does not apply to them. `suggestTrades` puts
 * likely slugs in front of the reviewer and is read by nothing else.
 */
import type { Pool } from "pg";
import { upsertPolicy, type PolicyWriteDeps } from "@/lib/ingestion/policies";
import { normalizeTradeText, type TradeSlug } from "@/lib/pipeline/normalizer";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";
import { classifyScope, type RegulatoryScope } from "@/lib/regulatory/scope";

export interface RegulatorySource {
  code: string;
  name: string;
  homepage: string;
  apiBase: string | null;
  defaultJurisdiction: string;
  licenceNote: string;
  enabled: boolean;
  /** Whether a document from here may become a policy unattended. Off unless switched on. */
  autoPromote: boolean;
  lastPolledAt: string | null;
  lastDocumentDate: string | null;
}

export async function listSources(pool: Pool): Promise<RegulatorySource[]> {
  const { rows } = await pool.query<Record<string, string | boolean | null>>(
    `SELECT code, name, homepage, api_base, default_jurisdiction, licence_note, enabled,
            auto_promote,
            to_char(last_polled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS last_polled_at,
            last_document_date::text AS last_document_date
       FROM regulatory_sources ORDER BY code`,
  );
  return rows.map((row) => ({
    code: row.code as string,
    name: row.name as string,
    homepage: row.homepage as string,
    apiBase: row.api_base as string | null,
    defaultJurisdiction: row.default_jurisdiction as string,
    licenceNote: row.licence_note as string,
    enabled: row.enabled as boolean,
    autoPromote: row.auto_promote as boolean,
    lastPolledAt: row.last_polled_at as string | null,
    lastDocumentDate: row.last_document_date as string | null,
  }));
}

export async function getSource(pool: Pool, code: string): Promise<RegulatorySource | null> {
  return (await listSources(pool)).find((source) => source.code === code) ?? null;
}

/**
 * Trades the vocabulary recognises in a document's own words. Advisory only.
 *
 * An empty result means the text used no phrase this system knows — which is the common case for a
 * rule written in regulatory language — not that no trade is affected. Treating empty as "no
 * trades" and promoting on it would create a policy that reaches nobody while looking complete.
 */
export function suggestTrades(document: Pick<RegulatoryDocument, "title" | "abstract">): TradeSlug[] {
  const text = [document.title, document.abstract ?? ""].join(". ");
  return normalizeTradeText(text).categories;
}

export interface IngestResult {
  fetched: number;
  inserted: number;
  /** Already present and still unreviewed: the text was refreshed. */
  refreshed: number;
  /** Already present and already decided: left exactly as it was. */
  settled: number;
  /** Of the new ones, how many the CFR triage put in front of a reviewer rather than behind them. */
  reviewable: number;
  newestPublishedOn: string | null;
}

/**
 * Record fetched documents as candidates.
 *
 * Idempotent on `(source, document_number)`. A candidate nobody has looked at yet is refreshed,
 * because registers correct documents after publication and the reviewer should see the current
 * text. A candidate already promoted or dismissed is left untouched — the database refuses the
 * update anyway, and that refusal is the point: a decision is not quietly overwritten by a poll.
 */
export async function ingestDocuments(
  pool: Pool,
  sourceCode: string,
  documents: readonly RegulatoryDocument[],
): Promise<IngestResult> {
  const result: IngestResult = {
    fetched: documents.length,
    inserted: 0,
    refreshed: 0,
    settled: 0,
    reviewable: 0,
    newestPublishedOn: null,
  };

  for (const document of documents) {
    if (result.newestPublishedOn === null || document.publishedOn > result.newestPublishedOn) {
      result.newestPublishedOn = document.publishedOn;
    }

    const verdict = classifyScope(document.citations);
    if (verdict.scope !== "out_of_scope") result.reviewable += 1;

    const { rows } = await pool.query<{ inserted: boolean; status: string }>(
      `INSERT INTO policy_candidates
         (source_code, document_number, title, abstract, url, published_on, effective_on,
          agencies, citations, raw, suggested_trades, scope, scope_reason)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8::text[], $9::jsonb, $10::jsonb, $11::text[], $12, $13)
       ON CONFLICT (source_code, document_number) DO UPDATE
          SET title = EXCLUDED.title,
              abstract = EXCLUDED.abstract,
              url = EXCLUDED.url,
              effective_on = EXCLUDED.effective_on,
              agencies = EXCLUDED.agencies,
              citations = EXCLUDED.citations,
              raw = EXCLUDED.raw,
              suggested_trades = EXCLUDED.suggested_trades,
              scope = EXCLUDED.scope,
              scope_reason = EXCLUDED.scope_reason,
              retrieved_at = clock_timestamp()
        WHERE policy_candidates.status = 'new'
       RETURNING (xmax = 0) AS inserted, status`,
      [
        sourceCode,
        document.documentNumber,
        document.title,
        document.abstract,
        document.url,
        document.publishedOn,
        document.effectiveOn,
        document.agencies,
        JSON.stringify(document.citations),
        JSON.stringify(document.raw),
        suggestTrades(document),
        verdict.scope,
        verdict.reason,
      ],
    );

    // No row back means the WHERE on the DO UPDATE excluded it: already reviewed, left alone.
    if (rows.length === 0) result.settled += 1;
    else if (rows[0].inserted) result.inserted += 1;
    else result.refreshed += 1;
  }

  return result;
}

/** Note that a poll happened, and how far it got, so the next one resumes rather than refetching. */
export async function recordPoll(pool: Pool, sourceCode: string, newestPublishedOn: string | null): Promise<void> {
  await pool.query(
    `UPDATE regulatory_sources
        SET last_polled_at = clock_timestamp(),
            last_document_date = greatest(coalesce(last_document_date, '0001-01-01'::date), $2::date)
      WHERE code = $1`,
    [sourceCode, newestPublishedOn],
  );
}

export interface Candidate {
  id: string;
  sourceCode: string;
  documentNumber: string;
  title: string;
  abstract: string | null;
  url: string;
  publishedOn: string;
  effectiveOn: string | null;
  agencies: string[];
  suggestedTrades: string[];
  scope: RegulatoryScope;
  scopeReason: string;
  status: "new" | "promoted" | "dismissed";
  reviewedBy: string | null;
  dismissedReason: string | null;
  promotedPolicyId: string | null;
}

export async function listCandidates(
  pool: Pool,
  options: {
    status?: Candidate["status"];
    limit?: number;
    reviewableOnly?: boolean;
    sourceCode?: string;
    /** Oldest published first. Default is newest first. */
    oldestFirst?: boolean;
  } = {},
): Promise<Candidate[]> {
  const { rows } = await pool.query<Record<string, never>>(
    `SELECT id, source_code, document_number, title, abstract, url,
            published_on::text AS published_on, effective_on::text AS effective_on,
            agencies, suggested_trades, scope, scope_reason, status, reviewed_by,
            dismissed_reason, promoted_policy_id
       FROM policy_candidates
      WHERE ($1::text IS NULL OR status = $1)
        AND ($3::boolean IS NOT TRUE OR scope <> 'out_of_scope')
        AND ($4::text IS NULL OR source_code = $4)
      ORDER BY CASE WHEN $5::boolean THEN published_on END ASC,
               CASE WHEN $5::boolean THEN NULL ELSE published_on END DESC,
               document_number
      LIMIT $2`,
    [
      options.status ?? null,
      options.limit ?? 50,
      options.reviewableOnly ?? false,
      options.sourceCode ?? null,
      options.oldestFirst ?? false,
    ],
  );
  return rows.map((row: Record<string, unknown>) => ({
    id: row.id as string,
    sourceCode: row.source_code as string,
    documentNumber: row.document_number as string,
    title: row.title as string,
    abstract: row.abstract as string | null,
    url: row.url as string,
    publishedOn: row.published_on as string,
    effectiveOn: row.effective_on as string | null,
    agencies: row.agencies as string[],
    suggestedTrades: row.suggested_trades as string[],
    scope: row.scope as RegulatoryScope,
    scopeReason: row.scope_reason as string,
    status: row.status as Candidate["status"],
    reviewedBy: row.reviewed_by as string | null,
    dismissedReason: row.dismissed_reason as string | null,
    promotedPolicyId: row.promoted_policy_id as string | null,
  }));
}

export interface PromoteInput {
  candidateId: string;
  /** Set when a trade map chose the trades rather than a person. */
  automatic?: { mapVersion: string; rationale: string };
  /** The trades this rule actually binds. A human judgement; the suggestion is not consulted. */
  affectedTrades: readonly string[];
  /** Defaults to the source's jurisdiction. Must have a boundary loaded, or it reaches nobody. */
  jurisdiction?: string;
  /** Required when the register did not state one: an intimation names this date to suppliers. */
  enforcementDate?: string;
  policyCode?: string;
  reviewedBy: string;
}

/**
 * Promote a candidate into a live policy.
 *
 * Everything that makes a policy usable is checked by `upsertPolicy` — trades against the
 * vocabulary, jurisdiction against loaded geometry, the embedding composed in the active space — so
 * this adds only what a promotion means on top of a write: an enforcement date that is actually
 * known, provenance back to the document, and a named reviewer.
 */
export async function promoteCandidate(pool: Pool, input: PromoteInput, deps: PolicyWriteDeps): Promise<string> {
  if (input.reviewedBy.trim() === "") throw new Error("A promotion must name who made it.");
  if (input.affectedTrades.length === 0) {
    throw new Error(
      "A policy with no affected trades matches nobody. Name the trades this rule binds, or dismiss it.",
    );
  }

  const { rows } = await pool.query<{
    source_code: string;
    document_number: string;
    title: string;
    abstract: string | null;
    url: string;
    published_on: string;
    effective_on: string | null;
    default_jurisdiction: string;
    status: string;
  }>(
    `SELECT c.source_code, c.document_number, c.title, c.abstract, c.url,
            c.published_on::text AS published_on, c.effective_on::text AS effective_on,
            s.default_jurisdiction, c.status
       FROM policy_candidates c
       JOIN regulatory_sources s ON s.code = c.source_code
      WHERE c.id = $1::uuid`,
    [input.candidateId],
  );
  if (rows.length === 0) throw new Error("No such candidate.");
  const candidate = rows[0];
  if (candidate.status !== "new") throw new Error(`That candidate was already ${candidate.status}.`);

  const enforcementDate = input.enforcementDate ?? candidate.effective_on;
  if (enforcementDate === null) {
    throw new Error(
      `The register states no effective date for ${candidate.document_number}. Supply one from the ` +
        "document text — an intimation tells suppliers this date, so it cannot be guessed.",
    );
  }

  const { policyId } = await upsertPolicy(
    {
      policyCode: input.policyCode ?? `${candidate.source_code}:${candidate.document_number}`,
      title: candidate.title,
      jurisdiction: input.jurisdiction ?? candidate.default_jurisdiction,
      impactSummary: candidate.abstract,
      affectedTrades: [...input.affectedTrades],
      enforcementDate,
    },
    deps,
  );

  await pool.query(
    `UPDATE regulatory_policies
        SET source_code = $2, source_document_number = $3, source_url = $4,
            published_on = $5::date, retrieved_at = clock_timestamp(), source_excerpt = $6,
            promoted_automatically = $7, trade_map_version = $8, trade_rationale = $9
      WHERE id = $1::uuid`,
    [
      policyId,
      candidate.source_code,
      candidate.document_number,
      candidate.url,
      candidate.published_on,
      candidate.abstract,
      input.automatic !== undefined,
      input.automatic?.mapVersion ?? null,
      input.automatic?.rationale ?? null,
    ],
  );

  await pool.query(
    `UPDATE policy_candidates
        SET status = 'promoted', promoted_policy_id = $2::uuid, reviewed_by = $3,
            reviewed_at = clock_timestamp(), promoted_automatically = $4
      WHERE id = $1::uuid`,
    [input.candidateId, policyId, input.reviewedBy, input.automatic !== undefined],
  );

  return policyId;
}

/** Dismiss a candidate. The reason is required: "not relevant" is a decision somebody will question. */
export async function dismissCandidate(
  pool: Pool,
  candidateId: string,
  reviewedBy: string,
  reason: string,
): Promise<void> {
  if (reviewedBy.trim() === "" || reason.trim() === "") {
    throw new Error("Dismissing a candidate needs both who decided and why.");
  }
  const { rowCount } = await pool.query(
    `UPDATE policy_candidates
        SET status = 'dismissed', dismissed_reason = $3, reviewed_by = $2, reviewed_at = clock_timestamp()
      WHERE id = $1::uuid AND status = 'new'`,
    [candidateId, reviewedBy, reason],
  );
  if (rowCount === 0) throw new Error("No such candidate awaiting review — it may already have been decided.");
}

export interface RegulatoryPosture {
  sources: number;
  enabledSources: number;
  pending: number;
  /** Pending and not triaged out: what a reviewer actually has to look at. */
  pendingReviewable: number;
  promoted: number;
  dismissed: number;
  oldestPendingDate: string | null;
}

export async function regulatoryPosture(pool: Pool): Promise<RegulatoryPosture> {
  const { rows } = await pool.query<Record<string, string | null>>(
    `SELECT (SELECT count(*) FROM regulatory_sources)::text AS sources,
            (SELECT count(*) FROM regulatory_sources WHERE enabled)::text AS enabled_sources,
            (SELECT count(*) FROM policy_candidates WHERE status = 'new')::text AS pending,
            (SELECT count(*) FROM policy_candidates WHERE status = 'new' AND scope <> 'out_of_scope')::text
              AS pending_reviewable,
            (SELECT count(*) FROM policy_candidates WHERE status = 'promoted')::text AS promoted,
            (SELECT count(*) FROM policy_candidates WHERE status = 'dismissed')::text AS dismissed,
            (SELECT min(published_on)::text FROM policy_candidates
              WHERE status = 'new' AND scope <> 'out_of_scope') AS oldest_pending`,
  );
  const row = rows[0];
  return {
    sources: Number(row.sources),
    enabledSources: Number(row.enabled_sources),
    pending: Number(row.pending),
    pendingReviewable: Number(row.pending_reviewable),
    promoted: Number(row.promoted),
    dismissed: Number(row.dismissed),
    oldestPendingDate: row.oldest_pending,
  };
}
