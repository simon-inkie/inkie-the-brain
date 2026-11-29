import type { WorkspaceIngestOptions } from '../indexer/workspace-ingest.js';
import { WorkspaceError, fail } from '../workspace-fs.js';
import { preflightTextEmbedding, type EmbedTaskType } from './provider-config.js';
import { workspaceGeminiMedia } from './workspace-media.js';

async function settle<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    throw Object.assign(new WorkspaceError(
      'WORKSPACE_WRITE_UNCERTAIN', 'provider settlement is unverified and requires writer lock reconciliation',
    ), { cause });
  }
}

export function estimateWorkspaceTextEmbedding(
  env: NodeJS.ProcessEnv, text: string, taskType: EmbedTaskType, errorCode = 'WORKSPACE_PROVIDER_INVALID',
) {
  let prefix: string;
  try {
    ({ prefix } = preflightTextEmbedding(env, taskType));
  } catch {
    fail(errorCode, 'invalid text embedding backend, credentials, model or endpoint');
  }
  // Keep the workspace ledger's existing configured reservation rate.
  const rate = Number(env.GEMINI_EMBED_USD_PER_1K_TOKENS ?? '0.00019');
  if (!Number.isFinite(rate) || rate <= 0) fail('WORKSPACE_SPEND_AMOUNT_INVALID', 'text estimate requires a positive rate');
  const tokens = Math.ceil((text.length + prefix.length) / 4);
  return { tokens, costUsd: tokens / 1000 * rate };
}

export function workspaceProviderOptions(env: NodeJS.ProcessEnv, dimensions: number) {
  const settings = { ...env };
  const media = workspaceGeminiMedia(settings, dimensions);
  const spend: NonNullable<WorkspaceIngestOptions['spend']> = {
    estimate(unit) {
      if (unit.media) return { tokens: 0, costUsd: 0.0001 };
      // This runs before reservation and SDK import. Local configuration
      // failures have no provider settlement to reconcile.
      return estimateWorkspaceTextEmbedding(settings, unit.text, 'RETRIEVAL_DOCUMENT');
    },
    createProvider() {
      let text: import('./provider.js').EmbeddingProvider | undefined;
      return {
        dimensions,
        async embedText(input) {
          if (!text) {
            const { createProvider } = await import('./provider.js');
            text = createProvider(settings);
          }
          return settle(() => text!.embed(input, 'RETRIEVAL_DOCUMENT'));
        },
        embedMedia: media && (input => settle(() => media.embedMedia(input))),
      };
    },
  };
  return { media, spend };
}
