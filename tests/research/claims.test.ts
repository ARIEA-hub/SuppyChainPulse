/**
 * Claim checking. Each case is a mistake this feature exists to catch, stated as the mistake.
 */
import { describe, expect, it } from "vitest";
import { checkDraftClaims, checkPolicyAgainstRegister, extractClaims, type DraftFacts, type PolicyFacts, type RecordFacts } from "@/lib/research/claims";
import { assessSource, type SourceFacts } from "@/lib/research/credibility";
import { createRegisterLookup, RegisterUnavailable } from "@/lib/research/registers";
import { worstStatus } from "@/lib/research/types";

const BODY = [
  "We expect demand for Widget pumps: 400 units within 23 weeks. This demand is driven by Steel Rule taking effect on 2027-06-30, so it will affect the whole market.",
  "Your stated capability already covers this.",
  "• Wetted material: Offer SS316L instead of SS316.",
  "That is about 16 weeks of work.",
].join("\n");

const draft = (over: Partial<DraftFacts> = {}): DraftFacts => ({
  intimationId: "11111111-1111-1111-1111-111111111111",
  body: BODY,
  draftedAt: new Date("2026-10-21T00:00:00Z"),
  verdict: "direct",
  leadTimeWeeks: 16,
  gaps: [{ label: "Wetted material", adaptation: "Offer SS316L instead of SS316." }],
  ...over,
});

const records = (over: Partial<RecordFacts> = {}): RecordFacts => ({
  asOf: new Date("2026-10-21T00:00:00Z"),
  requirement: { quantityUnits: 400, neededBy: "2027-04-07" },
  policy: { title: "Steel Rule", enforcementDate: "2027-06-30" },
  ...over,
});

const byKey = (checks: ReturnType<typeof checkDraftClaims>, key: string) => checks.filter((c) => c.claimKey === key);

describe("extracting claims from text", () => {
  it("reads back what the recipient would read", () => {
    const keys = extractClaims(BODY).map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(["rule_title", "effective_date", "quantity", "deadline_weeks", "lead_time_weeks", "capability_direct", "adaptation"]));
  });
  it("strips thousands separators from quantities", () => {
    expect(extractClaims("we need 12,500 units").find((c) => c.key === "quantity")?.value).toBe("12500");
  });
});

describe("checking a draft against our records", () => {
  it("passes a draft that agrees with everything", () => {
    const checks = checkDraftClaims(draft(), records());
    expect(checks.every((c) => c.status === "verified")).toBe(true);
  });

  it("a quantity that changed after drafting is a conflict", () => {
    const checks = checkDraftClaims(draft(), records({ requirement: { quantityUnits: 900, neededBy: "2027-04-07" } }));
    expect(byKey(checks, "quantity")[0].status).toBe("conflict");
  });

  it("'within 23 weeks' read weeks later is stale, not a conflict", () => {
    const checks = checkDraftClaims(draft(), records({ asOf: new Date("2026-11-11T00:00:00Z") }));
    expect(byKey(checks, "deadline_weeks")[0].status).toBe("stale");
  });

  it("an interval that was never right is a conflict", () => {
    const checks = checkDraftClaims(draft(), records({ requirement: { quantityUnits: 400, neededBy: "2027-12-31" } }));
    expect(byKey(checks, "deadline_weeks")[0].status).toBe("conflict");
  });

  it("a rule already in force is flagged even though its date is right", () => {
    const checks = checkDraftClaims(draft(), records({ asOf: new Date("2027-07-15T00:00:00Z") }));
    expect(byKey(checks, "effective_date")[0].status).toBe("verified");
    expect(byKey(checks, "rule_timing")[0].status).toBe("stale");
  });

  it("a wrong date is a conflict", () => {
    const checks = checkDraftClaims(draft(), records({ policy: { title: "Steel Rule", enforcementDate: "2027-09-30" } }));
    expect(byKey(checks, "effective_date")[0].status).toBe("conflict");
  });

  it("'already covers this' fails once the assessment no longer says direct", () => {
    expect(byKey(checkDraftClaims(draft({ verdict: "adaptable" }), records()), "capability_direct")[0].status).toBe("conflict");
  });

  it("an unrecorded needed-by date is unverified, never passed", () => {
    const checks = checkDraftClaims(draft(), records({ requirement: { quantityUnits: 400, neededBy: null } }));
    expect(byKey(checks, "deadline_weeks")[0].status).toBe("unverified");
  });
});

describe("the absolute-date wording", () => {
  const NEW_BODY = BODY.replace("within 23 weeks", "by 2027-04-07");

  it("reads the new wording and not as the old interval", () => {
    const keys = extractClaims(NEW_BODY).map((c) => c.key);
    expect(keys).toContain("deadline_date");
    expect(keys).not.toContain("deadline_weeks");
  });
  it("does not mistake 'taking effect on' for a deadline", () => {
    expect(extractClaims(BODY).map((c) => c.key)).not.toContain("deadline_date");
  });
  it("stays true however long the draft sits", () => {
    for (const asOf of ["2026-10-21", "2027-01-01", "2027-03-30"]) {
      const checks = checkDraftClaims(draft({ body: NEW_BODY }), records({ asOf: new Date(`${asOf}T00:00:00Z`) }));
      expect(byKey(checks, "deadline_date")[0].status).toBe("verified");
      expect(byKey(checks, "deadline_weeks")).toHaveLength(0);
    }
  });
  it("a changed needed-by date is a conflict, not stale", () => {
    const checks = checkDraftClaims(draft({ body: NEW_BODY }), records({ requirement: { quantityUnits: 400, neededBy: "2027-06-01" } }));
    expect(byKey(checks, "deadline_date")[0].status).toBe("conflict");
  });
  it("an unrecorded needed-by date is unverified", () => {
    const checks = checkDraftClaims(draft({ body: NEW_BODY }), records({ requirement: { quantityUnits: 400, neededBy: null } }));
    expect(byKey(checks, "deadline_date")[0].status).toBe("unverified");
  });
  it("old drafts are still read, and still report stale", () => {
    const checks = checkDraftClaims(draft(), records({ asOf: new Date("2026-11-11T00:00:00Z") }));
    expect(byKey(checks, "deadline_weeks")[0].status).toBe("stale");
  });
});

describe("checking a stored rule against its register", () => {
  const policy: PolicyFacts = {
    policyId: "22222222-2222-2222-2222-222222222222",
    title: "Steel Rule",
    enforcementDate: "2027-06-30",
    publishedOn: "2026-10-01",
    sourceCode: "US_FEDERAL_REGISTER",
    documentNumber: "2026-1",
    sourceUrl: "https://example.test/doc",
  };
  const record = { found: true, title: "Steel  Rule", publishedOn: "2026-10-01", effectiveDates: ["2027-06-30"], url: "https://example.test/doc", corrections: 0 };

  it("agreeing records verify, whitespace and case aside", () => {
    expect(checkPolicyAgainstRegister(policy, { record }).every((c) => c.status === "verified")).toBe(true);
  });
  it("a corrected effective date is a conflict", () => {
    const checks = checkPolicyAgainstRegister(policy, { record: { ...record, effectiveDates: ["2027-09-30"] } });
    expect(checks.find((c) => c.claimKey === "effective_date")?.status).toBe("conflict");
  });
  it("one of several staged dates verifies", () => {
    const checks = checkPolicyAgainstRegister(policy, { record: { ...record, effectiveDates: ["2027-06-30", "2028-06-30"] } });
    expect(checks.find((c) => c.claimKey === "effective_date")?.status).toBe("verified");
  });
  it("a register that lists corrections is surfaced", () => {
    const checks = checkPolicyAgainstRegister(policy, { record: { ...record, corrections: 2 } });
    expect(checks.find((c) => c.claimKey === "register_corrections")?.status).toBe("conflict");
  });
  it("a document the register does not have is a conflict", () => {
    expect(checkPolicyAgainstRegister(policy, { record: { ...record, found: false } })[0].status).toBe("conflict");
  });
  it("an unreachable register is could_not_check, never a pass and never 'not found'", () => {
    const [check] = checkPolicyAgainstRegister(policy, { unavailable: "timeout" });
    expect(check.status).toBe("could_not_check");
  });
  it("a hand-entered rule is unverified", () => {
    const [check] = checkPolicyAgainstRegister({ ...policy, sourceCode: null, documentNumber: null }, { unavailable: "x" });
    expect(check.status).toBe("unverified");
  });
});

describe("worst status", () => {
  it("lets one conflict outweigh any number of passes", () => {
    expect(worstStatus(["verified", "verified", "conflict", "unverified"])).toBe("conflict");
  });
});

describe("register lookups", () => {
  const ref = { sourceCode: "US_FEDERAL_REGISTER", documentNumber: "2026-1", publishedOn: "2026-10-01", apiBase: null };
  const reply = (status: number, body = "{}") => async () => new Response(body, { status });

  it("a 404 from the Federal Register is 'not found'", async () => {
    expect((await createRegisterLookup({ fetcher: reply(404) })(ref)).found).toBe(false);
  });
  it("a 500 is unavailable, not 'not found'", async () => {
    await expect(createRegisterLookup({ fetcher: reply(500) })(ref)).rejects.toBeInstanceOf(RegisterUnavailable);
  });
  it("a network failure is unavailable", async () => {
    const lookup = createRegisterLookup({ fetcher: async () => { throw new Error("getaddrinfo ENOTFOUND"); } });
    await expect(lookup(ref)).rejects.toBeInstanceOf(RegisterUnavailable);
  });
  it("a payload it does not understand is unavailable", async () => {
    await expect(createRegisterLookup({ fetcher: reply(200, '{"x":1}') })(ref)).rejects.toBeInstanceOf(RegisterUnavailable);
  });
  it("reads a valid Federal Register document", async () => {
    const body = JSON.stringify({ document_number: "2026-1", title: "T", publication_date: "2026-10-01", effective_on: "2027-01-01", html_url: "https://x", corrections: [{}] });
    const record = await createRegisterLookup({ fetcher: reply(200, body) })(ref);
    expect(record).toMatchObject({ found: true, effectiveDates: ["2027-01-01"], corrections: 1 });
  });
  it("refuses an EU lookup without a date, and a CELEX that is not an identifier", async () => {
    const lookup = createRegisterLookup({ fetcher: reply(200) });
    await expect(lookup({ sourceCode: "EU_EURLEX", documentNumber: "32024R1689", publishedOn: null, apiBase: null })).rejects.toBeInstanceOf(RegisterUnavailable);
    await expect(lookup({ sourceCode: "EU_EURLEX", documentNumber: '1") } # x', publishedOn: "2024-07-12", apiBase: null })).rejects.toBeInstanceOf(RegisterUnavailable);
  });
  const eu = { sourceCode: "EU_EURLEX", documentNumber: "32023R0956", publishedOn: "2023-05-16", apiBase: null };
  const rows = (date?: string) => JSON.stringify({ results: { bindings: date ? [{ date: { value: date }, title: { value: "Act" } }] : [] } });
  /** Answers each CELLAR question in turn and keeps the queries that were asked. */
  const cellar = (...answers: Array<[number, string]>) => {
    const asked: string[] = [];
    const fetcher = async (url: string) => {
      asked.push(new URL(url).searchParams.get("query") ?? "");
      const [status, body] = answers[asked.length - 1];
      return new Response(body, { status });
    };
    return { asked, lookup: createRegisterLookup({ fetcher }) };
  };

  it("asks once when the EU act is found on the entered date", async () => {
    const { asked, lookup } = cellar([200, rows("2023-05-16")]);
    expect(await lookup(eu)).toMatchObject({ found: true, publishedOn: "2023-05-16" });
    expect(asked).toHaveLength(1);
  });
  it("finds an EU act dated shortly before the entered date, and reports the register's date", async () => {
    const { asked, lookup } = cellar([200, rows()], [200, rows("2023-05-10")]);
    expect(await lookup(eu)).toMatchObject({ found: true, publishedOn: "2023-05-10" });
    expect(asked[1]).toContain('?date >= "2023-03-17"^^xsd:date && ?date < "2023-05-16"^^xsd:date');
  });
  it("says an EU act is not found only after both questions came back empty", async () => {
    const { asked, lookup } = cellar([200, rows()], [200, rows()]);
    expect((await lookup(eu)).found).toBe(false);
    expect(asked).toHaveLength(2);
  });
  it("is unavailable, not 'not found', when the second EU question fails", async () => {
    const { lookup } = cellar([200, rows()], [503, ""]);
    await expect(lookup(eu)).rejects.toBeInstanceOf(RegisterUnavailable);
  });

  it("has no adapter for hand-entered sources and says so", async () => {
    await expect(createRegisterLookup()({ ...ref, sourceCode: "IN_EGAZETTE" })).rejects.toThrow(/No re-check is built/);
  });
});

describe("source credibility", () => {
  const facts: SourceFacts = {
    code: "X", name: "X", authorityKind: "official_journal", hasMachineInterface: true, enabled: true, licenceNote: "open",
    lastSuccessAgeDays: 1, policies: 4, policiesWithFullProvenance: 4, verifiedChecks: 0, conflictChecks: 0,
  };
  it("an official, traceable, checkable source is high, with track record still open", () => {
    const a = assessSource(facts);
    expect(a.rating).toBe("high");
    expect(a.criteria.find((c) => c.id === "track_record")?.outcome).toBe("no_evidence");
  });
  it("unattributed is unrated, not low", () => {
    expect(assessSource({ ...facts, authorityKind: "unattributed" }).rating).toBe("unrated");
  });
  it("a source that keeps being corrected earns a low rating from its own history", () => {
    expect(assessSource({ ...facts, verifiedChecks: 5, conflictChecks: 5 }).rating).toBe("low");
  });
  it("too few checks say nothing about track record", () => {
    expect(assessSource({ ...facts, verifiedChecks: 1, conflictChecks: 2 }).criteria.find((c) => c.id === "track_record")?.outcome).toBe("no_evidence");
  });
  it("hand-entered sources cannot be rated high", () => {
    expect(assessSource({ ...facts, hasMachineInterface: false }).rating).toBe("medium");
  });
});
