/**
 * Read the port and chokepoint data critically.
 *
 *   npm run data -- --place="Rotterdam"              findings, and what was checked
 *   npm run data -- --place="Suez" --svg=out.svg      also write the chart
 *   npm run data -- --place=Singapore --metric=portcalls
 *
 * Read-only. Prints the checks alongside the findings, because a trend shown without the ways it
 * could be misleading is the thing this exists to prevent.
 */
import { writeFileSync } from "node:fs";
import { closePool, getPool } from "@/lib/db/pool";
import { lineChartSvg } from "@/lib/data/charts";
import { renderAnalysisText } from "@/lib/data/analysis";
import { analysePlace, findPlaces, type PortMetric } from "@/lib/data/load";
import { movingAverage } from "@/lib/data/series";

const arg = (name: string): string | undefined => {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
};

async function main(): Promise<number> {
  const query = arg("place");
  if (query === undefined) {
    console.error('Use --place="<port, LOCODE or chokepoint>" [--metric=tonnes|portcalls] [--svg=<file>]');
    return 1;
  }
  const metric: PortMetric = arg("metric") === "portcalls" ? "portcalls" : "tonnes";
  const pool = getPool();
  const matches = await findPlaces(pool, query);
  if (matches.length === 0) {
    console.error(`Nothing matches "${query}".`);
    return 1;
  }
  if (matches.length > 1) console.log(`Using the first of ${matches.length} matches: ${matches.map((m) => m.name).join(", ")}\n`);

  const { analysis, points } = await analysePlace(pool, matches[0], { metric });
  console.log(renderAnalysisText(analysis));

  const svgPath = arg("svg");
  if (svgPath !== undefined) {
    writeFileSync(
      svgPath,
      lineChartSvg(
        [
          { label: "Daily", points },
          { label: "7-day average", points: movingAverage(points, 7) },
        ],
        {
          title: `${analysis.subject}: ${analysis.metric}`,
          description: `Daily ${analysis.metric} with a 7-day average. Gaps in the data break the line.`,
          yLabel: analysis.unit,
        },
      ),
    );
    console.log(`\nChart written to ${svgPath}`);
  }
  return 0;
}

main()
  .then((code) => closePool().then(() => process.exit(code)))
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
