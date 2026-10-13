/**
 * Contractor trade profiles, embedded the same way as signals and policies.
 *
 * Canonical weighting only measures what it intends when both sides of a match are composed
 * identically. Contractors onboarded before this existed carry raw-text or synthetic vectors;
 * `npm run embeddings:reembed` regenerates them through `profileContractor`.
 */
import { composeTradeEmbedding, type CompositeEmbedding } from "@/lib/embeddings/composite";
import type { EmbeddingProvider } from "@/lib/embeddings/provider";
import {
  canonicalEmbeddingText,
  canonicalizeTradeList,
  naicsFor,
  normalizeTradeText,
  type TradeSlug,
  type UnrecognizedTradePhrase,
} from "@/lib/pipeline/normalizer";

export interface ContractorProfileInput {
  primaryTrade: string;
  secondaryTrades?: readonly string[] | null;
  capabilitiesSummary?: string | null;
}

/** Everything about a profile that can be decided without calling the embedding model. */
export interface ContractorProfilePlan {
  primaryTrade: TradeSlug;
  /** Declared secondary trades, canonicalised, excluding the primary. */
  secondaryTrades: TradeSlug[];
  /** Declared trades plus any the capabilities summary names. */
  categories: TradeSlug[];
  naics: string[];
  canonicalText: string;
  rawText: string;
  /**
   * Trades the capabilities summary names that the vocabulary does not cover. The contractor still
   * matches on its declared trades; surface these at onboarding so the work is not invisible.
   */
  unrecognizedCapabilities: UnrecognizedTradePhrase[];
}

export interface ContractorProfile extends ContractorProfilePlan {
  embedding: CompositeEmbedding;
}

export class ContractorTradeError extends Error {
  constructor(
    readonly unknown: string[],
    reason = `Unrecognised contractor trade(s): ${unknown.join(", ")}`,
  ) {
    super(reason);
    this.name = "ContractorTradeError";
  }
}

export function planContractorProfile(input: ContractorProfileInput): ContractorProfilePlan {
  const primary = canonicalizeTradeList([input.primaryTrade]);
  if (primary.unknown.length > 0) throw new ContractorTradeError(primary.unknown);
  if (primary.categories.length !== 1) {
    // "sparkies and dirt work" as a *primary* trade is two trades; a human has to pick one.
    throw new ContractorTradeError(
      [input.primaryTrade],
      `Primary trade "${input.primaryTrade}" maps to ${primary.categories.length} trades (${primary.categories.join(", ")}); expected exactly one`,
    );
  }
  const primaryTrade = primary.categories[0];

  const secondary = canonicalizeTradeList(input.secondaryTrades ?? []);
  if (secondary.unknown.length > 0) throw new ContractorTradeError(secondary.unknown);
  const secondaryTrades = secondary.categories.filter((slug) => slug !== primaryTrade);

  const described = normalizeTradeText(input.capabilitiesSummary ?? "");
  const categories = [...new Set<TradeSlug>([primaryTrade, ...secondaryTrades, ...described.categories])].sort();

  return {
    primaryTrade,
    secondaryTrades,
    categories,
    naics: naicsFor(categories),
    canonicalText: canonicalEmbeddingText(categories),
    rawText: input.capabilitiesSummary ?? "",
    unrecognizedCapabilities: described.unrecognized,
  };
}

export async function profileContractor(
  input: ContractorProfileInput,
  embeddings: EmbeddingProvider,
  canonicalWeight: number,
): Promise<ContractorProfile> {
  const plan = planContractorProfile(input);
  const embedding = await composeTradeEmbedding(
    embeddings,
    { canonicalText: plan.canonicalText, rawText: plan.rawText },
    canonicalWeight,
  );
  return { ...plan, embedding };
}
