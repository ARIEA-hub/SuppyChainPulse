/**
 * Server-side data access for the Persona 4 command dashboard.
 *
 * **Redaction happens here, at the query boundary, not in the components.** In the App Router any
 * value a server component hands to a client component is serialised into the RSC payload and
 * shipped to the browser — so a confidential signal's true coordinates must never leave this
 * module. `listSignals` returns a view model that has no field for them.
 */
import "server-only";
import { getPool } from "@/lib/db/pool";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import {
  blurCoordinates,
  bucketBudget,
  CONFIDENTIAL_ENTITY_LABEL,
  type BlurredLocation,
} from "@/lib/pipeline/masking";

export type SignalVisibility = "public" | "confidential";

export interface SignalView {
  id: string;
  /** Project title for a public signal; the confidential alias otherwise. Never the real title. */
  displayName: string;
  visibility: SignalVisibility;
  pillar: string;
  /** Exact figure when public, a band when confidential. */
  budgetLabel: string;
  requiredTrades: string[];
  /** Grid-snapped for a confidential signal; the true point for a public one. */
  location: BlurredLocation;
  matchCount: number;
  maskedMatchCount: number;
  policyNoticeCount: number;
  createdAt: string;
}

export interface PolicyView {
  id: string;
  policyCode: string;
  title: string;
  jurisdiction: string;
  affectedTrades: string[];
  enforcementDate: string;
  status: "active" | "pending";
  noticesSent: number;
}

export interface TradeNodeOption {
  id: string;
  nodeName: string;
  countryCode: string;
  facilityType: string | null;
}

interface SignalRow {
  id: string;
  title: string;
  pillar: string;
  allocated_budget: number;
  currency: string | null;
  project_visibility_state: boolean;
  required_trades: string[];
  lat: number;
  lng: number;
  created_at: Date;
  match_count: string;
  masked_count: string;
  policy_count: string;
}

/**
 * Signals with per-signal match counts, most recent first.
 *
 * The raw latitude/longitude are read here but only ever leave this function snapped to the
 * masking grid when the signal is confidential.
 */
export async function listSignals(limit = 12): Promise<SignalView[]> {
  const config = loadPipelineConfig();
  const { rows } = await getPool().query<SignalRow>(
    `SELECT s.id,
            s.title,
            s.pillar,
            s.allocated_budget::float8 AS allocated_budget,
            s.currency,
            s.project_visibility_state,
            s.required_trades,
            ST_Y(s.location_point::geometry) AS lat,
            ST_X(s.location_point::geometry) AS lng,
            s.created_at,
            COUNT(m.id)                                                        AS match_count,
            COUNT(m.id) FILTER (WHERE m.disclosure_mode = 'masked')            AS masked_count,
            COUNT(m.id) FILTER (WHERE m.disclosure_mode = 'policy_only')       AS policy_count
       FROM macro_signals s
       LEFT JOIN matched_opportunities m ON m.signal_id = s.id
      GROUP BY s.id
      ORDER BY s.created_at DESC
      LIMIT $1`,
    [limit],
  );

  return rows.map((row) => {
    const confidential = !row.project_visibility_state;
    return {
      id: row.id,
      displayName: confidential ? CONFIDENTIAL_ENTITY_LABEL : row.title,
      visibility: confidential ? "confidential" : "public",
      pillar: row.pillar,
      budgetLabel: confidential
        ? bucketBudget(row.allocated_budget, row.currency ?? "USD")
        : new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: row.currency ?? "USD",
            notation: "compact",
            maximumFractionDigits: 1,
          }).format(row.allocated_budget),
      requiredTrades: row.required_trades,
      location: confidential
        ? blurCoordinates(row.lat, row.lng, config.maskedBlurDegrees)
        : { latitude: row.lat, longitude: row.lng, bufferMiles: 0, label: row.title },
      matchCount: Number(row.match_count),
      maskedMatchCount: Number(row.masked_count),
      policyNoticeCount: Number(row.policy_count),
      createdAt: row.created_at.toISOString(),
    };
  });
}

interface PolicyRow {
  id: string;
  policy_code: string;
  title: string;
  jurisdiction: string;
  affected_trades: string[];
  enforcement_date: string;
  notices_sent: string;
}

export async function listPolicies(limit = 12): Promise<PolicyView[]> {
  const { rows } = await getPool().query<PolicyRow>(
    `SELECT p.id,
            p.policy_code,
            p.title,
            p.jurisdiction,
            p.affected_trades,
            to_char(p.enforcement_date, 'YYYY-MM-DD') AS enforcement_date,
            COUNT(m.id) FILTER (WHERE m.disclosure_mode = 'policy_only' AND m.match_status = 'outreach_sent') AS notices_sent
       FROM regulatory_policies p
       LEFT JOIN matched_opportunities m ON m.policy_id = p.id
      GROUP BY p.id
      ORDER BY p.enforcement_date ASC
      LIMIT $1`,
    [limit],
  );

  const today = new Date().toISOString().slice(0, 10);
  return rows.map((row) => ({
    id: row.id,
    policyCode: row.policy_code,
    title: row.title,
    jurisdiction: row.jurisdiction,
    affectedTrades: row.affected_trades,
    enforcementDate: row.enforcement_date,
    status: row.enforcement_date <= today ? "active" : "pending",
    noticesSent: Number(row.notices_sent),
  }));
}

export async function listTradeNodes(): Promise<TradeNodeOption[]> {
  const { rows } = await getPool().query<{
    id: string;
    node_name: string;
    country_code: string;
    facility_type: string | null;
  }>(
    `SELECT id::text, node_name, country_code, facility_type
       FROM trade_nodes
      ORDER BY facility_type NULLS LAST, node_name`,
  );
  return rows.map((row) => ({
    id: row.id,
    nodeName: row.node_name,
    countryCode: row.country_code,
    facilityType: row.facility_type,
  }));
}

/** Pick a sensible origin/destination pair when the operator has not chosen one. */
export function defaultCorridor(nodes: TradeNodeOption[]): { origin: string; destination: string } | null {
  const origin = nodes.find((node) => node.facilityType === "origin_supplier") ?? nodes[0];
  const destination =
    nodes.find((node) => node.facilityType === "destination" && node.id !== origin?.id) ??
    nodes.find((node) => node.id !== origin?.id);
  if (!origin || !destination) return null;
  return { origin: origin.id, destination: destination.id };
}
