/**
 * One read of everything an operator needs to know about the pipeline's current state.
 *
 * Phases 6 to 9 added gates that can each independently stop outreach — suppression, consent,
 * denied-party screening, the verification hold — plus a calibration ledger and hazard zones. Every
 * one of them was reachable only from a CLI, so the honest answer to "why has nothing been sent"
 * lived in four different terminal commands. This assembles it in a single query pass.
 *
 * It returns FACTS, not sentences. Turning facts into language appropriate to a given reader is
 * `readout.ts`, which is a pure function and therefore testable without a database.
 */
import type { Pool } from "pg";
import { screeningPosture, type ScreeningPosture } from "@/lib/compliance/sanctions-gate";
import { calibrationDrift, type CalibrationRecord } from "@/lib/pipeline/calibrations";
import type { PipelineConfig } from "@/lib/pipeline/config";

export interface MatchCounts {
  total: number;
  detected: number;
  outreachQueued: number;
  outreachSent: number;
  suppressed: number;
  highPriority: number;
  secondaryNiche: number;
  heldForVerification: number;
  /** Scored in an embedding space other than the active one, or before 0014 recorded the space. */
  outsideActiveSpace: number;
  awaitingVerification: number;
}

export interface HazardState {
  activeZones: number;
  lanesTotal: number;
  lanesWithGeometry: number;
  lanesFlagged: number;
  nodesInZone: number;
}

export interface OutreachReadiness {
  senderConfigured: boolean;
  suppressedAddresses: number;
  consentRecords: number;
}

export interface OperationsSnapshot {
  takenAt: Date;
  activeSpace: { model: string; canonicalWeight: number };
  matches: MatchCounts;
  screening: ScreeningPosture;
  hazards: HazardState;
  outreach: OutreachReadiness;
  calibration: { status: "unvalidated" | "aligned" | "drifted"; active: CalibrationRecord | null; configuredThreshold: number };
}

export async function loadOperationsSnapshot(pool: Pool, config: PipelineConfig): Promise<OperationsSnapshot> {
  const [matchRows, hazardRows, outreachRows, screening, drift] = await Promise.all([
    pool.query<Record<string, string>>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE match_status = 'detected')::text AS detected,
              count(*) FILTER (WHERE match_status = 'outreach_queued')::text AS outreach_queued,
              count(*) FILTER (WHERE match_status = 'outreach_sent')::text AS outreach_sent,
              count(*) FILTER (WHERE match_status = 'suppressed')::text AS suppressed,
              count(*) FILTER (WHERE match_tier = 'high_priority')::text AS high_priority,
              count(*) FILTER (WHERE match_tier = 'secondary_niche')::text AS secondary_niche,
              count(*) FILTER (WHERE held_for_verification)::text AS held,
              count(*) FILTER (
                WHERE embedding_model IS DISTINCT FROM $1
                   OR embedding_canonical_weight IS DISTINCT FROM $2::numeric
              )::text AS outside_space,
              count(*) FILTER (
                WHERE match_status = 'detected' AND (match_tier = 'secondary_niche' OR held_for_verification)
              )::text AS awaiting_verification
         FROM matched_opportunities`,
      [config.embeddingSpace.model, config.embeddingSpace.canonicalWeight],
    ),
    pool.query<Record<string, string>>(
      `SELECT (SELECT count(*) FROM active_geographic_hazard_zones)::text AS active_zones,
              (SELECT count(*) FROM trade_lanes)::text AS lanes_total,
              (SELECT count(*) FROM trade_lanes WHERE path_geom IS NOT NULL)::text AS lanes_with_geometry,
              (SELECT count(DISTINCT lane_id) FROM trade_lane_hazard_flags
                WHERE hazard_type <> 'unassessed')::text AS lanes_flagged,
              (SELECT count(DISTINCT node_id) FROM trade_node_hazard_flags)::text AS nodes_in_zone`,
    ),
    pool.query<Record<string, string>>(
      `SELECT (SELECT count(*) FROM email_suppressions)::text AS suppressed_addresses,
              (SELECT count(*) FROM consent_records WHERE withdrawn_at IS NULL)::text AS consent_records`,
    ),
    screeningPosture(pool),
    calibrationDrift(pool, config),
  ]);

  const m = matchRows.rows[0];
  const h = hazardRows.rows[0];
  const o = outreachRows.rows[0];

  return {
    takenAt: new Date(),
    activeSpace: config.embeddingSpace,
    matches: {
      total: Number(m.total),
      detected: Number(m.detected),
      outreachQueued: Number(m.outreach_queued),
      outreachSent: Number(m.outreach_sent),
      suppressed: Number(m.suppressed),
      highPriority: Number(m.high_priority),
      secondaryNiche: Number(m.secondary_niche),
      heldForVerification: Number(m.held),
      outsideActiveSpace: Number(m.outside_space),
      awaitingVerification: Number(m.awaiting_verification),
    },
    screening,
    hazards: {
      activeZones: Number(h.active_zones),
      lanesTotal: Number(h.lanes_total),
      lanesWithGeometry: Number(h.lanes_with_geometry),
      lanesFlagged: Number(h.lanes_flagged),
      nodesInZone: Number(h.nodes_in_zone),
    },
    outreach: {
      senderConfigured: config.outreachSender !== null,
      suppressedAddresses: Number(o.suppressed_addresses),
      consentRecords: Number(o.consent_records),
    },
    calibration: {
      status: drift.status,
      active: drift.active,
      configuredThreshold: config.matchThreshold,
    },
  };
}
