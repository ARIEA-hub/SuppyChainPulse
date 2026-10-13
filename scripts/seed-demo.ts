/**
 * Seed a demonstration dataset: the spec §3.4 trade corridor, two regulatory policies, a public
 * and a confidential signal, and a mix of verified and unverified contractors.
 *
 *   npm run seed:demo
 *
 * Idempotent — it clears its own rows first. Refuses to run against a database whose name does not
 * look like a development or test one, so it cannot wipe production data.
 *
 * Embeddings are synthetic unit vectors with known cosine similarities, not real model output:
 * enough to exercise the matcher's bands deterministically without an embeddings API key.
 *
 * They are stamped with their own embedding space, `synthetic-demo`, never a real model's name. The
 * matcher only compares vectors from the active space, so run the demo pipeline with
 *
 *   EMBEDDING_MODEL=synthetic-demo npm run pipeline:run -- <signal-id>
 *
 * Under the default space they are (correctly) refused as stale, and `npm run embeddings:reembed`
 * with a real key replaces them.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { loadConnectionEnv } from "@/lib/env";
import { consoleLogger } from "@/lib/logger";

const DIMENSIONS = 1536;

/** Honest provenance for synthetic vectors: a space of their own, comparable only with each other. */
const SYNTHETIC_SPACE = { model: "synthetic-demo", canonicalWeight: 0.7 } as const;

/** Unit vector whose cosine similarity to `[1, 0, 0, ...]` is exactly `cosine`. */
function vector(cosine: number): string {
  const values = new Array<number>(DIMENSIONS).fill(0);
  values[0] = cosine;
  values[1] = Math.sqrt(Math.max(0, 1 - cosine * cosine));
  return `[${values.join(",")}]`;
}

function assertDisposable(url: string): void {
  const name = new URL(url).pathname.replace(/^\//, "");
  if (!/dev|test|local|supplychainpulse$/i.test(name)) {
    throw new Error(`Refusing to seed "${name}": expected a development or test database.`);
  }
}

async function main(): Promise<void> {
  assertDisposable(loadConnectionEnv().DATABASE_URL);
  const pool = getPool();

  await pool.query(
    `DELETE FROM matched_opportunities WHERE signal_id IN (SELECT id FROM macro_signals WHERE external_id LIKE 'demo-%')`,
  );
  await pool.query("DELETE FROM macro_signals WHERE external_id LIKE 'demo-%'");
  await pool.query("DELETE FROM contractors WHERE contact_email LIKE '%@demo.example'");
  await pool.query("DELETE FROM regulatory_policies WHERE policy_code LIKE 'DEMO_%'");
  await pool.query("DELETE FROM trade_lanes WHERE id IN (SELECT id FROM trade_lanes)");
  await pool.query("DELETE FROM trade_nodes WHERE node_name LIKE 'Demo %'");

  // --- Trade corridor (spec §3.4): India -> USA direct, versus Mexico and UAE intermediaries ----
  const nodes = [
    ["Demo Mumbai Works", "IND", "origin_supplier", null],
    ["Demo Monterrey FTZ", "MEX", "ftz_hub", ["USMCA_Eligible", "BABA_Compliant"]],
    ["Demo Jebel Ali FTZ", "ARE", "ftz_hub", null],
    ["Demo Houston Terminal", "USA", "destination", ["BABA_Compliant"]],
  ] as const;
  const nodeIds: Record<string, string> = {};
  for (const [name, country, type, attributes] of nodes) {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO trade_nodes (node_name, country_code, facility_type, compliance_attributes)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [name, country, type, attributes],
    );
    nodeIds[name] = rows[0].id;
  }

  const lanes = [
    ["Demo Mumbai Works", "Demo Houston Terminal", 8.0, 32, 0.25, 0.0, false],
    ["Demo Mumbai Works", "Demo Houston Terminal", 40.0, 5, 0.25, 0.0, false],
    ["Demo Mumbai Works", "Demo Monterrey FTZ", 7.0, 28, 0.0, 6.0, true],
    ["Demo Monterrey FTZ", "Demo Houston Terminal", 2.0, 3, 0.0, 0.0, false],
    ["Demo Mumbai Works", "Demo Jebel Ali FTZ", 3.0, 9, 0.0, 1.5, false],
    ["Demo Jebel Ali FTZ", "Demo Houston Terminal", 9.0, 24, 0.035, 0.0, false],
  ] as const;
  for (const [from, to, freight, days, tariff, processing, shift] of lanes) {
    await pool.query(
      `INSERT INTO trade_lanes (origin_node_id, destination_node_id, freight_cost_per_unit,
                                transit_days, tariff_rate, processing_cost_per_unit, hs_code_transformation)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [nodeIds[from], nodeIds[to], freight, days, tariff, processing, shift],
    );
  }

  // --- Regulatory policies ---------------------------------------------------------------------
  for (const [code, title, jurisdiction, date, trades] of [
    ["DEMO_BABA_STEEL", "BABA iron and steel: all manufacturing processes in the United States", "US-FEDERAL", "2026-04-01", ["liquid_cooling", "high_voltage_electrical"]],
    ["DEMO_EPA_SEC_111", "EPA Section 111 emissions limits for stationary sources", "US-FEDERAL", "2027-06-30", ["environmental_remediation", "liquid_cooling"]],
  ] as const) {
    await pool.query(
      `INSERT INTO regulatory_policies
         (policy_code, title, jurisdiction, impact_summary, affected_trades, embedding, enforcement_date,
          embedding_model, embedding_canonical_weight, embedded_at)
       VALUES ($1, $2, $3, $4, $5, $6::vector, $7::date, $8, $9, clock_timestamp())`,
      [
        code,
        title,
        jurisdiction,
        `Compliance action required for ${trades.join(", ")}.`,
        trades,
        vector(0.88),
        date,
        SYNTHETIC_SPACE.model,
        SYNTHETIC_SPACE.canonicalWeight,
      ],
    );
  }

  // --- Signals: one public, one confidential ---------------------------------------------------
  const columbus = { lat: 39.9612, lng: -82.9988 };
  const signalIds: string[] = [];
  for (const [externalId, title, visible, budget] of [
    ["demo-public-001", "Hyperscale AI Campus — Phase II Cooling Loop", true, 12_500_000],
    ["demo-secret-001", "Halcyon Ridge Biocontainment Expansion", false, 48_000_000],
  ] as const) {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO macro_signals
         (external_id, pillar, title, description, allocated_budget, project_visibility_state,
          required_trades, embedding, location_point, source_url,
          embedding_model, embedding_canonical_weight, embedded_at)
       VALUES ($1, 'ai_chips', $2, $3, $4, $5, $6, $7::vector,
               ST_SetSRID(ST_MakePoint($8, $9), 4326)::geography, $10, $11, $12, clock_timestamp())
       RETURNING id`,
      [
        externalId,
        title,
        "Direct-to-chip liquid cooling, high-voltage distribution and environmental controls.",
        budget,
        visible,
        ["liquid_cooling", "high_voltage_electrical"],
        vector(1),
        columbus.lng,
        columbus.lat,
        visible ? "https://sam.gov/opp/demo" : null,
        SYNTHETIC_SPACE.model,
        SYNTHETIC_SPACE.canonicalWeight,
      ],
    );
    signalIds.push(rows[0].id);
  }

  // --- Contractors: verified and unverified, at varying distance and similarity -----------------
  // [name, trade, miles from Columbus, bearing (degrees from north), cosine, verified]. Every point must
  // lie on land inside a loaded boundary: with the official TIGER/Line boundaries a contractor in
  // Canadian waters of Lake Erie is (correctly) refused.
  const contractors = [
    ["Buckeye Cooling Systems", "liquid_cooling", 12, 0, 0.94, true],
    ["Scioto High Voltage", "high_voltage_electrical", 28, 0, 0.9, true],
    ["Midwest Thermal Partners", "liquid_cooling", 45, 0, 0.86, false],
    ["Olentangy Mechanical", "liquid_cooling", 70, 0, 0.8, false],
    ["Hocking Valley HVAC", "liquid_cooling", 55, 0, 0.72, false], // below VECTOR_MATCH_THRESHOLD: never matched
    // Sandusky, OH: just outside the 100-mile radius.
    ["Lake Erie Remediation", "environmental_remediation", 104, 8.5, 0.83, false],
    // Scores well above the dispatch threshold, but says residential: held for verification rather
    // than contacted (migration 0012). The calibration run put exactly this failure at 0.9401.
    [
      "Delaware County Climate Care",
      "liquid_cooling",
      18,
      0,
      0.93,
      false,
      "Residential heat-pump installs and home HVAC service.",
    ],
  ] as const;
  for (const [name, trade, miles, bearing, cosine, verified, capability] of contractors) {
    await pool.query(
      `INSERT INTO contractors
         (company_name, primary_trade, certifications, capabilities_summary, embedding, location_point,
          contact_name, contact_email, digital_visibility_score, is_verified, verified_at,
          embedding_model, embedding_canonical_weight, embedded_at)
       VALUES ($1, $2, $3, $4, $5::vector,
               ST_Project(ST_SetSRID(ST_MakePoint($6, $7), 4326)::geography, $8 * 1609.344, radians($14))::geography,
               'Estimating', $9, $10, $11, CASE WHEN $11 THEN now() END, $12, $13, clock_timestamp())`,
      [
        name,
        trade,
        ["ISO9001", "OSHA30"],
        capability ?? `${trade.replace(/_/g, " ")} specialist serving the regional industrial market.`,
        vector(cosine),
        columbus.lng,
        columbus.lat,
        miles,
        `${name.toLowerCase().replace(/[^a-z]+/g, ".")}@demo.example`,
        70,
        verified,
        SYNTHETIC_SPACE.model,
        SYNTHETIC_SPACE.canonicalWeight,
        bearing,
      ],
    );
  }

  const counts = await pool.query<{ label: string; n: string }>(
    `SELECT 'trade_nodes' AS label, count(*)::text AS n FROM trade_nodes
     UNION ALL SELECT 'trade_lanes', count(*)::text FROM trade_lanes
     UNION ALL SELECT 'regulatory_policies', count(*)::text FROM regulatory_policies
     UNION ALL SELECT 'macro_signals', count(*)::text FROM macro_signals
     UNION ALL SELECT 'contractors', count(*)::text FROM contractors`,
  );
  consoleLogger.info("Demo data seeded", Object.fromEntries(counts.rows.map((r) => [r.label, Number(r.n)])));
  consoleLogger.info("Signal ids", { public: signalIds[0], confidential: signalIds[1] });
}

main()
  .catch((error) => {
    consoleLogger.error("Seed failed", { error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
