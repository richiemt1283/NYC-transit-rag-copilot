import fs from "node:fs/promises";
import path from "node:path";
import AdmZip from "adm-zip";
import { parse } from "csv-parse/sync";

export interface GtfsRoute {
  route_id: string;
  route_short_name: string;
  route_long_name: string;
  route_color: string;
  route_text_color: string;
  route_desc?: string;
}

export interface GtfsStop {
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  location_type?: number;
  parent_station?: string | null;
  borough: string;
  line_ids: string[];
}

export interface GtfsShape {
  shape_id: string;
  route_id: string;
  geometry_geojson: {
    type: "LineString";
    coordinates: [number, number][];
  };
}

interface SeedDataset {
  routes: GtfsRoute[];
  stops: GtfsStop[];
  shapes: Array<{
    shape_id: string;
    route_id: string;
    coordinates: [number, number][];
  }>;
}

export async function loadSeedGtfs(rootDir: string): Promise<{
  routes: GtfsRoute[];
  stops: GtfsStop[];
  shapes: GtfsShape[];
}> {
  const seedPath = path.join(rootDir, "data", "gtfs_seed", "subway_seed.json");
  const raw = await fs.readFile(seedPath, "utf-8");
  const parsed = JSON.parse(raw) as SeedDataset;

  return {
    routes: parsed.routes,
    stops: parsed.stops,
    shapes: parsed.shapes.map((s) => ({
      shape_id: s.shape_id,
      route_id: s.route_id,
      geometry_geojson: {
        type: "LineString",
        coordinates: s.coordinates,
      },
    })),
  };
}

function inferBoroughFromCoords(lat: number, lon: number): string {
  if (lat > 40.809 && lon > -73.935) return "Bronx";
  if (lon > -73.955 && lat > 40.735 && lat <= 40.805) return "Queens";
  if (lat < 40.703 && lon < -74.05) return "Staten Island";
  if (lat < 40.705 && lon >= -74.02) return "Brooklyn";
  if (lon > -73.965 && lat < 40.72) return "Brooklyn";
  return "Manhattan";
}

function simplifyLine(coords: [number, number][], minDeg = 0.00012): [number, number][] {
  if (coords.length <= 2) return coords;
  const round = (n: number) => Math.round(n * 1e5) / 1e5;
  const out: [number, number][] = [[round(coords[0][0]), round(coords[0][1])]];
  let last = coords[0];
  for (let i = 1; i < coords.length - 1; i++) {
    const c = coords[i];
    if (Math.abs(c[0] - last[0]) + Math.abs(c[1] - last[1]) >= minDeg) {
      out.push([round(c[0]), round(c[1])]);
      last = c;
    }
  }
  const end = coords[coords.length - 1];
  out.push([round(end[0]), round(end[1])]);
  return out;
}

/**
 * Downloads and parses MTA's official GTFS Subway static feed (gtfs_subway.zip).
 */
export async function fetchAndParseLiveGtfs(url: string): Promise<{
  routes: GtfsRoute[];
  stops: GtfsStop[];
  shapes: GtfsShape[];
}> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch MTA GTFS zip (${res.status} ${res.statusText})`);
  }
  return parseGtfsZip(Buffer.from(await res.arrayBuffer()));
}

/**
 * Parses a GTFS static zip:
 * - routes.txt             -> routes with official colors
 * - shapes.txt             -> up to 3 representative, simplified shapes per route (longest first;
 *                             extra shapes are kept only if they serve stations the others don't,
 *                             which captures branches such as the A to Far Rockaway / Lefferts)
 * - stops.txt + stop_times -> parent stations with the routes that actually stop there
 *                             (one sampled trip per shape, so express/local patterns are covered)
 */
export function parseGtfsZip(zipBuffer: Buffer): {
  routes: GtfsRoute[];
  stops: GtfsStop[];
  shapes: GtfsShape[];
} {
  const zip = new AdmZip(zipBuffer);
  const readText = (filename: string): string =>
    zip.getEntry(filename)?.getData().toString("utf-8") ?? "";
  const readCsv = (filename: string): Record<string, string>[] => {
    const content = readText(filename);
    if (!content) return [];
    return parse(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      bom: true,
    }) as Record<string, string>[];
  };

  const routesRaw = readCsv("routes.txt");
  const stopsRaw = readCsv("stops.txt");
  const tripsRaw = readCsv("trips.txt");
  const shapesRaw = readCsv("shapes.txt");

  const routes: GtfsRoute[] = routesRaw.map((r) => ({
    route_id: r.route_id,
    route_short_name: r.route_short_name || r.route_id,
    route_long_name: r.route_long_name || "",
    route_color: (r.route_color || "808183").replace(/^#/, ""),
    route_text_color: (r.route_text_color || "FFFFFF").replace(/^#/, ""),
    route_desc: r.route_desc || "",
  }));

  // One representative trip per shape
  const shapeInfo = new Map<string, { route_id: string; trip_id: string }>();
  for (const trip of tripsRaw) {
    if (!trip.shape_id || !trip.route_id || shapeInfo.has(trip.shape_id)) continue;
    shapeInfo.set(trip.shape_id, { route_id: trip.route_id, trip_id: trip.trip_id });
  }
  const tripToShape = new Map<string, string>();
  for (const [shapeId, info] of shapeInfo) tripToShape.set(info.trip_id, shapeId);

  // child platform -> parent station
  const parentOf = new Map<string, string>();
  for (const s of stopsRaw) parentOf.set(s.stop_id, s.parent_station || s.stop_id);

  // Which stations does each sampled trip (shape) serve?
  const shapeStations = new Map<string, Set<string>>();
  const stopTimes = readText("stop_times.txt");
  if (stopTimes) {
    const headerEnd = stopTimes.indexOf("\n");
    const header = stopTimes.slice(0, headerEnd).replace(/\r|\uFEFF/g, "").split(",");
    const tripIdx = header.indexOf("trip_id");
    const stopIdx = header.indexOf("stop_id");
    let pos = headerEnd + 1;
    while (pos < stopTimes.length) {
      let end = stopTimes.indexOf("\n", pos);
      if (end === -1) end = stopTimes.length;
      const line = stopTimes.slice(pos, end);
      pos = end + 1;
      if (!line) continue;
      const cols = line.split(",");
      const shapeId = tripToShape.get(cols[tripIdx]);
      if (!shapeId) continue;
      const stopId = cols[stopIdx]?.trim();
      if (!stopId) continue;
      const set = shapeStations.get(shapeId) ?? new Set<string>();
      set.add(parentOf.get(stopId) ?? stopId);
      shapeStations.set(shapeId, set);
    }
  }

  // Group shape points
  const shapePoints = new Map<string, Array<{ seq: number; coord: [number, number] }>>();
  for (const pt of shapesRaw) {
    if (!shapeInfo.has(pt.shape_id)) continue;
    const lat = Number(pt.shape_pt_lat);
    const lon = Number(pt.shape_pt_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const list = shapePoints.get(pt.shape_id) ?? [];
    list.push({ seq: Number(pt.shape_pt_sequence), coord: [lon, lat] });
    shapePoints.set(pt.shape_id, list);
  }

  // Pick representative shapes per route
  const shapesByRoute = new Map<string, string[]>();
  for (const [shapeId, info] of shapeInfo) {
    if (!shapePoints.has(shapeId)) continue;
    const list = shapesByRoute.get(info.route_id) ?? [];
    list.push(shapeId);
    shapesByRoute.set(info.route_id, list);
  }

  const shapes: GtfsShape[] = [];
  for (const [routeId, ids] of shapesByRoute) {
    ids.sort((a, b) => (shapePoints.get(b)?.length ?? 0) - (shapePoints.get(a)?.length ?? 0));
    const covered = new Set<string>();
    const chosen: string[] = [];
    for (const id of ids) {
      const stations = shapeStations.get(id) ?? new Set<string>();
      let fresh = 0;
      for (const st of stations) if (!covered.has(st)) fresh++;
      if (chosen.length === 0 || (chosen.length < 3 && fresh >= 3)) {
        chosen.push(id);
        for (const st of stations) covered.add(st);
      }
    }
    for (const id of chosen) {
      const pts = shapePoints.get(id)!;
      pts.sort((a, b) => a.seq - b.seq);
      shapes.push({
        shape_id: id,
        route_id: routeId,
        geometry_geojson: {
          type: "LineString",
          coordinates: simplifyLine(pts.map((p) => p.coord)),
        },
      });
    }
  }

  // Routes serving each parent station (union over ALL sampled shapes, not just drawn ones)
  const stationRoutes = new Map<string, Set<string>>();
  for (const [shapeId, stations] of shapeStations) {
    const routeId = shapeInfo.get(shapeId)?.route_id;
    if (!routeId) continue;
    for (const st of stations) {
      const set = stationRoutes.get(st) ?? new Set<string>();
      set.add(routeId);
      stationRoutes.set(st, set);
    }
  }

  const parents = stopsRaw.filter((s) => s.location_type === "1");
  const stationRows = parents.length > 0 ? parents : stopsRaw.filter((s) => !s.parent_station);
  const stops: GtfsStop[] = stationRows
    .filter((s) => stationRoutes.size === 0 || stationRoutes.has(s.stop_id))
    .map((s) => {
      const lat = Number(s.stop_lat);
      const lon = Number(s.stop_lon);
      return {
        stop_id: s.stop_id,
        stop_name: s.stop_name,
        stop_lat: lat,
        stop_lon: lon,
        location_type: Number(s.location_type || 0),
        parent_station: s.parent_station || null,
        borough: inferBoroughFromCoords(lat, lon),
        line_ids: Array.from(stationRoutes.get(s.stop_id) ?? []).sort(),
      };
    });

  return { routes, stops, shapes };
}
