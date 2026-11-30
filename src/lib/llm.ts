import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";

export type ProviderKind = "gemini" | "openai";

const EMBEDDING_DIMS = Number(process.env.EMBEDDING_DIMENSIONS ?? "1536");

export function resolveProvider(): ProviderKind {
  const explicit = process.env.LLM_PROVIDER?.toLowerCase();
  if (explicit === "openai" && process.env.OPENAI_API_KEY) return "openai";
  if (explicit === "gemini" && process.env.GEMINI_API_KEY) return "gemini";
  if (process.env.GEMINI_API_KEY) return "gemini";
  if (process.env.OPENAI_API_KEY) return "openai";
  throw new Error(
    "No LLM API key configured. Set GEMINI_API_KEY or OPENAI_API_KEY in .env."
  );
}


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isTransient(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  // A spent DAILY quota won't recover within a retry window; fail fast with the real message.
  if (/PerDay|per day|daily/i.test(text)) return false;
  const status = (err as { status?: number })?.status;
  if (status === 429 || (typeof status === "number" && status >= 500)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(msg);
}

// Models that returned a daily-quota error in this process; skipped until restart
const exhaustedModels = new Set<string>();

function isQuota(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return (err as { status?: number })?.status === 429 || /RESOURCE_EXHAUSTED|exceeded your current quota/i.test(text);
}

/** Retries transient provider errors (503/429/network) with exponential backoff + jitter. */
async function withRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  const maxAttempts = Math.max(1, Number(process.env.LLM_MAX_RETRIES ?? "3"));
  let delay = 1500;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransient(err) || attempt >= maxAttempts) throw err;
      const wait = delay + Math.random() * 500;
      console.warn(`[llm] ${label}: transient error (attempt ${attempt}/${maxAttempts}), retrying in ${Math.round(wait)}ms`);
      await sleep(wait);
      delay *= 2;
    }
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is required.");
  return new GoogleGenAI({ apiKey });
}

function getOpenAIClient(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is required.");
  return new OpenAI({ apiKey });
}

/**
 * Generates a normalized 1536-dim embedding vector using Gemini or OpenAI.
 */
export async function embedText(text: string): Promise<number[]> {
  const [embedding] = await embedBatch([text]);
  return embedding;
}

export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const provider = resolveProvider();

  if (provider === "gemini") {
    const ai = getGeminiClient();
    const model = process.env.GEMINI_EMBED_MODEL ?? "gemini-embedding-001";
    const results: number[][] = [];

    for (const input of texts) {
      const res = await withRetry(() => ai.models.embedContent({
        model,
        contents: input,
        config: {
          outputDimensionality: EMBEDDING_DIMS,
        },
      }), "embedContent");
      const values = res.embeddings?.[0]?.values;
      if (!values || values.length === 0) {
        throw new Error("Gemini returned an empty embedding vector.");
      }
      results.push(values);
    }
    return results;
  }

  const client = getOpenAIClient();
  const model = process.env.OPENAI_EMBED_MODEL ?? "text-embedding-3-small";
  const res = await withRetry(() => client.embeddings.create({
    model,
    input: texts,
    dimensions: EMBEDDING_DIMS,
  }), "embeddings");
  return res.data.map((item) => item.embedding);
}

export interface ChatCompletionOptions {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  jsonMode?: boolean;
}

export async function generateCompletion(
  options: ChatCompletionOptions
): Promise<string> {
  const provider = resolveProvider();
  const temperature = options.temperature ?? 0.1;

  if (provider === "gemini") {
    const ai = getGeminiClient();
    const primary = process.env.GEMINI_CHAT_MODEL ?? "gemini-3.5-flash-lite";
    // Free-tier quotas are per model, so a comma-separated fallback list multiplies your daily capacity.
    const chain = [
      primary,
      ...(process.env.GEMINI_FALLBACK_MODEL ?? "").split(",").map((m) => m.trim()),
    ].filter((m, i, arr) => m && arr.indexOf(m) === i);

    const call = (m: string, withThinkingOff: boolean) =>
      ai.models.generateContent({
        model: m,
        contents: options.userPrompt,
        config: {
          systemInstruction: options.systemPrompt,
          temperature,
          // Disable "thinking" for latency; reranking/extraction don't need it
          ...(withThinkingOff ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
          ...(options.jsonMode ? { responseMimeType: "application/json" } : {}),
        },
      });

    const run = async (m: string) => {
      try {
        return await withRetry(() => call(m, true), `generateContent(${m})`);
      } catch (err) {
        // Some newer models reject thinkingBudget (the 400 message doesn't always say so); retry once without it.
        const status = (err as { status?: number })?.status;
        if (status === 400 || /thinking/i.test(err instanceof Error ? err.message : String(err))) {
          return await withRetry(() => call(m, false), `generateContent(${m}, default thinking)`);
        }
        throw err;
      }
    };

    let lastErr: unknown;
    const live = chain.filter((m) => !exhaustedModels.has(m));
    for (const m of live.length > 0 ? live : chain) {
      try {
        return (await run(m)).text ?? "";
      } catch (err) {
        lastErr = err;
        if (/PerDay|per day|daily/i.test(err instanceof Error ? err.message : String(err))) exhaustedModels.add(m);
        if (!(isTransient(err) || isQuota(err))) throw err;
        console.warn(`[llm] ${m} unavailable (quota/overload); ${m === chain[chain.length - 1] ? "no more fallbacks" : "trying next model"}`);
      }
    }
    throw lastErr;
  }

  const client = getOpenAIClient();
  const model = process.env.OPENAI_CHAT_MODEL ?? "gpt-4o-mini";
  const res = await withRetry(() => client.chat.completions.create({
    model,
    temperature,
    ...(options.jsonMode ? { response_format: { type: "json_object" } } : {}),
    messages: [
      { role: "system", content: options.systemPrompt },
      { role: "user", content: options.userPrompt },
    ],
  }), "chat");
  return res.choices[0]?.message?.content ?? "";
}
