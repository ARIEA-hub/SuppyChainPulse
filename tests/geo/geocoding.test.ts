/**
 * Geocoding precision. No network: the fetch is injected.
 *
 * The property that matters is that a centroid is never mistaken for an address. Everything else
 * here is plumbing; that one is the difference between a delivery arriving and a lorry parked in
 * the middle of a postcode.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createGooglePlacesProvider,
  createNominatimProvider,
  describePrecision,
  isDeliverable,
  loadGeocodingConfig,
  manualPin,
  rankByPrecision,
  type GeocodeCandidate,
} from "@/lib/geo/geocoding";

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

const candidate = (overrides: Partial<GeocodeCandidate> = {}): GeocodeCandidate => ({
  formattedAddress: "somewhere",
  latitude: 12.97,
  longitude: 77.59,
  locationSource: "rooftop",
  accuracyMetres: null,
  placeId: null,
  components: {},
  geocoder: "test",
  ...overrides,
});

describe("isDeliverable", () => {
  it("accepts a rooftop result inside tolerance", () => {
    expect(isDeliverable({ locationSource: "rooftop", accuracyMetres: 20 })).toBe(true);
  });

  it("accepts a hand-placed pin, which has no stated accuracy", () => {
    expect(isDeliverable({ locationSource: "manual_pin", accuracyMetres: null })).toBe(true);
  });

  it("refuses a centroid however tight the stated accuracy", () => {
    // The centre of a postcode is not an address, even to the metre.
    expect(isDeliverable({ locationSource: "geometric_centre", accuracyMetres: 1 })).toBe(false);
  });

  it("refuses an interpolated street position", () => {
    expect(isDeliverable({ locationSource: "range_interpolated", accuracyMetres: 10 })).toBe(false);
  });

  it("refuses a rooftop result that is too vague", () => {
    expect(isDeliverable({ locationSource: "rooftop", accuracyMetres: 500 })).toBe(false);
  });
});

describe("manualPin", () => {
  it("records the operator as the source", () => {
    const pin = manualPin({ latitude: 12.9716, longitude: 77.5946, formattedAddress: "Gate 2, Plot 14" });

    expect(pin).toMatchObject({ locationSource: "manual_pin", geocoder: "operator", accuracyMetres: null });
  });

  it("rejects impossible coordinates rather than storing them", () => {
    expect(() => manualPin({ latitude: 91, longitude: 0, formattedAddress: "x" })).toThrow(/Latitude/);
    expect(() => manualPin({ latitude: 0, longitude: 181, formattedAddress: "x" })).toThrow(/Longitude/);
  });
});

describe("rankByPrecision", () => {
  it("puts what a lorry can find first, regardless of provider order", () => {
    const ranked = rankByPrecision([
      candidate({ locationSource: "geometric_centre", formattedAddress: "centroid" }),
      candidate({ locationSource: "approximate", formattedAddress: "vague" }),
      candidate({ locationSource: "rooftop", formattedAddress: "building" }),
      candidate({ locationSource: "range_interpolated", formattedAddress: "street" }),
    ]);

    expect(ranked.map((entry) => entry.formattedAddress)).toEqual(["building", "street", "centroid", "vague"]);
  });
});

describe("Nominatim provider", () => {
  it("states that it cannot autocomplete, so a UI does not promise suggestions", () => {
    const provider = createNominatimProvider({ userAgent: "test", minIntervalMs: 0 });

    expect(provider.supportsAutocomplete).toBe(false);
  });

  it("sends the identifying User-Agent its usage policy requires", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse([]));
    const provider = createNominatimProvider({
      userAgent: "SupplyChainPulse/1.0 (ops@example.com)",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minIntervalMs: 0,
    });

    await provider.search("Plot 14, Peenya, Bengaluru");

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)["user-agent"]).toMatch(/SupplyChainPulse/);
  });

  it("classifies a building as rooftop and a postcode as a centroid", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse([
        {
          lat: "12.9716",
          lon: "77.5946",
          display_name: "Plot 14, Peenya Industrial Area, Bengaluru, 560058, India",
          place_id: 1,
          addresstype: "industrial",
          address: { road: "Peenya Main Road", house_number: "14", city: "Bengaluru", state: "Karnataka", postcode: "560058", country_code: "in" },
        },
        {
          lat: "12.98",
          lon: "77.6",
          display_name: "560058, Bengaluru, India",
          place_id: 2,
          addresstype: "postcode",
          address: { postcode: "560058", country_code: "in" },
        },
      ]),
    );
    const provider = createNominatimProvider({
      userAgent: "test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minIntervalMs: 0,
    });

    const [building, postcode] = await provider.search("Peenya");

    expect(building.locationSource).toBe("rooftop");
    expect(building.components).toMatchObject({
      addressLine1: "14 Peenya Main Road",
      locality: "Bengaluru",
      region: "Karnataka",
      postalCode: "560058",
      countryCode: "IN",
    });
    expect(postcode.locationSource).toBe("geometric_centre");
    expect(isDeliverable(postcode)).toBe(false);
  });

  it("never invents an accuracy radius it was not given", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse([{ lat: "12.9", lon: "77.5", display_name: "x", addresstype: "building" }]),
    );
    const provider = createNominatimProvider({
      userAgent: "test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minIntervalMs: 0,
    });

    expect((await provider.search("x"))[0].accuracyMetres).toBeNull();
  });

  it("rate-limits itself to the policy's one request a second", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse([]));
    const provider = createNominatimProvider({
      userAgent: "test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minIntervalMs: 50,
    });

    const started = Date.now();
    await provider.search("one");
    await provider.search("two");

    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  });
});

describe("Google Places provider", () => {
  it("maps Google's location types onto the shared vocabulary", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        status: "OK",
        results: [
          {
            formatted_address: "14, Peenya, Bengaluru 560058",
            place_id: "ChIJabc",
            geometry: { location: { lat: 12.9716, lng: 77.5946 }, location_type: "ROOFTOP" },
            address_components: [
              { long_name: "14", short_name: "14", types: ["street_number"] },
              { long_name: "Peenya Main Road", short_name: "Peenya Main Rd", types: ["route"] },
              { long_name: "Bengaluru", short_name: "Bengaluru", types: ["locality"] },
              { long_name: "IN", short_name: "IN", types: ["country"] },
            ],
          },
          {
            formatted_address: "560058, India",
            geometry: { location: { lat: 12.98, lng: 77.6 }, location_type: "GEOMETRIC_CENTER" },
          },
        ],
      }),
    );
    const provider = createGooglePlacesProvider({
      apiKey: "test-key",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const [building, centroid] = await provider.search("Peenya", { countryCode: "IN" });

    expect(provider.supportsAutocomplete).toBe(true);
    expect(building.locationSource).toBe("rooftop");
    expect(building.components.addressLine1).toBe("14 Peenya Main Road");
    expect(building.placeId).toBe("ChIJabc");
    expect(centroid.locationSource).toBe("geometric_centre");
  });

  it("raises on an API-level error rather than returning nothing", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: "REQUEST_DENIED" }));
    const provider = createGooglePlacesProvider({
      apiKey: "bad",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.search("x")).rejects.toThrow(/REQUEST_DENIED/);
  });

  it("treats zero results as an empty list, not a failure", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: "ZERO_RESULTS", results: [] }));
    const provider = createGooglePlacesProvider({
      apiKey: "k",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(await provider.search("nowhere")).toEqual([]);
  });
});

describe("loadGeocodingConfig", () => {
  it("prefers Google when a key is present", () => {
    expect(loadGeocodingConfig({ GOOGLE_MAPS_API_KEY: "k", NOMINATIM_USER_AGENT: "ua" }).provider).toBe("google_places");
  });

  it("falls back to Nominatim when a user agent is set", () => {
    expect(loadGeocodingConfig({ NOMINATIM_USER_AGENT: "ua" }).provider).toBe("nominatim");
  });

  it("reports none when nothing is configured, because manual pins still work", () => {
    expect(loadGeocodingConfig({}).provider).toBe("none");
  });
});

describe("describePrecision", () => {
  it("tells an operator what each precision means for a delivery", () => {
    expect(describePrecision("rooftop", 15)).toMatch(/Safe to deliver to/);
    expect(describePrecision("geometric_centre", null)).toMatch(/Do not route a delivery to this/);
    expect(describePrecision("manual_pin", null)).toMatch(/confirm it if you have not seen the site/);
    expect(describePrecision("unresolved", null)).toMatch(/has not been located at all/);
  });
});
