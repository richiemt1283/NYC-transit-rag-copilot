import { z } from "zod";
import { formatPgVector, query } from "./db";
import { embedText, generateCompletion } from "./llm";

export interface RetrievalFilter {
  lineIds?: string[];
  boroughs?: string[];
  docType?: "sop" | "incident" | "station_profile" | "gtfs_stop" | "";
}

export interface RetrievedChunk {
  id: number;
  doc_id: string;
  chunk_index: number;
  citation_code: string;
  section_title: string;
  doc_type: string;
  line_ids: string[];
  station_ids: string[];
  boroughs: string[];
  contextual_header: string;
  content: string;
  metadata: Record<string, unknown>;
  vector_score: number;
  bm25_score: number;
  hybrid_score: number;
  rerank_score?: number;
}

export type RerankMethod = "cohere" | "llm" | "rrf-fallback";

export interface MapGroundingTarget {
  lineIds: string[];
  stationIds: string[];
  stops: Array<{
    stop_id: string;
    stop_name: string;
    stop_lat: number;
    stop_lon: number;
    line_ids: string[];
  }>;
}

export interface CopilotResponse {
  answer: string;
  abstained: boolean;
  citations: Array<{
    citationCode: string;
    sectionTitle: string;
    docType: string;
    lineIds: string[];
    stationIds: string[];
    hybridScore: number;
    rerankScore: number;
    excerpt: string;
    content: string;
  }>;
  mapGrounding: MapGroundingTarget;
  trace: {
    retrievalMs: number;
    rerankMs: number;
    generationMs: number;
    totalMs: number;
    rerankMethod: RerankMethod;
    candidateCount: number;
    selectedCount: number;
  };
}

const RerankSchema = z.object({
  ranked: z.array(
    z.object({
      id: z.number(),
      score: z.number().min(0).max(10),
    })
  ),
});

/**
 * Runs Hybrid Search (pgvector cosine + PostgreSQL tsvector RRF) with optional metadata filters.
 */
export async function hybridSearch(
  queryText: string,
  filters: RetrievalFilter = {},
  matchCount = 14
): Promise<RetrievedChunk[]> {
  const queryEmbedding = await embedText(queryText);

  const rows = await query<RetrievedChunk>(
    `SELECT * FROM hybrid_search_chunks(
       $1::text,
       $2::vector,
       $3::integer,
       $4::text[],
       $5::text[],
       $6::text
     )`,
    [
      queryText,
      formatPgVector(queryEmbedding),
      matchCount,
      filters.lineIds && filters.lineIds.length > 0 ? filters.lineIds : null,
      filters.boroughs && filters.boroughs.length > 0 ? filters.boroughs : null,
      filters.docType ? filters.docType : null,
    ]
  );

  return rows;
}

/**
 * Listwise LLM cross-encoder style reranker to reorder top RRF candidates
 * based on exact operational relevance (line, GTFS stop ID, SOP section match).
 */
const COHERE_RERANK_MODEL = process.env.COHERE_RERANK_MODEL ?? "rerank-v3.5";

// Minimum top-1 relevance (0-10 scale) required before we let the LLM answer.
// Calibrate against the eval harness (`npm run eval`) before trusting these numbers.
const ABSTAIN_THRESHOLD: Record<RerankMethod, number> = {
  cohere: 2.0,
  llm: 2.5,
  "rrf-fallback": 0, // RRF scores aren't on the 0-10 scale; never abstain on them
};

/** True cross-encoder reranking via Cohere Rerank (set COHERE_API_KEY). */
async function rerankWithCohere(
  queryText: string,
  candidates: RetrievedChunk[],
  topK: number
): Promise<RetrievedChunk[]> {
  const res = await fetch("https://api.cohere.com/v2/rerank", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.COHERE_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      model: COHERE_RERANK_MODEL,
      query: queryText,
      documents: candidates.map((c) => `${c.contextual_header}\n${c.content}`.slice(0, 3500)),
      top_n: Math.min(topK, candidates.length),
    }),
  });
  if (!res.ok) {
    throw new Error(`Cohere rerank failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const data = (await res.json()) as {
    results: Array<{ index: number; relevance_score: number }>;
  };
  return data.results
    .filter((r) => candidates[r.index])
    .map((r) => ({ ...candidates[r.index], rerank_score: r.relevance_score * 10 }));
}

/** Listwise LLM reranking (Gemini/OpenAI): scores every candidate 0-10 in one call. */
async function rerankWithLlm(
  queryText: string,
  candidates: RetrievedChunk[],
  topK: number
): Promise<RetrievedChunk[]> {
  const candidateDigest = candidates.map((c) => ({
    id: Number(c.id),
    citation: c.citation_code,
    lines: c.line_ids,
    stations: c.station_ids,
    header: c.contextual_header,
    snippet: c.content.slice(0, 1500),
  }));

  const raw = await generateCompletion({
    systemPrompt:
      "You are a precision transit retrieval reranker. Score each candidate chunk from 0 to 10 for how directly it answers the NYC Subway operational query. Prioritize exact subway line, GTFS stop ID, and SOP section matches. Output JSON: {\"ranked\": [{\"id\": number, \"score\": number}]}.",
    userPrompt: `Query: ${queryText}\n\nCandidates:\n${JSON.stringify(candidateDigest, null, 2)}`,
    temperature: 0,
    jsonMode: true,
  });

  const parsed = RerankSchema.parse(JSON.parse(raw));
  const scoreMap = new Map(parsed.ranked.map((item) => [item.id, item.score]));
  return [...candidates]
    .map((c) => ({ ...c, rerank_score: scoreMap.get(Number(c.id)) ?? c.hybrid_score * 50 }))
    .sort((a, b) => (b.rerank_score ?? 0) - (a.rerank_score ?? 0))
    .slice(0, topK);
}

export async function rerankChunks(
  queryText: string,
  candidates: RetrievedChunk[],
  topK = 5
): Promise<{ chunks: RetrievedChunk[]; method: RerankMethod }> {
  const rrfOrder = (list: RetrievedChunk[]) =>
    list.slice(0, topK).map((c) => ({ ...c, rerank_score: c.hybrid_score * 100 }));

  if (candidates.length === 0) return { chunks: [], method: "rrf-fallback" };
  if (candidates.length <= 2) return { chunks: rrfOrder(candidates), method: "rrf-fallback" };

  const preferLlm = process.env.RERANKER?.toLowerCase() === "llm";
  if (process.env.COHERE_API_KEY && !preferLlm) {
    try {
      return { chunks: await rerankWithCohere(queryText, candidates, topK), method: "cohere" };
    } catch (err) {
      console.error("[rerank] Cohere failed, trying LLM reranker:", err);
    }
  }

  try {
    return { chunks: await rerankWithLlm(queryText, candidates, topK), method: "llm" };
  } catch (err) {
    console.error("[rerank] LLM reranker failed, falling back to RRF order:", err);
    return { chunks: rrfOrder(candidates), method: "rrf-fallback" };
  }
}

async function resolveMapGrounding(
  chunks: RetrievedChunk[],
  answerText: string
): Promise<MapGroundingTarget> {
  const lineSet = new Set<string>();
  const stationSet = new Set<string>();

  for (const ch of chunks) {
    for (const l of ch.line_ids) lineSet.add(l);
    for (const s of ch.station_ids) {
      stationSet.add(s);
      // Also normalize directional GTFS stop IDs (631S -> 631) to match parent station coordinates
      stationSet.add(s.replace(/[NS]$/, ""));
    }
  }

  const stationIds = Array.from(stationSet);
  const stops =
    stationIds.length > 0
      ? await query<{
          stop_id: string;
          stop_name: string;
          stop_lat: number;
          stop_lon: number;
          line_ids: string[];
        }>(
          `SELECT stop_id, stop_name, stop_lat, stop_lon, line_ids
           FROM gtfs_stops
           WHERE stop_id = ANY($1::text[])
              OR parent_station = ANY($1::text[])
           LIMIT 25`,
          [stationIds]
        )
      : [];

  // Prefer stops explicitly mentioned by name in the answer or top chunk
  const prioritizedStops = stops.sort((a, b) => {
    const aHit = answerText.toLowerCase().includes(a.stop_name.split(" (")[0].toLowerCase()) ? 1 : 0;
    const bHit = answerText.toLowerCase().includes(b.stop_name.split(" (")[0].toLowerCase()) ? 1 : 0;
    return bHit - aHit;
  });

  return {
    lineIds: Array.from(lineSet),
    stationIds,
    stops: prioritizedStops,
  };
}

const SYSTEM_PROMPT = `You are the NYC Transit Rail Control Center (RCC) Operational Intelligence Copilot.
Answer the dispatcher's question using ONLY the provided retrieved MTA Standard Operating Procedures (SOPs) and historical incident records.

STRICT GROUNDING & ABSTENTION RULES:
1. Every factual claim, speed restriction, track number, GTFS stop ID, or protocol step MUST be followed by an inline citation in exact bracket format, e.g. [MTA-SOP-SIGNAL-04, §3.1] or [MTA-INC-2024-0814].
2. Never invent subway line behaviors, signal rules, track numbers, phone numbers, or procedures not explicitly stated in the retrieved context.
3. If the retrieved context does not contain enough evidence to answer the question (or asks about an unsupported agency/topic like NJ Transit, LIRR, Metro-North, or non-transit trivia), abstain clearly by starting with:
   "INSUFFICIENT EVIDENCE IN INDEXED MTA CORPUS:" followed by what is missing and which lines/SOPs ARE covered.
4. Keep operational guidance crisp, numbered, and dispatcher-ready.`;

export async function runCopilotQuery(
  question: string,
  filters: RetrievalFilter = {}
): Promise<CopilotResponse> {
  const t0 = Date.now();
  const candidates = await hybridSearch(question, filters, 10);
  const t1 = Date.now();

  const { chunks: selected, method: rerankMethod } = await rerankChunks(question, candidates, 5);
  const t2 = Date.now();

  const maxRerank = selected[0]?.rerank_score ?? 0;
  let answer = "";
  let abstained = false;

  if (selected.length === 0 || maxRerank < ABSTAIN_THRESHOLD[rerankMethod]) {
    abstained = true;
    answer =
      "INSUFFICIENT EVIDENCE IN INDEXED MTA CORPUS: No sufficiently relevant NYC Subway SOP section or historical delay incident matched your query. Verify line filters or expand the indexed SOP corpus before taking operational action.";
  } else {
    const contextBlock = selected
      .map(
        (c, idx) =>
          `--- SOURCE ${idx + 1}: [${c.citation_code}] (${c.doc_type.toUpperCase()}) ---\n${c.contextual_header}\n${c.content}`
      )
      .join("\n\n");

    answer = await generateCompletion({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: `Dispatcher Query: ${question}\n\nRetrieved MTA Context:\n${contextBlock}`,
      temperature: 0.1,
    });

    if (answer.trim().startsWith("INSUFFICIENT EVIDENCE IN INDEXED MTA CORPUS")) {
      abstained = true;
    }
  }

  const t3 = Date.now();

  // Only ground map highlights on citations actually referenced in the answer (or top chunk if none matched)
  const referenced = selected.filter((c) => answer.includes(c.citation_code));
  const groundingChunks = abstained
    ? []
    : referenced.length > 0
      ? referenced
      : selected.slice(0, 2);

  const mapGrounding = await resolveMapGrounding(groundingChunks, answer);

  return {
    answer,
    abstained,
    citations: selected.map((c) => ({
      citationCode: c.citation_code,
      sectionTitle: c.section_title,
      docType: c.doc_type,
      lineIds: c.line_ids,
      stationIds: c.station_ids,
      hybridScore: Number(c.hybrid_score.toFixed(5)),
      rerankScore: Number((c.rerank_score ?? 0).toFixed(2)),
      excerpt: c.content.slice(0, 220) + (c.content.length > 220 ? "..." : ""),
      content: c.content,
    })),
    mapGrounding,
    trace: {
      retrievalMs: t1 - t0,
      rerankMs: t2 - t1,
      generationMs: t3 - t2,
      totalMs: t3 - t0,
      rerankMethod,
      candidateCount: candidates.length,
      selectedCount: selected.length,
    },
  };
}
