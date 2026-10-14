/**
 * Parsing the OFAC flat files. Fixtures are real rows copied from the published SDN.CSV and
 * ALT.CSV, so the tests fail if the parser drifts from the actual format rather than from a
 * convenient idea of it. No network.
 */
import { describe, expect, it } from "vitest";
import {
  buildOfacParties,
  cleanField,
  extractIdentifiers,
  parseAltCsv,
  parseCsv,
  parseSdnCsv,
} from "@/lib/compliance/ofac";

// Real rows, including the comma inside a quoted company name that defeats naive splitting.
const SDN_FIXTURE = `36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0-
173,"ANGLO-CARIBBEAN CO., LTD.",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0-
8812,"ZDRAVO",-0- ,"BALKANS",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Registration ID 17317105 (Serbia); Tax ID No. 100036386 (Serbia); juice manufacturer."
9999,"IRGC SUPPLY CO","individual","IRAN] [SDGT] [IRGC] [IFSR",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Legal Entity Number 253400V1H6ART1UQ0N98; Tax ID No. AABA 670850 Y."
1234,"SEA RUNNER","vessel","CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- `;

const ALT_FIXTURE = `36,12,"aka","AERO-CARIBBEAN",-0-
173,57,"aka","AVIA IMPORT",-0-
8812,220,"fka","ZDRAVO DOO",-0-
9999,300,"nka","IRGC LOGISTICS",-0- `;

describe("parseCsv", () => {
  it("keeps a comma inside a quoted field", () => {
    expect(parseCsv('173,"ANGLO-CARIBBEAN CO., LTD.",x')[0]).toEqual(["173", "ANGLO-CARIBBEAN CO., LTD.", "x"]);
  });

  it("handles escaped quotes and embedded newlines", () => {
    expect(parseCsv('1,"say ""hi""",2')[0]).toEqual(["1", 'say "hi"', "2"]);
    expect(parseCsv('1,"line one\nline two",3')).toEqual([["1", "line one\nline two", "3"]]);
  });

  it("handles CRLF and ignores a trailing newline", () => {
    expect(parseCsv("a,b\r\nc,d\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });
});

describe("cleanField", () => {
  it("treats OFAC's -0- placeholder as absent, with or without spacing", () => {
    expect(cleanField("-0- ")).toBeNull();
    expect(cleanField(" -0-")).toBeNull();
    expect(cleanField("")).toBeNull();
    expect(cleanField(undefined)).toBeNull();
    expect(cleanField(" ACME ")).toBe("ACME");
  });
});

describe("parseSdnCsv", () => {
  const entries = parseSdnCsv(SDN_FIXTURE);

  it("reads every designation", () => {
    expect(entries).toHaveLength(5);
    expect(entries[1].name).toBe("ANGLO-CARIBBEAN CO., LTD.");
  });

  it("treats a null type as an entity, and reads the stated ones", () => {
    expect(entries[0].partyType).toBe("entity");
    expect(entries[3].partyType).toBe("individual");
    expect(entries[4].partyType).toBe("vessel");
  });

  it("splits the packed programme field", () => {
    expect(entries[3].programs).toEqual(["IRAN", "SDGT", "IRGC", "IFSR"]);
    expect(entries[0].programs).toEqual(["CUBA"]);
  });

  it("does not invent a programme or a name from the placeholder", () => {
    expect(entries[0].remarks).toBeNull();
    expect(entries.every((entry) => !entry.programs.includes("-0-"))).toBe(true);
  });
});

describe("parseAltCsv", () => {
  it("reads aliases and maps nka onto aka", () => {
    const aliases = parseAltCsv(ALT_FIXTURE);

    expect(aliases).toHaveLength(4);
    expect(aliases[2]).toEqual({ entNum: "8812", name: "ZDRAVO DOO", nameType: "fka" });
    expect(aliases[3].nameType).toBe("aka");
  });
});

describe("extractIdentifiers", () => {
  it("pulls identifiers out of the remarks prose, dropping the issuing country", () => {
    const identifiers = extractIdentifiers(
      "Registration ID 17317105 (Serbia); Tax ID No. 100036386 (Serbia); juice manufacturer.",
    );

    expect(identifiers).toEqual([
      { idType: "registration", value: "17317105" },
      { idType: "tax_id", value: "100036386" },
    ]);
  });

  it("reads a Legal Entity Number as an LEI only when it is shaped like one", () => {
    // Real ISO 17442 value from the published file.
    expect(extractIdentifiers("Legal Entity Number 253400V1H6ART1UQ0N98.")).toEqual([
      { idType: "lei", value: "253400V1H6ART1UQ0N98" },
    ]);
    // Anything else under the same label is a company registration number, not an LEI. Claiming
    // otherwise would be false precision, and the database constraint would reject the load.
    expect(extractIdentifiers("Legal Entity Number 4455.")).toEqual([
      { idType: "registration", value: "4455" },
    ]);
  });

  it("does not mistake 'LEI' inside a company name for an identifier", () => {
    // "LEI SININDA" and "LEI POISK" are names in the real file, not Legal Entity Identifiers.
    expect(extractIdentifiers("a.k.a. 'LEI SININDA'; trading company.")).toEqual([]);
  });

  it("prefers the longest matching label", () => {
    expect(extractIdentifiers("Business Registration Number 889900 (UK).")).toEqual([
      { idType: "registration", value: "889900" },
    ]);
  });

  it("keeps identifiers with internal spaces and strips sentence punctuation", () => {
    expect(extractIdentifiers("Tax ID No. AABA 670850 Y.")).toEqual([
      { idType: "tax_id", value: "AABA 670850 Y" },
    ]);
  });

  it("maps the remaining labels to their types", () => {
    expect(extractIdentifiers("V.A.T. Number 123 (Spain); National ID No. 456; Passport X99")).toEqual([
      { idType: "vat", value: "123" },
      { idType: "national_id", value: "456" },
      { idType: "passport", value: "X99" },
    ]);
  });

  it("is empty for remarks with nothing in them", () => {
    expect(extractIdentifiers(null)).toEqual([]);
    expect(extractIdentifiers("juice manufacturer.")).toEqual([]);
  });
});

describe("buildOfacParties", () => {
  const parties = buildOfacParties(SDN_FIXTURE, ALT_FIXTURE);

  it("joins aliases onto their designation, primary name first", () => {
    const zdravo = parties.find((party) => party.sourceUid === "8812");

    expect(zdravo?.names).toEqual([
      { name: "ZDRAVO", nameType: "primary" },
      { name: "ZDRAVO DOO", nameType: "fka" },
    ]);
  });

  it("carries identifiers and programmes through", () => {
    const irgc = parties.find((party) => party.sourceUid === "9999");

    expect(irgc?.programs).toEqual(["IRAN", "SDGT", "IRGC", "IFSR"]);
    expect(irgc?.identifiers).toContainEqual({ idType: "lei", value: "253400V1H6ART1UQ0N98" });
  });

  it("gives a party with no aliases just its primary name", () => {
    expect(parties.find((party) => party.sourceUid === "1234")?.names).toEqual([
      { name: "SEA RUNNER", nameType: "primary" },
    ]);
  });
});
