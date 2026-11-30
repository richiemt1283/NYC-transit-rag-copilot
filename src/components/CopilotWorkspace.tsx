"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Check,
  CloudLightning,
  Copy,
  Database,
  FlaskConical,
  Layers,
  Loader2,
  MapPin,
  ShieldAlert,
  ShieldCheck,
  Siren,
  TrainFront,
  Waves,
  X,
  Zap,
} from "lucide-react";
import {
  SubwayMap,
  type GtfsRouteFeature,
  type GtfsShapeFeature,
  type GtfsStopFeature,
  type HighlightedStop,
} from "./SubwayMap";
import { AnswerView } from "./AnswerView";
import { LineBullet } from "./LineBullet";

type RerankMethod = "cohere" | "llm" | "rrf-fallback";

interface CitationItem {
  citationCode: string;
  sectionTitle: string;
  docType: string;
  lineIds: string[];
  stationIds: string[];
  hybridScore: number;
  rerankScore: number;
  excerpt: string;
}

interface QueryResult {
  answer: string;
  abstained: boolean;
  citations: CitationItem[];
  mapGrounding: {
    lineIds: string[];
    stationIds: string[];
    stops: HighlightedStop[];
  };
  trace: {
    retrievalMs: number;
    rerankMs: number;
    generationMs: number;
    totalMs: number;
    rerankMethod?: RerankMethod;
    candidateCount: number;
    selectedCount: number;
  };
}

interface Health {
  ok: boolean;
  indexedChunks?: number;
  gtfsStops?: number;
  reranker?: "cohere" | "llm";
}

const SAMPLES = [
  {
    icon: Siren,
    tag: "Signal failure",
    lines: ["4", "5", "6"],
    text: "How do we reroute southbound 4/5 express trains during a signal failure south of Grand Central-42 St (631S)?",
  },
  {
    icon: Zap,
    tag: "CBTC / WIU",
    lines: ["A", "C", "E"],
    text: "What happens when a CBTC WIU drop hits the A/C/E between 59 St-Columbus Circle and 42 St-Port Authority?",
  },
  {
    icon: Waves,
    tag: "Flooding",
    lines: ["A", "C", "E"],
    text: "At what track water depth at Canal St (A34) must PCC de-energize the third rail?",
  },
  {
    icon: CloudLightning,
    tag: "Weather",
    lines: ["7", "N", "W"],
    text: "What wind speed halts outdoor crew work on the elevated 7 line in Queens or N/W in Astoria?",
  },
];

const LINE_OPTIONS = ["1", "2", "3", "4", "5", "6", "7", "A", "C", "E", "B", "D", "F", "M", "G", "L", "N", "Q", "R", "W"];
const BOROUGH_OPTIONS = ["Manhattan", "Queens", "Brooklyn", "Bronx"];
const PIPELINE = ["Hybrid retrieval", "Reranking", "Grounded generation"];

const RERANK_LABEL: Record<RerankMethod, string> = {
  cohere: "Cohere Rerank (cross-encoder)",
  llm: "LLM listwise rerank",
  "rrf-fallback": "RRF order (reranker unavailable)",
};

const baseStop = (id: string) => id.replace(/[NS]$/, "");
const slug = (code: string) => code.replace(/[^A-Za-z0-9]/g, "_");

function dedupeStops(list: HighlightedStop[]): HighlightedStop[] {
  const byBase = new Map<string, HighlightedStop>();
  for (const s of list) {
    const key = baseStop(s.stop_id);
    const prev = byBase.get(key);
    // prefer the parent-station record (no N/S suffix)
    if (!prev || (prev.stop_id !== key && s.stop_id === key)) byBase.set(key, s);
  }
  return Array.from(byBase.values());
}

function Pill({
  children,
  tone = "slate",
  title,
}: {
  children: React.ReactNode;
  tone?: "slate" | "emerald" | "amber" | "sky" | "rose";
  title?: string;
}) {
  const tones = {
    slate: "border-white/10 bg-white/[0.04] text-slate-300",
    emerald: "border-emerald-400/25 bg-emerald-400/10 text-emerald-300",
    amber: "border-amber-400/30 bg-amber-400/10 text-amber-300",
    sky: "border-sky-400/25 bg-sky-400/10 text-sky-300",
    rose: "border-rose-400/25 bg-rose-400/10 text-rose-300",
  } as const;
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

export function CopilotWorkspace() {
  const [queryText, setQueryText] = useState("");
  const [selectedLines, setSelectedLines] = useState<string[]>([]);
  const [selectedBorough, setSelectedBorough] = useState("");
  const [docTypeFilter, setDocTypeFilter] = useState<"" | "sop" | "incident">("");
  const [loading, setLoading] = useState(false);
  const [loadingStep, setLoadingStep] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [lastQuery, setLastQuery] = useState("");
  const [activeCitation, setActiveCitation] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [routes, setRoutes] = useState<GtfsRouteFeature[]>([]);
  const [shapes, setShapes] = useState<GtfsShapeFeature[]>([]);
  const [stops, setStops] = useState<GtfsStopFeature[]>([]);
  const [gtfsSource, setGtfsSource] = useState("loading");
  const [health, setHealth] = useState<Health | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    fetch("/api/gtfs")
      .then((r) => r.json())
      .then((d) => {
        setRoutes(d.routes ?? []);
        setShapes(d.shapes ?? []);
        setStops(d.stops ?? []);
        setGtfsSource(d.source ?? "seed");
      })
      .catch(() => setGtfsSource("error"));
    fetch("/api/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth({ ok: false }));
  }, []);

  useEffect(() => {
    if (!loading) return;
    setLoadingStep(0);
    const id = setInterval(() => setLoadingStep((s) => Math.min(s + 1, PIPELINE.length - 1)), 1500);
    return () => clearInterval(id);
  }, [loading]);

  function toggleLine(line: string) {
    setSelectedLines((prev) => (prev.includes(line) ? prev.filter((l) => l !== line) : [...prev, line]));
  }

  async function handleSubmit(promptOverride?: string) {
    const prompt = (promptOverride ?? queryText).trim();
    if (!prompt || loading) return;
    setQueryText(prompt);
    setLastQuery(prompt);
    setLoading(true);
    setError(null);
    setActiveCitation(null);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: prompt,
          filters: {
            lineIds: selectedLines.length > 0 ? selectedLines : undefined,
            boroughs: selectedBorough ? [selectedBorough] : undefined,
            docType: docTypeFilter || undefined,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Query failed");
      setResult(data as QueryResult);
      scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setLoading(false);
    }
  }

  function focusCitation(code: string) {
    setActiveCitation((prev) => (prev === code ? null : code));
    requestAnimationFrame(() =>
      document.getElementById(`cite-${slug(code)}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" })
    );
  }

  async function copyAnswer() {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.answer);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard unavailable */
    }
  }

  const activeCite = result?.citations.find((c) => c.citationCode === activeCitation) ?? null;

  const mapLines = useMemo(() => {
    if (activeCite) return activeCite.lineIds;
    if (result && result.mapGrounding.lineIds.length > 0) return result.mapGrounding.lineIds;
    return selectedLines;
  }, [activeCite, result, selectedLines]);

  const mapStops = useMemo<HighlightedStop[]>(() => {
    if (activeCite) {
      const ids = new Set(activeCite.stationIds.map(baseStop));
      return dedupeStops(stops.filter((s) => ids.has(baseStop(s.stop_id))));
    }
    return dedupeStops(result?.mapGrounding.stops ?? []);
  }, [activeCite, result, stops]);

  const citedCodes = useMemo(
    () => new Set((result?.citations ?? []).filter((c) => result?.answer.includes(c.citationCode)).map((c) => c.citationCode)),
    [result]
  );

  const filterCount = selectedLines.length + (selectedBorough ? 1 : 0) + (docTypeFilter ? 1 : 0);
  const t = result?.trace;
  const totalForBar = t ? Math.max(t.retrievalMs + t.rerankMs + t.generationMs, 1) : 1;

  return (
    <div className="flex h-screen min-h-[640px] flex-col bg-[#080c12] text-slate-100">
      {/* ───────── Header ───────── */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] bg-[#0a0f16]/90 px-5 py-3 backdrop-blur">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400/25 to-sky-400/20 text-emerald-300 ring-1 ring-emerald-400/30">
            <TrainFront className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-[15px] font-semibold tracking-tight text-white">
              NYC Transit Operational Intelligence Copilot
            </h1>
            <p className="text-xs text-slate-400">
              Hybrid RAG · pgvector + tsvector · cited, abstention-guarded answers · GTFS map grounding
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Pill
            tone="amber"
            title="SOPs and incident logs in this demo are synthetic documents modeled on MTA procedures. Not for operational use."
          >
            <FlaskConical className="h-3.5 w-3.5" />
            Synthetic demo corpus
          </Pill>
          <Pill tone={health?.ok ? "emerald" : "slate"}>
            <Database className="h-3.5 w-3.5" />
            {health?.ok ? `${health.indexedChunks ?? 0} chunks indexed` : "Index offline"}
          </Pill>
          <Pill tone="sky" title="Reranker used for evidence ordering">
            <Layers className="h-3.5 w-3.5" />
            {health?.reranker === "cohere" ? "Cohere cross-encoder" : "LLM reranker"}
          </Pill>
          <Pill title="Source of subway geometry">
            <MapPin className="h-3.5 w-3.5 text-slate-400" />
            GTFS {gtfsSource} · {stops.length} stations
          </Pill>
        </div>
      </header>

      <main className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(520px,620px)_1fr]">
        {/* ───────── Left: query + answer ───────── */}
        <section
          ref={scrollRef}
          className="min-h-0 overflow-y-auto border-white/[0.07] px-5 py-5 lg:border-r"
        >
          <div className="mx-auto flex max-w-[600px] flex-col gap-4">
            {/* Composer */}
            <div className="rounded-2xl border border-white/[0.08] bg-[#0e141d] p-3.5 shadow-lg shadow-black/20">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSubmit();
                }}
              >
                <div className="relative">
                  <textarea
                    value={queryText}
                    onChange={(e) => setQueryText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void handleSubmit();
                      }
                    }}
                    rows={3}
                    placeholder="Ask an operational question — e.g. “Reroute southbound 4/5 express during a signal failure at Grand Central (631S)”"
                    className="w-full resize-none rounded-xl border border-white/10 bg-[#090d14] px-3.5 py-3 pr-14 text-[14px] leading-relaxed text-slate-100 placeholder:text-slate-500 focus:border-sky-400/60 focus:outline-none focus:ring-2 focus:ring-sky-400/15"
                  />
                  <button
                    type="submit"
                    disabled={loading || !queryText.trim()}
                    aria-label="Run query"
                    className="absolute bottom-3 right-3 flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500 text-slate-950 shadow transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
                  >
                    {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4.5 w-4.5" />}
                  </button>
                </div>
              </form>

              {/* Filters */}
              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Filters
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {LINE_OPTIONS.map((line) => (
                    <LineBullet
                      key={line}
                      line={line}
                      size={20}
                      active={selectedLines.includes(line)}
                      onClick={() => toggleLine(line)}
                      title={`Filter to line ${line}`}
                    />
                  ))}
                </div>
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <select
                  value={selectedBorough}
                  onChange={(e) => setSelectedBorough(e.target.value)}
                  className="rounded-lg border border-white/10 bg-[#090d14] px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-400/60 focus:outline-none"
                >
                  <option value="">All boroughs</option>
                  {BOROUGH_OPTIONS.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
                <div className="inline-flex overflow-hidden rounded-lg border border-white/10 text-xs">
                  {(
                    [
                      ["", "All sources"],
                      ["sop", "SOPs"],
                      ["incident", "Incidents"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setDocTypeFilter(val)}
                      className={`px-2.5 py-1.5 transition ${
                        docTypeFilter === val
                          ? "bg-sky-400/15 text-sky-200"
                          : "bg-[#090d14] text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {filterCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedLines([]);
                      setSelectedBorough("");
                      setDocTypeFilter("");
                    }}
                    className="ml-auto inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-slate-400 transition hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                    Clear {filterCount}
                  </button>
                )}
              </div>
            </div>

            {/* Error */}
            {error && (
              <div className="flex items-start gap-2.5 rounded-2xl border border-rose-400/30 bg-rose-950/30 p-4 text-[13px] text-rose-100">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div className="space-y-1">
                  <p className="font-semibold">Query failed</p>
                  <p className="text-rose-200/90">{error}</p>
                  <p className="text-xs text-rose-200/60">
                    Check that the database is reachable, <code>npm run db:init</code> and{" "}
                    <code>npm run ingest</code> completed, and your LLM key is set in <code>.env</code>.
                  </p>
                </div>
              </div>
            )}

            {/* Empty state */}
            {!result && !loading && !error && (
              <div className="space-y-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-200">Try an operational scenario</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Answers cite the exact SOP section or incident record, and the map highlights the lines and
                    stations they reference.
                  </p>
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {SAMPLES.map((s) => (
                    <button
                      key={s.tag}
                      type="button"
                      onClick={() => void handleSubmit(s.text)}
                      className="group flex flex-col gap-2 rounded-xl border border-white/[0.08] bg-[#0e141d] p-3.5 text-left transition hover:border-sky-400/40 hover:bg-[#111a26]"
                    >
                      <div className="flex items-center justify-between">
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                          <s.icon className="h-3.5 w-3.5" />
                          {s.tag}
                        </span>
                        <span className="flex gap-1">
                          {s.lines.map((l) => (
                            <LineBullet key={l} line={l} size={16} />
                          ))}
                        </span>
                      </div>
                      <p className="text-[13px] leading-snug text-slate-300 group-hover:text-white">{s.text}</p>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Loading */}
            {loading && (
              <div className="rounded-2xl border border-white/[0.08] bg-[#0e141d] p-5">
                <p className="mb-4 line-clamp-2 text-[13px] text-slate-400">“{lastQuery}”</p>
                <ol className="space-y-3">
                  {PIPELINE.map((label, i) => {
                    const done = i < loadingStep;
                    const active = i === loadingStep;
                    return (
                      <li key={label} className="flex items-center gap-3 text-sm">
                        <span
                          className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold ring-1 transition ${
                            done
                              ? "bg-emerald-400/15 text-emerald-300 ring-emerald-400/30"
                              : active
                                ? "bg-sky-400/15 text-sky-300 ring-sky-400/40"
                                : "bg-white/[0.03] text-slate-500 ring-white/10"
                          }`}
                        >
                          {done ? <Check className="h-3.5 w-3.5" /> : active ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : i + 1}
                        </span>
                        <span className={done || active ? "text-slate-200" : "text-slate-500"}>{label}</span>
                      </li>
                    );
                  })}
                </ol>
                <div className="mt-5 space-y-2">
                  <div className="shimmer h-3 w-[92%] rounded" />
                  <div className="shimmer h-3 w-[78%] rounded" />
                  <div className="shimmer h-3 w-[85%] rounded" />
                </div>
              </div>
            )}

            {/* Result */}
            {result && !loading && (
              <>
                <article
                  className={`overflow-hidden rounded-2xl border bg-[#0e141d] shadow-lg shadow-black/20 ${
                    result.abstained ? "border-amber-400/30" : "border-emerald-400/20"
                  }`}
                >
                  <div
                    className={`flex items-center justify-between gap-3 border-b px-4 py-3 ${
                      result.abstained
                        ? "border-amber-400/20 bg-amber-400/[0.06]"
                        : "border-emerald-400/15 bg-emerald-400/[0.05]"
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      {result.abstained ? (
                        <ShieldAlert className="h-5 w-5 text-amber-300" />
                      ) : (
                        <ShieldCheck className="h-5 w-5 text-emerald-300" />
                      )}
                      <div>
                        <p className={`text-sm font-semibold ${result.abstained ? "text-amber-200" : "text-emerald-200"}`}>
                          {result.abstained ? "Insufficient evidence — no guidance issued" : "Grounded dispatch guidance"}
                        </p>
                        <p className="text-[11.5px] text-slate-400">
                          {result.abstained
                            ? "The copilot declined rather than guess."
                            : `Every step is cited to ${citedCodes.size || result.citations.length} indexed source${
                                (citedCodes.size || result.citations.length) === 1 ? "" : "s"
                              }.`}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={copyAnswer}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-white/25 hover:text-white"
                    >
                      {copied ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                      {copied ? "Copied" : "Copy"}
                    </button>
                  </div>

                  <div className="px-4 py-4">
                    {result.abstained ? (
                      <div className="space-y-2 text-[14px] leading-relaxed text-slate-200">
                        <p>{result.answer.replace(/^INSUFFICIENT EVIDENCE IN INDEXED MTA CORPUS:\s*/i, "")}</p>
                        <p className="text-xs text-slate-500">
                          Try removing filters, naming a line or GTFS stop ID, or check that the topic is covered by the
                          indexed SOPs.
                        </p>
                      </div>
                    ) : (
                      <AnswerView
                        text={result.answer}
                        citations={result.citations}
                        activeCitation={activeCitation}
                        onCitationClick={focusCitation}
                      />
                    )}
                  </div>

                  {/* Pipeline trace */}
                  {t && (
                    <div className="border-t border-white/[0.06] bg-black/20 px-4 py-3">
                      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-white/5">
                        <div className="bg-sky-400/80" style={{ width: `${(t.retrievalMs / totalForBar) * 100}%` }} />
                        <div className="bg-violet-400/80" style={{ width: `${(t.rerankMs / totalForBar) * 100}%` }} />
                        <div className="bg-emerald-400/80" style={{ width: `${(t.generationMs / totalForBar) * 100}%` }} />
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
                        <span className="inline-flex items-center gap-1.5">
                          <i className="h-2 w-2 rounded-full bg-sky-400" />
                          Retrieve {t.retrievalMs}ms
                        </span>
                        <span className="inline-flex items-center gap-1.5" title={t.rerankMethod ? RERANK_LABEL[t.rerankMethod] : ""}>
                          <i className="h-2 w-2 rounded-full bg-violet-400" />
                          Rerank {t.rerankMs}ms
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <i className="h-2 w-2 rounded-full bg-emerald-400" />
                          Generate {t.generationMs}ms
                        </span>
                        <span className="ml-auto text-slate-500">
                          {t.candidateCount} candidates → {t.selectedCount} evidence · {(t.totalMs / 1000).toFixed(1)}s
                        </span>
                      </div>
                      {t.rerankMethod === "rrf-fallback" && (
                        <p className="mt-2 flex items-center gap-1.5 text-[11px] text-amber-300/90">
                          <AlertTriangle className="h-3 w-3" />
                          Reranker unavailable — evidence is ordered by hybrid (RRF) score only. Check the server log.
                        </p>
                      )}
                    </div>
                  )}
                </article>

                {/* Evidence */}
                <section>
                  <div className="mb-2.5 flex items-center justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                      Evidence ({result.citations.length})
                    </h2>
                    {t?.rerankMethod && (
                      <span className="text-[11px] text-slate-500">Ranked by {RERANK_LABEL[t.rerankMethod]}</span>
                    )}
                  </div>
                  <div className="grid gap-2.5">
                    {result.citations.map((c) => {
                      const active = activeCitation === c.citationCode;
                      const isIncident = c.docType === "incident";
                      const pct = Math.max(0, Math.min(100, c.rerankScore * 10));
                      return (
                        <div
                          key={c.citationCode}
                          id={`cite-${slug(c.citationCode)}`}
                          className={`rounded-xl border p-3.5 transition ${
                            active
                              ? "border-amber-400/50 bg-amber-400/[0.05]"
                              : "border-white/[0.08] bg-[#0e141d] hover:border-white/15"
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                                isIncident ? "bg-rose-400/15 text-rose-300" : "bg-sky-400/15 text-sky-300"
                              }`}
                            >
                              {isIncident ? "Incident" : "SOP"}
                            </span>
                            <span className="font-mono text-[11.5px] font-medium text-sky-200">{c.citationCode}</span>
                            {citedCodes.has(c.citationCode) && (
                              <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-300">
                                <Check className="h-3 w-3" /> cited
                              </span>
                            )}
                            <span className="ml-auto flex gap-1">
                              {c.lineIds.slice(0, 8).map((l) => (
                                <LineBullet key={l} line={l} size={16} />
                              ))}
                            </span>
                          </div>
                          <p className="mt-2 text-[13.5px] font-medium text-slate-100">{c.sectionTitle}</p>
                          <p className="mt-1 text-[12.5px] leading-relaxed text-slate-400">{c.excerpt.replace(/\*\*/g, "").replace(/`/g, "")}</p>
                          <div className="mt-3 flex items-center gap-3">
                            <div className="flex flex-1 items-center gap-2" title={`RRF ${c.hybridScore}`}>
                              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                                <div
                                  className="h-full rounded-full bg-gradient-to-r from-violet-400 to-sky-400"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <span className="w-12 text-right font-mono text-[11px] text-slate-400">
                                {c.rerankScore.toFixed(1)}/10
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => focusCitation(c.citationCode)}
                              className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition ${
                                active
                                  ? "border-amber-400/50 bg-amber-400/10 text-amber-200"
                                  : "border-white/10 text-slate-300 hover:border-sky-400/40 hover:text-sky-200"
                              }`}
                            >
                              <MapPin className="h-3 w-3" />
                              {active ? "Showing on map" : "Show on map"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </>
            )}

            <p className="pb-2 pt-1 text-center text-[11px] leading-relaxed text-slate-600">
              Demo corpus: SOPs and delay incidents are synthetic documents modeled on MTA procedures — not real MTA
              guidance and not for operational use. Subway geometry © MTA GTFS · basemap © OpenStreetMap contributors.
            </p>
          </div>
        </section>

        {/* ───────── Right: map ───────── */}
        <section className="relative min-h-[420px] border-t border-white/[0.07] lg:min-h-0 lg:border-t-0">
          <SubwayMap
            routes={routes}
            shapes={shapes}
            stops={stops}
            highlightedLines={mapLines}
            highlightedStops={mapStops}
            loading={loading}
          />
        </section>
      </main>
    </div>
  );
}
