/**
 * Regulatory policy writes — the policy counterpart of signal ingestion.
 *
 * `affected_trades` is canonicalised on write so it speaks the same vocabulary as
 * `macro_signals.required_trades` and `contractors.primary_trade`. The policy-notice query joins on
 * `affected_trades && required_trades`; with free text on either side that overlap silently comes
 * up empty. Unknown values are refused, exactly as signal ingestion refuses them, and the database
 * trigger from migration 0005 enforces the same rule for any other writer.
 *
 * The policy vector is composed like every other vector (canonical trades weighted over raw text),
 * because policy notices are ranked by contractor-to-policy similarity.
 */
import type { Pool } from "pg";
import { z } from "zod";
import { composeTradeEmbedding, toPgVector } from "@/lib/embeddings/composite";
import type { EmbeddingProvider } from "@/lib/embeddings/provider";
import { storedWeight } from "@/lib/embeddings/provenance";
import {
  canonicalEmbeddingText,
  canonicalizeTradeList,
  naicsFor,
  type TradeSlug,
} from "@/lib/pipeline/normalizer";

export const policyInputSchema = z.object({
  policyCode: z.string().min(1).max(100),
  title: z.string().min(1),
  jurisdiction: z.string().min(1).max(100),
  impactSummary: z.string().nullable().optional(),
  /** Free text or canonical slugs; canonicalised before storage. */
  affectedTrades: z.array(z.string().min(1)).min(1),
  enforcementDate: z.iso.date(),
});

export type PolicyInput = z.input<typeof policyInputSchema>;

export class PolicyTradeError extends Error {
  constructor(readonly unknownTrades: string[]) {
    super(`Unrecognised affected trade(s): ${unknownTrades.join(", ")}. Add them to the vocabulary or correct the source mapping.`);
    this.name = "PolicyTradeError";
  }
}

export class PolicyJurisdictionError extends Error {
  constructor(readonly jurisdiction: string) {
    super(`Jurisdiction "${jurisdiction}" has no boundary in jurisdiction_boundaries; load it before scoping a policy to it.`);
    this.name = "PolicyJurisdictionError";
  }
}

export interface PolicyPlan {
  affectedTrades: TradeSlug[];
  naics: string[];
  canonicalText: string;
  rawText: string;
}

export function planPolicyProfile(input: { title: string; impactSummary?: string | null; affectedTrades: readonly string[] }): PolicyPlan {
  const { categories, unknown } = canonicalizeTradeList(input.affectedTrades);
  if (unknown.length > 0) throw new PolicyTradeError(unknown);
  if (categories.length === 0) throw new PolicyTradeError([...input.affectedTrades]);
  return {
    affectedTrades: categories,
    naics: naicsFor(categories),
    canonicalText: canonicalEmbeddingText(categories),
    rawText: [input.title, input.impactSummary ?? ""].filter(Boolean).join("\n"),
  };
}

export interface PolicyWriteDeps {
  pool: Pool;
  embeddings: EmbeddingProvider;
  canonicalWeight: number;
}

/** Insert or update a policy by `policy_code`, canonical and embedded. Returns its id. */
export async function upsertPolicy(input: PolicyInput, deps: PolicyWriteDeps): Promise<{ policyId: string; plan: PolicyPlan }> {
  const policy = policyInputSchema.parse(input);
  const plan = planPolicyProfile(policy);
  const embedding = await composeTradeEmbedding(
    deps.embeddings,
    { canonicalText: plan.canonicalText, rawText: plan.rawText },
    deps.canonicalWeight,
  );

  try {
    const { rows } = await deps.pool.query<{ id: string }>(
      `INSERT INTO regulatory_policies
         (policy_code, title, jurisdiction, impact_summary, affected_trades, enforcement_date, embedding,
          embedding_model, embedding_canonical_weight, embedded_at)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7::vector, $8, $9, clock_timestamp())
       ON CONFLICT (policy_code) DO UPDATE SET
         title = EXCLUDED.title,
         jurisdiction = EXCLUDED.jurisdiction,
         impact_summary = EXCLUDED.impact_summary,
         affected_trades = EXCLUDED.affected_trades,
         enforcement_date = EXCLUDED.enforcement_date,
         embedding = EXCLUDED.embedding,
         embedding_model = EXCLUDED.embedding_model,
         embedding_canonical_weight = EXCLUDED.embedding_canonical_weight,
         embedded_at = EXCLUDED.embedded_at
       RETURNING id`,
      [
        policy.policyCode,
        policy.title,
        policy.jurisdiction,
        policy.impactSummary ?? null,
        plan.affectedTrades,
        policy.enforcementDate,
        toPgVector(embedding.vector),
        deps.embeddings.model,
        storedWeight(deps.canonicalWeight),
      ],
    );
    return { policyId: rows[0].id, plan };
  } catch (error) {
    if ((error as { code?: string }).code === "23503") throw new PolicyJurisdictionError(policy.jurisdiction);
    throw error;
  }
}
