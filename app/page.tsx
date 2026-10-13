import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const personas = [
  { name: "Estimator / BD Manager", surface: "Mobile push-alert feed", focus: "Low latency, 1-click bid request" },
  { name: "Growth Agency Operator", surface: "Multi-tenant Kanban studio", focus: "Density, batch ops, campaign analytics" },
  { name: "Software Integrator", surface: "API + webhook portal", focus: "OpenAPI 3.0, signal.detected / match.created" },
  { name: "Supply Chain Director", surface: "Route arbitrage & hedging", focus: "Landed cost, K-shortest paths, VaR" },
] as const;

const pipeline = [
  "Asymmetric masking: confidential signals reach verified contractors only, identity withheld",
  "PostGIS radius match: 100 mi on EPSG:4326 geography; policy notices scoped by jurisdiction boundary",
  "pgvector cosine tiers: >= 0.82 dispatch, 0.78–0.82 verify, below 0.78 dropped",
  "High scorers stating residential or consumer work are held for verification, not dispatched",
  "Only vectors from the active embedding space are compared",
  "Outreach copy drafted by Claude and queued per contractor (not sent: no sender is built yet)",
] as const;

export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-10 px-6 py-16">
      <header className="space-y-3">
        <Badge variant="outline">Development build</Badge>
        <h1 className="text-3xl font-semibold tracking-tight">SupplyChainPulse</h1>
        <p className="max-w-2xl text-muted-foreground">
          Macro capital signals in, matched local contractors out. Ingestion, matching, route arbitrage and the
          procurement command dashboard (<a className="underline" href="/command">/command</a>) are live on demo data.{" "}
          Pipeline state in plain, business or technical language is at{" "}
          <a className="underline" href="/operations">/operations</a>.
        </p>
      </header>

      <section aria-labelledby="pipeline-heading" className="space-y-3">
        <h2 id="pipeline-heading" className="text-lg font-medium">
          Pipeline
        </h2>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
          {pipeline.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="personas-heading" className="space-y-3">
        <h2 id="personas-heading" className="text-lg font-medium">
          Personas
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          {personas.map((persona) => (
            <Card key={persona.name}>
              <CardHeader>
                <CardTitle>{persona.name}</CardTitle>
                <CardDescription>{persona.surface}</CardDescription>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground">{persona.focus}</CardContent>
            </Card>
          ))}
        </div>
      </section>
    </main>
  );
}
