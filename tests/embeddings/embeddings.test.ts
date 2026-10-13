import { describe, expect, it, vi } from "vitest";
import { composeTradeEmbedding, cosineSimilarity, MAX_EMBEDDED_RAW_CHARS } from "@/lib/embeddings/composite";
import {
  createOpenAIEmbeddingProvider,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  loadEmbeddingConfig,
  type EmbeddingProvider,
} from "@/lib/embeddings/provider";

/** A 1536-d vector along one axis, optionally tilted toward another. */
function axis(index: number, tiltIndex?: number, tilt = 0): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[index] = 1;
  if (tiltIndex !== undefined) vector[tiltIndex] = tilt;
  return vector;
}

/** Deterministic fake: each distinct text gets the vector the test assigns it. */
function fakeProvider(assignments: Record<string, number[]>): EmbeddingProvider & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: "fake",
    dimensions: EMBEDDING_DIMENSIONS,
    calls,
    async embed(texts) {
      calls.push([...texts]);
      return texts.map((text) => {
        const vector = assignments[text];
        if (!vector) throw new Error(`no vector assigned for ${JSON.stringify(text)}`);
        return vector;
      });
    },
  };
}

describe("composeTradeEmbedding", () => {
  it("weights the canonical vector above the raw one", async () => {
    const provider = fakeProvider({ CANON: axis(0), RAW: axis(1) });

    const { vector, composition } = await composeTradeEmbedding(provider, { canonicalText: "CANON", rawText: "RAW" }, 0.7);

    expect(composition).toBe("weighted");
    expect(Math.hypot(...vector)).toBeCloseTo(1, 12);
    expect(cosineSimilarity(vector, axis(0))).toBeGreaterThan(cosineSimilarity(vector, axis(1)));
    // unit(0.7 e0 + 0.3 e1): the components are in exactly the weight ratio.
    expect(vector[0] / vector[1]).toBeCloseTo(0.7 / 0.3, 12);
  });

  it("pulls two differently-worded profiles together when their trades agree", async () => {
    // Raw texts nearly orthogonal (slang vs. formal), canonical text identical.
    const provider = fakeProvider({
      CANON: axis(0),
      "need sparkies": axis(1),
      "electrical contractor for switchboard work": axis(2),
    });

    const a = await composeTradeEmbedding(provider, { canonicalText: "CANON", rawText: "need sparkies" }, 0.7);
    const b = await composeTradeEmbedding(
      provider,
      { canonicalText: "CANON", rawText: "electrical contractor for switchboard work" },
      0.7,
    );

    const rawOnly = cosineSimilarity(axis(1), axis(2));
    const composite = cosineSimilarity(a.vector, b.vector);
    expect(rawOnly).toBeCloseTo(0, 12);
    expect(composite).toBeCloseTo(0.49 / 0.58, 10); // (w^2) / (w^2 + (1-w)^2) for orthogonal raw parts
    expect(composite).toBeGreaterThan(0.78);
  });

  it("sends canonical and raw text in a single provider request, canonical first", async () => {
    const provider = fakeProvider({ CANON: axis(0), RAW: axis(1) });

    await composeTradeEmbedding(provider, { canonicalText: "CANON", rawText: "RAW" }, 0.7);

    expect(provider.calls).toEqual([["CANON", "RAW"]]);
  });

  it("embeds only the head of an over-long raw text instead of failing the request", async () => {
    const long = "sparkies needed for switchgear. ".repeat(2_000); // ~64k characters
    const calls: string[][] = [];
    const provider: EmbeddingProvider = {
      model: "fake",
      dimensions: EMBEDDING_DIMENSIONS,
      async embed(texts) {
        calls.push([...texts]);
        return texts.map((_, index) => axis(index));
      },
    };

    const result = await composeTradeEmbedding(provider, { canonicalText: "CANON", rawText: long }, 0.7);

    expect(result.rawTextTruncated).toBe(true);
    expect(calls[0][1]).toHaveLength(MAX_EMBEDDED_RAW_CHARS);
    expect(long.startsWith(calls[0][1])).toBe(true);
  });

  it("does not flag a raw text within the limit", async () => {
    const provider = fakeProvider({ CANON: axis(0), RAW: axis(1) });

    const result = await composeTradeEmbedding(provider, { canonicalText: "CANON", rawText: "RAW" }, 0.7);

    expect(result.rawTextTruncated).toBe(false);
  });

  it("falls back to whichever side is present", async () => {
    const provider = fakeProvider({ CANON: axis(0), RAW: axis(1) });

    expect((await composeTradeEmbedding(provider, { canonicalText: "", rawText: "RAW" }, 0.7)).composition).toBe("raw_only");
    expect((await composeTradeEmbedding(provider, { canonicalText: "CANON", rawText: " " }, 0.7)).composition).toBe(
      "canonical_only",
    );
    await expect(composeTradeEmbedding(provider, { canonicalText: "", rawText: "" }, 0.7)).rejects.toBeInstanceOf(
      EmbeddingError,
    );
  });

  it.each([0.5, 0.3, 1.2])("rejects a canonical weight of %s (must be in (0.5, 1])", async (weight) => {
    const provider = fakeProvider({ CANON: axis(0), RAW: axis(1) });

    await expect(composeTradeEmbedding(provider, { canonicalText: "CANON", rawText: "RAW" }, weight)).rejects.toThrow(
      RangeError,
    );
  });
});

describe("loadEmbeddingConfig", () => {
  it("defaults to text-embedding-3-small at canonical weight 0.7", () => {
    expect(loadEmbeddingConfig({})).toEqual({ model: "text-embedding-3-small", canonicalWeight: 0.7, apiKey: undefined });
  });

  it("treats a blank OPENAI_API_KEY (as copied from .env.example) as unset", () => {
    expect(loadEmbeddingConfig({ OPENAI_API_KEY: "" }).apiKey).toBeUndefined();
  });

  it("refuses a weight that would let raw text dominate", () => {
    expect(() => loadEmbeddingConfig({ EMBEDDING_CANONICAL_WEIGHT: "0.4" })).toThrow(/must be > 0.5/);
  });
});

describe("createOpenAIEmbeddingProvider", () => {
  function respond(status: number, body: unknown) {
    return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  }

  it("posts the documented request and returns vectors in input order", async () => {
    const fetchImpl = respond(200, {
      data: [
        { index: 1, embedding: axis(1) },
        { index: 0, embedding: axis(0) },
      ],
    });
    const provider = createOpenAIEmbeddingProvider({ apiKey: "k", fetchImpl: fetchImpl as never });

    const vectors = await provider.embed(["first", "second"]);

    expect(vectors[0][0]).toBe(1);
    expect(vectors[1][1]).toBe(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/embeddings");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "text-embedding-3-small",
      input: ["first", "second"],
      dimensions: 1536,
      encoding_format: "float",
    });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
  });

  it("rejects vectors of the wrong dimensionality instead of storing them", async () => {
    const provider = createOpenAIEmbeddingProvider({
      apiKey: "k",
      fetchImpl: respond(200, { data: [{ index: 0, embedding: [0.1, 0.2] }] }) as never,
    });

    await expect(provider.embed(["x"])).rejects.toThrow(/1536-dimensional/);
  });

  it.each([
    [429, true],
    [503, true],
    [400, false],
    [401, false],
  ])("classifies HTTP %s as retryable=%s", async (status, retryable) => {
    const provider = createOpenAIEmbeddingProvider({ apiKey: "k", fetchImpl: respond(status, { error: "x" }) as never });

    const failure = await provider.embed(["x"]).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(EmbeddingError);
    expect((failure as EmbeddingError).retryable).toBe(retryable);
  });
});
