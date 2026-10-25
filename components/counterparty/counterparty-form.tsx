"use client";

/**
 * Entering a counterparty: who they are, the numbers that prove it, and where they are.
 *
 * The identifier checks run **as you type**, in the browser, using the same pure functions the
 * server uses. That is the whole point of keeping them pure: a GSTIN with a transposed digit is
 * caught at the keystroke rather than at the invoice, and the contradiction between a GSTIN and a
 * PAN naming different holders is shown the moment the second one is entered.
 *
 * The browser check is a courtesy, not the record — the server repeats every check on submit and
 * stores its own result. Nothing here is trusted.
 *
 * The address half treats a hand-placed pin as a first-class answer rather than a fallback. For an
 * industrial address, somebody who has been to the gate clicking on the gate beats any geocoder,
 * which is why the map is an input and the confirmation checkbox is prominent.
 */
import { useMemo, useState } from "react";
import { LocationMap, type MapPoint } from "@/components/map/location-map";
import {
  crossCheckIdentifiers,
  type CounterpartyIdentifiers,
  type IdentifierResult,
} from "@/lib/identity/identifiers";
import { describePrecision, type LocationSource } from "@/lib/geo/geocoding";

interface GeocodeCandidateDto {
  formattedAddress: string;
  latitude: number;
  longitude: number;
  locationSource: LocationSource;
  accuracyMetres: number | null;
  placeId: string | null;
  geocoder: string;
  components: Record<string, string | undefined>;
}

const IDENTIFIER_FIELDS: Array<{ field: keyof CounterpartyIdentifiers; label: string; placeholder: string; hint?: string }> = [
  { field: "gstin", label: "GSTIN", placeholder: "27AAPFU0939F1ZV", hint: "Checked against its own check character" },
  { field: "pan", label: "PAN", placeholder: "AAPFU0939F" },
  { field: "tan", label: "TAN", placeholder: "BLRA12345B", hint: "Quoted on TDS deductions" },
  { field: "cin", label: "CIN", placeholder: "U72200KA2013PTC097389" },
  { field: "iec", label: "IEC", placeholder: "AAPFU0939F", hint: "Importers and exporters; it is the PAN" },
  { field: "udyam", label: "UDYAM", placeholder: "UDYAM-KA-03-0123456", hint: "MSME status changes payment terms" },
  { field: "lei", label: "LEI", placeholder: "253400V1H6ART1UQ0N98" },
  { field: "ein", label: "EIN (US)", placeholder: "12-3456789" },
  { field: "duns", label: "D-U-N-S", placeholder: "123456789" },
  { field: "ifsc", label: "IFSC", placeholder: "HDFC0001234" },
  { field: "bankAccount", label: "Bank account", placeholder: "50100123456789" },
];

function ResultBadge({ result }: { result: IdentifierResult | undefined }) {
  if (result === undefined) return null;
  if (!result.ok) {
    return <span className="text-[11px] text-red-600">{result.issues[0]}</span>;
  }
  const label = result.confidence === "checksum" ? "check digit passes" : "format valid";
  const facts = Object.entries(result.facts)
    .filter(([key]) => ["state", "entityType", "bankCode", "listed", "yearOfIncorporation"].includes(key))
    .map(([, value]) => value)
    .join(" · ");
  return (
    <span className="text-[11px] text-emerald-600">
      {label}
      {facts === "" ? "" : ` · ${facts}`}
    </span>
  );
}

export function CounterpartyForm({ signedInAs }: { signedInAs: string }) {
  const [legalName, setLegalName] = useState("");
  const [tradingName, setTradingName] = useState("");
  const [countryCode, setCountryCode] = useState("IND");
  const [role, setRole] = useState("supplier");
  const [contactName, setContactName] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [identifiers, setIdentifiers] = useState<CounterpartyIdentifiers>({});

  const [placeLabel, setPlaceLabel] = useState("");
  const [placeKind, setPlaceKind] = useState("factory");
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<GeocodeCandidateDto[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<GeocodeCandidateDto | null>(null);
  const [pin, setPin] = useState<{ latitude: number; longitude: number } | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string } | null>(null);

  // Re-run on every keystroke: these are pure functions over a handful of strings.
  const report = useMemo(() => crossCheckIdentifiers(identifiers), [identifiers]);
  const resultFor = (field: keyof CounterpartyIdentifiers) => {
    const kind = field === "bankAccount" ? "bank_account" : field;
    return report.results.find((entry) => entry.kind === kind);
  };

  const effectiveSource: LocationSource = pin !== null ? "manual_pin" : chosen?.locationSource ?? "unresolved";
  const effectivePoint = pin ?? (chosen === null ? null : { latitude: chosen.latitude, longitude: chosen.longitude });

  const mapPoints: MapPoint[] = candidates.map((candidate, index) => ({
    id: `candidate-${index}`,
    label: candidate.formattedAddress,
    latitude: candidate.latitude,
    longitude: candidate.longitude,
    layer: "place",
    locationSource: candidate.locationSource,
    accuracyMetres: candidate.accuracyMetres,
  }));

  async function search() {
    if (query.trim() === "") return;
    setSearching(true);
    setSearchError(null);
    try {
      const response = await fetch(`/api/geocode?q=${encodeURIComponent(query)}&country=${countryCode}`);
      const body = (await response.json()) as { candidates?: GeocodeCandidateDto[]; error?: string };
      if (!response.ok) throw new Error(body.error ?? `Search failed (${response.status})`);
      setCandidates(body.candidates ?? []);
      if ((body.candidates ?? []).length === 0) {
        setSearchError("Nothing found. Place the pin on the map instead — that is often more accurate anyway.");
      }
    } catch (error) {
      setSearchError(error instanceof Error ? error.message : String(error));
    } finally {
      setSearching(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setOutcome(null);
    try {
      const response = await fetch("/api/counterparties", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          legalName,
          tradingName: tradingName || undefined,
          countryCode,
          role,
          contactName: contactName.trim() || undefined,
          contactEmail: contactEmail.trim() || undefined,
          identifiers,
          place:
            placeLabel.trim() === ""
              ? undefined
              : {
                  label: placeLabel,
                  kind: placeKind,
                  countryCode,
                  formattedAddress: chosen?.formattedAddress ?? query,
                  addressLine1: chosen?.components.addressLine1,
                  locality: chosen?.components.locality,
                  district: chosen?.components.district,
                  region: chosen?.components.region,
                  postalCode: chosen?.components.postalCode,
                  latitude: effectivePoint?.latitude,
                  longitude: effectivePoint?.longitude,
                  locationSource: effectiveSource,
                  geocoder: pin !== null ? "operator" : chosen?.geocoder,
                  geocoderPlaceId: pin !== null ? undefined : chosen?.placeId,
                  accuracyMetres: pin !== null ? null : chosen?.accuracyMetres,
                  confirmed,
                },
        }),
      });
      const body = (await response.json()) as { error?: string; counterpartyId?: string };
      if (!response.ok) throw new Error(body.error ?? `Save failed (${response.status})`);
      setOutcome({ ok: true, message: `Saved. Recorded against ${signedInAs}.` });
    } catch (error) {
      setOutcome({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setSubmitting(false);
    }
  }

  const blockingFindings = report.findings.filter((finding) => finding.severity === "error");

  return (
    <form onSubmit={submit} className="space-y-6">
      <section className="space-y-3">
        <h2 className="text-sm font-semibold tracking-tight">Who they are</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-[12px]">
            Registered legal name
            <input
              required
              value={legalName}
              onChange={(event) => setLegalName(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
          </label>
          <label className="block text-[12px]">
            Trading name (if different)
            <input
              value={tradingName}
              onChange={(event) => setTradingName(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
          </label>
          <label className="block text-[12px]">
            Contact name
            <input
              value={contactName}
              onChange={(event) => setContactName(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
          </label>
          <label className="block text-[12px]">
            Contact email
            <input
              type="email"
              value={contactEmail}
              onChange={(event) => setContactEmail(event.target.value)}
              placeholder="nobody is written to without this"
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
            <span className="mt-1 block text-[11px] text-muted-foreground">
              Where an intimation would go. Leave it blank and this supplier can be matched and ranked but
              never contacted.
            </span>
          </label>
          <label className="block text-[12px]">
            Country of registration
            <input
              required
              value={countryCode}
              maxLength={3}
              onChange={(event) => setCountryCode(event.target.value.toUpperCase())}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 font-mono text-sm uppercase"
            />
          </label>
          <label className="block text-[12px]">
            Relationship
            <select
              value={role}
              onChange={(event) => setRole(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            >
              <option value="supplier">Supplier</option>
              <option value="customer">Customer</option>
              <option value="logistics">Logistics provider</option>
              <option value="own_facility">Our own facility</option>
              <option value="other">Other</option>
            </select>
          </label>
        </div>
      </section>

      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight">Identification</h2>
          <p className="mt-1 text-[12px] text-muted-foreground">
            Checked as you type. Where a number carries a check digit it is computed, not merely
            pattern-matched — and numbers are compared against each other, because a GSTIN contains its
            holder&apos;s PAN.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          {IDENTIFIER_FIELDS.map(({ field, label, placeholder, hint }) => (
            <label key={field} className="block text-[12px]">
              {label}
              <input
                value={identifiers[field] ?? ""}
                placeholder={placeholder}
                onChange={(event) => setIdentifiers((current) => ({ ...current, [field]: event.target.value }))}
                className="mt-1 w-full rounded border bg-background px-2 py-1.5 font-mono text-sm"
              />
              <span className="mt-0.5 block min-h-4">
                <ResultBadge result={resultFor(field)} />
                {resultFor(field) === undefined && hint !== undefined && (
                  <span className="text-[11px] text-muted-foreground">{hint}</span>
                )}
              </span>
            </label>
          ))}
        </div>

        {blockingFindings.length > 0 && (
          <div className="rounded border border-red-500/40 bg-red-500/5 p-3">
            <p className="text-[12px] font-medium">These documents disagree with each other:</p>
            <ul className="mt-1 list-inside list-disc text-[12px]">
              {blockingFindings.map((finding) => (
                <li key={finding.message}>{finding.message}</li>
              ))}
            </ul>
          </div>
        )}
        {report.findings
          .filter((finding) => finding.severity === "warning")
          .map((finding) => (
            <p key={finding.message} className="text-[11px] text-amber-600">
              {finding.message}
            </p>
          ))}
      </section>

      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight">Where they are</h2>
          <p className="mt-1 text-[12px] text-muted-foreground">
            Search for the address, then drag the pin onto the actual gate. A pin placed by somebody who
            has seen the site is usually more accurate than a geocoder, and it is recorded as such.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-[12px]">
            What is this place called?
            <input
              value={placeLabel}
              placeholder="Peenya works — gate 2"
              onChange={(event) => setPlaceLabel(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
          </label>
          <label className="block text-[12px]">
            Kind
            <select
              value={placeKind}
              onChange={(event) => setPlaceKind(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            >
              <option value="factory">Factory</option>
              <option value="warehouse">Warehouse</option>
              <option value="office">Office</option>
              <option value="registered_office">Registered office</option>
              <option value="port">Port</option>
              <option value="site">Site</option>
              <option value="other">Other</option>
            </select>
          </label>
        </div>

        <div className="flex gap-2">
          <input
            value={query}
            placeholder="Plot 14, Peenya Industrial Area, Bengaluru 560058"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void search();
              }
            }}
            className="flex-1 rounded border bg-background px-2 py-1.5 text-sm"
          />
          <button
            type="button"
            onClick={() => void search()}
            disabled={searching}
            className="rounded border px-3 py-1.5 text-[12px] hover:bg-muted disabled:opacity-50"
          >
            {searching ? "Searching…" : "Search"}
          </button>
        </div>
        {searchError !== null && <p className="text-[11px] text-amber-600">{searchError}</p>}

        {candidates.length > 0 && (
          <ul className="space-y-1">
            {candidates.map((candidate, index) => (
              <li key={`${candidate.placeId ?? index}`}>
                <button
                  type="button"
                  onClick={() => {
                    setChosen(candidate);
                    setPin(null);
                  }}
                  className={`w-full rounded border p-2 text-left text-[12px] hover:bg-muted ${
                    chosen === candidate ? "border-foreground" : ""
                  }`}
                >
                  <span className="block">{candidate.formattedAddress}</span>
                  <span className="block text-[11px] text-muted-foreground">
                    {describePrecision(candidate.locationSource, candidate.accuracyMetres)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <LocationMap
          points={mapPoints}
          pin={effectivePoint}
          onPick={(position) => setPin(position)}
          height={380}
        />

        {effectivePoint !== null && (
          <div className="rounded border p-3">
            <p className="text-[12px]">
              <span className="font-medium">Position: </span>
              {effectivePoint.latitude.toFixed(6)}, {effectivePoint.longitude.toFixed(6)}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {describePrecision(effectiveSource, pin !== null ? null : chosen?.accuracyMetres ?? null)}
            </p>
            <label className="mt-2 flex items-start gap-2 text-[12px]">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                I have checked this position against the real site. Recorded against {signedInAs}, and it
                makes the address usable for deliveries.
              </span>
            </label>
          </div>
        )}
      </section>

      {outcome !== null && (
        <p
          className={`rounded border p-3 text-[13px] ${
            outcome.ok ? "border-emerald-500/40 bg-emerald-500/5" : "border-red-500/40 bg-red-500/5"
          }`}
        >
          {outcome.message}
        </p>
      )}

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={submitting || legalName.trim() === ""}
          className="rounded bg-foreground px-4 py-2 text-sm text-background disabled:opacity-50"
        >
          {submitting ? "Saving…" : "Save counterparty"}
        </button>
        {blockingFindings.length > 0 && (
          <span className="text-[11px] text-muted-foreground">
            Saving is allowed — the contradiction is recorded with the entry so somebody can resolve it.
          </span>
        )}
      </div>
    </form>
  );
}
