/**
 * Research tools for a requirement's outgoing messages.
 *
 *   npm run research -- --brief=<requirementId>     one-page brief (reads stored register checks)
 *   npm run research -- --verify=<requirementId>    re-check against the live registers, record result
 *   npm run research -- --sources                   credibility checklist for every rule source
 *   npm run research -- --search="steel tariff"     search collected rules
 *
 * `--verify` is the only command that touches the network or writes. It records who ran it
 * (`--by=<name>`, default "cli") because the ledger refuses an unnamed check.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { loadBrief, renderBriefMarkdown } from "@/lib/research/brief";
import { assessSource, loadSourceFacts } from "@/lib/research/credibility";
import { createRegisterLookup } from "@/lib/research/registers";
import { searchRules } from "@/lib/research/search";
import { verifyRequirement } from "@/lib/research/verify";

const arg = (name: string): string | undefined => {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
};

async function main(): Promise<number> {
  const pool = getPool();
  const brief = arg("brief");
  const verify = arg("verify");
  const search = arg("search");

  if (verify !== undefined) {
    const result = await verifyRequirement(pool, verify, { lookup: createRegisterLookup(), checkedBy: arg("by") ?? "cli" });
    if (result === null) {
      console.error("No such requirement.");
      return 1;
    }
    console.log(`Recorded ${result.recorded} check(s).`);
  }
  if (brief !== undefined || verify !== undefined) {
    const id = brief ?? verify!;
    const built = await loadBrief(pool, id);
    if (built === null) {
      console.error("No such requirement.");
      return 1;
    }
    console.log(renderBriefMarkdown(built));
    return 0;
  }
  if (process.argv.includes("--sources")) {
    for (const facts of await loadSourceFacts(pool)) {
      const assessment = assessSource(facts);
      console.log(assessment.summary);
      for (const criterion of assessment.criteria) console.log(`    ${criterion.outcome.padEnd(11)} ${criterion.id.padEnd(13)} ${criterion.evidence}`);
    }
    return 0;
  }
  if (search !== undefined) {
    const hits = await searchRules(pool, search);
    for (const hit of hits) console.log(`[${hit.kind}] ${hit.title}\n    ${hit.snippet.replace(/\s+/g, " ")}`);
    if (hits.length === 0) console.log("No matches.");
    return 0;
  }
  console.error("Use --brief=<id>, --verify=<id>, --sources or --search=<words>.");
  return 1;
}

main()
  .then((code) => closePool().then(() => process.exit(code)))
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
