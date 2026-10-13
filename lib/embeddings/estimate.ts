/**
 * What a re-embedding or calibration run would cost, computed offline.
 *
 * The point is to price an API run before paying for it. Nothing here calls the network, and the
 * numbers are estimates: an exact count needs the model's tokeniser (cl100k_base for the
 * text-embedding-3 family), which is not vendored here. `estimateTokens` therefore reports a range
 * and the cost is quoted from its upper bound, so a real run should come in at or under the estimate.
 *
 * The heuristic splits text by script, because tokens-per-character differs sharply:
 *   - Latin text averages ~4 characters per token (OpenAI's own rule of thumb), with dense
 *     punctuation, code or rare words closer to 3;
 *   - CJK and other non-Latin scripts run near 1 character per token, sometimes worse.
 *
 * Prices are per 1M tokens, taken from developers.openai.com/api/docs/pricing (checked 2026-09-24).
 * They are quoted here so the estimate is legible; verify before relying on a large figure.
 */
import { MAX_EMBEDDED_RAW_CHARS } from "@/lib/embeddings/composite";

export const EMBEDDING_PRICE_PER_MILLION_TOKENS: Readonly<Record<string, number>> = {
  "text-embedding-3-small": 0.02,
  "text-embedding-3-large": 0.13,
};

export interface TokenEstimate {
  /** Best guess. */
  expected: number;
  /** Conservative bound used for costing. */
  upper: number;
}

const LATIN_CHARS_PER_TOKEN = { expected: 4, upper: 3 };
const WIDE_CHARS_PER_TOKEN = { expected: 1, upper: 0.7 };

/** Characters that usually cost about one token each (CJK, Kana, Hangul and their punctuation). */
const WIDE_SCRIPT = /[　-鿿가-힯豈-﫿＀-￯]/u;

export function estimateTokens(text: string): TokenEstimate {
  let wide = 0;
  for (const character of text) if (WIDE_SCRIPT.test(character)) wide++;
  const latin = text.length - wide;
  return {
    expected: Math.ceil(latin / LATIN_CHARS_PER_TOKEN.expected + wide / WIDE_CHARS_PER_TOKEN.expected),
    upper: Math.ceil(latin / LATIN_CHARS_PER_TOKEN.upper + wide / WIDE_CHARS_PER_TOKEN.upper),
  };
}

/** Tokens for one composite embedding: the canonical tags plus the raw text, capped as production caps it. */
export function estimateCompositeTokens(canonicalText: string, rawText: string): TokenEstimate {
  const canonical = estimateTokens(canonicalText);
  const raw = estimateTokens(rawText.slice(0, MAX_EMBEDDED_RAW_CHARS));
  return { expected: canonical.expected + raw.expected, upper: canonical.upper + raw.upper };
}

export function addTokens(a: TokenEstimate, b: TokenEstimate): TokenEstimate {
  return { expected: a.expected + b.expected, upper: a.upper + b.upper };
}

export const ZERO_TOKENS: TokenEstimate = { expected: 0, upper: 0 };

export interface CostEstimate extends TokenEstimate {
  model: string;
  /** Cost of `upper` tokens, or null when the model's price is not recorded above. */
  upperCostUsd: number | null;
  pricePerMillionTokens: number | null;
}

export function estimateCost(tokens: TokenEstimate, model: string): CostEstimate {
  const price = EMBEDDING_PRICE_PER_MILLION_TOKENS[model] ?? null;
  return {
    ...tokens,
    model,
    pricePerMillionTokens: price,
    upperCostUsd: price === null ? null : (tokens.upper / 1_000_000) * price,
  };
}

/** "$0.0021 (<= 104,300 tokens at $0.02/1M)" — or a plain token count for an unpriced model. */
export function describeCost(estimate: CostEstimate): string {
  const tokens = `<= ${estimate.upper.toLocaleString("en-US")} tokens`;
  if (estimate.upperCostUsd === null) return `${tokens} (no price recorded for ${estimate.model})`;
  if (estimate.upperCostUsd > 0 && estimate.upperCostUsd < 0.0001) {
    return `under $0.0001 (${tokens} at $${estimate.pricePerMillionTokens}/1M)`;
  }
  const dollars = estimate.upperCostUsd < 0.01 ? estimate.upperCostUsd.toFixed(4) : estimate.upperCostUsd.toFixed(2);
  return `$${dollars} (${tokens} at $${estimate.pricePerMillionTokens}/1M)`;
}
