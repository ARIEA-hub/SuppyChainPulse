/**
 * The network map: own facilities, counterparties, contractors and trade nodes on one view.
 *
 * Positions are drawn with their uncertainty, because that is the operational fact. A contractor
 * placed from a postcode gets a two-kilometre circle; a surveyed factory gate gets a dot. Showing
 * both as identical pins is how deliveries end up at the wrong entrance.
 *
 * A server component for the data, with the map itself a client island — Leaflet needs a DOM.
 */
import { LocationMap, type MapPoint } from "@/components/map/location-map";
import { getPool } from "@/lib/db/pool";

export const dynamic = "force-dynamic";
export const metadata = { title: "Network · SupplyChainPulse" };

interface MapRow {
  id: string;
  layer: string;
  label: string;
  kind: string | null;
  owner: string | null;
  role: string | null;
  latitude: number;
  longitude: number;
  location_source: string;
  accuracy_metres: string | null;
  confirmed: boolean;
  deliverable: boolean;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function NetworkPage() {
  let points: MapPoint[] = [];
  let failure: string | null = null;
  let counts = { deliverable: 0, imprecise: 0 };

  try {
    const { rows } = await getPool().query<MapRow>("SELECT * FROM map_locations");
    points = rows.map((row) => ({
      id: `${row.layer}-${row.id}`,
      label: row.label,
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      layer:
        row.layer === "place" && row.role === "own_facility"
          ? "own_facility"
          : (row.layer as MapPoint["layer"]),
      locationSource: row.location_source,
      accuracyMetres: row.accuracy_metres === null ? null : Number(row.accuracy_metres),
      detail: [row.kind, row.owner].filter(Boolean).join(" · ") || undefined,
      confirmed: row.confirmed,
    }));
    counts = {
      deliverable: rows.filter((row) => row.deliverable).length,
      imprecise: rows.filter((row) => !row.deliverable).length,
    };
  } catch (error) {
    failure = describe(error);
  }

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Network</p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">Where everything is</h1>
      <p className="mt-2 text-[13px] text-muted-foreground">
        Facilities, counterparties, contractors and trade nodes. A shaded circle shows how far a position
        may be wrong — anything with a wide circle came from a postcode or an area centre and cannot be
        routed to.
      </p>

      {failure !== null ? (
        <div className="mt-5 rounded border border-amber-500/40 bg-amber-500/5 p-4">
          <p className="text-[13px]">
            The map could not be loaded. If migration 0015 has not been applied yet, the places table does
            not exist — run <code className="font-mono">npm run db:migrate</code>.
          </p>
          <pre className="mt-2 overflow-x-auto rounded border bg-muted/50 p-2 font-mono text-[11px]">{failure}</pre>
        </div>
      ) : (
        <>
          <p className="mt-3 text-[12px] text-muted-foreground">
            {points.length} locations · <strong>{counts.deliverable}</strong> precise enough to deliver to ·{" "}
            <strong>{counts.imprecise}</strong> not
          </p>
          <div className="mt-3">
            <LocationMap points={points} height={520} />
          </div>
        </>
      )}
    </div>
  );
}
