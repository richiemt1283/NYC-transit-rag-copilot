-- NYC Transit RAG Copilot - PostgreSQL Schema (pgvector + tsvector Hybrid Search + GTFS)
-- Requires PostgreSQL 16+ with pgvector extension

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- array_to_string is only STABLE, which Postgres rejects in generated columns.
-- This wrapper is safe for text[] + literal delimiter.
CREATE OR REPLACE FUNCTION immutable_array_to_string(arr text[], delim text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT array_to_string(arr, delim) $$;

-- 1. Source Documents Registry
CREATE TABLE IF NOT EXISTS rag_documents (
  doc_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('sop', 'incident', 'station_profile', 'gtfs_stop')),
  source_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Structure-Aware Chunks with Dual Dense (pgvector) + Sparse (tsvector) Indexing
CREATE TABLE IF NOT EXISTS rag_chunks (
  id BIGSERIAL PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES rag_documents(doc_id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  citation_code TEXT NOT NULL,
  section_title TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('sop', 'incident', 'station_profile', 'gtfs_stop')),
  line_ids TEXT[] NOT NULL DEFAULT '{}',
  station_ids TEXT[] NOT NULL DEFAULT '{}',
  boroughs TEXT[] NOT NULL DEFAULT '{}',
  contextual_header TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  embedding vector(1536),
  fts tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(citation_code, '') || ' ' || coalesce(section_title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(contextual_header, '') || ' ' || immutable_array_to_string(line_ids, ' ') || ' ' || immutable_array_to_string(station_ids, ' ')), 'B') ||
    setweight(to_tsvector('english', content), 'C')
  ) STORED,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (doc_id, chunk_index)
);

-- Vector HNSW index (cosine distance)
CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedding_hnsw
  ON rag_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- Full-text GIN index for BM25-style ts_rank_cd retrieval
CREATE INDEX IF NOT EXISTS idx_rag_chunks_fts
  ON rag_chunks USING gin (fts);

-- Metadata filtering GIN / B-tree indexes
CREATE INDEX IF NOT EXISTS idx_rag_chunks_line_ids ON rag_chunks USING gin (line_ids);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_station_ids ON rag_chunks USING gin (station_ids);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_boroughs ON rag_chunks USING gin (boroughs);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc_type ON rag_chunks (doc_type);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_citation_code ON rag_chunks (citation_code);

-- 3. MTA GTFS Static Tables (for MapLibre GL grounding & station lookup)
CREATE TABLE IF NOT EXISTS gtfs_routes (
  route_id TEXT PRIMARY KEY,
  route_short_name TEXT NOT NULL,
  route_long_name TEXT NOT NULL DEFAULT '',
  route_color TEXT NOT NULL DEFAULT '808183',
  route_text_color TEXT NOT NULL DEFAULT 'FFFFFF',
  route_desc TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS gtfs_stops (
  stop_id TEXT PRIMARY KEY,
  stop_name TEXT NOT NULL,
  stop_lat DOUBLE PRECISION NOT NULL,
  stop_lon DOUBLE PRECISION NOT NULL,
  location_type INTEGER NOT NULL DEFAULT 0,
  parent_station TEXT,
  borough TEXT NOT NULL DEFAULT 'Unknown',
  line_ids TEXT[] NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_gtfs_stops_name_trgm ON gtfs_stops USING gin (stop_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_gtfs_stops_parent ON gtfs_stops (parent_station);

CREATE TABLE IF NOT EXISTS gtfs_shapes (
  shape_id TEXT PRIMARY KEY,
  route_id TEXT NOT NULL,
  geometry_geojson JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gtfs_shapes_route_id ON gtfs_shapes (route_id);

-- 4. Hybrid Search SQL Function (Reciprocal Rank Fusion: Dense Vector + Sparse Full-Text + Exact Identifier Boost)
CREATE OR REPLACE FUNCTION hybrid_search_chunks(
  query_text TEXT,
  query_embedding vector(1536),
  match_count INTEGER DEFAULT 15,
  filter_line_ids TEXT[] DEFAULT NULL,
  filter_boroughs TEXT[] DEFAULT NULL,
  filter_doc_type TEXT DEFAULT NULL,
  rrf_k INTEGER DEFAULT 60,
  vector_weight DOUBLE PRECISION DEFAULT 0.55,
  bm25_weight DOUBLE PRECISION DEFAULT 0.45
)
RETURNS TABLE (
  id BIGINT,
  doc_id TEXT,
  chunk_index INTEGER,
  citation_code TEXT,
  section_title TEXT,
  doc_type TEXT,
  line_ids TEXT[],
  station_ids TEXT[],
  boroughs TEXT[],
  contextual_header TEXT,
  content TEXT,
  metadata JSONB,
  vector_score DOUBLE PRECISION,
  bm25_score DOUBLE PRECISION,
  hybrid_score DOUBLE PRECISION
)
LANGUAGE sql
STABLE
AS $$
  WITH filtered AS (
    SELECT c.*
    FROM rag_chunks c
    WHERE
      (filter_line_ids IS NULL OR cardinality(filter_line_ids) = 0 OR c.line_ids && filter_line_ids)
      AND (filter_boroughs IS NULL OR cardinality(filter_boroughs) = 0 OR c.boroughs && filter_boroughs)
      AND (filter_doc_type IS NULL OR filter_doc_type = '' OR c.doc_type = filter_doc_type)
  ),
  vector_candidates AS (
    SELECT
      f.id,
      (1.0 - (f.embedding <=> query_embedding))::DOUBLE PRECISION AS vec_sim,
      ROW_NUMBER() OVER (ORDER BY f.embedding <=> query_embedding ASC) AS vec_rank
    FROM filtered f
    WHERE f.embedding IS NOT NULL
    ORDER BY f.embedding <=> query_embedding ASC
    LIMIT GREATEST(match_count * 3, 40)
  ),
  ts_q AS (
    SELECT
      NULLIF(
        plainto_tsquery('english', query_text)::text,
        ''
      )::tsquery AS q_plain,
      websearch_to_tsquery('english', query_text) AS q_web
  ),
  bm25_candidates AS (
    SELECT
      f.id,
      ts_rank_cd(
        f.fts,
        COALESCE(NULLIF(t.q_web::text, '')::tsquery, t.q_plain),
        32
      )::DOUBLE PRECISION AS text_rank,
      ROW_NUMBER() OVER (
        ORDER BY ts_rank_cd(
          f.fts,
          COALESCE(NULLIF(t.q_web::text, '')::tsquery, t.q_plain),
          32
        ) DESC
      ) AS bm25_rank
    FROM filtered f, ts_q t
    WHERE COALESCE(NULLIF(t.q_web::text, '')::tsquery, t.q_plain) IS NOT NULL
      AND f.fts @@ COALESCE(NULLIF(t.q_web::text, '')::tsquery, t.q_plain)
    ORDER BY text_rank DESC
    LIMIT GREATEST(match_count * 3, 40)
  ),
  fused AS (
    SELECT
      COALESCE(v.id, b.id) AS chunk_id,
      COALESCE(v.vec_sim, 0.0) AS vector_score,
      COALESCE(b.text_rank, 0.0) AS bm25_score,
      (
        COALESCE(vector_weight / (rrf_k + v.vec_rank), 0.0) +
        COALESCE(bm25_weight / (rrf_k + b.bm25_rank), 0.0)
      ) AS rrf_score
    FROM vector_candidates v
    FULL OUTER JOIN bm25_candidates b ON v.id = b.id
  )
  SELECT
    c.id,
    c.doc_id,
    c.chunk_index,
    c.citation_code,
    c.section_title,
    c.doc_type,
    c.line_ids,
    c.station_ids,
    c.boroughs,
    c.contextual_header,
    c.content,
    c.metadata,
    fused.vector_score,
    fused.bm25_score,
    fused.rrf_score AS hybrid_score
  FROM fused
  JOIN rag_chunks c ON c.id = fused.chunk_id
  ORDER BY fused.rrf_score DESC
  LIMIT match_count;
$$;
