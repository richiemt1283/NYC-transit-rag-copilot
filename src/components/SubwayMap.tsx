"use client";

import { useEffect, useMemo, useRef } from "react";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { Crosshair, RotateCcw } from "lucide-react";
import { LineBullet } from "./LineBullet";

export interface GtfsRouteFeature {
  route_id: string;
  route_short_name: string;
  route_color: string;
}

export interface GtfsShapeFeature {
  shape_id: string;
  route_id: string;
  geometry_geojson: {
    type: "LineString";
    coordinates: [number, number][];
  };
}

export interface GtfsStopFeature {
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  borough?: string;
  line_ids: string[];
}

export interface HighlightedStop {
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  line_ids: string[];
}

interface SubwayMapProps {
  routes: GtfsRouteFeature[];
  shapes: GtfsShapeFeature[];
  stops: GtfsStopFeature[];
  highlightedLines: string[];
  highlightedStops: HighlightedStop[];
  loading?: boolean;
}

const HOME_VIEW = { center: [-73.978, 40.748] as [number, number], zoom: 11.2 };
const baseRoute = (id: string) => id.replace(/X$/, "");
const baseStop = (id: string) => id.replace(/[NS]$/, "");
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function SubwayMap({
  routes,
  shapes,
  stops,
  highlightedLines,
  highlightedStops,
  loading,
}: SubwayMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const readyRef = useRef(false);

  const routeColorMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of routes) m.set(r.route_id, `#${r.route_color.replace(/^#/, "")}`);
    return m;
  }, [routes]);

  const hasFocus = highlightedLines.length > 0 || highlightedStops.length > 0;

  const linesGeoJson = useMemo(() => {
    const set = new Set(highlightedLines.map(baseRoute));
    return {
      type: "FeatureCollection" as const,
      features: shapes.map((s) => ({
        type: "Feature" as const,
        properties: {
          shape_id: s.shape_id,
          route_id: s.route_id,
          color: routeColorMap.get(s.route_id) ?? routeColorMap.get(baseRoute(s.route_id)) ?? "#38bdf8",
          highlighted: set.has(baseRoute(s.route_id)) ? 1 : 0,
          dim: hasFocus && !set.has(baseRoute(s.route_id)) ? 1 : 0,
        },
        geometry: s.geometry_geojson,
      })),
    };
  }, [shapes, routeColorMap, highlightedLines, hasFocus]);

  const stopsGeoJson = useMemo(() => {
    const hl = new Set(highlightedStops.map((s) => baseStop(s.stop_id)));
    const lineSet = new Set(highlightedLines.map(baseRoute));
    const features = stops.map((s) => {
      const isHl = hl.has(baseStop(s.stop_id));
      const onLine = s.line_ids.some((l) => lineSet.has(baseRoute(l)));
      return {
        type: "Feature" as const,
        properties: {
          stop_id: s.stop_id,
          stop_name: s.stop_name.split(" (")[0],
          lines: s.line_ids.join(", "),
          highlighted: isHl ? 1 : 0,
          onLine: onLine ? 1 : 0,
          dim: hasFocus && !isHl && !onLine ? 1 : 0,
        },
        geometry: { type: "Point" as const, coordinates: [s.stop_lon, s.stop_lat] },
      };
    });
    // Highlighted stops that aren't in the stops table payload (e.g. platform IDs) still get drawn
    const known = new Set(stops.map((s) => baseStop(s.stop_id)));
    for (const h of highlightedStops) {
      if (known.has(baseStop(h.stop_id))) continue;
      features.push({
        type: "Feature" as const,
        properties: {
          stop_id: h.stop_id,
          stop_name: h.stop_name.split(" (")[0],
          lines: h.line_ids.join(", "),
          highlighted: 1,
          onLine: 1,
          dim: 0,
        },
        geometry: { type: "Point" as const, coordinates: [h.stop_lon, h.stop_lat] },
      });
    }
    return { type: "FeatureCollection" as const, features };
  }, [stops, highlightedStops, highlightedLines, hasFocus]);

  // Latest data for the load handler without re-creating the map
  const latest = useRef({ linesGeoJson, stopsGeoJson });
  latest.current = { linesGeoJson, stopsGeoJson };

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: {
        version: 8,
        glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
        sources: {
          osm: {
            type: "raster",
            tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
            tileSize: 256,
            maxzoom: 19,
            attribution: "&copy; OpenStreetMap contributors",
          },
        },
        layers: [
          {
            id: "osm-dark-base",
            type: "raster",
            source: "osm",
            paint: {
              "raster-brightness-max": 0.3,
              "raster-saturation": -0.9,
              "raster-contrast": 0.2,
            },
          },
        ],
      },
      center: HOME_VIEW.center,
      zoom: HOME_VIEW.zoom,
      attributionControl: { compact: true },
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");

    map.on("load", () => {
      map.addSource("subway-lines", { type: "geojson", data: latest.current.linesGeoJson });
      map.addSource("subway-stops", { type: "geojson", data: latest.current.stopsGeoJson });

      map.addLayer({
        id: "subway-lines-glow",
        type: "line",
        source: "subway-lines",
        paint: {
          "line-color": ["get", "color"],
          "line-width": ["case", ["==", ["get", "highlighted"], 1], 11, 0],
          "line-opacity": 0.3,
          "line-blur": 5,
        },
      });
      map.addLayer({
        id: "subway-lines-core",
        type: "line",
        source: "subway-lines",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": ["case", ["==", ["get", "highlighted"], 1], 4.5, 2.2],
          "line-opacity": [
            "case",
            ["==", ["get", "highlighted"], 1],
            1,
            ["==", ["get", "dim"], 1],
            0.16,
            0.6,
          ],
        },
      });
      map.addLayer({
        id: "subway-stops-halo",
        type: "circle",
        source: "subway-stops",
        filter: ["==", ["get", "highlighted"], 1],
        paint: {
          "circle-radius": 15,
          "circle-color": "#facc15",
          "circle-opacity": 0.22,
          "circle-blur": 0.6,
        },
      });
      map.addLayer({
        id: "subway-stops-circle",
        type: "circle",
        source: "subway-stops",
        paint: {
          "circle-radius": [
            "case",
            ["==", ["get", "highlighted"], 1],
            7,
            ["==", ["get", "onLine"], 1],
            4,
            3,
          ],
          "circle-color": ["case", ["==", ["get", "highlighted"], 1], "#facc15", "#e2e8f0"],
          "circle-opacity": ["case", ["==", ["get", "dim"], 1], 0.35, 1],
          "circle-stroke-width": ["case", ["==", ["get", "highlighted"], 1], 2, 1],
          "circle-stroke-color": "#0b1019",
        },
      });
      map.addLayer({
        id: "subway-stops-labels",
        type: "symbol",
        source: "subway-stops",
        filter: ["==", ["get", "highlighted"], 1],
        layout: {
          "text-field": ["get", "stop_name"],
          "text-font": ["Open Sans Semibold"],
          "text-size": 12,
          "text-offset": [0, 1.3],
          "text-anchor": "top",
          "text-allow-overlap": false,
        },
        paint: {
          "text-color": "#fef9c3",
          "text-halo-color": "#0b1019",
          "text-halo-width": 1.6,
        },
      });

      map.on("mouseenter", "subway-stops-circle", () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", "subway-stops-circle", () => (map.getCanvas().style.cursor = ""));
      map.on("click", "subway-stops-circle", (e) => {
        const f = e.features?.[0];
        if (!f || f.geometry.type !== "Point") return;
        const p = f.properties as { stop_name: string; stop_id: string; lines: string };
        new maplibregl.Popup({ closeButton: false, offset: 10, className: "nyc-popup" })
          .setLngLat(f.geometry.coordinates as [number, number])
          .setHTML(
            `<div class="nyc-popup-body"><strong>${esc(p.stop_name)}</strong>` +
              `<span>GTFS ID <code>${esc(p.stop_id)}</code></span>` +
              `<span>Lines ${esc(p.lines || "—")}</span></div>`
          )
          .addTo(map);
      });

      readyRef.current = true;
    });

    mapRef.current = map;

    const ro = new ResizeObserver(() => map.resize());
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      readyRef.current = false;
    };
  }, []);

  // Push data updates
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    (map.getSource("subway-lines") as maplibregl.GeoJSONSource | undefined)?.setData(linesGeoJson);
    (map.getSource("subway-stops") as maplibregl.GeoJSONSource | undefined)?.setData(stopsGeoJson);
  }, [linesGeoJson, stopsGeoJson]);

  // The first data push can race the map's load event
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const onLoad = () => {
      (map.getSource("subway-lines") as maplibregl.GeoJSONSource | undefined)?.setData(linesGeoJson);
      (map.getSource("subway-stops") as maplibregl.GeoJSONSource | undefined)?.setData(stopsGeoJson);
    };
    if (readyRef.current) onLoad();
    else map.once("load", onLoad);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shapes.length, stops.length]);

  // Auto-focus: fit to highlighted stations, else to highlighted line geometry
  const focusKey = `${highlightedStops.map((s) => s.stop_id).join("|")}#${highlightedLines.join(",")}`;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !hasFocus) return;

    const run = () => {
      const bounds = new maplibregl.LngLatBounds();
      let count = 0;
      for (const st of highlightedStops) {
        bounds.extend([st.stop_lon, st.stop_lat]);
        count++;
      }
      if (count === 0) {
        const set = new Set(highlightedLines.map(baseRoute));
        for (const sh of shapes) {
          if (!set.has(baseRoute(sh.route_id))) continue;
          for (const c of sh.geometry_geojson.coordinates) {
            bounds.extend(c);
            count++;
          }
        }
      }
      if (count === 0) return;
      if (count === 1) {
        const st = highlightedStops[0];
        map.flyTo({ center: [st.stop_lon, st.stop_lat], zoom: 14, duration: 1000 });
      } else {
        map.fitBounds(bounds, {
          padding: { top: 100, bottom: 120, left: 70, right: 70 },
          maxZoom: 14,
          duration: 1100,
        });
      }
    };
    if (readyRef.current) run();
    else map.once("load", run);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, shapes.length]);

  function resetView() {
    mapRef.current?.flyTo({ ...HOME_VIEW, duration: 900 });
  }

  function flyToStop(st: HighlightedStop) {
    mapRef.current?.flyTo({ center: [st.stop_lon, st.stop_lat], zoom: 14.5, duration: 900 });
  }

  const legendLines = Array.from(new Set(highlightedLines.map(baseRoute)));

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#0a0f16]">
      <div ref={containerRef} className="h-full w-full" />

      {/* Top-left legend */}
      <div className="pointer-events-none absolute left-4 top-4 flex max-w-[calc(100%-6rem)] flex-wrap items-center gap-2.5 rounded-xl border border-white/10 bg-[#0b1019]/85 px-3.5 py-2.5 shadow-xl backdrop-blur-md">
        <span className="text-xs font-semibold tracking-wide text-slate-100">NYC Subway Network</span>
        {legendLines.length > 0 ? (
          <>
            <span className="h-3.5 w-px bg-white/15" />
            <span className="text-[11px] text-slate-400">Grounded lines</span>
            <span className="flex gap-1">
              {legendLines.map((l) => (
                <LineBullet key={l} line={l} size={18} />
              ))}
            </span>
          </>
        ) : (
          <span className="text-[11px] text-slate-400">
            {loading ? "Locating cited stations…" : "Click a station for its GTFS ID"}
          </span>
        )}
      </div>

      {/* Reset */}
      <button
        type="button"
        onClick={resetView}
        title="Reset view"
        className="absolute right-[10px] top-[84px] flex h-[29px] w-[29px] items-center justify-center rounded bg-white text-slate-700 shadow transition hover:bg-slate-100"
      >
        <RotateCcw className="h-3.5 w-3.5" />
      </button>

      {/* Bottom: focused hubs */}
      {highlightedStops.length > 0 && (
        <div className="absolute inset-x-4 bottom-4 rounded-xl border border-white/10 bg-[#0b1019]/88 p-3 shadow-xl backdrop-blur-md">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
            <Crosshair className="h-3.5 w-3.5" />
            Referenced stations
          </div>
          <div className="flex flex-wrap gap-1.5">
            {highlightedStops.slice(0, 8).map((st) => (
              <button
                key={st.stop_id}
                type="button"
                onClick={() => flyToStop(st)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1 text-xs text-slate-200 transition hover:border-amber-300/50 hover:bg-amber-300/10"
              >
                {st.stop_name.split(" (")[0]}
                <code className="font-mono text-[10px] text-sky-300">{st.stop_id}</code>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
