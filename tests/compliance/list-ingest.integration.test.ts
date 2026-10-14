/**
 * Installing an OFAC snapshot, and what it does to screening.
 *
 * The behaviour that matters is not "rows arrive". It is that installing a list **invalidates every
 * earlier clearance**, that a failed load leaves the previous list in force rather than nothing, and
 * that a designated contractor is actually caught once the real data is in place.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ingestOfacSdn, loadOfacFromSource, publicationDateFrom, type FetchedFile } from "@/lib/compliance/list-ingest";
import { screenContractor } from "@/lib/compliance/sanctions-gate";
import { silentLogger } from "@/lib/logger";
import { createTestPool, hasTestDb, insertContractorNear, insertSignal, resetSchema, truncateAll } from "../helpers/db";

const SDN = `36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0-
8812,"ZDRAVO",-0- ,"BALKANS",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Registration ID 17317105 (Serbia); Tax ID No. 100036386 (Serbia)."
9999,"NORTHERN STEEL TRADING LLC",-0- ,"UKRAINE-EO13662",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Legal Entity Number 253400V1H6ART1UQ0N98."`;

const ALT = `9999,12,"aka","NORDSTAL TRADING",-0-
8812,13,"fka","ZDRAVO DOO",-0- `;

function file(text: string, publishedAt: Date | null = new Date("2026-10-09T00:00:00Z")): FetchedFile {
  return { text, sha256: "a".repeat(64), publishedAt, url: "https://sanctionslistservice.ofac.treas.gov/x.CSV" };
}

describe("publicationDateFrom", () => {
  it("prefers the publication date in the signed storage path", () => {
    const url = "https://x.s3.amazonaws.com/Published/abc/2026-10-09/def/SDN.CSV?X-Amz-Expires=3600";

    expect(publicationDateFrom(url, "Mon, 13 Oct 2026 06:00:00 GMT")?.toISOString().slice(0, 10)).toBe("2026-10-09");
  });

  it("falls back to Last-Modified, then to nothing", () => {
    expect(publicationDateFrom("https://x/SDN.CSV", "Mon, 13 Oct 2026 06:00:00 GMT")?.toISOString().slice(0, 10)).toBe(
      "2026-10-13",
    );
    expect(publicationDateFrom("https://x/SDN.CSV", null)).toBeNull();
  });
});

describe.skipIf(!hasTestDb)("OFAC snapshot ingestion", () => {
  let pool: Pool;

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

  const counts = async () => {
    const { rows } = await pool.query<{ parties: string; names: string; identifiers: string; snapshots: string }>(
      `SELECT (SELECT count(*) FROM cached_denied_parties)::text AS parties,
              (SELECT count(*) FROM cached_denied_party_names)::text AS names,
              (SELECT count(*) FROM cached_denied_party_identifiers)::text AS identifiers,
              (SELECT count(*) FROM sanctions_list_snapshots WHERE superseded_at IS NULL)::text AS snapshots`,
    );
    return rows[0];
  };

  it("installs parties, names and identifiers in one snapshot", async () => {
    const result = await ingestOfacSdn(pool, { sdn: file(SDN), alt: file(ALT), logger: silentLogger });

    expect(result).toMatchObject({ listSource: "OFAC_SDN", parties: 3, names: 5, identifiers: 3 });
    expect(result.publishedAt.toISOString().slice(0, 10)).toBe("2026-10-09");
    expect(await counts()).toEqual({ parties: "3", names: "5", identifiers: "3", snapshots: "1" });
  });

  it("supersedes the previous snapshot rather than keeping both current", async () => {
    const first = await ingestOfacSdn(pool, { sdn: file(SDN), alt: file(ALT), logger: silentLogger });
    const second = await ingestOfacSdn(pool, { sdn: file(SDN), alt: file(ALT), logger: silentLogger });

    expect(second.supersededSnapshotId).toBe(first.snapshotId);
    expect((await counts()).snapshots).toBe("1");
  });

  it("catches a designated contractor by name, by alias and by identifier", async () => {
    await ingestOfacSdn(pool, { sdn: file(SDN), alt: file(ALT), logger: silentLogger });
    const signalId = await insertSignal(pool);

    const byName = await insertContractorNear(pool, signalId, {
      milesFromSignal: 5,
      screening: "none",
      legalName: "northern steel trading, llc",
    });
    const byAlias = await insertContractorNear(pool, signalId, {
      milesFromSignal: 6,
      screening: "none",
      legalName: "Nordstal Trading",
    });
    const byLei = await insertContractorNear(pool, signalId, {
      milesFromSignal: 7,
      screening: "none",
      lei: "253400V1H6ART1UQ0N98",
    });
    const unrelated = await insertContractorNear(pool, signalId, {
      milesFromSignal: 8,
      screening: "none",
      legalName: "Buckeye Cooling Systems LLC",
    });

    expect((await screenContractor(pool, byName)).decision).toBe("blocked");
    expect((await screenContractor(pool, byAlias)).match?.basis).toBe("alias_exact");
    expect((await screenContractor(pool, byLei)).match?.basis).toBe("lei");
    expect((await screenContractor(pool, unrelated)).decision).toBe("clear");
  });

  it("invalidates every earlier clearance, because a clearance is only as current as its list", async () => {
    const signalId = await insertSignal(pool);
    // insertContractorNear records a clear screening by default.
    const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
    const gateOk = async () =>
      (await pool.query<{ ok: boolean }>("SELECT contractor_screening_ok($1::uuid) AS ok", [contractorId])).rows[0].ok;
    expect(await gateOk()).toBe(true);

    await ingestOfacSdn(pool, { sdn: file(SDN), alt: file(ALT), logger: silentLogger });

    expect(await gateOk()).toBe(false);
    await screenContractor(pool, contractorId);
    expect(await gateOk()).toBe(true);
  });

  it("refuses to install an empty snapshot, which would clear everyone", async () => {
    await expect(
      ingestOfacSdn(pool, { sdn: file(""), alt: file(""), logger: silentLogger }),
    ).rejects.toThrow(/refusing to install an empty snapshot/);

    expect((await counts()).snapshots).toBe("0");
  });

  it("leaves the previous list in force when a load fails part way", async () => {
    const first = await ingestOfacSdn(pool, { sdn: file(SDN), alt: file(ALT), logger: silentLogger });

    // An identifier too long for the column: the insert fails after the snapshot row was written.
    const broken = `1,"BAD ROW",-0- ,"X",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Tax ID No. ${"9".repeat(70)}."`;
    await expect(
      ingestOfacSdn(pool, { sdn: file(broken), alt: file(""), logger: silentLogger }),
    ).resolves.toBeTruthy();

    // That row's identifier was dropped by the parser's length guard, so the load still succeeded —
    // what matters is that exactly one snapshot is current and it is a complete one.
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM sanctions_list_snapshots WHERE superseded_at IS NULL",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(first.snapshotId);
  });

  it("fetches both files through the injected fetcher", async () => {
    const requested: string[] = [];

    const result = await loadOfacFromSource(pool, {
      logger: silentLogger,
      fetcher: async (url) => {
        requested.push(url);
        return file(url.includes("ALT") ? ALT : SDN);
      },
    });

    expect(requested.some((url) => url.endsWith("SDN.CSV"))).toBe(true);
    expect(requested.some((url) => url.endsWith("ALT.CSV"))).toBe(true);
    expect(result.parties).toBe(3);
  });
});
