/**
 * Every state the system can name, it can scope.
 *
 * The state guard once knew four states because four had boundaries, so a title naming Montana
 * passed it. The fix was to separate "does a title name a place" (names only) from "can a reviewer
 * scope the rule" (a boundary). That separation is only safe if the second set never falls behind
 * the first, and these tests are what keeps it from drifting: a state added to the table without a
 * boundary target — or a target whose FIPS code selects the wrong place — fails here, not in
 * production on the day a rule for that state arrives.
 */
import { describe, expect, it } from "vitest";
import { BOUNDARY_TARGETS } from "@/lib/geo/boundaries";
import { jurisdictionCodeFor, US_STATES } from "@/lib/geo/us-states";

const targetFor = (code: string) => BOUNDARY_TARGETS.find((target) => target.jurisdictionCode === code);

describe("boundary targets for the US states", () => {
  it("holds each jurisdiction once", () => {
    const codes = BOUNDARY_TARGETS.map((target) => target.jurisdictionCode);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it.each(US_STATES.map((state) => [state.name, jurisdictionCodeFor(state)] as const))(
    "has a target for %s (%s)",
    (_name, code) => {
      expect(targetFor(code)).toBeDefined();
    },
  );

  it("selects exactly one TIGER record per state, by FIPS code", () => {
    for (const state of US_STATES) {
      const target = targetFor(jurisdictionCodeFor(state));
      expect(target, state.name).toBeDefined();
      // The right record selects, and every other state's does not.
      expect(target?.select({ STATEFP: state.fips }), `${state.name} selects its own FIPS`).toBe(true);
      for (const other of US_STATES.filter((s) => s.fips !== state.fips)) {
        expect(target?.select({ STATEFP: other.fips }), `${state.name} must not select ${other.name}`).toBe(false);
      }
      expect(target?.expectedRecords).toBe(1);
    }
  });

  it("takes state-level boundaries from the states archive and calls them state level", () => {
    for (const state of US_STATES) {
      const target = targetFor(jurisdictionCodeFor(state));
      expect(target?.adminLevel).toBe(1);
      expect(target?.countryCode).toBe("USA");
      expect(target?.source.key).toBe("tl_2024_us_state");
    }
  });

  it("keeps the national boundary alongside them", () => {
    expect(targetFor("US-FEDERAL")?.adminLevel).toBe(0);
  });

  it("does not collide with the other countries' codes", () => {
    for (const code of ["IN", "EU", "AU-NSW"]) expect(targetFor(code)).toBeDefined();
  });
});
