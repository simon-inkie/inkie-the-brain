import { GoogleGenAI } from "@google/genai";
import { config } from "../config.js";
import {
  isOpenAIEmbeddingMetered, preflightTextEmbedding, providerName, type EmbedTaskType,
} from "./provider-config.js";
export { DEFAULT_OPENAI_BASE_URL, providerName, type EmbedTaskType } from "./provider-config.js";

// ---------------------------------------------------------------------------
// Embedding provider seam (text embeddings).
//
// EMBED_PROVIDER selects the backend; everything else is environment config,
// so a new backend needs no code edit:
//
//   gemini  (default)  GEMINI_API_KEY, optional EMBED_MODEL
//   openai             Any OpenAI-compatible POST {EMBED_BASE_URL}/embeddings
//                      endpoint: Ollama, llama.cpp server, LM Studio, vLLM,
//                      or a hosted service. A local server needs no key and
//                      works offline.
//
// Shared: EMBED_MODEL, EMBED_DIMENSIONS (read in core/config.ts and sizes the
// Qdrant collections). openai only: EMBED_BASE_URL (default the Ollama
// address), EMBED_API_KEY (optional), EMBED_QUERY_PREFIX and
// EMBED_DOCUMENT_PREFIX (some local models want a task prefix),
// EMBED_SEND_DIMENSIONS=true (send `dimensions` to servers that truncate).
//
// Image, PDF and audio embedding (core/embedder/assets.ts) is Gemini-only and
// is not routed through this seam.
// ---------------------------------------------------------------------------

export interface EmbeddingProvider {
  readonly name: string;
  /** True when calls cost money, so the spend gate should price them. */
  readonly metered: boolean;
  embed(text: string, taskType: EmbedTaskType): Promise<number[]>;
}

function geminiProvider(env: NodeJS.ProcessEnv): EmbeddingProvider {
  let ai: GoogleGenAI | null = null;
  let boundKey: string | undefined;
  return {
    name: "gemini",
    metered: true,
    async embed(text, taskType) {
      const settings = preflightTextEmbedding(env, taskType);
      if (settings.name !== "gemini") throw new Error("Embedding backend changed after provider selection");
      if (!ai || boundKey !== settings.apiKey) {
        ai = new GoogleGenAI({ apiKey: settings.apiKey });
        boundKey = settings.apiKey;
      }
      const response = await ai.models.embedContent({
        model: settings.model,
        contents: text,
        config: { outputDimensionality: config.embeddingDimensions, taskType },
      });
      const values = response.embeddings?.[0]?.values;
      if (!values) throw new Error("Embedding has no values");
      return values;
    },
  };
}

function openaiProvider(env: NodeJS.ProcessEnv): EmbeddingProvider {
  return {
    name: "openai",
    get metered() { return isOpenAIEmbeddingMetered(env); },
    async embed(text, taskType) {
      const settings = preflightTextEmbedding(env, taskType);
      if (settings.name !== "openai") throw new Error("Embedding backend changed after provider selection");
      const body: Record<string, unknown> = { model: settings.model, input: settings.prefix + text };
      if (settings.sendDimensions) body.dimensions = config.embeddingDimensions;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (settings.apiKey) headers.authorization = `Bearer ${settings.apiKey}`;

      const res = await fetch(settings.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        // A redirect could send an unmetered loopback request to a metered endpoint.
        redirect: settings.metered ? "follow" : "error",
      });
      if (!res.ok) {
        // Status code stays in the message: the retry classifier matches on it.
        await res.body?.cancel().catch(() => {});
        throw new Error(`embedding request failed: HTTP ${res.status}`);
      }
      const json = (await res.json()) as { data?: { embedding?: number[] }[] };
      const values = json.data?.[0]?.embedding;
      if (!values) throw new Error("Embedding has no values");
      if (values.length !== config.embeddingDimensions) {
        throw new Error(
          `embedding has ${values.length} dimensions but EMBED_DIMENSIONS is ${config.embeddingDimensions}; set EMBED_DIMENSIONS to the model's size and index into a fresh collection`,
        );
      }
      return values;
    },
  };
}

export function createProvider(env: NodeJS.ProcessEnv = process.env): EmbeddingProvider {
  const name = providerName(env);
  switch (name) {
    case "gemini":
      return geminiProvider(env);
    case "openai":
      return openaiProvider(env);
    default:
      throw new Error("unknown EMBED_PROVIDER (expected gemini or openai)");
  }
}

let cached: EmbeddingProvider | null = null;

export function getProvider(): EmbeddingProvider {
  if (!cached) cached = createProvider();
  return cached;
}

/** Test seam: drop the cached provider so the next call re-reads the environment. */
export function resetProvider(): void {
  cached = null;
}
