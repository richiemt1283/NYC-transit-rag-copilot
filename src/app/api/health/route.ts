import { NextResponse } from "next/server";
import { query } from "@/lib/db";

export async function GET() {
  try {
    const [{ chunks }] = await query<{ chunks: string }>(
      "SELECT COUNT(*)::text AS chunks FROM rag_chunks"
    );
    const [{ stops }] = await query<{ stops: string }>(
      "SELECT COUNT(*)::text AS stops FROM gtfs_stops"
    );
    return NextResponse.json({
      ok: true,
      database: "connected",
      indexedChunks: Number(chunks),
      gtfsStops: Number(stops),
      reranker:
        process.env.COHERE_API_KEY && process.env.RERANKER?.toLowerCase() !== "llm"
          ? "cohere"
          : "llm",
      llmProvider: process.env.LLM_PROVIDER ?? "gemini",
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        database: "disconnected",
        error: err instanceof Error ? err.message : "Database check failed",
      },
      { status: 503 }
    );
  }
}
