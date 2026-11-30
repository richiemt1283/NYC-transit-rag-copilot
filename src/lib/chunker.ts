import matter from "gray-matter";

export type DocType = "sop" | "incident" | "station_profile" | "gtfs_stop";

export interface ParsedChunk {
  docId: string;
  title: string;
  chunkIndex: number;
  citationCode: string;
  sectionTitle: string;
  docType: DocType;
  lineIds: string[];
  stationIds: string[];
  boroughs: string[];
  contextualHeader: string;
  content: string;
  tokenEstimate: number;
  metadata: Record<string, unknown>;
}

export interface IncidentRecord {
  incident_id: string;
  incident_date: string;
  division: string;
  line_ids: string[];
  station_ids: string[];
  station_name: string;
  borough: string;
  category: string;
  severity: string;
  duration_minutes: number;
  trains_delayed: number;
  summary: string;
}

const KNOWN_LINES = new Set([
  "1", "2", "3", "4", "5", "6", "7",
  "A", "C", "E", "B", "D", "F", "M",
  "G", "J", "Z", "L", "N", "Q", "R", "W", "S",
]);

function extractStopIds(text: string, fallback: string[] = []): string[] {
  const matches = text.match(/\b([1-7ADGLQR]\d{2}[NS]?)\b/g) ?? [];
  return Array.from(new Set([...fallback, ...matches]));
}

function extractLineIds(text: string, fallback: string[] = []): string[] {
  const found = new Set(fallback);
  const pattern = /\b(1|2|3|4|5|6|7|A|C|E|B|D|F|M|G|J|Z|L|N|Q|R|W)\b(?=\s*(?:train|trains|line|local|express|service|\/))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const token = match[1];
    if (KNOWN_LINES.has(token)) found.add(token);
  }
  return Array.from(found);
}

function splitLongSection(text: string, maxChars = 1400, overlapChars = 180): string[] {
  if (text.length <= maxChars) return [text.trim()];
  const paragraphs = text.split(/\n\n+/);
  const slices: string[] = [];
  let current = "";

  for (const para of paragraphs) {
    if ((current + "\n\n" + para).trim().length <= maxChars) {
      current = current ? `${current}\n\n${para}` : para;
    } else {
      if (current) slices.push(current.trim());
      if (para.length > maxChars) {
        for (let i = 0; i < para.length; i += maxChars - overlapChars) {
          slices.push(para.slice(i, i + maxChars).trim());
        }
        current = "";
      } else {
        current = para;
      }
    }
  }
  if (current.trim()) slices.push(current.trim());
  return slices;
}

/**
 * Structure-aware Markdown SOP chunker:
 * Splits on Markdown level-2 headings (## §X.Y Title), preserves citation codes
 * such as [MTA-SOP-SIGNAL-04, §3.1], and injects contextual headers for retrieval.
 */
export function chunkMarkdownSop(rawMarkdown: string): {
  docId: string;
  title: string;
  docType: DocType;
  metadata: Record<string, unknown>;
  chunks: ParsedChunk[];
} {
  const { data, content } = matter(rawMarkdown);
  const docId = String(data.doc_id ?? "MTA-SOP-UNKNOWN");
  const title = String(data.title ?? docId);
  const docType = (data.doc_type as DocType) ?? "sop";
  const docLines = Array.isArray(data.lines) ? data.lines.map(String) : [];
  const docStations = Array.isArray(data.stations) ? data.stations.map(String) : [];
  const docBoroughs = Array.isArray(data.boroughs) ? data.boroughs.map(String) : [];

  const sectionBlocks = content
    .split(/^##\s+/m)
    .map((block) => block.trim())
    .filter(Boolean);

  const chunks: ParsedChunk[] = [];
  let chunkIndex = 0;

  for (const block of sectionBlocks) {
    const [headingLine, ...bodyLines] = block.split("\n");
    const sectionTitle = headingLine.trim();
    const sectionMatch = sectionTitle.match(/§\d+(?:\.\d+)?/);
    const sectionTag = sectionMatch ? sectionMatch[0] : `S${chunkIndex + 1}`;
    const citationCode = `${docId}, ${sectionTag}`;
    const body = bodyLines.join("\n").trim();
    if (!body) continue;

    const slices = splitLongSection(body);
    for (const slice of slices) {
      const lineIds = extractLineIds(`${sectionTitle} ${slice}`, docLines);
      const stationIds = extractStopIds(`${sectionTitle} ${slice}`, docStations);
      const contextualHeader = `[${citationCode}] ${title} — ${sectionTitle} | Lines: ${lineIds.join(", ")} | Boroughs: ${docBoroughs.join(", ")}`;

      chunks.push({
        docId,
        title,
        chunkIndex,
        citationCode,
        sectionTitle,
        docType,
        lineIds,
        stationIds,
        boroughs: docBoroughs,
        contextualHeader,
        content: slice,
        tokenEstimate: Math.ceil((contextualHeader.length + slice.length) / 4),
        metadata: {
          effective_date: data.effective_date ?? null,
          owner: data.owner ?? null,
          section_tag: sectionTag,
        },
      });
      chunkIndex += 1;
    }
  }

  return {
    docId,
    title,
    docType,
    metadata: data,
    chunks,
  };
}

export function chunkIncidentRecord(record: IncidentRecord): ParsedChunk {
  const citationCode = record.incident_id;
  const sectionTitle = `${record.category} at ${record.station_name} (${record.incident_date.slice(0, 10)})`;
  const contextualHeader = `[${citationCode}] Historical MTA Delay Incident | Lines: ${record.line_ids.join(", ")} | Borough: ${record.borough} | Severity: ${record.severity}`;
  const content = [
    `Date: ${record.incident_date}`,
    `Division: ${record.division} | Lines: ${record.line_ids.join(", ")}`,
    `Station Hub: ${record.station_name} (Stop IDs: ${record.station_ids.join(", ")})`,
    `Duration: ${record.duration_minutes} min | Trains Delayed: ${record.trains_delayed}`,
    `Operational Summary: ${record.summary}`,
  ].join("\n");

  return {
    docId: record.incident_id,
    title: sectionTitle,
    chunkIndex: 0,
    citationCode,
    sectionTitle,
    docType: "incident",
    lineIds: record.line_ids,
    stationIds: record.station_ids,
    boroughs: [record.borough],
    contextualHeader,
    content,
    tokenEstimate: Math.ceil((contextualHeader.length + content.length) / 4),
    metadata: {
      incident_date: record.incident_date,
      division: record.division,
      category: record.category,
      severity: record.severity,
      duration_minutes: record.duration_minutes,
      trains_delayed: record.trains_delayed,
      station_name: record.station_name,
    },
  };
}
