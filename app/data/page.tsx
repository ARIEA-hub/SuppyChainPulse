/**
 * Port and chokepoint data, read critically: the chart, the findings, and what was checked before
 * believing them. Public data, read-only; nothing here writes.
 */
import Link from "next/link";
import { getPool } from "@/lib/db/pool";
import { lineChartSvg } from "@/lib/data/charts";
import { analysePlace, findPlaces, type PortMetric } from "@/lib/data/load";
import { movingAverage } from "@/lib/data/series";

export const dynamic = "force-dynamic";
export const metadata = { title: "Trade data · SupplyChainPulse" };

export default async function DataPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q : "";
  const metric: PortMetric = params.metric === "portcalls" ? "portcalls" : "tonnes";

  type Loaded = Awaited<ReturnType<typeof analysePlace>>;
  let matches: Awaited<ReturnType<typeof findPlaces>> = [];
  let result: Loaded | null = null;
  let failure: string | null = null;
  if (q.trim() !== "") {
    try {
      matches = await findPlaces(getPool(), q);
      if (matches.length > 0) result = await analysePlace(getPool(), matches[0], { metric });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
  }

  const svg = result
    ? lineChartSvg(
        [
          { label: "Daily", points: result.points },
          { label: "7-day average", points: movingAverage(result.points, 7) },
        ],
        {
          title: `${result.analysis.subject}: ${result.analysis.metric}`,
          description: `Daily ${result.analysis.metric} with a 7-day average. Gaps in the data break the line.`,
          yLabel: result.analysis.unit,
        },
      )
    : "";
  const analysis = result?.analysis ?? null;

  const body = (
    <>
      {q.trim() === "" && <p className="mt-4 text-[13px] text-muted-foreground">Search a port, a UN/LOCODE (for example NLRTM) or a chokepoint such as Suez.</p>}
      {failure !== null && <p className="mt-4 text-[13px]">The data could not be read: {failure}</p>}
      {failure === null && q.trim() !== "" && matches.length === 0 && <p className="mt-4 text-[13px]">Nothing matches &quot;{q}&quot;.</p>}
      {analysis !== null && (
        <>
          {matches.length > 1 && (
            <p className="mt-3 text-[12px] text-muted-foreground">
              Showing {matches[0].name}. Also matched:{" "}
              {matches.slice(1).map((m, i) => (
                <span key={m.id}>
                  {i > 0 && ", "}
                  <Link className="underline" href={`/data?q=${encodeURIComponent(m.name)}`}>
                    {m.name}
                  </Link>
                </span>
              ))}
            </p>
          )}
          <h2 className="mt-5 text-sm font-semibold">
            {analysis.subject}: {analysis.metric}
          </h2>
          <p className="text-[12px] text-muted-foreground">
            Data quality: {analysis.quality.verdict.replace(/_/g, " ")} · weight the findings can bear: {analysis.confidence} · {analysis.source}
          </p>
          {/* The SVG is built by lib/data/charts.ts, which escapes every piece of text it embeds. */}
          <div className="mt-3" dangerouslySetInnerHTML={{ __html: svg }} />
          <h3 className="mt-5 text-sm font-semibold">Findings</h3>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-[12px]">
            {analysis.findings.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
          <h3 className="mt-5 text-sm font-semibold">What was checked before believing them</h3>
          <ul className="mt-1 space-y-2 text-[12px]">
            {analysis.checks.map((c) => (
              <li key={c.question} className={`rounded border p-2 ${c.concern ? "border-amber-500/50" : "border-emerald-500/30"}`}>
                <span className="font-medium">{c.question}</span> {c.answer}
              </li>
            ))}
          </ul>
          <p className="mt-5 text-[11px] text-muted-foreground">This shows what moved, not why. A fall can be a closure, a diversion, a holiday or a feed that stopped reporting.</p>
        </>
      )}
    </>
  );

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <h1 className="text-xl font-semibold tracking-tight">Trade data, read critically</h1>
      <form method="get" className="mt-3 flex gap-2">
        <input name="q" defaultValue={q} placeholder="Rotterdam, NLRTM, Suez…" className="w-full rounded border bg-background px-2 py-1.5 text-[13px]" />
        <select name="metric" defaultValue={metric} className="rounded border bg-background px-2 text-[12px]">
          <option value="tonnes">Tonnage</option>
          <option value="portcalls">Port calls</option>
        </select>
        <button type="submit" className="rounded border px-3 text-[12px] hover:bg-muted">
          Show
        </button>
      </form>
      {body}
    </div>
  );
}
