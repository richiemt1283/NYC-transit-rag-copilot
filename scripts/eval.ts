import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getPool } from "../src/lib/db";
import { generateCompletion } from "../src/lib/llm";
import { runCopilotQuery } from "../src/lib/retrieval";

// The eval makes ~3 LLM calls per case; be patient with transient 503/429s.
process.env.LLM_MAX_RETRIES ||= "6";
const DELAY_BETWEEN_CASES_MS = Number(process.env.EVAL_DELAY_MS ?? "1500");

interface GoldenCase {
  id: string;
  query: string;
  expectedCitations: string[];
  expectedAbstain: boolean;
  expectedKeywords: string[];
}

const JudgeSchema = z.object({ faithful: z.boolean(), reason: z.string() });

interface CaseResult {
  id: string;
  status: "ok" | "error";
  error?: string;
  abstained?: boolean;
  expectedAbstain: boolean;
  recallHit?: boolean; // answerable cases only
  keywordOk?: boolean;
  faithful?: boolean | null; // null = judge unavailable
  judgeReason?: string;
  retrieved?: string[];
  rerankMethod?: string;
  ms?: number;
  topRerank?: number;
  answerPreview?: string;
  answer?: string;
  missingKeywords?: string[];
}

// Tolerant matching: ignore case, markdown, and articles ("top of the running rail" == "top of running rail")
const norm = (t: string) =>
  t.toLowerCase().replace(/[*`_]/g, "").replace(/\b(the|a|an)\b/g, " ").replace(/\s+/g, " ").trim();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function judgeFaithfulness(
  query: string,
  answer: string,
  citations: Array<{ citationCode: string; content: string }>
): Promise<{ faithful: boolean | null; reason: string }> {
  try {
    const raw = await generateCompletion({
      systemPrompt:
        'You are a strict RAG faithfulness auditor. Check whether every operational claim in the Answer (steps, numbers, track/stop IDs, speed limits, thresholds) is supported by the Cited Sources, with no invented numbers or procedures. Paraphrase is fine. Return JSON: {"faithful": boolean, "reason": string}.',
      userPrompt: `Question: ${query}\n\nAnswer:\n${answer}\n\nCited Sources (full text):\n${JSON.stringify(citations, null, 2)}`,
      temperature: 0,
      jsonMode: true,
    });
    const parsed = JudgeSchema.parse(JSON.parse(raw));
    return { faithful: parsed.faithful, reason: parsed.reason };
  } catch (err) {
    return { faithful: null, reason: `judge error: ${err instanceof Error ? err.message.slice(0, 120) : err}` };
  }
}

const pct = (n: number, d: number) => (d ? `${n}/${d} (${((n / d) * 100).toFixed(1)}%)` : "n/a");

async function main() {
  const casesPath = path.join(process.cwd(), "data", "eval", "golden_cases.json");
  const allCases = JSON.parse(await fs.readFile(casesPath, "utf-8")) as GoldenCase[];
  // EVAL_CASES=EVAL-02,EVAL-05 reruns only those; EVAL_RESUME=1 skips cases that already passed a previous run
  const only = process.env.EVAL_CASES?.split(",").map((x) => x.trim()).filter(Boolean);
  const cases = only?.length ? allCases.filter((c) => only.includes(c.id)) : allCases;
  const lastPath = path.join(process.cwd(), "data", "eval", "last_run.json");
  const store = new Map<string, CaseResult>();
  try {
    const prev = JSON.parse(await fs.readFile(lastPath, "utf-8")) as { results: CaseResult[] };
    for (const r of prev.results) store.set(r.id, r);
  } catch {
    /* no previous run */
  }
  const results: CaseResult[] = [];
  let quotaHit = false;

  console.log(`Running ${cases.length} golden evaluation cases...\n`);

  for (const tc of cases) {
    const cached = store.get(tc.id);
    if (process.env.EVAL_RESUME && cached?.status === "ok") {
      results.push(cached);
      console.log(`[${tc.id}] (skipped — already completed in last run)`);
      continue;
    }
    const r: CaseResult = { id: tc.id, status: "ok", expectedAbstain: tc.expectedAbstain };
    try {
      const res = await runCopilotQuery(tc.query);
      const retrieved = res.citations.map((c) => c.citationCode);
      r.abstained = res.abstained;
      r.retrieved = retrieved;
      r.rerankMethod = res.trace.rerankMethod;
      r.ms = res.trace.totalMs;
      r.topRerank = res.citations[0]?.rerankScore;
      r.answerPreview = res.answer.slice(0, 240);

      if (!tc.expectedAbstain) {
        r.recallHit = tc.expectedCitations.some((e) => retrieved.includes(e));
      }
      r.missingKeywords = tc.expectedKeywords.filter((kw) => !norm(res.answer).includes(norm(kw)));
      r.keywordOk = r.missingKeywords.length === 0;
      r.answer = res.answer;

      if (tc.expectedAbstain) {
        r.faithful = res.abstained; // correct refusal counts as faithful
      } else if (res.abstained) {
        r.faithful = null; // nothing to judge; counted as a recall/abstention miss instead
      } else {
        const j = await judgeFaithfulness(
          tc.query,
          res.answer,
          res.citations.map((c) => ({ citationCode: c.citationCode, content: c.content }))
        );
        r.faithful = j.faithful;
        r.judgeReason = j.reason;
      }
    } catch (err) {
      r.status = "error";
      const full = err instanceof Error ? err.message : String(err);
      r.error = full.slice(0, 160);
      if (/exceeded your current quota|RESOURCE_EXHAUSTED/i.test(full)) quotaHit = true;
    }

    results.push(r);
    {
      const old = store.get(r.id);
      if (!(r.status === "error" && old?.status === "ok")) store.set(r.id, r);
      await fs.writeFile(
        lastPath,
        JSON.stringify(
          { ranAt: new Date().toISOString(), results: allCases.map((c) => store.get(c.id)).filter(Boolean) },
          null,
          2
        )
      );
    }
    if (r.status === "error") {
      console.log(`[${tc.id}] ERROR ${r.error}`);
    } else {
      console.log(
        `[${tc.id}] abstain=${r.abstained} (exp=${tc.expectedAbstain}) | recall=${r.recallHit ?? "-"} | kw=${r.keywordOk} | faithful=${r.faithful} | ${r.ms}ms`
      );
    }
    if (quotaHit) {
      console.log(
        "\nAPI quota exhausted — stopping early. Wait for the quota to reset (or enable billing), then run:\n  $env:EVAL_RESUME=1; npm run eval"
      );
      break;
    }
    await sleep(DELAY_BETWEEN_CASES_MS);
  }

  const ok = results.filter((r) => r.status === "ok");
  const errors = results.length - ok.length;
  const answerable = ok.filter((r) => !r.expectedAbstain);
  const refusals = ok.filter((r) => r.expectedAbstain);
  const judged = answerable.filter((r) => r.faithful !== null && r.faithful !== undefined);

  const recall = answerable.filter((r) => r.recallHit).length;
  const refusalOk = refusals.filter((r) => r.abstained).length;
  const falseAbstain = answerable.filter((r) => r.abstained).length;
  const faithful = judged.filter((r) => r.faithful).length;
  const kw = ok.filter((r) => r.keywordOk).length;

  console.log("\n=== Evaluation Summary ===");
  console.log(`Completed cases:               ${ok.length}/${results.length}${errors ? `  (${errors} errored — rerun to include them)` : ""}`);
  console.log(`Recall@5 (answerable):         ${pct(recall, answerable.length)}`);
  console.log(`Refusal accuracy (OOS):        ${pct(refusalOk, refusals.length)}`);
  console.log(`False abstentions (answerable):${" "}${pct(falseAbstain, answerable.length)}`);
  console.log(`Faithfulness (LLM judge):      ${pct(faithful, judged.length)}  [judged answerable answers only]`);
  console.log(`Keyword coverage:              ${pct(kw, ok.length)}`);

  const problems = ok.filter(
    (r) =>
      (r.expectedAbstain && !r.abstained) ||
      (!r.expectedAbstain && (r.abstained || !r.recallHit || r.faithful === false || !r.keywordOk))
  );
  if (problems.length > 0) {
    console.log("\n=== Cases to look at ===");
    for (const r of problems) {
      const why = [
        r.expectedAbstain && !r.abstained ? "should have refused" : "",
        !r.expectedAbstain && r.abstained ? "false abstention" : "",
        !r.expectedAbstain && !r.abstained && !r.recallHit ? `expected source not in top 5 (got ${r.retrieved?.join(", ")})` : "",
        r.faithful === false ? `judge: ${r.judgeReason}` : "",
        !r.keywordOk && !r.abstained ? `missing keyword(s): ${(r.missingKeywords ?? []).join(" | ")}` : "",
      ].filter(Boolean);
      console.log(`- ${r.id}: ${why.join("; ")} | top rerank=${r.topRerank} via ${r.rerankMethod}`);
      console.log(`    answer: ${(r.answerPreview ?? "").replace(/\s+/g, " ")}`);
    }
  }

  // Merge into the stored run: a fresh error never overwrites an earlier success
  for (const r of results) {
    const old = store.get(r.id);
    if (!(r.status === "error" && old?.status === "ok")) store.set(r.id, r);
  }
  await fs.writeFile(
    lastPath,
    JSON.stringify(
      { ranAt: new Date().toISOString(), results: allCases.map((c) => store.get(c.id)).filter(Boolean) },
      null,
      2
    )
  );
  console.log("\nDetails saved to data/eval/last_run.json");

  await getPool().end();
}

main().catch((err) => {
  console.error("Evaluation failed:", err);
  process.exit(1);
});
