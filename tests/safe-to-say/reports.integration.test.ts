import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LAWFUL_ALTERNATIVES, SAFE_TO_SAY_CATEGORIES } from "@/lib/safe-to-say/guidance";
import { eraseReport, readReporterIdentity, submitReport, withdrawConsent } from "@/lib/safe-to-say/reports";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const base = { category: "claim_looked_wrong" as const, lawfulAlternative: "correct_the_record" as const, outcome: "open" as const, keepName: false, trainingConsent: false };

describe.skipIf(!hasTestDb)("safe-to-say reports", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE safe_to_say_reports CASCADE");
    await pool.query("ALTER TABLE safe_to_say_identity_reads DISABLE TRIGGER safe_to_say_reads_protect");
    await pool.query("TRUNCATE safe_to_say_identity_reads");
    await pool.query("ALTER TABLE safe_to_say_identity_reads ENABLE TRIGGER safe_to_say_reads_protect");
  });

  const count = async (table: string) => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

  it("by default keeps no name and no consent", async () => {
    const { reportKey } = await submitReport(pool, base);
    expect(await count("safe_to_say_identities")).toBe(0);
    const row = (await pool.query("SELECT training_consent, consent_version FROM safe_to_say_reports WHERE report_key = $1::uuid", [reportKey])).rows[0];
    expect(row).toEqual({ training_consent: false, consent_version: null });
    expect(await count("safe_to_say_training_lessons")).toBe(0);
  });

  it("stores a date, never a time, so a login time cannot be matched to it", async () => {
    const type = (await pool.query("SELECT data_type FROM information_schema.columns WHERE table_name = 'safe_to_say_reports' AND column_name = 'created_on'")).rows[0].data_type;
    expect(type).toBe("date");
    expect((await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'safe_to_say_reports' AND data_type LIKE 'timestamp%'")).rows.map((r) => r.column_name)).toEqual(["consent_withdrawn_at"]);
  });

  it("has no free-text column at all", async () => {
    const textColumns = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'safe_to_say_reports' AND data_type = 'text'")).rows;
    expect(textColumns).toEqual([]);
  });

  it("keeps a name only when asked, separately, and needs a name to do so", async () => {
    await expect(submitReport(pool, { ...base, keepName: true })).rejects.toThrow(/name is needed/);
    const { reportKey } = await submitReport(pool, { ...base, keepName: true, reporter: "A. Estimator" });
    expect(await count("safe_to_say_identities")).toBe(1);
    expect(JSON.stringify((await pool.query("SELECT * FROM safe_to_say_reports")).rows)).not.toContain("Estimator");
    expect(reportKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reading a name is logged first, and needs who and why", async () => {
    const { reportKey } = await submitReport(pool, { ...base, keepName: true, reporter: "A. Estimator" });
    await expect(readReporterIdentity(pool, reportKey, "Amit", " ")).rejects.toThrow(/who is reading and why/);
    expect(await count("safe_to_say_identity_reads")).toBe(0);
    expect(await readReporterIdentity(pool, reportKey, "Amit", "Reporter asked us to follow up")).toBe("A. Estimator");
    expect((await pool.query("SELECT read_by, why FROM safe_to_say_identity_reads")).rows).toEqual([{ read_by: "Amit", why: "Reporter asked us to follow up" }]);
    await expect(pool.query("DELETE FROM safe_to_say_identity_reads")).rejects.toThrow(/append-only/);
  });

  it("a consented lesson reaches the training view with no identity and only a month", async () => {
    await submitReport(pool, { ...base, keepName: true, reporter: "A. Estimator", trainingConsent: true });
    const view = await pool.query("SELECT * FROM safe_to_say_training_lessons");
    expect(view.rows).toHaveLength(1);
    expect(Object.keys(view.rows[0]).sort()).toEqual(["category", "lawful_alternative", "month", "outcome"]);
    // node-pg returns a DATE as local midnight, so the local calendar day is the stored day.
    expect(new Date(view.rows[0].month).getDate()).toBe(1);
  });

  it("withdrawing removes the lesson from training and removes the name, at once", async () => {
    const { reportKey } = await submitReport(pool, { ...base, keepName: true, reporter: "A. Estimator", trainingConsent: true });
    expect(await withdrawConsent(pool, reportKey)).toBe(true);
    expect(await count("safe_to_say_training_lessons")).toBe(0);
    expect(await count("safe_to_say_identities")).toBe(0);
    expect(await count("safe_to_say_reports")).toBe(1); // the coarse report holds no personal data and stays
    expect(await withdrawConsent(pool, reportKey)).toBe(true); // idempotent
    expect(await withdrawConsent(pool, "00000000-0000-0000-0000-000000000000")).toBe(false);
  });

  it("can be erased entirely, name included", async () => {
    const { reportKey } = await submitReport(pool, { ...base, keepName: true, reporter: "A. Estimator", trainingConsent: true });
    expect(await eraseReport(pool, reportKey)).toBe(true);
    expect(await count("safe_to_say_reports")).toBe(0);
    expect(await count("safe_to_say_identities")).toBe(0);
  });

  it("a report cannot be rewritten, only have consent withdrawn", async () => {
    const { reportKey } = await submitReport(pool, { ...base, trainingConsent: true });
    await expect(pool.query("UPDATE safe_to_say_reports SET category = 'other' WHERE report_key = $1::uuid", [reportKey])).rejects.toThrow(/only be changed by withdrawing consent/);
    await expect(pool.query("UPDATE safe_to_say_reports SET outcome = 'resolved' WHERE report_key = $1::uuid", [reportKey])).rejects.toThrow();
  });

  it("the database refuses consent with no stated wording, and a withdrawal that still says consented", async () => {
    await expect(pool.query("INSERT INTO safe_to_say_reports (category, lawful_alternative, outcome, training_consent) VALUES ('other', 'none_found', 'open', TRUE)")).rejects.toThrow(/consent_names_its_wording/);
    await expect(pool.query("INSERT INTO safe_to_say_reports (category, lawful_alternative, outcome, training_consent, consent_version, consent_withdrawn_at) VALUES ('other', 'none_found', 'open', TRUE, 'v', now())")).rejects.toThrow(/withdrawal_means_no_consent/);
  });

  it("the database's allowed values match the code's lists exactly", async () => {
    const defs = (await pool.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'safe_to_say_reports'::regclass AND contype = 'c'")).rows.map((r) => r.d as string).join(" ");
    for (const c of SAFE_TO_SAY_CATEGORIES) expect(defs).toContain(`'${c}'`);
    for (const a of LAWFUL_ALTERNATIVES) expect(defs).toContain(`'${a}'`);
    const quoted = (defs.match(/'[a-z_]+'/g) ?? []).map((s) => s.slice(1, -1));
    const known = new Set<string>([...SAFE_TO_SAY_CATEGORIES, ...LAWFUL_ALTERNATIVES, "resolved", "open", "unknown"]);
    expect(quoted.filter((value) => !known.has(value))).toEqual([]);
  });
});
