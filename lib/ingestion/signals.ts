/**
 * Signal ingestion — spec §4 Phase 1 ("Parse ... into Structured Json", "Generate 1536-dim
 * Embedding Vector"), with trade normalisation in front of the embedding model.
 *
 * Order matters and is the point of this module:
 *
 *   1. preserve the source text verbatim (`raw_signal_text`);
 *   2. normalise it to canonical NAICS codes and platform trade slugs;
 *   3. embed canonical tags and raw text as a weighted composite;
 *   4. persist, with `required_trades` set to canonical slugs so the matcher compares like with like.
 *
 * It fails closed. A signal is rejected with `SignalNormalizationError`, rather than stored with a
 * free-text trade no contractor will ever match or with some of its trades quietly missing, when:
 *   - its text maps to no known trade;
 *   - its explicit trade list contains a value the vocabulary does not recognise; or
 *   - its text names a trade the vocabulary does not cover ("chippies", "elevator installers"), even
 *     alongside trades it does. Storing it would silently under-match it.
 *
 * The last case has a review path. Once a person has decided a reported phrase is not a trade this
 * signal needs, the signal is re-submitted with that phrase in `acknowledgedUnmatchedTrades`. The
 * acknowledgement is recorded in `raw_payload.normalization`, so the omission is deliberate and
 * auditable rather than silent. The other fix is to add the trade to the vocabulary (migration +
 * `TRADE_CATEGORIES`).
 */
import type { Pool } from "pg";
import { z } from "zod";
import { composeTradeEmbedding, toPgVector, type Composition } from "@/lib/embeddings/composite";
import type { EmbeddingProvider } from "@/lib/embeddings/provider";
import { storedWeight } from "@/lib/embeddings/provenance";
import { consoleLogger, type Logger } from "@/lib/logger";
import {
  canonicalEmbeddingText,
  canonicalizeTradeList,
  naicsFor,
  describeUnrecognized,
  fold,
  normalizeTradeText,
  type AmbiguousTerm,
  type TradeSlug,
  type UnrecognizedTradePhrase,
} from "@/lib/pipeline/normalizer";

export const signalIngestionSchema = z.object({
  externalId: z.string().min(1).max(100).optional(),
  pillar: z.enum(["ai_chips", "space", "crypto", "rare_earths", "manufacturing"]),
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  /** Unstructured source text — permit notes, bid narrative — stored verbatim. */
  rawText: z.string().min(1),
  budget: z.number().nonnegative(),
  currency: z.string().length(3).default("USD"),
  visible: z.boolean().default(true),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  sourceUrl: z.url().optional(),
  /** Trades named by a structured feed, if any. Canonicalised; unknown values are rejected. */
  requiredTrades: z.array(z.string().min(1)).optional(),
  /**
   * Trade phrases a reviewer has confirmed this signal does not need, exactly as reported in a
   * previous `SignalNormalizationError.unrecognized`. Anything not listed still fails ingestion.
   */
  acknowledgedUnmatchedTrades: z.array(z.string().min(1)).optional(),
  rawPayload: z.record(z.string(), z.unknown()).optional(),
});

export type SignalIngestionInput = z.input<typeof signalIngestionSchema>;

/** Deterministic data problem: retrying cannot help, a human has to classify the signal. */
export class SignalNormalizationError extends Error {
  constructor(
    message: string,
    readonly ambiguous: AmbiguousTerm[] = [],
    readonly unknownTrades: string[] = [],
    /** Trade phrases in the text outside the vocabulary; acknowledge or add them to re-submit. */
    readonly unrecognized: UnrecognizedTradePhrase[] = [],
  ) {
    super(message);
    this.name = "SignalNormalizationError";
  }
}

export interface IngestionDeps {
  pool: Pool;
  embeddings: EmbeddingProvider;
  canonicalWeight: number;
  logger?: Logger;
}

export interface IngestionResult {
  signalId: string;
  categories: TradeSlug[];
  naics: string[];
  ambiguous: AmbiguousTerm[];
  /** Phrases outside the vocabulary that a reviewer acknowledged (never unacknowledged ones). */
  acknowledgedUnmatched: UnrecognizedTradePhrase[];
  composition: Composition;
}

export async function ingestSignal(input: SignalIngestionInput, deps: IngestionDeps): Promise<IngestionResult> {
  const signal = signalIngestionSchema.parse(input);
  const logger = deps.logger ?? consoleLogger;

  // 1-2. Normalise everything a human wrote about the work: title, description and raw text.
  const narrative = [signal.title, signal.description ?? "", signal.rawText].filter(Boolean).join("\n");
  const fromText = normalizeTradeText(narrative);
  const explicit = canonicalizeTradeList(signal.requiredTrades ?? []);

  if (explicit.unknown.length > 0) {
    throw new SignalNormalizationError(
      `Unrecognised trade value(s): ${explicit.unknown.join(", ")}. Add them to the vocabulary or correct the feed mapping.`,
      fromText.ambiguous,
      explicit.unknown,
    );
  }

  // No trade may be dropped silently: every phrase outside the vocabulary must be acknowledged.
  const acknowledged = new Set((signal.acknowledgedUnmatchedTrades ?? []).map((term) => fold(term).trim()));
  const unresolved = fromText.unrecognized.filter((phrase) => !acknowledged.has(phrase.term));
  const acknowledgedUnmatched = fromText.unrecognized.filter((phrase) => acknowledged.has(phrase.term));
  if (unresolved.length > 0) {
    throw new SignalNormalizationError(
      `Signal names trade(s) the vocabulary does not cover: ${describeUnrecognized(unresolved)}. ` +
        "Add them to the vocabulary, or re-submit with acknowledgedUnmatchedTrades if this signal does not need them.",
      fromText.ambiguous,
      [],
      unresolved,
    );
  }

  const categories = [...new Set<TradeSlug>([...fromText.categories, ...explicit.categories])].sort();
  if (categories.length === 0) {
    const hint = fromText.ambiguous.length
      ? ` Ambiguous terms need a decision: ${fromText.ambiguous.map((a) => `"${a.term}" (${a.candidates.join(" or ")})`).join(", ")}.`
      : "";
    throw new SignalNormalizationError(`No trade could be identified in the signal text.${hint}`, fromText.ambiguous);
  }
  if (fromText.ambiguous.length > 0) {
    logger.warn("Signal contains ambiguous trade terms; flagged for review", {
      externalId: signal.externalId,
      ambiguous: fromText.ambiguous,
    });
  }
  const naics = naicsFor(categories);

  // 3. Embed canonical tags and raw narrative together, canonical weighted higher.
  const embedding = await composeTradeEmbedding(
    deps.embeddings,
    { canonicalText: canonicalEmbeddingText(categories), rawText: narrative },
    deps.canonicalWeight,
  );

  // 4. Persist. Re-ingesting the same external id updates in place rather than duplicating.
  const rawPayload = {
    ...(signal.rawPayload ?? {}),
    normalization: {
      matched_terms: fromText.matches.map((match) => ({ term: match.term.trim(), category: match.slug })),
      ambiguous: fromText.ambiguous,
      // Phrases a reviewer confirmed this signal does not need; they are deliberately not matched.
      acknowledged_unmatched: acknowledgedUnmatched,
      embedding_model: deps.embeddings.model,
      composition: embedding.composition,
      canonical_weight: embedding.canonicalWeight,
      // The full text is in raw_signal_text; only the embedded copy was shortened.
      raw_text_truncated_for_embedding: embedding.rawTextTruncated,
    },
  };

  const { rows } = await deps.pool.query<{ id: string }>(
    `INSERT INTO macro_signals
       (external_id, pillar, title, description, allocated_budget, currency, project_visibility_state,
        required_trades, embedding, location_point, source_url, raw_payload,
        raw_signal_text, canonical_naics, standardized_category,
        embedding_model, embedding_canonical_weight, embedded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::vector,
             ST_SetSRID(ST_MakePoint($10, $11), 4326)::geography, $12, $13, $14, $15, $16,
             $17, $18, clock_timestamp())
     ON CONFLICT (external_id) DO UPDATE SET
       pillar = EXCLUDED.pillar,
       title = EXCLUDED.title,
       description = EXCLUDED.description,
       allocated_budget = EXCLUDED.allocated_budget,
       currency = EXCLUDED.currency,
       project_visibility_state = EXCLUDED.project_visibility_state,
       required_trades = EXCLUDED.required_trades,
       embedding = EXCLUDED.embedding,
       location_point = EXCLUDED.location_point,
       source_url = EXCLUDED.source_url,
       raw_payload = EXCLUDED.raw_payload,
       raw_signal_text = EXCLUDED.raw_signal_text,
       canonical_naics = EXCLUDED.canonical_naics,
       standardized_category = EXCLUDED.standardized_category,
       embedding_model = EXCLUDED.embedding_model,
       embedding_canonical_weight = EXCLUDED.embedding_canonical_weight,
       embedded_at = EXCLUDED.embedded_at
     RETURNING id`,
    [
      signal.externalId ?? null,
      signal.pillar,
      signal.title,
      signal.description ?? null,
      signal.budget,
      signal.currency,
      signal.visible,
      categories,
      toPgVector(embedding.vector),
      signal.longitude, // ST_MakePoint(x, y) = (longitude, latitude)
      signal.latitude,
      signal.sourceUrl ?? null,
      JSON.stringify(rawPayload),
      signal.rawText,
      naics,
      categories,
      deps.embeddings.model,
      storedWeight(deps.canonicalWeight),
    ],
  );

  return {
    signalId: rows[0].id,
    categories,
    naics,
    ambiguous: fromText.ambiguous,
    acknowledgedUnmatched,
    composition: embedding.composition,
  };
}
