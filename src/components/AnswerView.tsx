"use client";

import type { ReactNode } from "react";

export interface AnswerCitation {
  citationCode: string;
}

interface AnswerViewProps {
  text: string;
  citations: AnswerCitation[];
  activeCitation: string | null;
  onCitationClick: (code: string) => void;
}

function shortLabel(code: string) {
  // "MTA-SOP-SIGNAL-04, §3.1" -> "SIGNAL-04 §3.1"; "MTA-INC-2024-0814" -> "INC-2024-0814"
  return code.replace(/^MTA-/, "").replace(/^SOP-/, "").replace(/,\s*/, " ");
}

function renderInline(
  text: string,
  citations: AnswerCitation[],
  activeCitation: string | null,
  onCitationClick: (code: string) => void,
  keyPrefix: string
): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|\[MTA-[^\]]+\])/g).map((part, i) => {
    const key = `${keyPrefix}-${i}`;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={key} className="font-semibold text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("[MTA-") && part.endsWith("]")) {
      const raw = part.slice(1, -1).trim();
      const match =
        citations.find((c) => c.citationCode === raw) ??
        citations.find((c) => raw.startsWith(c.citationCode)) ??
        citations.find((c) => c.citationCode.startsWith(raw.split(",")[0]));
      const active = match && activeCitation === match.citationCode;
      return (
        <button
          key={key}
          type="button"
          disabled={!match}
          onClick={() => match && onCitationClick(match.citationCode)}
          title={match ? `Show evidence: ${match.citationCode}` : raw}
          className={`mx-0.5 inline-flex -translate-y-px items-center rounded-md border px-1.5 py-px align-baseline font-mono text-[10.5px] font-medium transition ${
            active
              ? "border-amber-400/70 bg-amber-400/15 text-amber-200"
              : "border-sky-400/25 bg-sky-400/10 text-sky-300 hover:border-sky-300/60 hover:bg-sky-400/20"
          } ${match ? "cursor-pointer" : "cursor-default opacity-70"}`}
        >
          {shortLabel(raw)}
        </button>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

export function AnswerView({ text, citations, activeCitation, onCitationClick }: AnswerViewProps) {
  const blocks: ReactNode[] = [];
  const lines = text.split(/\r?\n/);
  let pendingList: Array<{ n: string; body: string }> = [];

  const inline = (t: string, k: string) =>
    renderInline(t, citations, activeCitation, onCitationClick, k);

  const flushList = (key: string) => {
    if (pendingList.length === 0) return;
    const items = pendingList;
    pendingList = [];
    blocks.push(
      <ol key={key} className="my-1 space-y-2.5">
        {items.map((it, idx) => (
          <li key={`${key}-${idx}`} className="flex gap-3">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-500/30">
              {it.n}
            </span>
            <span className="min-w-0 flex-1 leading-relaxed">{inline(it.body, `${key}-${idx}`)}</span>
          </li>
        ))}
      </ol>
    );
  };

  lines.forEach((line, idx) => {
    const m = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (m) {
      pendingList.push({ n: m[1], body: m[2] });
      return;
    }
    // Continuation of a list item (indented text)
    if (pendingList.length > 0 && /^\s{2,}\S/.test(line)) {
      pendingList[pendingList.length - 1].body += " " + line.trim();
      return;
    }
    flushList(`ol-${idx}`);
    if (!line.trim()) return;
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    if (bullet) {
      blocks.push(
        <div key={`b-${idx}`} className="flex gap-2.5 pl-1 leading-relaxed">
          <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-slate-500" />
          <span>{inline(bullet[1], `b-${idx}`)}</span>
        </div>
      );
      return;
    }
    blocks.push(
      <p key={`p-${idx}`} className="leading-relaxed">
        {inline(line, `p-${idx}`)}
      </p>
    );
  });
  flushList("ol-end");

  return <div className="space-y-3 text-[14px] text-slate-200">{blocks}</div>;
}
