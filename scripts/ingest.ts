import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { formatPgVector, getPool } from "../src/lib/db";
import { embedBatch } from "../src/lib/llm";
import {
  chunkIncidentRecord,
  chunkMarkdownSop,
  type IncidentRecord,
  type ParsedChunk,
} from "../src/lib/chunker";
import { fetchAndParseLiveGtfs, loadSeedGtfs } from "../src/lib/gtfs";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

async function upsertGtfsData(useLiveGtfs: boolean) {
  const pool = getPool();
  const rootDir = process.cwd();
  const gtfsUrl =
    process.env.MTA_GTFS_STATIC_URL ??
    "https://rrgtfsfeeds.s3.amazonaws.com/gtfs_subway.zip";

  let gtfs = await loadSeedGtfs(rootDir);
  let liveLoaded = false;
  if (useLiveGtfs) {
    console.log(`Downloading official MTA GTFS static feed from ${gtfsUrl}...`);
    try {
      gtfs = await fetchAndParseLiveGtfs(gtfsUrl);
      liveLoaded = true;
      console.log(
        `Parsed live MTA GTFS: ${gtfs.routes.length} routes, ${gtfs.stops.length} stations, ${gtfs.shapes.length} shapes.`
      );
    } catch (err) {
      console.warn(
        "Live GTFS fetch failed; falling back to curated seed GTFS:",
        err instanceof Error ? err.message : err
      );
    }
  } else {
    console.log(
      `Loaded curated seed GTFS (${gtfs.routes.length} routes, ${gtfs.stops.length} stations, ${gtfs.shapes.length} shapes). Pass --live-gtfs to download full MTA feed.`
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const r of gtfs.routes) {
      await client.query(
        `INSERT INTO gtfs_routes (route_id, route_short_name, route_long_name, route_color, route_text_color, route_desc)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (route_id) DO UPDATE SET
           route_short_name = EXCLUDED.route_short_name,
           route_long_name = EXCLUDED.route_long_name,
           route_color = EXCLUDED.route_color,
           route_text_color = EXCLUDED.route_text_color`,
        [
          r.route_id,
          r.route_short_name,
          r.route_long_name,
          r.route_color,
          r.route_text_color,
          r.route_desc ?? "",
        ]
      );
    }

    for (const s of gtfs.stops) {
      await client.query(
        `INSERT INTO gtfs_stops (stop_id, stop_name, stop_lat, stop_lon, location_type, parent_station, borough, line_ids)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (stop_id) DO UPDATE SET
           stop_name = EXCLUDED.stop_name,
           stop_lat = EXCLUDED.stop_lat,
           stop_lon = EXCLUDED.stop_lon,
           borough = EXCLUDED.borough,
           line_ids = CASE WHEN cardinality(EXCLUDED.line_ids) > 0 THEN EXCLUDED.line_ids ELSE gtfs_stops.line_ids END`,
        [
          s.stop_id,
          s.stop_name,
          s.stop_lat,
          s.stop_lon,
          s.location_type ?? 0,
          s.parent_station ?? null,
          s.borough,
          s.line_ids,
        ]
      );
    }

    // Live feed shape_ids differ from the seed's; drop stale seed geometry so lines aren't drawn twice
    if (liveLoaded) await client.query("DELETE FROM gtfs_shapes");

    for (const sh of gtfs.shapes) {
      await client.query(
        `INSERT INTO gtfs_shapes (shape_id, route_id, geometry_geojson)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (shape_id) DO UPDATE SET
           route_id = EXCLUDED.route_id,
           geometry_geojson = EXCLUDED.geometry_geojson`,
        [sh.shape_id, sh.route_id, JSON.stringify(sh.geometry_geojson)]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

let FORCE_REINGEST = false;

async function ingestDocumentChunks(
  docId: string,
  title: string,
  docType: ParsedChunk["docType"],
  sourcePath: string,
  contentHash: string,
  docMetadata: Record<string, unknown>,
  chunks: ParsedChunk[],
  skipEmbeddings: boolean
) {
  const pool = getPool();

  const existing = await pool.query<{ content_hash: string }>(
    "SELECT content_hash FROM rag_documents WHERE doc_id = $1",
    [docId]
  );
  if (!FORCE_REINGEST && existing.rows[0]?.content_hash === contentHash) {
    console.log(`  [skip] ${docId} unchanged`);
    return 0;
  }

  let embeddings: (number[] | null)[] = chunks.map(() => null);
  if (!skipEmbeddings && chunks.length > 0) {
    const inputs = chunks.map((c) => `${c.contextualHeader}\n\n${c.content}`);
    embeddings = await embedBatch(inputs);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO rag_documents (doc_id, title, doc_type, source_path, content_hash, metadata, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
       ON CONFLICT (doc_id) DO UPDATE SET
         title = EXCLUDED.title,
         doc_type = EXCLUDED.doc_type,
         source_path = EXCLUDED.source_path,
         content_hash = EXCLUDED.content_hash,
         metadata = EXCLUDED.metadata,
         updated_at = NOW()`,
      [docId, title, docType, sourcePath, contentHash, JSON.stringify(docMetadata)]
    );

    await client.query("DELETE FROM rag_chunks WHERE doc_id = $1", [docId]);

    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i];
      const emb = embeddings[i];
      await client.query(
        `INSERT INTO rag_chunks (
           doc_id, chunk_index, citation_code, section_title, doc_type,
           line_ids, station_ids, boroughs, contextual_header, content,
           token_estimate, embedding, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::vector, $13::jsonb)`,
        [
          ch.docId,
          ch.chunkIndex,
          ch.citationCode,
          ch.sectionTitle,
          ch.docType,
          ch.lineIds,
          ch.stationIds,
          ch.boroughs,
          ch.contextualHeader,
          ch.content,
          ch.tokenEstimate,
          emb ? formatPgVector(emb) : null,
          JSON.stringify(ch.metadata),
        ]
      );
    }

    await client.query("COMMIT");
    console.log(`  [ok] ${docId} -> ${chunks.length} chunk(s)`);
    return chunks.length;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const useLiveGtfs = args.has("--live-gtfs");
  const skipEmbeddings = args.has("--no-embed");
  FORCE_REINGEST = args.has("--force");

  await upsertGtfsData(useLiveGtfs);

  const sopsDir = path.join(process.cwd(), "data", "sops");
  const sopFiles = (await fs.readdir(sopsDir)).filter((f) => f.endsWith(".md"));

  let totalChunks = 0;
  console.log(`\nIngesting ${sopFiles.length} NYC Subway Operational SOPs...`);
  for (const file of sopFiles) {
    const fullPath = path.join(sopsDir, file);
    const raw = await fs.readFile(fullPath, "utf-8");
    const parsed = chunkMarkdownSop(raw);
    totalChunks += await ingestDocumentChunks(
      parsed.docId,
      parsed.title,
      parsed.docType,
      `data/sops/${file}`,
      sha256(raw),
      parsed.metadata,
      parsed.chunks,
      skipEmbeddings
    );
  }

  const incidentsPath = path.join(
    process.cwd(),
    "data",
    "incidents",
    "mta_delay_incidents.json"
  );
  const rawIncidents = await fs.readFile(incidentsPath, "utf-8");
  const incidents = JSON.parse(rawIncidents) as IncidentRecord[];

  console.log(`\nIngesting ${incidents.length} historical MTA delay incidents...`);
  for (const inc of incidents) {
    const chunk = chunkIncidentRecord(inc);
    totalChunks += await ingestDocumentChunks(
      inc.incident_id,
      chunk.title,
      "incident",
      "data/incidents/mta_delay_incidents.json",
      sha256(JSON.stringify(inc)),
      chunk.metadata,
      [chunk],
      skipEmbeddings
    );
  }

  console.log(
    `\nIngestion complete. Total chunks upserted: ${totalChunks}${
      skipEmbeddings ? " (BM25/tsvector-only mode; embeddings skipped)" : ""
    }.`
  );

  await getPool().end();
}

main().catch((err) => {
  console.error("Ingestion failed:", err);
  process.exit(1);
});
