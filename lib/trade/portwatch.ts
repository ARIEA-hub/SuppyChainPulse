/**
 * Ingesting IMF PortWatch: real ports, real chokepoints, real daily throughput.
 *
 * PortWatch is served as ArcGIS feature services — public, no key, 1,000 features a page. The
 * reference layers are small (2,065 ports, 28 chokepoints); the daily activity is not, at roughly
 * 5.85 million rows since 2019, so it is fetched by date window rather than wholesale.
 *
 * Two things the API does that will bite an implementation that assumes otherwise:
 *
 *   1. **Paging is mandatory and silent.** A query returning more than `maxRecordCount` comes back
 *      truncated with `exceededTransferLimit`, not an error. Pages are followed by `resultOffset`
 *      until the server says there are no more.
 *   2. **Dates are epoch milliseconds**, not ISO strings, and the `date` field is `DateOnly` — so a
 *      naive `new Date(...).toISOString()` in a non-UTC zone shifts every observation by a day.
 *      They are converted in UTC for that reason.
 *
 * Everything is fetched through an injectable `fetch`, so the tests exercise the paging and the
 * date handling without touching the network.
 */

const BASE_URL = "https://services9.arcgis.com/weJ1QsnbMYJlCHdG/ArcGIS/rest/services";
const PAGE_SIZE = 1000;

export const PORTWATCH_SERVICES = {
  ports: "PortWatch_ports_database",
  chokepoints: "PortWatch_chokepoints_database",
  portDaily: "Daily_Ports_Data",
  chokepointDaily: "Daily_Chokepoints_Data",
} as const;

interface ArcGisResponse<T> {
  features?: Array<{ attributes: T }>;
  exceededTransferLimit?: boolean;
  error?: { message?: string };
}

export interface FetchOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** Called after each page, for progress on a long ingest. */
  onPage?: (fetched: number) => void;
}

/**
 * Read every feature of a layer, following paging to the end.
 *
 * `resultOffset` with a stable `orderByFields` is the only safe way to page an ArcGIS layer: without
 * an explicit order the server may return overlapping pages, which silently duplicates or drops rows.
 */
export async function fetchLayer<T>(
  service: string,
  options: FetchOptions & { where?: string; orderBy: string; outFields?: string } = { orderBy: "1" },
): Promise<T[]> {
  const doFetch = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? BASE_URL;
  const collected: T[] = [];
  let offset = 0;

  for (;;) {
    const url = new URL(`${baseUrl}/${service}/FeatureServer/0/query`);
    url.searchParams.set("where", options.where ?? "1=1");
    url.searchParams.set("outFields", options.outFields ?? "*");
    url.searchParams.set("orderByFields", options.orderBy);
    url.searchParams.set("resultOffset", String(offset));
    url.searchParams.set("resultRecordCount", String(PAGE_SIZE));
    url.searchParams.set("returnGeometry", "false");
    url.searchParams.set("f", "json");

    const response = await doFetch(url.toString());
    if (!response.ok) throw new Error(`${service} returned HTTP ${response.status}`);
    const body = (await response.json()) as ArcGisResponse<T>;
    if (body.error !== undefined) throw new Error(`${service}: ${body.error.message ?? "query failed"}`);

    const page = (body.features ?? []).map((feature) => feature.attributes);
    collected.push(...page);
    options.onPage?.(collected.length);

    // A short page means the end, unless the server says it cut the page itself: a layer whose own
    // maximum is below PAGE_SIZE returns short pages with `exceededTransferLimit` set, and stopping
    // there would silently load a fraction of the data. An empty page always ends it.
    if (page.length === 0 || (page.length < PAGE_SIZE && body.exceededTransferLimit !== true)) break;
    offset += page.length;
  }

  return collected;
}

/**
 * Dates arrive in two shapes and both must be handled.
 *
 * ArcGIS returns ordinary date fields as epoch milliseconds, but PortWatch's daily layers type the
 * column as `DateOnly`, which comes back as the string "2026-09-20". An implementation that assumes
 * epoch milliseconds drops every row — silently, because a failed parse looks like a skipped record
 * rather than an error. That is exactly what happened on the first run here: 41,300 rows fetched,
 * none stored.
 *
 * Epoch values are formatted in UTC; doing it in local time shifts every observation by a day
 * anywhere west of Greenwich.
 */
export function toIsoDate(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString().slice(0, 10);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

export interface PortRecord {
  portwatchId: string;
  portName: string;
  country: string | null;
  countryCode: string | null;
  continent: string | null;
  locode: string | null;
  latitude: number;
  longitude: number;
  vesselCountTotal: number | null;
  vesselCountContainer: number | null;
  vesselCountDryBulk: number | null;
  vesselCountGeneralCargo: number | null;
  vesselCountRoro: number | null;
  vesselCountTanker: number | null;
  industryTop1: string | null;
  industryTop2: string | null;
  industryTop3: string | null;
  shareCountryMaritimeImport: number | null;
  shareCountryMaritimeExport: number | null;
}

interface RawPort {
  portid: string;
  portname: string;
  country?: string;
  ISO3?: string;
  continent?: string;
  LOCODE?: string;
  lat: number;
  lon: number;
  vessel_count_total?: number;
  vessel_count_container?: number;
  vessel_count_dry_bulk?: number;
  vessel_count_general_cargo?: number;
  vessel_count_RoRo?: number;
  vessel_count_tanker?: number;
  industry_top1?: string;
  industry_top2?: string;
  industry_top3?: string;
  share_country_maritime_import?: number;
  share_country_maritime_export?: number;
}

function toInt(value: number | undefined): number | null {
  return value === undefined || !Number.isFinite(value) ? null : Math.round(value);
}

/** A published percentage (0-100) as a fraction (0-1). */
function toFraction(value: number | undefined): number | null {
  return value === undefined || !Number.isFinite(value) ? null : value / 100;
}

function toText(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed;
}

export function mapPort(raw: RawPort): PortRecord | null {
  // A port with no position is useless here: it cannot be mapped, routed to, or distance-matched.
  if (!Number.isFinite(raw.lat) || !Number.isFinite(raw.lon)) return null;
  return {
    portwatchId: raw.portid,
    portName: raw.portname,
    country: toText(raw.country),
    countryCode: toText(raw.ISO3)?.toUpperCase() ?? null,
    continent: toText(raw.continent),
    locode: toText(raw.LOCODE),
    latitude: raw.lat,
    longitude: raw.lon,
    vesselCountTotal: toInt(raw.vessel_count_total),
    vesselCountContainer: toInt(raw.vessel_count_container),
    vesselCountDryBulk: toInt(raw.vessel_count_dry_bulk),
    vesselCountGeneralCargo: toInt(raw.vessel_count_general_cargo),
    vesselCountRoro: toInt(raw.vessel_count_RoRo),
    vesselCountTanker: toInt(raw.vessel_count_tanker),
    industryTop1: toText(raw.industry_top1),
    industryTop2: toText(raw.industry_top2),
    industryTop3: toText(raw.industry_top3),
    // PortWatch publishes these as PERCENTAGES (Aqaba is 100, not 1). Stored as fractions so
    // downstream arithmetic can multiply by a total without a hidden factor of a hundred.
    shareCountryMaritimeImport: toFraction(raw.share_country_maritime_import),
    shareCountryMaritimeExport: toFraction(raw.share_country_maritime_export),
  };
}

export async function fetchPorts(options: FetchOptions = {}): Promise<PortRecord[]> {
  const raw = await fetchLayer<RawPort>(PORTWATCH_SERVICES.ports, { ...options, orderBy: "portid" });
  return raw.map(mapPort).filter((port): port is PortRecord => port !== null);
}

export interface ChokepointRecord {
  portwatchId: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
}

export async function fetchChokepoints(options: FetchOptions = {}): Promise<ChokepointRecord[]> {
  const raw = await fetchLayer<{ portid: string; portname: string; lat?: number; lon?: number }>(
    PORTWATCH_SERVICES.chokepoints,
    { ...options, orderBy: "portid" },
  );
  return raw.map((entry) => ({
    portwatchId: entry.portid,
    name: entry.portname,
    latitude: Number.isFinite(entry.lat) ? (entry.lat as number) : null,
    longitude: Number.isFinite(entry.lon) ? (entry.lon as number) : null,
  }));
}

export interface PortActivityRecord {
  portwatchId: string;
  activityDate: string;
  portcalls: number | null;
  portcallsContainer: number | null;
  portcallsDryBulk: number | null;
  portcallsGeneralCargo: number | null;
  portcallsRoro: number | null;
  portcallsTanker: number | null;
  portcallsCargo: number | null;
  importTonnes: number | null;
  importContainer: number | null;
  importDryBulk: number | null;
  importGeneralCargo: number | null;
  importRoro: number | null;
  importTanker: number | null;
  exportTonnes: number | null;
  exportContainer: number | null;
  exportDryBulk: number | null;
  exportGeneralCargo: number | null;
  exportRoro: number | null;
  exportTanker: number | null;
}

interface RawActivity {
  portid: string;
  date: number | string;
  portcalls?: number;
  portcalls_container?: number;
  portcalls_dry_bulk?: number;
  portcalls_general_cargo?: number;
  portcalls_roro?: number;
  portcalls_tanker?: number;
  portcalls_cargo?: number;
  import?: number;
  import_container?: number;
  import_dry_bulk?: number;
  import_general_cargo?: number;
  import_roro?: number;
  import_tanker?: number;
  export?: number;
  export_container?: number;
  export_dry_bulk?: number;
  export_general_cargo?: number;
  export_roro?: number;
  export_tanker?: number;
}

export function mapActivity(raw: RawActivity): PortActivityRecord | null {
  const activityDate = toIsoDate(raw.date);
  if (activityDate === null) return null;
  return {
    portwatchId: raw.portid,
    activityDate,
    portcalls: toInt(raw.portcalls),
    portcallsContainer: toInt(raw.portcalls_container),
    portcallsDryBulk: toInt(raw.portcalls_dry_bulk),
    portcallsGeneralCargo: toInt(raw.portcalls_general_cargo),
    portcallsRoro: toInt(raw.portcalls_roro),
    portcallsTanker: toInt(raw.portcalls_tanker),
    portcallsCargo: toInt(raw.portcalls_cargo),
    importTonnes: toInt(raw.import),
    importContainer: toInt(raw.import_container),
    importDryBulk: toInt(raw.import_dry_bulk),
    importGeneralCargo: toInt(raw.import_general_cargo),
    importRoro: toInt(raw.import_roro),
    importTanker: toInt(raw.import_tanker),
    exportTonnes: toInt(raw.export),
    exportContainer: toInt(raw.export_container),
    exportDryBulk: toInt(raw.export_dry_bulk),
    exportGeneralCargo: toInt(raw.export_general_cargo),
    exportRoro: toInt(raw.export_roro),
    exportTanker: toInt(raw.export_tanker),
  };
}

/**
 * Daily activity for a date window. ArcGIS wants dates as `DATE 'yyyy-mm-dd'` in the where clause.
 *
 * Pass `until` and keep the windows short. Offset paging fails on very large result sets — a year
 * across 2,065 ports is roughly 750,000 rows and the service rejects the deep offsets with
 * "Invalid query parameters" — so a long history is fetched as a sequence of windows, each paging
 * from zero.
 */
export async function fetchPortActivity(
  since: string,
  options: FetchOptions & { portIds?: string[]; until?: string } = {},
): Promise<PortActivityRecord[]> {
  const clauses = [`date >= DATE '${since}'`];
  if (options.until !== undefined) clauses.push(`date < DATE '${options.until}'`);
  if (options.portIds !== undefined && options.portIds.length > 0) {
    clauses.push(`portid IN (${options.portIds.map((id) => `'${id}'`).join(",")})`);
  }
  const raw = await fetchLayer<RawActivity>(PORTWATCH_SERVICES.portDaily, {
    ...options,
    where: clauses.join(" AND "),
    // A stable order is what makes offset paging correct.
    orderBy: "date,portid",
  });
  const mapped = raw.map(mapActivity).filter((entry): entry is PortActivityRecord => entry !== null);
  // Rows arriving but none surviving means the published shape changed. Fail loudly: writing nothing
  // while reporting success is how a pipeline goes stale without anybody noticing.
  if (raw.length > 0 && mapped.length === 0) {
    throw new Error(
      `Fetched ${raw.length} port-day rows and could parse none of them — the PortWatch field format has changed.`,
    );
  }
  return mapped;
}

export interface ChokepointTransitRecord {
  portwatchId: string;
  transitDate: string;
  transits: number | null;
  transitsContainer: number | null;
  transitsDryBulk: number | null;
  transitsGeneralCargo: number | null;
  transitsRoro: number | null;
  transitsTanker: number | null;
  capacity: number | null;
  capacityContainer: number | null;
  capacityDryBulk: number | null;
  capacityGeneralCargo: number | null;
  capacityRoro: number | null;
  capacityTanker: number | null;
}

export async function fetchChokepointTransits(
  since: string,
  options: FetchOptions = {},
): Promise<ChokepointTransitRecord[]> {
  const raw = await fetchLayer<{
    portid: string;
    date: number | string;
    n_total?: number;
    n_container?: number;
    n_dry_bulk?: number;
    n_general_cargo?: number;
    n_roro?: number;
    n_tanker?: number;
    capacity?: number;
    capacity_container?: number;
    capacity_dry_bulk?: number;
    capacity_general_cargo?: number;
    capacity_roro?: number;
    capacity_tanker?: number;
  }>(PORTWATCH_SERVICES.chokepointDaily, {
    ...options,
    where: `date >= DATE '${since}'`,
    orderBy: "date,portid",
  });

  return raw.flatMap((entry) => {
    const transitDate = toIsoDate(entry.date);
    if (transitDate === null) return [];
    return [
      {
        portwatchId: entry.portid,
        transitDate,
        transits: toInt(entry.n_total),
        transitsContainer: toInt(entry.n_container),
        transitsDryBulk: toInt(entry.n_dry_bulk),
        transitsGeneralCargo: toInt(entry.n_general_cargo),
        transitsRoro: toInt(entry.n_roro),
        transitsTanker: toInt(entry.n_tanker),
        capacity: toInt(entry.capacity),
        capacityContainer: toInt(entry.capacity_container),
        capacityDryBulk: toInt(entry.capacity_dry_bulk),
        capacityGeneralCargo: toInt(entry.capacity_general_cargo),
        capacityRoro: toInt(entry.capacity_roro),
        capacityTanker: toInt(entry.capacity_tanker),
      },
    ];
  });
}
