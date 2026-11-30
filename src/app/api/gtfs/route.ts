import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { loadSeedGtfs } from "@/lib/gtfs";

export async function GET() {
  try {
    const [routes, shapes, stops] = await Promise.all([
      query<{
        route_id: string;
        route_short_name: string;
        route_long_name: string;
        route_color: string;
      }>("SELECT route_id, route_short_name, route_long_name, route_color FROM gtfs_routes"),
      query<{
        shape_id: string;
        route_id: string;
        geometry_geojson: { type: "LineString"; coordinates: [number, number][] };
      }>("SELECT shape_id, route_id, geometry_geojson FROM gtfs_shapes"),
      query<{
        stop_id: string;
        stop_name: string;
        stop_lat: number;
        stop_lon: number;
        borough: string;
        line_ids: string[];
      }>("SELECT stop_id, stop_name, stop_lat, stop_lon, borough, line_ids FROM gtfs_stops s\n         WHERE NOT (s.stop_id ~ '[NS]$' AND EXISTS (\n           SELECT 1 FROM gtfs_stops p WHERE p.stop_id = regexp_replace(s.stop_id, '[NS]$', '')))\n         LIMIT 800"),
    ]);

    if (shapes.length > 0 && stops.length > 0) {
      return NextResponse.json({
        source: "postgres",
        routes,
        shapes,
        stops,
      });
    }
  } catch {
    // Fall back to bundled GTFS seed if DB isn't initialized yet
  }

  const seed = await loadSeedGtfs(process.cwd());
  return NextResponse.json({
    source: "seed",
    routes: seed.routes,
    shapes: seed.shapes,
    stops: seed.stops,
  });
}
