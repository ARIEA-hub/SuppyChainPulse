/**
 * What a company says about itself, in categories (migration 0030). Collection only.
 *
 * Validation is done here for friendly errors and again by the database, which is the one that
 * counts. Arrays are de-duplicated and ordered so two identical statements compare equal.
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export const COMPANY_ROLES = ["manufacturer", "contractor", "distributor", "importer", "exporter", "other"] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];

export interface CompanyProfileInput {
  /** Omit for a new company; pass an existing id to save a new version. */
  companyId?: string;
  displayName: string;
  roles: CompanyRole[];
  trades?: string[];
  hsChapters?: number[];
  originCountries?: string[];
  /** Why this is being collected, as the company was told. Required. */
  purpose: string;
  suppliedBy: string;
}

export interface CompanyProfile {
  companyId: string;
  version: number;
  displayName: string;
  roles: string[];
  trades: string[];
  hsChapters: number[];
  originCountries: string[];
  purpose: string;
  suppliedBy: string;
  suppliedAt: string;
}

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

export async function saveCompanyProfile(pool: Pool, input: CompanyProfileInput): Promise<{ companyId: string; version: number }> {
  if (input.displayName.trim() === "") throw new Error("A company profile needs the company's name.");
  if (input.purpose.trim() === "") throw new Error("Say why this is being collected: no stated purpose, no profile.");
  if (input.suppliedBy.trim() === "") throw new Error("A profile must name who supplied it.");
  if (input.roles.length === 0) throw new Error("Choose at least one role.");
  for (const chapter of input.hsChapters ?? []) {
    if (!Number.isInteger(chapter) || chapter < 1 || chapter > 99) throw new Error(`HS chapter ${chapter} is not between 1 and 99.`);
  }
  const countries = unique((input.originCountries ?? []).map((code) => code.trim().toUpperCase())).sort();
  for (const code of countries) if (!/^[A-Z]{3}$/.test(code)) throw new Error(`"${code}" is not a three-letter country code.`);

  const companyId = input.companyId ?? randomUUID();
  const { rows } = await pool.query<{ version: number }>(
    `INSERT INTO company_profiles
       (company_id, version, display_name, roles, trades, hs_chapters, origin_countries, purpose, supplied_by)
     SELECT $1::uuid, coalesce(max(version), 0) + 1, $2::text, $3::text[], $4::text[], $5::smallint[], $6::text[], $7::text, $8::text
       FROM company_profiles WHERE company_id = $1::uuid
     RETURNING version`,
    [
      companyId,
      input.displayName.trim(),
      unique(input.roles).sort(),
      unique(input.trades ?? []).sort(),
      unique(input.hsChapters ?? []).sort((a, b) => a - b),
      countries,
      input.purpose.trim(),
      input.suppliedBy.trim(),
    ],
  );
  return { companyId, version: rows[0].version };
}

export async function currentCompanyProfile(pool: Pool, companyId: string): Promise<CompanyProfile | null> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT company_id::text, version, display_name, roles, trades, hs_chapters, origin_countries, purpose, supplied_by,
            to_char(supplied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS supplied_at
       FROM company_profile_current WHERE company_id = $1::uuid`,
    [companyId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    companyId: row.company_id as string,
    version: row.version as number,
    displayName: row.display_name as string,
    roles: row.roles as string[],
    trades: row.trades as string[],
    hsChapters: row.hs_chapters as number[],
    originCountries: row.origin_countries as string[],
    purpose: row.purpose as string,
    suppliedBy: row.supplied_by as string,
    suppliedAt: row.supplied_at as string,
  };
}

/** Erasure: every version of one company's profile. The only way a profile is ever removed. */
export async function eraseCompanyProfile(pool: Pool, companyId: string): Promise<number> {
  const { rowCount } = await pool.query("DELETE FROM company_profiles WHERE company_id = $1::uuid", [companyId]);
  return rowCount ?? 0;
}
