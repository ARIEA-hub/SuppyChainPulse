/**
 * Creating a counterparty.
 *
 * The browser has already run the identifier checks as the operator typed, and that counts for
 * nothing here: every value is re-validated server-side before it is stored, and the stored result
 * is the server's own. A client-side check is a courtesy to the typist.
 *
 * Recording a counterparty's statutory numbers is an accountable act, so it needs a session — the
 * operator's name goes into `recorded_by` and into the append-only check log.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { createCounterparty, IdentifierConflictError } from "@/lib/counterparties/store";
import { maskIdentifier, redactIdentifiers } from "@/lib/security/secrets";
import { getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import { publicReason } from "@/lib/http/public-error";

export const dynamic = "force-dynamic";

const identifierSchema = z
  .object({
    gstin: z.string().optional(),
    pan: z.string().optional(),
    tan: z.string().optional(),
    cin: z.string().optional(),
    iec: z.string().optional(),
    udyam: z.string().optional(),
    ifsc: z.string().optional(),
    bankAccount: z.string().optional(),
    lei: z.string().optional(),
    ein: z.string().optional(),
    duns: z.string().optional(),
  })
  .default({});

const placeSchema = z.object({
  label: z.string().min(1),
  kind: z.enum(["factory", "warehouse", "office", "registered_office", "port", "site", "other"]),
  countryCode: z.string().length(3),
  formattedAddress: z.string().optional(),
  addressLine1: z.string().optional(),
  locality: z.string().optional(),
  district: z.string().optional(),
  region: z.string().optional(),
  postalCode: z.string().optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  locationSource: z.enum([
    "rooftop",
    "range_interpolated",
    "geometric_centre",
    "approximate",
    "manual_pin",
    "unresolved",
  ]),
  geocoder: z.string().optional(),
  geocoderPlaceId: z.string().optional(),
  accuracyMetres: z.number().nullable().optional(),
  confirmed: z.boolean().optional(),
});

const bodySchema = z.object({
  legalName: z.string().min(1),
  tradingName: z.string().optional(),
  countryCode: z.string().length(3),
  role: z.enum(["supplier", "customer", "logistics", "own_facility", "other"]),
  contactName: z.string().trim().min(1).optional(),
  contactEmail: z.email().optional(),
  identifiers: identifierSchema,
  place: placeSchema.optional(),
});

export async function POST(request: Request): Promise<NextResponse> {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (!can(session.operator, "enter_data")) {
    return NextResponse.json(
      { error: `Your profile (${session.operator.role.replace(/_/g, " ")}) cannot record counterparties.` },
      { status: 403 },
    );
  }

  let parsed;
  try {
    parsed = bodySchema.parse(await request.json());
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof z.ZodError ? error.issues[0].message : "Could not read the submission." },
      { status: 400 },
    );
  }

  try {
    const result = await createCounterparty(getPool(), {
      ...parsed,
      recordedBy: session.operator.name,
    });
    consoleLogger.info("Counterparty recorded", {
      operator: session.operator.name,
      counterpartyId: result.counterpartyId,
      consistent: result.crossCheck.consistent,
    });
    // The operator typed these, so echoing them back discloses nothing new — but a response can be
    // cached, logged by a proxy or pasted into a ticket, so it carries masked values only.
    return NextResponse.json({
      counterpartyId: result.counterpartyId,
      placeId: result.placeId,
      crossCheck: {
        consistent: result.crossCheck.consistent,
        findings: result.crossCheck.findings.map((finding) => ({
          ...finding,
          message: redactIdentifiers(finding.message),
        })),
        results: result.crossCheck.results.map((entry) => ({
          kind: entry.kind,
          ok: entry.ok,
          confidence: entry.confidence,
          issues: entry.issues,
          masked: maskIdentifier(entry.kind, entry.normalized),
        })),
      },
    });
  } catch (error) {
    if (error instanceof IdentifierConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    const reason = error instanceof Error ? error.message : String(error);
    consoleLogger.warn("Counterparty could not be saved", { operator: session.operator.name, reason });
    return NextResponse.json({ error: publicReason(error) }, { status: 500 });
  }
}
