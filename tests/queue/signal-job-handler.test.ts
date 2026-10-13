import { UnrecoverableError } from "bullmq";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { SignalNotFoundError, SignalNotReadyError } from "@/lib/pipeline/types";
import { handleSignalJob } from "@/lib/queue/signal-job-handler";
import { FakeCopyGenerator } from "../helpers/db";

const SIGNAL_ID = "5b0f3b1e-7c1a-4f0e-9d3b-2a6f8c4e1d10";

/** The real pipeline runs unmocked; only the DB pool is stubbed, so no Postgres is needed here. */
function stubPool(query: () => Promise<{ rows: unknown[] }>): Pool {
  return { query } as unknown as Pool;
}

function deps(pool: Pool) {
  return { pool, copyGenerator: new FakeCopyGenerator(), config: loadPipelineConfig({}), logger: silentLogger };
}

const signalRow = (overrides: Record<string, unknown> = {}) => ({
  id: SIGNAL_ID,
  title: "Project",
  description: null,
  pillar: "ai_chips",
  allocated_budget: 1,
  currency: "USD",
  project_visibility_state: true,
  required_trades: ["liquid_cooling"],
  has_embedding: true,
  embedding_model: "text-embedding-3-small",
  embedding_canonical_weight: 0.7,
  ...overrides,
});

describe("handleSignalJob error classification", () => {
  it.each([[{}], [{ signalId: "not-a-uuid" }], [null]])(
    "does not retry a malformed payload: %j",
    async (payload) => {
      await expect(handleSignalJob(payload, deps(stubPool(async () => ({ rows: [] }))))).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
    },
  );

  it("does not retry a signal that does not exist", async () => {
    const pool = stubPool(async () => ({ rows: [] }));
    const failure = await handleSignalJob({ signalId: SIGNAL_ID }, deps(pool)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).toBe(new SignalNotFoundError(SIGNAL_ID).message);
  });

  it("lets a not-ready signal propagate so BullMQ retries until ingestion writes the embedding", async () => {
    const pool = stubPool(async () => ({ rows: [signalRow({ has_embedding: false })] }));
    const failure = await handleSignalJob({ signalId: SIGNAL_ID }, deps(pool)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SignalNotReadyError);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);
  });

  it("lets a database outage propagate so BullMQ retries with backoff", async () => {
    const outage = new Error("connection terminated unexpectedly");
    const pool = stubPool(async () => {
      throw outage;
    });
    const failure = await handleSignalJob({ signalId: SIGNAL_ID }, deps(pool)).catch((e: unknown) => e);
    expect(failure).toBe(outage);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);
  });

  it("returns the pipeline result on the privacy-gate path", async () => {
    // Visibility OFF with the kill switch engaged: fetchSignal, then the internal-only UPDATE.
    // Both go through the stub, so no connection is ever checked out.
    const pool = stubPool(async () => ({ rows: [signalRow({ project_visibility_state: false })] }));
    const halting = {
      ...deps(pool),
      config: { ...loadPipelineConfig({}), confidentialDisclosureMode: "halt" as const },
    };

    await expect(handleSignalJob({ signalId: SIGNAL_ID }, halting)).resolves.toEqual({
      status: "halted_by_privacy_gate",
      signalId: SIGNAL_ID,
      matched: 0,
    });
  });
});
