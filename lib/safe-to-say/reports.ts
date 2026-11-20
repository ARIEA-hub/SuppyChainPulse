/**
 * Saving, withdrawing and (rarely) reading safe-to-say reports. See docs/SAFE_TO_SAY.md.
 *
 * Nothing here logs who reported. A name is stored only when the person asked for that, in a separate
 * table, and reading it is recorded before anything is returned.
 */
import type { Pool } from "pg";
import { CONSENT_VERSION, LAWFUL_ALTERNATIVES, SAFE_TO_SAY_CATEGORIES, type LawfulAlternative, type SafeToSayCategory } from "@/lib/safe-to-say/guidance";

export interface ReportInput {
  category: SafeToSayCategory;
  lawfulAlternative: LawfulAlternative;
  outcome: "resolved" | "open" | "unknown";
  /** Only true when the person ticked it. */
  keepName: boolean;
  /** Only true when the person ticked it. */
  trainingConsent: boolean;
  /** The person's name, used only if keepName is true. */
  reporter?: string;
}

export async function submitReport(pool: Pool, input: ReportInput): Promise<{ reportKey: string }> {
  if (!SAFE_TO_SAY_CATEGORIES.includes(input.category)) throw new Error("Choose what this is about.");
  if (!LAWFUL_ALTERNATIVES.includes(input.lawfulAlternative)) throw new Error("Choose a way forward, or say none has been found.");
  if (input.keepName && (input.reporter ?? "").trim() === "") throw new Error("To keep your name, a name is needed.");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ report_key: string }>(
      `INSERT INTO safe_to_say_reports (category, lawful_alternative, outcome, training_consent, consent_version)
       VALUES ($1::text, $2::text, $3::text, $4::boolean, $5::text) RETURNING report_key::text`,
      [input.category, input.lawfulAlternative, input.outcome, input.trainingConsent, input.trainingConsent ? CONSENT_VERSION : null],
    );
    const reportKey = rows[0].report_key;
    if (input.keepName) {
      await client.query("INSERT INTO safe_to_say_identities (report_key, reporter) VALUES ($1::uuid, $2::text)", [reportKey, input.reporter!.trim()]);
    }
    await client.query("COMMIT");
    return { reportKey };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Withdraw consent to train and remove the name. The coarse report itself stays (it holds no personal data). */
export async function withdrawConsent(pool: Pool, reportKey: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM safe_to_say_identities WHERE report_key = $1::uuid", [reportKey]);
    const { rowCount } = await client.query(
      "UPDATE safe_to_say_reports SET training_consent = FALSE, consent_withdrawn_at = clock_timestamp() WHERE report_key = $1::uuid AND training_consent = TRUE",
      [reportKey],
    );
    const exists = await client.query("SELECT 1 FROM safe_to_say_reports WHERE report_key = $1::uuid", [reportKey]);
    await client.query("COMMIT");
    return (rowCount ?? 0) > 0 || (exists.rowCount ?? 0) > 0;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Erase a report entirely, name included. */
export async function eraseReport(pool: Pool, reportKey: string): Promise<boolean> {
  const { rowCount } = await pool.query("DELETE FROM safe_to_say_reports WHERE report_key = $1::uuid", [reportKey]);
  return (rowCount ?? 0) > 0;
}

/**
 * The one way to read a stored name. The reason is written to an append-only record BEFORE the name is
 * returned, so there is no unlogged read. Returns null if no name was kept.
 */
export async function readReporterIdentity(pool: Pool, reportKey: string, readBy: string, why: string): Promise<string | null> {
  if (readBy.trim() === "" || why.trim() === "") throw new Error("Reading a name needs who is reading and why.");
  await pool.query("INSERT INTO safe_to_say_identity_reads (report_key, read_by, why) VALUES ($1::uuid, $2::text, $3::text)", [reportKey, readBy.trim(), why.trim()]);
  const { rows } = await pool.query<{ reporter: string }>("SELECT reporter FROM safe_to_say_identities WHERE report_key = $1::uuid", [reportKey]);
  return rows[0]?.reporter ?? null;
}
