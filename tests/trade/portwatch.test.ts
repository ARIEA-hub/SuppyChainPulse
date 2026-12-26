/**
 * PortWatch ingestion: paging, date shapes, and unit conversion.
 *
 * Each of these pins a mistake that actually happened while building the loader, and every one of
 * them failed silently rather than loudly — which is why they are tests rather than comments.
 */
import { describe, expect, it, vi } from "vitest";
import {
  fetchLayer,
  fetchPortActivity,
  mapActivity,
  mapPort,
  toIsoDate,
} from "@/lib/trade/portwatch";

function pagedFetch(pages: Array<Array<Record<string, unknown>>>) {
  return vi.fn(async (url: string) => {
    const offset = Number(new URL(url).searchParams.get("resultOffset") ?? 0);
    const index = offset === 0 ? 0 : pages.findIndex((_, position) => pages.slice(0, position).flat().length === offset);
    const features = (pages[index] ?? []).map((attributes) => ({ attributes }));
    return { ok: true, status: 200, json: async () => ({ features }) } as Response;
  });
}

describe("toIsoDate", () => {
  it("accepts the DateOnly strings the daily layers return", () => {
    // The real shape: "2026-09-20", not epoch milliseconds. Assuming otherwise dropped 41,300 rows.
    expect(toIsoDate("2026-09-20")).toBe("2026-09-20");
    expect(toIsoDate("2026-09-20T00:00:00.000Z")).toBe("2026-09-20");
  });

  it("accepts epoch milliseconds, which other ArcGIS date fields use", () => {
    expect(toIsoDate(Date.UTC(2026, 8, 20))).toBe("2026-09-20");
  });

  it("formats epoch values in UTC, so a date does not shift a day west of Greenwich", () => {
    // 23:30 UTC is still the 20th; local formatting would call it the 21st east of Greenwich.
    expect(toIsoDate(Date.UTC(2026, 8, 20, 23, 30))).toBe("2026-09-20");
  });

  it("returns null for anything it cannot read, rather than a wrong date", () => {
    expect(toIsoDate(null)).toBeNull();
    expect(toIsoDate(undefined)).toBeNull();
    expect(toIsoDate("not a date")).toBeNull();
    expect(toIsoDate(Number.NaN)).toBeNull();
  });
});

describe("mapPort", () => {
  const raw = {
    portid: "port1114",
    portname: "Nhava Sheva",
    country: "India",
    ISO3: "IND",
    continent: "Asia",
    LOCODE: "IN NSA",
    lat: 18.9517,
    lon: 72.9311,
    vessel_count_total: 1234,
    share_country_maritime_import: 100,
    share_country_maritime_export: 42.5,
  };

  it("converts published percentages into fractions", () => {
    const port = mapPort(raw);

    // The source says 100 for a port handling all of its country's imports. Stored as 1, so
    // multiplying by a national total needs no hidden factor of a hundred.
    expect(port?.shareCountryMaritimeImport).toBe(1);
    expect(port?.shareCountryMaritimeExport).toBe(0.425);
  });

  it("keeps the identifiers that join to other trade data", () => {
    expect(mapPort(raw)).toMatchObject({ portwatchId: "port1114", locode: "IN NSA", countryCode: "IND" });
  });

  it("drops a port with no position rather than placing it at null island", () => {
    expect(mapPort({ ...raw, lat: Number.NaN })).toBeNull();
    expect(mapPort({ ...raw, lon: undefined as unknown as number })).toBeNull();
  });

  it("treats blank strings as absent", () => {
    expect(mapPort({ ...raw, LOCODE: "   ", continent: "" })?.locode).toBeNull();
  });
});

describe("mapActivity", () => {
  it("reads a daily row with a string date", () => {
    const record = mapActivity({ portid: "port1", date: "2026-09-20", portcalls: 12, import: 45_000 });

    expect(record).toMatchObject({ portwatchId: "port1", activityDate: "2026-09-20", portcalls: 12, importTonnes: 45_000 });
  });

  it("drops a row whose date cannot be read", () => {
    expect(mapActivity({ portid: "port1", date: "rubbish" })).toBeNull();
  });
});

describe("fetchLayer paging", () => {
  it("follows pages until a short one, and asks for a stable order", async () => {
    const full = Array.from({ length: 1000 }, (_, index) => ({ portid: `port${index}` }));
    const fetchImpl = pagedFetch([full, [{ portid: "last" }]]);

    const rows = await fetchLayer<{ portid: string }>("Layer", {
      orderBy: "portid",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(rows).toHaveLength(1001);
    // Offset paging without a stable order can repeat or skip rows, so the order must be sent.
    expect(new URL(fetchImpl.mock.calls[0][0] as string).searchParams.get("orderByFields")).toBe("portid");
  });

  it("keeps going when the server cuts pages below the size asked for and says so", async () => {
    // A layer capped at 500 rows per request answers a 1000-row request with 500 and the flag.
    const all = Array.from({ length: 1200 }, (_, index) => ({ portid: `port${index}` }));
    const fetchImpl = vi.fn(async (url: string) => {
      const offset = Number(new URL(url).searchParams.get("resultOffset") ?? 0);
      const slice = all.slice(offset, offset + 500);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          features: slice.map((attributes) => ({ attributes })),
          exceededTransferLimit: offset + 500 < all.length,
        }),
      } as Response;
    });

    const rows = await fetchLayer<{ portid: string }>("Layer", {
      orderBy: "portid",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(rows).toHaveLength(1200);
  });

  it("stops immediately on an empty layer", async () => {
    const fetchImpl = pagedFetch([[]]);

    expect(
      await fetchLayer("Layer", { orderBy: "id", fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("raises on an API error rather than returning a short list", async () => {
    const fetchImpl = vi.fn(async () =>
      ({ ok: true, status: 200, json: async () => ({ error: { message: "Invalid where clause" } }) }) as Response,
    );

    await expect(
      fetchLayer("Layer", { orderBy: "id", fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/Invalid where clause/);
  });
});

describe("fetchPortActivity", () => {
  it("fails loudly when rows arrive but none can be parsed", async () => {
    // The real failure mode: the published date format changes and every row is silently dropped,
    // leaving a pipeline that reports success and writes nothing.
    const fetchImpl = pagedFetch([[{ portid: "port1", date: { unexpected: true } }]]);

    await expect(
      fetchPortActivity("2026-09-20", { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/could parse none of them/);
  });

  it("filters by date in the where clause", async () => {
    const fetchImpl = pagedFetch([[{ portid: "port1", date: "2026-09-21", portcalls: 3 }]]);

    const rows = await fetchPortActivity("2026-09-20", { fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(rows).toHaveLength(1);
    expect(new URL(fetchImpl.mock.calls[0][0] as string).searchParams.get("where")).toContain("2026-09-20");
  });
});
