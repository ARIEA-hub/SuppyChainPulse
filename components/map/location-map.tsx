"use client";

/**
 * The map: showing where everything is, and letting someone place a pin precisely.
 *
 * Leaflet with OpenStreetMap tiles — no key, no per-view billing, and the tile usage policy is met
 * by the attribution below and by this being an internal tool rather than a public high-volume site.
 *
 * Two behaviours matter more than the rendering:
 *
 *   1. **Precision is drawn, not just stated.** A rooftop pin gets a tight marker; a postcode
 *      centroid gets a circle the size of its uncertainty. Somebody looking at a map with a 2 km
 *      circle on it does not need to be told the address is unusable for a delivery.
 *   2. **Clicking moves the pin.** For an Indian industrial address, a person who has been to the
 *      gate placing a marker on the gate is frequently more accurate than any geocoder, so the map
 *      is an input, not only an output.
 */
import { useEffect, useRef, useState } from "react";
import type { Map as LeafletMap, Marker, Circle, LayerGroup } from "leaflet";

export interface MapPoint {
  id: string;
  label: string;
  latitude: number;
  longitude: number;
  /** Drives the marker colour: own sites, suppliers, contractors, nodes, hazards. */
  layer: "place" | "trade_node" | "contractor" | "own_facility" | "hazard";
  /** Shown in the popup; also decides whether an uncertainty circle is drawn. */
  locationSource?: string;
  accuracyMetres?: number | null;
  detail?: string;
  confirmed?: boolean;
}

const LAYER_COLOUR: Record<MapPoint["layer"], string> = {
  own_facility: "#0ea5e9",
  place: "#10b981",
  contractor: "#8b5cf6",
  trade_node: "#f59e0b",
  hazard: "#ef4444",
};

/** How far from the truth each kind of result may plausibly be, when the provider will not say. */
const ASSUMED_UNCERTAINTY_METRES: Record<string, number> = {
  rooftop: 25,
  manual_pin: 25,
  range_interpolated: 150,
  geometric_centre: 2000,
  approximate: 5000,
};

function uncertaintyRadius(point: MapPoint): number | null {
  if (point.accuracyMetres !== null && point.accuracyMetres !== undefined) return point.accuracyMetres;
  if (point.locationSource === undefined) return null;
  return ASSUMED_UNCERTAINTY_METRES[point.locationSource] ?? null;
}

export interface LocationMapProps {
  points: MapPoint[];
  /** Starting view. Defaults to a view that fits the points. */
  centre?: { latitude: number; longitude: number };
  zoom?: number;
  height?: number;
  /** When set, clicking the map reports a new pin position. */
  onPick?: (position: { latitude: number; longitude: number }) => void;
  /** The pin currently being placed, drawn distinctly from the reference points. */
  pin?: { latitude: number; longitude: number } | null;
}

export function LocationMap({ points, centre, zoom = 5, height = 480, onPick, pin }: LocationMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const layerRef = useRef<LayerGroup | null>(null);
  const pinRef = useRef<Marker | null>(null);
  const [ready, setReady] = useState(false);

  // Leaflet touches `window` at import time, so it is loaded in the browser only.
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const L = await import("leaflet");
      if (cancelled || containerRef.current === null || mapRef.current !== null) return;

      const map = L.map(containerRef.current, { scrollWheelZoom: true }).setView(
        [centre?.latitude ?? 20.5937, centre?.longitude ?? 78.9629],
        zoom,
      );
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        // Required by the OpenStreetMap tile usage policy.
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(map);

      layerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;
      setReady(true);
    })();

    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      layerRef.current = null;
    };
    // Centre and zoom are the initial view only; re-centring on every prop change would fight the user.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Click-to-place.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || map === null || onPick === undefined) return;
    const handler = (event: { latlng: { lat: number; lng: number } }) =>
      onPick({ latitude: event.latlng.lat, longitude: event.latlng.lng });
    map.on("click", handler);
    return () => {
      map.off("click", handler);
    };
  }, [ready, onPick]);

  // Reference points, redrawn when they change.
  useEffect(() => {
    if (!ready || layerRef.current === null) return;
    let cancelled = false;

    void (async () => {
      const L = await import("leaflet");
      const group = layerRef.current;
      if (cancelled || group === null) return;
      group.clearLayers();

      for (const point of points) {
        const colour = LAYER_COLOUR[point.layer];
        const radius = uncertaintyRadius(point);

        // Draw the uncertainty before the marker, so a vague position looks vague.
        if (radius !== null && radius > 50) {
          const circle: Circle = L.circle([point.latitude, point.longitude], {
            radius,
            color: colour,
            weight: 1,
            opacity: 0.4,
            fillOpacity: 0.08,
          });
          circle.addTo(group);
        }

        const marker = L.circleMarker([point.latitude, point.longitude], {
          radius: point.confirmed === true ? 7 : 5,
          color: colour,
          weight: point.confirmed === true ? 3 : 2,
          fillColor: colour,
          fillOpacity: 0.85,
        });
        marker.bindPopup(
          [
            `<strong>${escapeHtml(point.label)}</strong>`,
            point.detail === undefined ? "" : `<br>${escapeHtml(point.detail)}`,
            point.locationSource === undefined ? "" : `<br><em>${escapeHtml(point.locationSource.replace(/_/g, " "))}</em>`,
            radius === null ? "" : `<br>within about ${Math.round(radius)} m`,
            point.confirmed === true ? "<br>confirmed by a person" : "",
          ].join(""),
        );
        marker.addTo(group);
      }

      if (points.length > 0 && centre === undefined && mapRef.current !== null) {
        mapRef.current.fitBounds(
          L.latLngBounds(points.map((point) => [point.latitude, point.longitude] as [number, number])),
          { padding: [30, 30], maxZoom: 14 },
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, points, centre]);

  // The pin being placed.
  useEffect(() => {
    if (!ready || mapRef.current === null) return;
    let cancelled = false;

    void (async () => {
      const L = await import("leaflet");
      if (cancelled || mapRef.current === null) return;
      pinRef.current?.remove();
      pinRef.current = null;
      if (pin === null || pin === undefined) return;

      pinRef.current = L.marker([pin.latitude, pin.longitude], { draggable: onPick !== undefined })
        .addTo(mapRef.current)
        .bindPopup("Placed by hand");

      if (onPick !== undefined) {
        pinRef.current.on("dragend", (event) => {
          const { lat, lng } = (event.target as Marker).getLatLng();
          onPick({ latitude: lat, longitude: lng });
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, pin, onPick]);

  return (
    <div>
      <div
        ref={containerRef}
        style={{ height }}
        className="w-full overflow-hidden rounded-lg border bg-muted"
        role="application"
        aria-label="Map of facilities and counterparties"
      />
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        {(Object.keys(LAYER_COLOUR) as Array<MapPoint["layer"]>).map((layer) => (
          <span key={layer} className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2 rounded-full" style={{ backgroundColor: LAYER_COLOUR[layer] }} />
            {layer.replace(/_/g, " ")}
          </span>
        ))}
        <span>A shaded circle is how far the position may be wrong.</span>
      </div>
    </div>
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character,
  );
}
