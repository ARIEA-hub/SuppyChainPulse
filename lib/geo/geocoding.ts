/**
 * Turning an address into a point, and being honest about how good the point is.
 *
 * The precision people admire in a checkout address field is Google Places: it resolves a specific
 * building, in India as elsewhere, because Google has paid to build that index. It costs roughly
 * $2.83 per 1,000 autocomplete requests plus a billed terminating call. There is no free equivalent
 * at that precision — Nominatim, the obvious open option, **cannot do as-you-type autocomplete at
 * all**, and OpenStreetMap's Indian address coverage is patchy where it matters most.
 *
 * So rather than pretend, this module does three things:
 *
 *   1. **Puts the provider behind a seam.** Nominatim is the default because it is free and needs
 *      no account; Google slots in by configuration when the precision is worth paying for. Nothing
 *      downstream knows which answered.
 *   2. **Normalises precision to one vocabulary** — rooftop, interpolated, centroid, approximate —
 *      so `location_source` means the same thing whoever produced it. A postcode centroid from a
 *      cheap provider and from an expensive one are equally unfit to deliver to.
 *   3. **Treats a human pin as first class.** `manual_pin` is not a fallback for when geocoding
 *      fails; for an Indian industrial address it is frequently the most accurate thing available,
 *      because somebody who has been to the gate put the marker on the gate.
 *
 * Tests never touch the network: the provider is injected, exactly as the verification client is.
 */

export type LocationSource =
  | "rooftop"
  | "range_interpolated"
  | "geometric_centre"
  | "approximate"
  | "manual_pin"
  | "unresolved";

export interface GeocodeCandidate {
  /** Single-line address as the provider formats it. */
  formattedAddress: string;
  latitude: number;
  longitude: number;
  locationSource: LocationSource;
  /** Radius in metres inside which the true point is expected to lie, when the provider says. */
  accuracyMetres: number | null;
  /** The provider's own id, so the place can be re-fetched without re-geocoding. */
  placeId: string | null;
  /** Parsed components, where the provider supplies them. */
  components: {
    addressLine1?: string;
    locality?: string;
    district?: string;
    region?: string;
    postalCode?: string;
    countryCode?: string;
  };
  geocoder: string;
}

export interface GeocodingProvider {
  readonly name: string;
  /** True when the provider can return suggestions as someone types. */
  readonly supportsAutocomplete: boolean;
  search(query: string, options?: { countryCode?: string; limit?: number }): Promise<GeocodeCandidate[]>;
}

/** How precise a result must be before it can be used to send a lorry somewhere. */
export const DELIVERABLE_SOURCES: readonly LocationSource[] = ["rooftop", "manual_pin"];

export function isDeliverable(candidate: { locationSource: LocationSource; accuracyMetres: number | null }, toleranceMetres = 100): boolean {
  if (!DELIVERABLE_SOURCES.includes(candidate.locationSource)) return false;
  return candidate.accuracyMetres === null ? candidate.locationSource === "manual_pin" : candidate.accuracyMetres <= toleranceMetres;
}

/**
 * A point a person placed on a map. No provider, no inferred precision — the accuracy is whatever
 * the person's confirmation is worth, which is why it is recorded as a distinct source.
 */
export function manualPin(input: {
  latitude: number;
  longitude: number;
  formattedAddress: string;
  components?: GeocodeCandidate["components"];
}): GeocodeCandidate {
  assertCoordinates(input.latitude, input.longitude);
  return {
    formattedAddress: input.formattedAddress,
    latitude: input.latitude,
    longitude: input.longitude,
    locationSource: "manual_pin",
    accuracyMetres: null,
    placeId: null,
    components: input.components ?? {},
    geocoder: "operator",
  };
}

export function assertCoordinates(latitude: number, longitude: number): void {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error(`Latitude must be between -90 and 90 (received ${latitude}).`);
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error(`Longitude must be between -180 and 180 (received ${longitude}).`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Nominatim (OpenStreetMap)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Nominatim's `type`/`class` mapped onto our precision vocabulary.
 *
 * A `building` or `house` result is the real thing; a `postcode` or `suburb` result is a centroid
 * that happens to have coordinates, which is the distinction this table exists to preserve.
 */
function nominatimPrecision(entry: { class?: string; type?: string; addresstype?: string }): LocationSource {
  const type = entry.addresstype ?? entry.type ?? "";
  if (["building", "house", "yes", "industrial", "warehouse", "factory", "commercial"].includes(type)) return "rooftop";
  if (entry.class === "place" && ["house", "building"].includes(type)) return "rooftop";
  if (["road", "residential", "street"].includes(type)) return "range_interpolated";
  if (["postcode", "suburb", "neighbourhood", "village", "town", "city", "state", "district", "county"].includes(type)) {
    return "geometric_centre";
  }
  return "approximate";
}

interface NominatimEntry {
  lat: string;
  lon: string;
  display_name: string;
  place_id?: number;
  class?: string;
  type?: string;
  addresstype?: string;
  address?: Record<string, string>;
}

/**
 * The free option. Forward geocoding only — Nominatim explicitly does not do autocomplete, so an
 * address field built on it is "type the whole thing, then search", not "suggestions as you type".
 *
 * Its usage policy requires an identifying User-Agent and at most one request a second, both of
 * which are enforced here rather than left to the caller's good manners.
 */
export function createNominatimProvider(options: {
  /** Required by the usage policy: identify the application and give a contact. */
  userAgent: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  minIntervalMs?: number;
}): GeocodingProvider {
  const baseUrl = options.baseUrl ?? "https://nominatim.openstreetmap.org";
  const doFetch = options.fetchImpl ?? fetch;
  const minInterval = options.minIntervalMs ?? 1000;
  let nextAllowedAt = 0;

  return {
    name: "nominatim",
    // Stated plainly so a UI can decide whether to offer suggestions at all.
    supportsAutocomplete: false,

    async search(query, searchOptions) {
      const wait = nextAllowedAt - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      nextAllowedAt = Date.now() + minInterval;

      const url = new URL("/search", baseUrl);
      url.searchParams.set("q", query);
      url.searchParams.set("format", "jsonv2");
      url.searchParams.set("addressdetails", "1");
      url.searchParams.set("limit", String(searchOptions?.limit ?? 5));
      if (searchOptions?.countryCode !== undefined) {
        // Nominatim wants alpha-2; callers speak alpha-3 elsewhere, so only pass what fits.
        if (searchOptions.countryCode.length === 2) url.searchParams.set("countrycodes", searchOptions.countryCode.toLowerCase());
      }

      const response = await doFetch(url.toString(), { headers: { "user-agent": options.userAgent } });
      if (!response.ok) throw new Error(`Nominatim returned HTTP ${response.status}`);
      const entries = (await response.json()) as NominatimEntry[];

      return entries.map((entry) => {
        const address = entry.address ?? {};
        return {
          formattedAddress: entry.display_name,
          latitude: Number(entry.lat),
          longitude: Number(entry.lon),
          locationSource: nominatimPrecision(entry),
          // Nominatim publishes no accuracy radius, and inventing one would be worse than none.
          accuracyMetres: null,
          placeId: entry.place_id === undefined ? null : String(entry.place_id),
          components: {
            addressLine1: [address.house_number, address.road].filter(Boolean).join(" ") || undefined,
            locality: address.city ?? address.town ?? address.village ?? address.suburb,
            district: address.state_district ?? address.county,
            region: address.state,
            postalCode: address.postcode,
            countryCode: address.country_code?.toUpperCase(),
          },
          geocoder: "nominatim",
        } satisfies GeocodeCandidate;
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Google Places
// ---------------------------------------------------------------------------------------------------------------------

/** Google's `location_type` maps almost one to one onto our vocabulary. */
function googlePrecision(locationType: string | undefined): LocationSource {
  switch (locationType) {
    case "ROOFTOP":
      return "rooftop";
    case "RANGE_INTERPOLATED":
      return "range_interpolated";
    case "GEOMETRIC_CENTER":
      return "geometric_centre";
    default:
      return "approximate";
  }
}

/**
 * The paid option, and the one that matches the precision of a modern checkout field.
 *
 * Billing is per request plus a billed terminating call, so a UI that fires a request per keystroke
 * is the expensive mistake: debounce, and keep the session token so the autocomplete requests ride
 * the session rather than being charged individually.
 */
export function createGooglePlacesProvider(options: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}): GeocodingProvider {
  const doFetch = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? "https://maps.googleapis.com";

  return {
    name: "google_places",
    supportsAutocomplete: true,

    async search(query, searchOptions) {
      const url = new URL("/maps/api/geocode/json", baseUrl);
      url.searchParams.set("address", query);
      url.searchParams.set("key", options.apiKey);
      if (searchOptions?.countryCode !== undefined && searchOptions.countryCode.length === 2) {
        url.searchParams.set("components", `country:${searchOptions.countryCode}`);
      }

      const response = await doFetch(url.toString());
      if (!response.ok) throw new Error(`Google Geocoding returned HTTP ${response.status}`);
      const body = (await response.json()) as {
        status: string;
        results?: Array<{
          formatted_address: string;
          place_id?: string;
          geometry?: { location?: { lat: number; lng: number }; location_type?: string };
          address_components?: Array<{ long_name: string; short_name: string; types: string[] }>;
        }>;
      };
      if (body.status !== "OK" && body.status !== "ZERO_RESULTS") {
        throw new Error(`Google Geocoding status ${body.status}`);
      }

      return (body.results ?? []).slice(0, searchOptions?.limit ?? 5).map((result) => {
        const component = (type: string) =>
          result.address_components?.find((entry) => entry.types.includes(type));
        return {
          formattedAddress: result.formatted_address,
          latitude: result.geometry?.location?.lat ?? 0,
          longitude: result.geometry?.location?.lng ?? 0,
          locationSource: googlePrecision(result.geometry?.location_type),
          accuracyMetres: null,
          placeId: result.place_id ?? null,
          components: {
            addressLine1: [component("street_number")?.long_name, component("route")?.long_name]
              .filter(Boolean)
              .join(" ") || undefined,
            locality: component("locality")?.long_name,
            district: component("administrative_area_level_2")?.long_name,
            region: component("administrative_area_level_1")?.long_name,
            postalCode: component("postal_code")?.long_name,
            countryCode: component("country")?.short_name,
          },
          geocoder: "google_places",
        } satisfies GeocodeCandidate;
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------------------------------------------------

export interface GeocodingConfig {
  provider: "nominatim" | "google_places" | "none";
  apiKey?: string;
  userAgent?: string;
}

export function loadGeocodingConfig(env: Record<string, string | undefined> = process.env): GeocodingConfig {
  const key = env.GOOGLE_MAPS_API_KEY?.trim();
  if (key !== undefined && key !== "") return { provider: "google_places", apiKey: key };
  const userAgent = env.NOMINATIM_USER_AGENT?.trim();
  if (userAgent !== undefined && userAgent !== "") return { provider: "nominatim", userAgent };
  // No provider configured: manual pins still work, which is why this is not an error.
  return { provider: "none" };
}

export function createGeocoder(config: GeocodingConfig): GeocodingProvider | null {
  if (config.provider === "google_places" && config.apiKey !== undefined) {
    return createGooglePlacesProvider({ apiKey: config.apiKey });
  }
  if (config.provider === "nominatim" && config.userAgent !== undefined) {
    return createNominatimProvider({ userAgent: config.userAgent });
  }
  return null;
}

/**
 * Rank candidates so the most precise comes first, then explain what was chosen.
 *
 * Sorting by precision rather than by the provider's own relevance is deliberate: the provider
 * optimises for "what did they probably mean", and a delivery address needs "which of these can a
 * lorry actually find".
 */
export function rankByPrecision(candidates: readonly GeocodeCandidate[]): GeocodeCandidate[] {
  const rank: Record<LocationSource, number> = {
    rooftop: 0,
    manual_pin: 1,
    range_interpolated: 2,
    geometric_centre: 3,
    approximate: 4,
    unresolved: 5,
  };
  return [...candidates].sort((a, b) => rank[a.locationSource] - rank[b.locationSource]);
}

/** A sentence an operator can act on, rather than a jargon label. */
export function describePrecision(source: LocationSource, accuracyMetres: number | null): string {
  const within = accuracyMetres === null ? "" : ` (within about ${Math.round(accuracyMetres)} m)`;
  switch (source) {
    case "rooftop":
      return `Resolved to the building itself${within}. Safe to deliver to.`;
    case "manual_pin":
      return "Placed by hand on the map. As accurate as whoever placed it — confirm it if you have not seen the site.";
    case "range_interpolated":
      return `Estimated along the street from neighbouring numbers${within}. Usually the right street, not reliably the right gate.`;
    case "geometric_centre":
      return "The centre of an area, not an address. Do not route a delivery to this.";
    case "approximate":
      return "The provider was not confident. Treat the position as indicative only.";
    case "unresolved":
      return "No coordinates. The address has not been located at all.";
  }
}
