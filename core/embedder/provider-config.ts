export type EmbedTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";
export const DEFAULT_GEMINI_MODEL = "gemini-embedding-2-preview";
export const DEFAULT_OPENAI_BASE_URL = "http://localhost:11434/v1";

export function providerName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.EMBED_PROVIDER?.trim() || "gemini").toLowerCase();
}

function credential(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  // Both transports send the credential in an HTTP header. Refuse values
  // that would fail local Request construction or change under normalisation.
  if (/[^\x21-\x7e\xa0-\xff]/.test(value)) {
    throw new Error(`${name} is not a valid HTTP credential`);
  }
  return value;
}

export function requireGeminiApiKey(env: NodeJS.ProcessEnv): string {
  const apiKey = credential(env.GEMINI_API_KEY, "GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY not set");
  return apiKey;
}

function openaiEndpoint(env: NodeJS.ProcessEnv): URL {
  const setting = env.EMBED_BASE_URL;
  const raw = setting?.trim() ? setting : DEFAULT_OPENAI_BASE_URL;
  if (!/^https?:\/\/[^/]+/i.test(raw) || /[\x00-\x20\x7f\\?#]/.test(raw) || raw.split("/", 3)[2].includes("@")) {
    throw new Error("Invalid OpenAI-compatible embedding endpoint");
  }
  try {
    return new URL(raw);
  } catch {
    throw new Error("Invalid OpenAI-compatible embedding endpoint");
  }
}

function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.(?:\d+\.){2}\d+$/.test(url.hostname);
}

export function isOpenAIEmbeddingMetered(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.EMBED_API_KEY) || !isLoopback(openaiEndpoint(env));
}

export function preflightTextEmbedding(env: NodeJS.ProcessEnv, taskType: EmbedTaskType) {
  const name = providerName(env);
  const model = env.EMBED_MODEL?.trim();
  if (name === "gemini") {
    return { name, model: model || DEFAULT_GEMINI_MODEL, apiKey: requireGeminiApiKey(env),
      metered: true, prefix: "" } as const;
  }
  if (name !== "openai") throw new Error("Unknown EMBED_PROVIDER (expected gemini or openai)");
  if (!model) throw new Error("EMBED_MODEL not set (required when EMBED_PROVIDER=openai)");
  const endpoint = openaiEndpoint(env);
  const apiKey = credential(env.EMBED_API_KEY, "EMBED_API_KEY");
  const prefix = (taskType === "RETRIEVAL_QUERY" ? env.EMBED_QUERY_PREFIX : env.EMBED_DOCUMENT_PREFIX) ?? "";
  const url = endpoint.href.replace(/\/+$/, "") + "/embeddings";
  return { name, model, apiKey, url, metered: !!apiKey || !isLoopback(endpoint),
    prefix, sendDimensions: env.EMBED_SEND_DIMENSIONS === "true" } as const;
}
