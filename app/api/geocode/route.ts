/**
 * Address search for the counterparty form.
 *
 * Behind a session, for two reasons: geocoding can cost money per request with a paid provider, and
 * an open search endpoint is a free proxy for anyone who finds it.
 *
 * Results come back ranked by precision rather than by the provider's own relevance, because the
 * question here is "which of these can a lorry find", not "which did they probably mean".
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { createGeocoder, loadGeocodingConfig, rankByPrecision } from "@/lib/geo/geocoding";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<NextResponse> {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) return NextResponse.json({ error: "Sign in first." }, { status: 401 });

  const url = new URL(request.url);
  const query = url.searchParams.get("q")?.trim() ?? "";
  if (query === "") return NextResponse.json({ candidates: [] });

  const geocoder = createGeocoder(loadGeocodingConfig());
  if (geocoder === null) {
    return NextResponse.json(
      {
        error:
          "No geocoder is configured, so addresses cannot be searched. Set NOMINATIM_USER_AGENT for the free " +
          "option or GOOGLE_MAPS_API_KEY for the precise one — or place the pin on the map by hand, which needs neither.",
      },
      { status: 503 },
    );
  }

  try {
    const country = url.searchParams.get("country") ?? undefined;
    const candidates = await geocoder.search(query, {
      // Providers want alpha-2; the rest of the system speaks alpha-3, so only pass what fits.
      countryCode: country !== undefined && country.length === 2 ? country : undefined,
      limit: 6,
    });
    return NextResponse.json({ candidates: rankByPrecision(candidates), geocoder: geocoder.name });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Address search failed." },
      { status: 502 },
    );
  }
}
