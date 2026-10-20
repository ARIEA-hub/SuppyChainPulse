/**
 * Adding a counterparty.
 *
 * Behind a session, because recording somebody's statutory numbers and the coordinates a delivery
 * will be sent to is an accountable act — both end up stamped with the operator's name.
 */
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { CounterpartyForm } from "@/components/counterparty/counterparty-form";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { createGeocoder, loadGeocodingConfig } from "@/lib/geo/geocoding";

export const dynamic = "force-dynamic";
export const metadata = { title: "Add counterparty · SupplyChainPulse" };

export default async function NewCounterpartyPage() {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) redirect("/login");
  // Offering a form the profile cannot submit wastes somebody's afternoon.
  if (!can(session.operator, "enter_data")) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 py-6">
        <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Counterparties</p>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">Not your profile&apos;s job</h1>
        <p className="mt-2 text-[13px] text-muted-foreground">
          You are signed in as <strong>{session.operator.name}</strong> ({session.operator.role.replace(/_/g, " ")}),
          which can read the register but not add to it. A data entry or admin profile can.
        </p>
        <p className="mt-3 text-[13px]">
          <a className="underline" href="/counterparties">
            Back to the register
          </a>
        </p>
      </div>
    );
  }

  const geocoder = createGeocoder(loadGeocodingConfig());

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Counterparties</p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">Add a counterparty</h1>

      <p className="mt-3 rounded border p-3 text-[12px] text-muted-foreground">
        {geocoder === null ? (
          <>
            <strong>No geocoder is configured</strong>, so address search is unavailable — place the pin on
            the map instead, which needs no provider and is often more accurate for an industrial site. Set{" "}
            <code className="font-mono">NOMINATIM_USER_AGENT</code> for free search, or{" "}
            <code className="font-mono">GOOGLE_MAPS_API_KEY</code> for the precise paid one.
          </>
        ) : geocoder.supportsAutocomplete ? (
          <>
            Address search uses <strong>{geocoder.name.replace(/_/g, " ")}</strong>, which is billed per
            request. Type the address, then press Search — this does not fire on every keystroke.
          </>
        ) : (
          <>
            Address search uses <strong>{geocoder.name}</strong>, which is free and{" "}
            <strong>cannot suggest as you type</strong> — enter the whole address, then press Search. For an
            Indian industrial address the map pin is frequently the better answer.
          </>
        )}
      </p>

      <div className="mt-5">
        <CounterpartyForm signedInAs={session.operator.name} />
      </div>
    </div>
  );
}
