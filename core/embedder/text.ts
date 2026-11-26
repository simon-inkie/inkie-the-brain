import { createProvider, type EmbeddingProvider, type EmbedTaskType } from "./provider.js";
import { isOpenAIEmbeddingMetered, preflightTextEmbedding, providerName } from "./provider-config.js";
import {
  isDryRun,
  dryRunVector,
  admitEmbeddingUnits,
  chargeTick,
  chargeTextAttempt,
  reserveHostedTextBatch,
} from "./gate.js";

// Re-export gate symbols so callers importing them from here keep working.
export {
  EmbedQuotaExceededError,
  resetTickCounter,
  flushTelemetry,
} from "./gate.js";

// ---------------------------------------------------------------------------
// 429 backoff/retry
// ---------------------------------------------------------------------------
//
// New GCP projects start with low Generative Language API rate limits (RPM/TPM).
// A burst of parallel embed calls trips 429 RESOURCE_EXHAUSTED. Without retry the
// indexer just fails the whole session and moves on (silent gap) — and the
// watcher would 429-loop forever. Retry with exponential backoff + jitter so the
// pipeline self-throttles through the quota. Non-429 errors throw immediately.

const EMBED_MAX_RETRIES = parseInt(process.env.EMBED_MAX_RETRIES ?? "6", 10);

// Retry both rate-limits (429) AND transient server errors (500/503). All are
// recoverable on retry; a non-retryable error (bad request, auth) throws
// immediately. Without this a single transient blip fails the whole session.
function isRetryableError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return (
    msg.includes("429") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("503") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("500") ||
    msg.includes("INTERNAL")
  );
}

async function embedContentWithRetry(
  provider: EmbeddingProvider,
  taskType: EmbedTaskType,
  request: { text: string; chars: number; costUsd: number },
  reservationDay: string | undefined,
): Promise<number[]> {
  let delayMs = 2000;
  for (let attempt = 1; ; attempt++) {
    // Admission failures are not retryable transport failures.
    chargeTextAttempt(request, reservationDay, attempt > 1);
    try {
      return await provider.embed(request.text, taskType);
    } catch (e) {
      if (isRetryableError(e) && attempt <= EMBED_MAX_RETRIES) {
        // jitter avoids a thundering-herd retry when a whole batch fails together
        const jitter = Math.floor((attempt * 137) % 500);
        const wait = delayMs + jitter;
        console.error(
          `[embedder] retryable provider error (attempt ${attempt}/${EMBED_MAX_RETRIES}), waiting ${wait}ms`
        );
        await new Promise((r) => setTimeout(r, wait));
        delayMs = Math.min(delayMs * 2, 60000);
        continue;
      }
      throw e;
    }
  }
}

function estimateRate(name: string, env: NodeJS.ProcessEnv): number {
  const rate = Number(name === 'openai'
    ? env.OPENAI_EMBED_USD_PER_1K_TOKENS ?? '0.001'
    : env.GEMINI_EMBED_USD_PER_1K_TOKENS ?? '0.00019');
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error('Hosted embedding requires a positive finite estimated cost rate');
  }
  return rate;
}

function dryRunEstimate(texts: readonly string[], taskType: EmbedTaskType, env: NodeJS.ProcessEnv) {
  const name = providerName(env);
  const prefix = name === 'openai'
    ? (taskType === "RETRIEVAL_QUERY" ? env.EMBED_QUERY_PREFIX : env.EMBED_DOCUMENT_PREFIX) ?? ""
    : "";
  const chars = texts.reduce((sum, text) => sum + text.length + prefix.length, 0);
  // A projection never needs valid credentials or a working endpoint. An
  // invalid endpoint still receives a hosted estimate if corrected later.
  let metered = true;
  if (name === 'openai') {
    try { metered = isOpenAIEmbeddingMetered(env); } catch { /* assume hosted */ }
  }
  const billable = texts.reduce((sum, text) => sum + Math.max(text.length + prefix.length, 4), 0);
  return { chars, costUsd: metered ? (billable / 4000) * estimateRate(name, env) : 0 };
}

// ---------------------------------------------------------------------------
// embedTexts — main export
// ---------------------------------------------------------------------------

export async function embedTexts(
  texts: string[],
  taskType: EmbedTaskType,
  pacing?: { groupSize: number; pauseBetweenGroupsMs?: number },
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const groupSize = pacing?.groupSize ?? texts.length;
  if (!Number.isSafeInteger(groupSize) || groupSize < 1) {
    throw new Error("Text embedding group size must be a positive integer");
  }
  const env = { ...process.env };
  if (isDryRun()) {
    const { chars, costUsd } = dryRunEstimate(texts, taskType, env);
    chargeTick(texts.length, chars, costUsd);
    return texts.map(() => dryRunVector());
  }

  // Keep admission and transport on an identical config for this batch.
  const settings = preflightTextEmbedding(env, taskType);
  const rate = settings.metered ? estimateRate(settings.name, env) : 0;
  const requests = texts.map(text => {
    const chars = text.length + settings.prefix.length;
    return { text, chars, costUsd: (Math.max(chars, 4) / 4000) * rate };
  });
  const provider = createProvider(env);
  // A later transport failure can leave part of this reservation unused.
  // Keeping it preserves the cap across concurrent batches and process exits.
  const reservationDay = settings.metered ? reserveHostedTextBatch(requests) : undefined;

  const vectors: number[][] = [];
  // Concurrency 3 (was 5): gentler burst against new-project rate limits; the
  // 429 backoff/retry below is the real resilience, this just reduces how often
  // we hit it.
  const concurrency = 3;

  for (let start = 0; start < requests.length; start += groupSize) {
    const end = Math.min(start + groupSize, requests.length);
    if (!settings.metered) admitEmbeddingUnits(end - start);
    for (let i = start; i < end; i += concurrency) {
      const batch = requests.slice(i, Math.min(i + concurrency, end));
      const batchVectors = await Promise.all(
        batch.map((request) => embedContentWithRetry(provider, taskType, request, reservationDay))
      );
      vectors.push(...batchVectors);
    }
    if (end < requests.length && pacing?.pauseBetweenGroupsMs) {
      await new Promise((resolve) => setTimeout(resolve, pacing.pauseBetweenGroupsMs));
    }
  }

  return vectors;
}

export async function embedText(
  text: string,
  taskType: EmbedTaskType
): Promise<number[]> {
  const results = await embedTexts([text], taskType);
  return results[0];
}
