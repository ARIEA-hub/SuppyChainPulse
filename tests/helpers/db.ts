import path from "node:path";
import type { Pool } from "pg";
import { createPool } from "@/lib/db/pool";
import { runMigrations } from "@/lib/db/migrate";
import type { EmbeddingSpace } from "@/lib/embeddings/provenance";
import { silentLogger } from "@/lib/logger";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import type { OutreachCopyPayload } from "@/lib/pipeline/masking";
import type { OutreachCopyGenerator } from "@/lib/pipeline/types";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

/** Integration suites are skipped (not failed) when no test database is configured. */
export const hasTestDb = Boolean(TEST_DATABASE_URL);

const EMBEDDING_DIM = 1536;

/**
 * resetSchema() drops the whole public schema. Refuse to run against anything that is not obviously a
 * throwaway database, so a mis-set TEST_DATABASE_URL can never wipe real data.
 */
function assertDisposableDatabase(url: string): void {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!/test/i.test(dbName)) {
    throw new Error(
      `Refusing to reset database "${dbName}": TEST_DATABASE_URL must point at a database whose name contains "test".`,
    );
  }
}

export function createTestPool(): Pool {
  if (!TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is not set");
  assertDisposableDatabase(TEST_DATABASE_URL);
  return createPool({ connectionString: TEST_DATABASE_URL, max: 5 }, silentLogger);
}

/** Drop everything and re-apply all migrations from scratch. */
export async function resetSchema(pool: Pool): Promise<void> {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await runMigrations(pool, path.resolve(import.meta.dirname, "..", "..", "db", "migrations"), silentLogger);
}

export async function truncateAll(pool: Pool): Promise<void> {
  await pool.query(
    `TRUNCATE matched_opportunities, contractors, macro_signals, regulatory_policies, trade_lanes,
             trade_nodes, email_suppressions, unsubscribe_tokens, consent_records,
             contractor_screening_results, cached_denied_parties, sanctions_list_snapshots,
             geographic_hazard_zones, match_verifications, feedback_events CASCADE`,
  );
}

/**
 * A 1536-d vector whose cosine similarity to the signal vector `e0 = [1, 0, 0, ...]` is exactly `cosine`.
 * v = cosine * e0 + sqrt(1 - cosine^2) * e1, so |v| = 1 and v . e0 = cosine.
 */
export function vectorWithCosine(cosine: number): string {
  const values = new Array<number>(EMBEDDING_DIM).fill(0);
  values[0] = cosine;
  values[1] = Math.sqrt(Math.max(0, 1 - cosine * cosine));
  return `[${values.join(",")}]`;
}

export const SIGNAL_VECTOR = vectorWithCosine(1);

/**
 * The embedding space the matcher accepts under default configuration. Fixture vectors are stamped
 * with it so the embedding-space guard lets them be compared; pass `space: null` to write a legacy
 * vector with no provenance, which the guard must skip.
 */
export const ACTIVE_SPACE: EmbeddingSpace = loadPipelineConfig({}).embeddingSpace;

/** Provenance columns for a fixture row: set only when there is a vector and a space to claim. */
function provenance(embedding: string | null, space: EmbeddingSpace | null | undefined): [string | null, number | null] {
  const resolved = space === undefined ? ACTIVE_SPACE : space;
  if (embedding === null || resolved === null) return [null, null];
  return [resolved.model, resolved.canonicalWeight];
}
/**
 * A complete outreach sender identity for tests (placeholder values; the base URL uses the reserved
 * .example TLD). Without one the pipeline queues nothing, so suites that expect 'outreach_queued'
 * load their config with it.
 */
export const TEST_OUTREACH_ENV = {
  OUTREACH_SENDER_LEGAL_NAME: "SupplyChainPulse Test Co.",
  OUTREACH_SENDER_POSTAL_ADDRESS: "100 Placeholder Way, Suite 200, Columbus, OH 43215",
  OUTREACH_PUBLIC_BASE_URL: "https://app.demo.example",
} as const;

/**
 * An unsubscribe token for the contractor's address and copy that embeds it: what migration 0006
 * requires of any row written directly as 'outreach_queued' / 'outreach_sent'. Tests of the OTHER
 * backstops use it so that it is their trigger, not the compliance trigger, that rejects the row.
 */
export async function compliantOutreach(pool: Pool, contractorId: string): Promise<{ token: string; copy: string }> {
  const { rows } = await pool.query<{ token: string }>(
    `INSERT INTO unsubscribe_tokens (email_normalized)
     SELECT normalize_email(contact_email) FROM contractors WHERE id = $1
     ON CONFLICT (email_normalized) DO UPDATE SET email_normalized = EXCLUDED.email_normalized
     RETURNING token`,
    [contractorId],
  );
  const token = rows[0].token;
  return { token, copy: `Subject: Test\n\nBody.\n\n--\nUnsubscribe: https://app.demo.example/unsubscribe?token=${token}` };
}

export const ZERO_VECTOR = `[${new Array<number>(EMBEDDING_DIM).fill(0).join(",")}]`;

/** Columbus, OH — the coordinates used by spec §10 test 1 (given there as lat, lng). */
export const COLUMBUS = { lat: 39.9612, lng: -82.9988 } as const;

export interface SignalSeed {
  visible?: boolean;
  trades?: string[];
  embedding?: string | null;
  location?: { lat: number; lng: number };
  title?: string;
  description?: string | null;
  budget?: number;
  currency?: string;
  pillar?: string;
  /** Embedding space to stamp; `null` writes a legacy vector the matcher will refuse. */
  space?: EmbeddingSpace | null;
}

export async function insertSignal(pool: Pool, seed: SignalSeed = {}): Promise<string> {
  const location = seed.location ?? COLUMBUS;
  const embedding = seed.embedding === undefined ? SIGNAL_VECTOR : seed.embedding;
  const [model, weight] = provenance(embedding, seed.space);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO macro_signals
       (pillar, title, description, allocated_budget, currency, project_visibility_state,
        required_trades, embedding, location_point,
        embedding_model, embedding_canonical_weight, embedded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector,
             ST_SetSRID(ST_MakePoint($9, $10), 4326)::geography,
             $11::text, $12::numeric, CASE WHEN $11::text IS NULL THEN NULL ELSE clock_timestamp() END)
     RETURNING id`,
    [
      seed.pillar ?? "ai_chips",
      seed.title ?? "Hyperscale Data Center Campus",
      seed.description === undefined ? "Liquid-cooled 200MW campus." : seed.description,
      seed.budget ?? 12_500_000,
      seed.currency ?? "USD",
      seed.visible ?? true,
      seed.trades ?? ["liquid_cooling"],
      embedding,
      location.lng, // ST_MakePoint(x, y) = (longitude, latitude)
      location.lat,
      model,
      weight,
    ],
  );
  return rows[0].id;
}

export interface ContractorSeed {
  name?: string;
  /** Distance due-north of the signal, in miles. Placed with ST_Project so the distance is exact. */
  milesFromSignal: number;
  bearingDegrees?: number;
  primaryTrade?: string;
  secondaryTrades?: string[] | null;
  embedding?: string | null;
  active?: boolean;
  /** Cleared to receive masked confidential outreach. Defaults false, matching the column default. */
  verified?: boolean;
  /** Embedding space to stamp; `null` writes a legacy vector the matcher will skip. */
  space?: EmbeddingSpace | null;
  /** Outreach address. Defaults to one shared placeholder; set it where suppression is under test. */
  email?: string;
  /**
   * Denied-party screening state (0008). Defaults to a recorded `clear` result, because the gate is
   * fail-closed: without one, no fixture could ever be queued for outreach. Set "none" to test the
   * gate itself, or "blocked"/"review" to test what a hit does.
   */
  screening?: "clear" | "blocked" | "review" | "none";
  /** Registered legal name and identifiers, for screening tests. */
  legalName?: string;
  taxIdentifier?: string;
  lei?: string;
}

export async function insertContractorNear(pool: Pool, signalId: string, seed: ContractorSeed): Promise<string> {
  const verified = seed.verified ?? false;
  const embedding = seed.embedding === undefined ? vectorWithCosine(0.9) : seed.embedding;
  const [model, weight] = provenance(embedding, seed.space);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO contractors
       (company_name, primary_trade, secondary_trades, embedding, location_point, contact_email, is_active,
        is_verified, verified_at, embedding_model, embedding_canonical_weight, embedded_at,
        legal_name, tax_identifier, lei)
     SELECT $2, $3, $4, $5::vector,
            ST_Project(s.location_point, $6::float8 * 1609.344, radians($7::float8))::geography,
            COALESCE($12, 'estimator@example.com'), $8, $9, CASE WHEN $9 THEN now() END,
            $10::text, $11::numeric, CASE WHEN $10::text IS NULL THEN NULL ELSE clock_timestamp() END,
            $13, $14, $15
       FROM macro_signals s WHERE s.id = $1
     RETURNING id`,
    [
      signalId,
      seed.name ?? "Acme Cooling Co",
      seed.primaryTrade ?? "liquid_cooling",
      seed.secondaryTrades ?? null,
      embedding,
      seed.milesFromSignal,
      seed.bearingDegrees ?? 0,
      seed.active ?? true,
      verified,
      model,
      weight,
      seed.email ?? null,
      seed.legalName ?? null,
      seed.taxIdentifier ?? null,
      seed.lei ?? null,
    ],
  );
  const contractorId = rows[0].id;

  // Screening is fail-closed, so a fixture with no result can never be contacted. Recording a clear
  // result by default keeps every existing suite testing what it was written to test.
  const screening = seed.screening ?? "clear";
  if (screening !== "none") {
    await recordFixtureScreening(pool, contractorId, screening);
  }
  return contractorId;
}

/**
 * A screening result for a fixture. A non-clear decision needs a party to point at, so one is
 * created in a throwaway snapshot — the same shape the real ingestion produces.
 */
export async function recordFixtureScreening(
  pool: Pool,
  contractorId: string,
  decision: "clear" | "blocked" | "review",
): Promise<void> {
  if (decision === "clear") {
    await pool.query(
      `INSERT INTO contractor_screening_results (contractor_id, decision, screened_name, decided_by)
       SELECT $1::uuid, 'clear', coalesce(nullif(btrim(legal_name), ''), company_name), 'test-fixture'
         FROM contractors WHERE id = $1::uuid`,
      [contractorId],
    );
    return;
  }
  const { rows } = await pool.query<{ id: string }>(
    `WITH snap AS (
       INSERT INTO sanctions_list_snapshots
         (list_source, source_published_at, record_count, sha256, source_url, retrieved_at)
       VALUES ('OFAC_SDN', now(), 1, repeat('a', 64), 'https://example.invalid/sdn.xml',
               now() - interval '1 minute')
       ON CONFLICT DO NOTHING
       RETURNING id
     )
     INSERT INTO cached_denied_parties (snapshot_id, list_source, source_uid, party_type, primary_name)
     SELECT COALESCE((SELECT id FROM snap),
                     (SELECT id FROM sanctions_list_snapshots WHERE superseded_at IS NULL LIMIT 1)),
            'OFAC_SDN', 'fixture-' || $1::text, 'entity', 'FIXTURE DENIED PARTY'
     RETURNING id`,
    [contractorId],
  );
  await pool.query(
    `INSERT INTO contractor_screening_results
       (contractor_id, decision, screened_name, matched_party_id, match_basis, match_score, decided_by)
     SELECT $1::uuid, $2::text, coalesce(nullif(btrim(legal_name), ''), company_name), $3::uuid,
            CASE WHEN $2::text = 'blocked' THEN 'name_exact' ELSE 'core_name_exact' END, 1.000, 'test-fixture'
       FROM contractors WHERE id = $1::uuid`,
    [contractorId, decision, rows[0].id],
  );
}

export interface PolicySeed {
  code?: string;
  title?: string;
  jurisdiction?: string;
  affectedTrades?: string[];
  embedding?: string | null;
  impactSummary?: string | null;
  enforcementDate?: string;
  /** Embedding space to stamp; `null` writes a legacy vector the matcher will skip. */
  space?: EmbeddingSpace | null;
}

export async function insertPolicy(pool: Pool, seed: PolicySeed = {}): Promise<string> {
  const embedding = seed.embedding === undefined ? vectorWithCosine(0.88) : seed.embedding;
  const [model, weight] = provenance(embedding, seed.space);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO regulatory_policies
       (policy_code, title, jurisdiction, impact_summary, affected_trades, embedding, enforcement_date,
        embedding_model, embedding_canonical_weight, embedded_at)
     VALUES ($1, $2, $3, $4, $5, $6::vector, $7::date,
             $8::text, $9::numeric, CASE WHEN $8::text IS NULL THEN NULL ELSE clock_timestamp() END)
     RETURNING id`,
    [
      seed.code ?? `BABA_STEEL_${Math.random().toString(36).slice(2, 9)}`,
      seed.title ?? "BABA iron and steel: all manufacturing processes in the United States",
      seed.jurisdiction ?? "US-FEDERAL",
      seed.impactSummary === undefined ? "Iron and steel in federally funded infrastructure must be melted, poured and processed in the US (2 CFR 184)." : seed.impactSummary,
      seed.affectedTrades ?? ["liquid_cooling"],
      embedding,
      seed.enforcementDate ?? "2027-01-01",
      model,
      weight,
    ],
  );
  return rows[0].id;
}

/** Test double for the LLM: deterministic copy, call recording, per-company failure injection, and a hook. */
export class FakeCopyGenerator implements OutreachCopyGenerator {
  readonly calls: OutreachCopyPayload[] = [];
  failFor = new Set<string>();
  beforeReturn?: () => Promise<void>;

  /** Payloads the pipeline sent for a given disclosure mode. */
  callsFor<M extends OutreachCopyPayload["mode"]>(mode: M): Extract<OutreachCopyPayload, { mode: M }>[] {
    return this.calls.filter((call): call is Extract<OutreachCopyPayload, { mode: M }> => call.mode === mode);
  }

  async generate(payload: OutreachCopyPayload): Promise<string> {
    this.calls.push(payload);
    if (this.beforeReturn) await this.beforeReturn();
    if (this.failFor.has(payload.companyName)) throw new Error(`simulated LLM failure for ${payload.companyName}`);
    switch (payload.mode) {
      case "full":
        return `Subject: ${payload.projectTitle}\n\nHello ${payload.companyName} — ${Math.round(payload.distanceMiles)} miles away.`;
      case "masked":
        return `Subject: ${payload.alias}\n\nHello ${payload.companyName} — ${payload.proximity}, ${payload.budgetBand}.`;
      case "policy_only":
        return `Subject: ${payload.policyCode}\n\nHello ${payload.companyName} — ${payload.policyTitle} takes effect ${payload.enforcementDate}.`;
    }
  }
}

/** Logger that records every message so tests can assert on log output (spec §10 test 2). */
export function recordingLogger(): { messages: string[]; logger: import("@/lib/logger").Logger } {
  const messages: string[] = [];
  const push = (message: string) => void messages.push(message);
  return { messages, logger: { info: push, warn: push, error: push } };
}
