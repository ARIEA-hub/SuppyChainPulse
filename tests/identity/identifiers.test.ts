/**
 * Statutory identifier validation.
 *
 * The checksums are tested against real published numbers, not invented ones: a GSTIN checksum that
 * is subtly wrong still accepts most valid numbers, so only genuine values prove the algorithm.
 * The LEI below came out of the OFAC data this system already ingests.
 */
import { describe, expect, it } from "vitest";
import {
  crossCheckIdentifiers,
  gstinCheckCharacter,
  leiChecksumPasses,
  validateBankAccount,
  validateCin,
  validateEin,
  validateGstin,
  validateIfsc,
  validateLei,
  validatePan,
  validateTan,
  validateUdyam,
} from "@/lib/identity/identifiers";

/** Widely published, structurally valid GSTINs used in GSTN's own documentation and examples. */
const VALID_GSTINS = ["27AAPFU0939F1ZV", "29AAGCB7383J1Z4"];

describe("GSTIN", () => {
  it("accepts real GSTINs, checksum and all", () => {
    for (const gstin of VALID_GSTINS) {
      const result = validateGstin(gstin);
      expect(result.ok, `${gstin}: ${result.issues[0]}`).toBe(true);
      expect(result.confidence).toBe("checksum");
    }
  });

  it("reports the state and the embedded PAN", () => {
    const result = validateGstin("27AAPFU0939F1ZV");

    expect(result.facts).toMatchObject({
      stateCode: "27",
      state: "Maharashtra",
      embeddedPan: "AAPFU0939F",
      entityType: "Firm or LLP",
    });
  });

  it("rejects a single altered character — the whole point of the check digit", () => {
    // Same number, last character bumped.
    const result = validateGstin("27AAPFU0939F1ZX");

    expect(result.ok).toBe(false);
    expect(result.issues[0]).toMatch(/check character does not match/);
  });

  it("rejects every single-character corruption of a valid GSTIN body", () => {
    const valid = "29AAGCB7383J1Z4";
    const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let accepted = 0;
    let tried = 0;
    // Position 13 is the fixed 'Z' and position 14 is the check character itself.
    for (let index = 0; index < 12; index += 1) {
      for (const character of alphabet) {
        if (character === valid[index]) continue;
        const corrupted = `${valid.slice(0, index)}${character}${valid.slice(index + 1)}`;
        tried += 1;
        if (validateGstin(corrupted).ok) accepted += 1;
      }
    }
    expect(tried).toBeGreaterThan(400);
    expect(accepted).toBe(0);
  });

  it("rejects an impossible state code", () => {
    const result = validateGstin("49AAPFU0939F1ZV");

    expect(result.ok).toBe(false);
    expect(result.issues[0]).toMatch(/not a GST state code/);
  });

  it("explains a wrong length in words rather than a pattern", () => {
    expect(validateGstin("27AAPFU0939F1Z").issues[0]).toMatch(/15 characters; this has 14/);
  });

  it("computes the check character deterministically", () => {
    expect(gstinCheckCharacter("27AAPFU0939F1Z")).toBe("V");
    expect(gstinCheckCharacter("29AAGCB7383J1Z")).toBe("4");
  });
});

describe("PAN", () => {
  it("accepts a well-formed PAN and names the holder type", () => {
    expect(validatePan("AAPFU0939F").facts.entityType).toBe("Firm or LLP");
    expect(validatePan("ABCPD1234E").facts.entityType).toBe("Individual");
    expect(validatePan("AAACB1234C").facts.entityType).toBe("Company");
  });

  it("rejects an invalid holder type in the fourth position", () => {
    // 'X' is not a holder class.
    const result = validatePan("AAAXA1234A");

    expect(result.ok).toBe(false);
    expect(result.issues[0]).toMatch(/not a valid holder type/);
  });

  it("rejects transposed structure", () => {
    expect(validatePan("AAPF0U939F").ok).toBe(false);
    expect(validatePan("AAPFU0939").ok).toBe(false);
  });

  it("never claims more than structural confidence, because PAN has no public checksum", () => {
    expect(validatePan("AAPFU0939F").confidence).toBe("format");
  });
});

describe("LEI", () => {
  it("accepts a real LEI taken from the OFAC list", () => {
    const result = validateLei("253400V1H6ART1UQ0N98");

    expect(result.ok).toBe(true);
    expect(result.confidence).toBe("checksum");
  });

  it("accepts other real LEIs", () => {
    for (const lei of ["549300LCJ1UJXHYBWI24", "253400HA6URWT39X2982"]) {
      expect(validateLei(lei).ok, lei).toBe(true);
    }
  });

  it("rejects a transposition that leaves the format intact", () => {
    expect(leiChecksumPasses("253400V1H6ART1UQ0N98")).toBe(true);
    // Two characters swapped: still 20 characters, still the right shape, wrong number.
    expect(validateLei("253400V1H6ART1UQ0N89").ok).toBe(false);
  });
});

describe("IFSC", () => {
  it("accepts a well-formed code and splits bank from branch", () => {
    const result = validateIfsc("HDFC0001234");

    expect(result.ok).toBe(true);
    expect(result.facts).toMatchObject({ bankCode: "HDFC", branchCode: "001234" });
  });

  it("catches the usual mistake: a letter where the reserved zero belongs", () => {
    const result = validateIfsc("HDFCO001234");

    expect(result.ok).toBe(false);
    expect(result.issues[0]).toMatch(/fifth character of an IFSC is always zero/);
  });
});

describe("bank account", () => {
  it("accepts a plausible account and says what it cannot prove", () => {
    const result = validateBankAccount("50100123456789", "HDFC0001234");

    expect(result.ok).toBe(true);
    expect(result.confidence).toBe("format");
  });

  it("rejects an implausible length", () => {
    expect(validateBankAccount("12345").ok).toBe(false);
  });

  it("reports an invalid IFSC supplied alongside", () => {
    const result = validateBankAccount("50100123456789", "HDFCO001234");

    expect(result.ok).toBe(false);
    expect(result.issues[0]).toMatch(/IFSC supplied with this account is not valid/);
  });
});

describe("TAN, CIN, UDYAM, EIN", () => {
  it("accepts well-formed values", () => {
    expect(validateTan("BLRA12345B").ok).toBe(true);
    expect(validateCin("U72200KA2013PTC097389").ok).toBe(true);
    expect(validateUdyam("UDYAM-KA-03-0123456").ok).toBe(true);
    expect(validateEin("12-3456789").ok).toBe(true);
  });

  it("decomposes a CIN into its parts", () => {
    expect(validateCin("U72200KA2013PTC097389").facts).toMatchObject({
      listed: "Unlisted",
      industryCode: "72200",
      stateCode: "KA",
      yearOfIncorporation: "2013",
      ownership: "PTC",
    });
  });

  it("rejects a CIN with an impossible incorporation year", () => {
    expect(validateCin("U72200KA3013PTC097389").ok).toBe(false);
  });

  it("rejects an EIN prefix the IRS does not issue", () => {
    expect(validateEin("07-1234567").ok).toBe(false);
    expect(validateEin("07-1234567").issues[0]).toMatch(/prefix 07/);
  });
});

describe("crossCheckIdentifiers", () => {
  it("passes a consistent set", () => {
    const report = crossCheckIdentifiers({ gstin: "27AAPFU0939F1ZV", pan: "AAPFU0939F" });

    expect(report.consistent).toBe(true);
    expect(report.findings.filter((finding) => finding.severity === "error")).toEqual([]);
  });

  it("catches a GSTIN and PAN belonging to different holders", () => {
    // Both are individually valid. Only comparing them reveals the problem.
    const report = crossCheckIdentifiers({ gstin: "27AAPFU0939F1ZV", pan: "AAGCB7383J" });

    expect(validateGstin("27AAPFU0939F1ZV").ok).toBe(true);
    expect(validatePan("AAGCB7383J").ok).toBe(true);
    expect(report.consistent).toBe(false);
    expect(report.findings[0].message).toMatch(/different holders/);
  });

  it("catches an IEC that is not the holder's PAN", () => {
    const report = crossCheckIdentifiers({ pan: "AAPFU0939F", iec: "AAGCB7383J" });

    expect(report.consistent).toBe(false);
    expect(report.findings.some((finding) => /should be the holder's PAN/.test(finding.message))).toBe(true);
  });

  it("warns that an account number without an IFSC cannot be routed", () => {
    const report = crossCheckIdentifiers({ bankAccount: "50100123456789" });

    expect(report.findings.some((finding) => /cannot be routed/.test(finding.message))).toBe(true);
  });

  it("always says that bank details are unproven without a penny-drop", () => {
    const report = crossCheckIdentifiers({ bankAccount: "50100123456789", ifsc: "HDFC0001234" });

    expect(report.findings.some((finding) => /penny-drop/.test(finding.message))).toBe(true);
  });

  it("reports an invalid identifier without stopping at the first", () => {
    const report = crossCheckIdentifiers({ gstin: "BAD", pan: "ALSOBAD", tan: "NOPE" });

    expect(report.consistent).toBe(false);
    expect(report.findings.length).toBeGreaterThanOrEqual(3);
  });
});
