# NYC-transit-rag-copilot

Operational intelligence RAG copilot for NYC Subway dispatchers and transit analysts. Combines **MTA Standard Operating Procedures (SOPs)**, **historical delay incident logs**, and **MTA GTFS static station/line geometry** with:

- **Hybrid Search (pgvector + PostgreSQL `tsvector` RRF)** with metadata filtering (`line_ids`, `boroughs`, `doc_type`)
- **Reranking:** true cross-encoder via Cohere Rerank when `COHERE_API_KEY` is set, otherwise a listwise LLM reranker (the UI shows which one ran)
- **Strict Inline Citations (`[MTA-SOP-SIGNAL-04, §3.1]`) & Abstention Guardrails**
- **Interactive Dark-Mode MapLibre GL Map** that highlights cited lines and auto-zooms to referenced station hubs
- **25-Case Automated Evaluation Harness (`npm run eval`)** measuring Recall@5, Faithfulness, and Refusal Accuracy

## Quick Start

1. **Configure environment**
   ```bash
   cp .env.example .env
   ```
   Set `DATABASE_URL` (PostgreSQL 16+ with `pgvector`) and either `GEMINI_API_KEY` or `OPENAI_API_KEY`.

2. **Start PostgreSQL + pgvector**
   - With Docker:
     ```bash
     docker compose up -d
     ```
   - Or use a hosted Postgres database with `pgvector` enabled (e.g., Neon, Supabase) and run:
     ```bash
     npm run db:init
     ```

3. **Install dependencies & ingest data**
   ```bash
   npm install
   npm run ingest
   # Optional: pull official live MTA GTFS static zip (470+ stations & full route shapes)
   npm run ingest -- --live-gtfs
   ```

4. **Run the Copilot UI**
   ```bash
   npm run dev
   ```
   Open [http://localhost:3000](http://localhost:3000).

5. **Run the 25-case Evaluation Suite**
   ```bash
   npm run eval
   ```

## Data & Disclosure

- **SOPs (`data/sops/`) and delay incidents (`data/incidents/`) are synthetic.** They are written to resemble MTA service-change and incident-response documents, but they are **not real MTA procedures or records**. Rule numbers, speed limits, headways and incident IDs are illustrative. Do not use this system's output for real operations.
- **Subway geometry is real only when you load the official feed.** The default seed is a 25-station curated subset. Run `npm run ingest -- --live-gtfs` to load the full MTA GTFS static feed (real route shapes; each station's `line_ids` is derived from `stop_times.txt`).
- Basemap tiles © OpenStreetMap contributors. Subway data © MTA.

## Useful ingest flags

| Command | Purpose |
|---|---|
| `npm run ingest` | Chunk + embed new/changed documents, load seed GTFS |
| `npm run ingest -- --force` | Re-chunk and re-embed everything (needed after chunker changes) |
| `npm run ingest -- --live-gtfs` | Download the official MTA GTFS feed (replaces seed shapes) |
