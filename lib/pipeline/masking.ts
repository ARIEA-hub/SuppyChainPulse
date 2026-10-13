/**
 * Asymmetric Signal Masking — redaction primitives for confidential signals.
 *
 * A confidential project is still matched and still generates outreach, but the identifying
 * details never leave this module's boundary. Redaction is *structural*: the masked payload types
 * have no `projectTitle` or exact-coordinate field at all, so a leak cannot be introduced by
 * forgetting a prompt instruction — only by changing a type, which the compiler will surface.
 *
 * Three disclosure modes, ordered by how much they reveal:
 *
 * | mode          | project name | exact location | budget    | trade | policy |
 * |---------------|--------------|----------------|-----------|-------|--------|
 * | `full`        | yes          | yes            | exact     | yes   | -      |
 * | `masked`      | alias only   | distance band  | bucketed  | yes   | -      |
 * | `policy_only` | none         | none           | none      | yes   | yes    |
 */

/** Outreach-facing alias for a confidential project (spec item 1: "Confidential Regional Asset"). */
export const CONFIDENTIAL_ALIAS = "Confidential Regional Asset";

/** Internal/UI entity label for a masked signal, shown to authorised operators only. */
export const CONFIDENTIAL_ENTITY_LABEL = "CONFIDENTIAL_MUNICIPAL_ASSET";

/**
 * Grid, in degrees, that masked coordinates are snapped to before they reach any view.
 * 0.5 degrees is roughly 55 km of latitude — coarse enough that the snapped point does not
 * identify a site, fine enough to stay regionally useful.
 */
export const DEFAULT_BLUR_DEGREES = 0.5;

export type DisclosureMode = "full" | "masked" | "policy_only";

/**
 * Budget bands used in masked outreach. An exact figure is often enough to identify a project
 * against a public funding announcement, so masked copy quotes the band instead.
 */
const BUDGET_BANDS: ReadonlyArray<{ readonly limit: number; readonly label: string }> = [
  { limit: 1_000_000, label: "under $1M" },
  { limit: 5_000_000, label: "$1M–$5M" },
  { limit: 25_000_000, label: "$5M–$25M" },
  { limit: 100_000_000, label: "$25M–$100M" },
  { limit: 1_000_000_000, label: "$100M–$1B" },
];

/** Map an exact budget onto a coarse band. Non-USD amounts keep their currency code. */
export function bucketBudget(amount: number, currency = "USD"): string {
  const band = BUDGET_BANDS.find((entry) => amount < entry.limit)?.label ?? "over $1B";
  return currency === "USD" ? band : `${band} (${currency} equivalent)`;
}

/**
 * Distance band for masked outreach. The contractor already knows where they are, so a band
 * relative to *them* reveals nothing beyond the fact that a match occurred — unlike a place
 * name, which narrows the search area for everyone who receives it.
 */
export function bandDistance(distanceMiles: number, radiusMiles: number): string {
  if (distanceMiles <= 25) return "within 25 miles of your service area";
  if (distanceMiles <= 50) return "within 50 miles of your service area";
  return `within ${Math.ceil(radiusMiles)} miles of your service area`;
}

export interface BlurredLocation {
  /** Grid-snapped centre. Never the true project point. */
  latitude: number;
  longitude: number;
  /** Radius, in miles, the true point is somewhere inside. */
  bufferMiles: number;
  label: string;
}

/**
 * Snap a coordinate to a coarse grid for display to authorised operators.
 *
 * Snapping (not jittering) is deliberate: a random offset regenerated per request would let an
 * observer average repeated views back to the true point, while a fixed grid cell returns the
 * same answer every time and leaks nothing further.
 */
export function blurCoordinates(
  latitude: number,
  longitude: number,
  gridDegrees: number = DEFAULT_BLUR_DEGREES,
): BlurredLocation {
  const snap = (value: number) => Math.round(value / gridDegrees) * gridDegrees;
  const snappedLat = snap(latitude);
  // A degree of longitude shortens with latitude; the cell's worst-case half-diagonal is at its
  // equator-most edge, so bound the radius using the lower-magnitude latitude of the cell.
  const cellEdgeLat = Math.max(0, Math.abs(snappedLat) - gridDegrees / 2);
  const milesPerDegreeLat = 69.047;
  const milesPerDegreeLon = milesPerDegreeLat * Math.cos((cellEdgeLat * Math.PI) / 180);
  const halfLat = (gridDegrees / 2) * milesPerDegreeLat;
  const halfLon = (gridDegrees / 2) * milesPerDegreeLon;

  return {
    latitude: snappedLat,
    longitude: snap(longitude),
    bufferMiles: Math.ceil(Math.hypot(halfLat, halfLon)),
    label: CONFIDENTIAL_ENTITY_LABEL,
  };
}

// ---------------------------------------------------------------------------------------------
// Copy payloads — one shape per disclosure mode
// ---------------------------------------------------------------------------------------------

/** Public signal: everything may be disclosed. */
export interface FullCopyPayload {
  mode: "full";
  companyName: string;
  trade: string;
  projectTitle: string;
  projectDescription: string | null;
  pillar: string;
  budget: number;
  currency: string;
  distanceMiles: number;
}

/**
 * Confidential signal, targeted route. Note what is absent: no `projectTitle`, no
 * `projectDescription`, no coordinates, no exact budget. There is no field to leak them through.
 */
export interface MaskedCopyPayload {
  mode: "masked";
  companyName: string;
  trade: string;
  /** Always `CONFIDENTIAL_ALIAS`; present so the copy has something to refer to. */
  alias: string;
  /** Coarse sector label, e.g. "manufacturing". Broad enough not to identify a project. */
  sector: string;
  budgetBand: string;
  proximity: string;
}

/** Regulatory notice. Carries no project reference of any kind. */
export interface PolicyCopyPayload {
  mode: "policy_only";
  companyName: string;
  trade: string;
  policyCode: string;
  policyTitle: string;
  jurisdiction: string;
  impactSummary: string | null;
  enforcementDate: string;
}

export type OutreachCopyPayload = FullCopyPayload | MaskedCopyPayload | PolicyCopyPayload;

export interface MaskInput {
  companyName: string;
  trade: string;
  pillar: string;
  budget: number;
  currency: string;
  distanceMiles: number;
  radiusMiles: number;
}

/** Build the masked payload for a confidential targeted match. */
export function buildMaskedPayload(input: MaskInput): MaskedCopyPayload {
  return {
    mode: "masked",
    companyName: input.companyName,
    trade: input.trade,
    alias: CONFIDENTIAL_ALIAS,
    sector: input.pillar.replace(/_/g, " "),
    budgetBand: bucketBudget(input.budget, input.currency),
    proximity: bandDistance(input.distanceMiles, input.radiusMiles),
  };
}
