/**
 * Denied-party screening (migration 0008 + lib/compliance/sanctions-gate.ts).
 *
 * The gate is the strictest in the pipeline because sanctions are strict liability, so most of these
 * tests are about what it REFUSES: an unscreened contractor, a result taken before the current list
 * snapshot, a name that matches an alias, a result someone tried to edit.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  decisionFor,
  recordManualScreening,
  screenContractor,
  screenStaleContractors,
  screeningPosture,
} from "@/lib/compliance/sanctions-gate";
import { silentLogger } from "@/lib/logger";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";
import {
  compliantOutreach,
  createTestPool,
  FakeCopyGenerator,
  hasTestDb,
  insertContractorNear,
  insertSignal,
  recordFixtureScreening,
  resetSchema,
  TEST_OUTREACH_ENV,
  truncateAll,
  vectorWithCosine,
} from "../helpers/db";

describe("decisionFor", () => {
  it("blocks on conclusive evidence and sends weaker evidence to a human", () => {
    expect(decisionFor(null)).toBe("clear");
    expect(decisionFor("name_exact")).toBe("blocked");
    expect(decisionFor("alias_exact")).toBe("blocked");
    expect(decisionFor("tax_id")).toBe("blocked");
    expect(decisionFor("lei")).toBe("blocked");
    // Suffix-stripped equality and similarity are suggestive, not proof — but still stop outreach.
    expect(decisionFor("core_name_exact")).toBe("review");
    expect(decisionFor("name_similarity")).toBe("review");
  });
});

describe.skipIf(!hasTestDb)("sanctions screening", () => {
  let pool: Pool;
  const config = loadPipelineConfig(TEST_OUTREACH_ENV);

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
  });

  /** A snapshot plus one designated party, with the names and identifiers the test needs. */
  async function loadList(party: {
    primaryName: string;
    aliases?: string[];
    taxId?: string;
    lei?: string;
    retrievedAt?: string;
  }): Promise<string> {
    const snapshot = await pool.query<{ id: string }>(
      `INSERT INTO sanctions_list_snapshots
         (list_source, source_published_at, record_count, sha256, source_url, retrieved_at)
       VALUES ('OFAC_SDN', now() - interval '1 hour', 1, repeat('b', 64), 'https://example.invalid/sdn.xml',
               coalesce($1::timestamptz, now() - interval '1 hour'))
       RETURNING id`,
      [party.retrievedAt ?? null],
    );
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO cached_denied_parties
         (snapshot_id, list_source, source_uid, party_type, primary_name, programs)
       VALUES ($1::uuid, 'OFAC_SDN', 'uid-1', 'entity', $2, ARRAY['UKRAINE-EO13662'])
       RETURNING id`,
      [snapshot.rows[0].id, party.primaryName],
    );
    const partyId = rows[0].id;
    await pool.query(
      `INSERT INTO cached_denied_party_names (denied_party_id, name, name_type) VALUES ($1::uuid, $2, 'primary')`,
      [partyId, party.primaryName],
    );
    for (const alias of party.aliases ?? []) {
      await pool.query(
        `INSERT INTO cached_denied_party_names (denied_party_id, name, name_type) VALUES ($1::uuid, $2, 'aka')`,
        [partyId, alias],
      );
    }
    if (party.taxId) {
      await pool.query(
        `INSERT INTO cached_denied_party_identifiers (denied_party_id, id_type, id_value) VALUES ($1::uuid, 'tax_id', $2)`,
        [partyId, party.taxId],
      );
    }
    if (party.lei) {
      await pool.query(
        `INSERT INTO cached_denied_party_identifiers (denied_party_id, id_type, id_value) VALUES ($1::uuid, 'lei', $2)`,
        [partyId, party.lei],
      );
    }
    return partyId;
  }

  const gateOk = async (contractorId: string) =>
    (await pool.query<{ ok: boolean }>("SELECT contractor_screening_ok($1::uuid) AS ok", [contractorId])).rows[0].ok;

  describe("the gate", () => {
    it("refuses a contractor that has never been screened", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, screening: "none" });

      expect(await gateOk(contractorId)).toBe(false);

      const { token, copy } = await compliantOutreach(pool, contractorId);
      await expect(
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode,
              match_status, generated_copy, unsubscribe_token)
           VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_queued', $3, $4)`,
          [signalId, contractorId, copy, token],
        ),
      ).rejects.toThrow(/no current clear screening result/);
    });

    it("invalidates every clear result when a new list is retrieved", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      expect(await gateOk(contractorId)).toBe(true);

      // A refresh lands after the screening was taken. Use the database clock, which stamped the
      // screening: the host's clock can lag it and make the refresh look older than the result.
      const { rows: clock } = await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now");
      await loadList({ primaryName: "SOMEONE ELSE ENTIRELY", retrievedAt: clock[0].now.toISOString() });

      expect(await gateOk(contractorId)).toBe(false);

      await screenContractor(pool, contractorId);
      expect(await gateOk(contractorId)).toBe(true);
    });

    it("refuses a result older than the maximum age", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, screening: "none" });
      await pool.query(
        `INSERT INTO contractor_screening_results (contractor_id, decision, screened_name, screened_at, decided_by)
         VALUES ($1::uuid, 'clear', 'Acme', now() - interval '90 days', 'test')`,
        [contractorId],
      );

      expect(await gateOk(contractorId)).toBe(false);
    });
  });

  describe("matching against the lists", () => {
    it("blocks an exact legal-name match and names the party and programme", async () => {
      await loadList({ primaryName: "Northern Steel Trading LLC" });
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        screening: "none",
        legalName: "northern  steel trading, llc",
      });

      const result = await screenContractor(pool, contractorId);

      expect(result.decision).toBe("blocked");
      expect(result.match).toMatchObject({ basis: "name_exact", partyName: "Northern Steel Trading LLC" });
      expect(result.match?.programs).toEqual(["UKRAINE-EO13662"]);
      expect(await gateOk(contractorId)).toBe(false);
    });

    it("blocks on an alias, which is how designated entities usually appear", async () => {
      await loadList({ primaryName: "Northern Steel Trading LLC", aliases: ["Nordstal Trading"] });
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        screening: "none",
        legalName: "Nordstal Trading",
      });

      expect((await screenContractor(pool, contractorId)).match?.basis).toBe("alias_exact");
    });

    it("blocks on a tax identifier or an LEI regardless of the name", async () => {
      await loadList({
        primaryName: "Unrelated Name Entirely",
        taxId: "GB-123 456 789",
        lei: "5493001KJTIIGC8Y1R12",
      });
      const signalId = await insertSignal(pool);
      const byTax = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        screening: "none",
        taxIdentifier: "gb123456789",
      });
      const byLei = await insertContractorNear(pool, signalId, {
        milesFromSignal: 6,
        screening: "none",
        lei: "5493001KJTIIGC8Y1R12",
      });

      expect((await screenContractor(pool, byTax)).match?.basis).toBe("tax_id");
      expect((await screenContractor(pool, byLei)).match?.basis).toBe("lei");
    });

    it("sends a suffix-only difference to review rather than blocking or clearing it", async () => {
      await loadList({ primaryName: "Halcyon Industrial Services Ltd" });
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        screening: "none",
        legalName: "Halcyon Industrial Services",
      });

      const result = await screenContractor(pool, contractorId);

      expect(result.decision).toBe("review");
      expect(result.match?.basis).toBe("core_name_exact");
      // Review also stops outreach: the gate requires `clear`.
      expect(await gateOk(contractorId)).toBe(false);
    });

    it("clears a contractor nobody has designated, recording what was screened", async () => {
      await loadList({ primaryName: "Northern Steel Trading LLC" });
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        screening: "none",
        legalName: "Buckeye Cooling Systems LLC",
      });

      const result = await screenContractor(pool, contractorId);

      expect(result).toMatchObject({ decision: "clear", match: null });
      expect(result.snapshotIds).toHaveLength(1);
      expect(await gateOk(contractorId)).toBe(true);
    });

    it("ignores parties from a superseded snapshot", async () => {
      await loadList({ primaryName: "Delisted Trading Co" });
      await pool.query("UPDATE sanctions_list_snapshots SET superseded_at = now()");
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        screening: "none",
        legalName: "Delisted Trading Co",
      });

      expect((await screenContractor(pool, contractorId)).decision).toBe("clear");
    });
  });

  describe("evidence", () => {
    it("is append-only: a result cannot be edited or deleted", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      await expect(
        pool.query("UPDATE contractor_screening_results SET decision = 'clear' WHERE contractor_id = $1", [contractorId]),
      ).rejects.toThrow(/append-only/);
      await expect(
        pool.query("DELETE FROM contractor_screening_results WHERE contractor_id = $1", [contractorId]),
      ).rejects.toThrow(/append-only/);
    });

    it("goes with the contractor when the contractor is deleted", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      // Append-only must not make the subject undeletable: an erasure request has to be honourable,
      // and the demo seed deletes contractors on every run. Regression for 0013.
      await expect(pool.query("DELETE FROM contractors WHERE id = $1", [contractorId])).resolves.toBeTruthy();

      const { rows } = await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM contractor_screening_results WHERE contractor_id = $1",
        [contractorId],
      );
      expect(Number(rows[0].n)).toBe(0);
    });

    it("lets a named reviewer clear a review, and records who and why", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, screening: "review" });
      expect(await gateOk(contractorId)).toBe(false);

      await recordManualScreening(pool, {
        contractorId,
        decision: "clear",
        decidedBy: "Risk Ops: J. Okafor",
        note: "Different firm: registration number and address do not match the designated party.",
      });

      expect(await gateOk(contractorId)).toBe(true);
      const { rows } = await pool.query<{ decided_by: string }>(
        "SELECT decided_by FROM contractor_screening_results WHERE contractor_id = $1 ORDER BY screened_at DESC LIMIT 1",
        [contractorId],
      );
      expect(rows[0].decided_by).toBe("Risk Ops: J. Okafor");
    });

    it("refuses an unattributed manual decision", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      await expect(
        recordManualScreening(pool, { contractorId, decision: "clear", decidedBy: "  ", note: "looks fine" }),
      ).rejects.toThrow(/named decider/);
      await expect(
        recordManualScreening(pool, { contractorId, decision: "clear", decidedBy: "Someone", note: "" }),
      ).rejects.toThrow(/note explaining/);
    });

    it("withdraws queued outreach the moment a block is recorded", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      const { token, copy } = await compliantOutreach(pool, contractorId);
      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode,
            match_status, generated_copy, unsubscribe_token)
         VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_queued', $3, $4)`,
        [signalId, contractorId, copy, token],
      );

      await recordFixtureScreening(pool, contractorId, "blocked");

      const { rows } = await pool.query<{ match_status: string }>("SELECT match_status FROM matched_opportunities");
      expect(rows).toEqual([{ match_status: "suppressed" }]);
    });
  });

  describe("the matcher", () => {
    it("never scores an unscreened contractor, and counts it", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        embedding: vectorWithCosine(0.95),
        screening: "none",
      });
      const generator = new FakeCopyGenerator();

      const result = await executeSignalPipeline(
        { signalId },
        { pool, copyGenerator: generator, config, logger: silentLogger },
      );

      expect(result).toMatchObject({ status: "success", matched: 0, screeningBlocked: 1 });
      expect(generator.calls).toHaveLength(0);
    });

    it("matches the same contractor once it is screened clear", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        embedding: vectorWithCosine(0.95),
        screening: "none",
      });
      await screenContractor(pool, contractorId);

      const result = await executeSignalPipeline(
        { signalId },
        { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger },
      );

      expect(result).toMatchObject({ status: "success", matched: 1, queued: 1, screeningBlocked: 0 });
    });
  });

  describe("a list refresh that lands while someone is being screened", () => {
    it("never clears a contractor against the old list when the new list designates them", async () => {
      await loadList({ primaryName: "Somebody Else Ltd" });
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        screening: "none",
        legalName: "Northern Steel Trading LLC",
      });

      // The refresh is part-way through: the old snapshot is superseded and the new one inserted,
      // but nothing is committed yet. Its retrieved_at is therefore EARLIER than any result written now.
      const refresh = await pool.connect();
      try {
        await refresh.query("BEGIN");
        await refresh.query("UPDATE sanctions_list_snapshots SET superseded_at = clock_timestamp() WHERE superseded_at IS NULL");
        const snapshot = await refresh.query<{ id: string }>(
          `INSERT INTO sanctions_list_snapshots (list_source, source_published_at, record_count, sha256, source_url)
           VALUES ('OFAC_SDN', now(), 1, repeat('c', 64), 'https://example.invalid/new.xml') RETURNING id`,
        );
        const party = await refresh.query<{ id: string }>(
          `INSERT INTO cached_denied_parties (snapshot_id, list_source, source_uid, party_type, primary_name, programs)
           VALUES ($1::uuid, 'OFAC_SDN', 'uid-new', 'entity', 'Northern Steel Trading LLC', ARRAY['TEST']) RETURNING id`,
          [snapshot.rows[0].id],
        );
        await refresh.query(
          `INSERT INTO cached_denied_party_names (denied_party_id, name, name_type) VALUES ($1::uuid, 'Northern Steel Trading LLC', 'primary')`,
          [party.rows[0].id],
        );

        // Screening starts now. It must not finish against the old list while the refresh is open.
        const screening = screenContractor(pool, contractorId);
        const early = await Promise.race([
          screening.then(() => "finished"),
          new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 400)),
        ]);
        expect(early).toBe("waiting");

        await refresh.query("COMMIT");
        const result = await screening;

        // After the refresh it sees the new list, which designates this company.
        expect(result.decision).toBe("blocked");
        expect(await gateOk(contractorId)).toBe(false);
      } finally {
        refresh.release();
      }
    });
  });

  describe("posture", () => {
    it("reports what is loaded and who cannot be contacted", async () => {
      await loadList({ primaryName: "Northern Steel Trading LLC" });
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { milesFromSignal: 5, screening: "none" });
      // Named after the designated party, so re-screening reproduces the block rather than clearing it.
      await insertContractorNear(pool, signalId, {
        milesFromSignal: 6,
        screening: "blocked",
        legalName: "Northern Steel Trading LLC",
      });

      const before = await screeningPosture(pool);
      expect(before).toMatchObject({ activeContractors: 2, neverScreened: 1, blockedContractors: 1, clearedContractors: 0 });
      expect(before.lists[0]).toMatchObject({ listSource: "OFAC_SDN", recordCount: 1 });

      const screened = await screenStaleContractors(pool, { decidedBy: "test" });
      expect(screened).toHaveLength(2);
      const after = await screeningPosture(pool);
      expect(after).toMatchObject({ clearedContractors: 1, blockedContractors: 1, neverScreened: 0 });
    });

    it("counts a clearance that a newer list invalidated, instead of leaving it in no bucket", async () => {
      await loadList({ primaryName: "Somebody Else Ltd" });
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { milesFromSignal: 5, screening: "none" });
      await screenStaleContractors(pool, { decidedBy: "test" });
      expect(await screeningPosture(pool)).toMatchObject({ clearedContractors: 1, lapsed: 0 });

      // A fresh snapshot supersedes the one the clearance was made against. Use the database clock,
      // which stamped the screening, so the refresh cannot look older than the result.
      await pool.query("UPDATE sanctions_list_snapshots SET superseded_at = clock_timestamp() WHERE superseded_at IS NULL");
      const { rows: clock } = await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now");
      await loadList({ primaryName: "Somebody Else Ltd", retrievedAt: clock[0].now.toISOString() });
      const posture = await screeningPosture(pool);
      expect(posture).toMatchObject({ activeContractors: 1, clearedContractors: 0, neverScreened: 0, lapsed: 1 });
    });
  });
});
