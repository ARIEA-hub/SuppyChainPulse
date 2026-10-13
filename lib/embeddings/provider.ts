/**
 * Embedding providers.
 *
 * The schema stores `vector(1536)`, matching OpenAI `text-embedding-3-small`, which spec §7.1
 * names. Anthropic has no embeddings endpoint, so this is the one non-Claude model call in the
 * platform. It is reached with `fetch` against the documented REST contract rather than an SDK, to
 * keep the dependency surface to what the pipeline actually uses.
 *
 * Note for confidential signals: embedding sends the signal's text to the provider. That was
 * already true of the spec's design (§4 embeds before the visibility gate); keep it in mind when
 * choosing a provider and data-processing terms.
 */
import { z } from "zod";
import { formatIssues } from "@/lib/env";

export const EMBEDDING_DIMENSIONS = 1536;

export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  /** One vector per input, in input order. Implementations must throw rather than return partial output. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  constructor(
    message: string,
    /** Whether retrying the same request could succeed (rate limit, 5xx, network). */
    readonly retryable: boolean,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "EmbeddingError";
  }
}

const embeddingEnvSchema = z.object({
  EMBEDDING_MODEL: z.string().min(1).default("text-embedding-3-small"),
  /**
   * Weight of the canonical-tag vector in the composite embedding. Must exceed 0.5: the whole point
   * is that canonical tags outweigh raw colloquial text. See `lib/embeddings/composite.ts`.
   */
  EMBEDDING_CANONICAL_WEIGHT: z.coerce
    .number()
    .gt(0.5, "EMBEDDING_CANONICAL_WEIGHT must be > 0.5 so canonical tags outweigh raw text")
    .max(1)
    .default(0.7),
  // A blank `OPENAI_API_KEY=` line (as in .env.example) means "not configured", not "invalid".
  OPENAI_API_KEY: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional()),
});

export interface EmbeddingConfig {
  model: string;
  canonicalWeight: number;
  apiKey: string | undefined;
}

export function loadEmbeddingConfig(source: Readonly<Record<string, string | undefined>> = process.env): EmbeddingConfig {
  const parsed = embeddingEnvSchema.safeParse(source);
  if (!parsed.success) throw new Error(`Invalid embedding configuration:\n${formatIssues(parsed.error)}`);
  return {
    model: parsed.data.EMBEDDING_MODEL,
    canonicalWeight: parsed.data.EMBEDDING_CANONICAL_WEIGHT,
    apiKey: parsed.data.OPENAI_API_KEY,
  };
}

const openAiResponseSchema = z.object({
  data: z.array(z.object({ index: z.number().int().nonnegative(), embedding: z.array(z.number()) })),
});

export interface OpenAIEmbeddingOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** `POST /v1/embeddings`. Validates count, order and dimensionality of every returned vector. */
export function createOpenAIEmbeddingProvider(options: OpenAIEmbeddingOptions): EmbeddingProvider {
  const model = options.model ?? "text-embedding-3-small";
  const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    model,
    dimensions: EMBEDDING_DIMENSIONS,
    async embed(texts) {
      if (texts.length === 0) return [];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/embeddings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.apiKey}` },
          body: JSON.stringify({ model, input: texts, dimensions: EMBEDDING_DIMENSIONS, encoding_format: "float" }),
          signal: controller.signal,
        });
      } catch (error) {
        throw new EmbeddingError(`Embedding request failed: ${error instanceof Error ? error.message : String(error)}`, true, undefined, {
          cause: error,
        });
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        const retryable = response.status === 429 || response.status >= 500;
        throw new EmbeddingError(`Embedding provider returned ${response.status}: ${body.slice(0, 300)}`, retryable, response.status);
      }

      const parsed = openAiResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new EmbeddingError(`Embedding response did not match the expected shape: ${parsed.error.message}`, false);

      const vectors = [...parsed.data.data].sort((a, b) => a.index - b.index).map((item) => item.embedding);
      validateVectors(vectors, texts.length);
      return vectors;
    },
  };
}

export function validateVectors(vectors: number[][], expectedCount: number): void {
  if (vectors.length !== expectedCount) {
    throw new EmbeddingError(`Expected ${expectedCount} embeddings, received ${vectors.length}`, false);
  }
  for (const vector of vectors) {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(`Expected ${EMBEDDING_DIMENSIONS}-dimensional embeddings, received ${vector.length}`, false);
    }
    if (!vector.every(Number.isFinite)) throw new EmbeddingError("Embedding contains a non-finite value", false);
  }
}

/** The configured production provider. Throws a clear error when no key is available. */
export function createDefaultEmbeddingProvider(config: EmbeddingConfig = loadEmbeddingConfig()): EmbeddingProvider {
  if (!config.apiKey) throw new Error("OPENAI_API_KEY is required to generate embeddings");
  return createOpenAIEmbeddingProvider({ apiKey: config.apiKey, model: config.model });
}
