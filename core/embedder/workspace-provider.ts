import type { WorkspaceIngestOptions } from '../indexer/workspace-ingest.js';
import { WorkspaceError, fail } from '../workspace-fs.js';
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

export function workspaceProviderOptions(env: NodeJS.ProcessEnv, dimensions: number) {
  const media = workspaceGeminiMedia(env, dimensions);
  const spend: NonNullable<WorkspaceIngestOptions['spend']> = {
    estimate(unit) {
      if (unit.media) return { tokens: 0, costUsd: 0.0001 };
      const rate = Number(env.GEMINI_EMBED_USD_PER_1K_TOKENS ?? '0.00019');
      if (!Number.isFinite(rate) || rate <= 0) fail('WORKSPACE_SPEND_AMOUNT_INVALID', 'text estimate requires a positive rate');
      const tokens = Math.ceil((unit.text.length + (env.EMBED_DOCUMENT_PREFIX?.length ?? 0)) / 4);
      return { tokens, costUsd: tokens / 1000 * rate };
    },
    createProvider() {
      let text: import('./provider.js').EmbeddingProvider | undefined;
      return {
        dimensions,
        async embedText(input) {
          if (!text) {
            const { createProvider } = await import('./provider.js');
            text = createProvider(env);
          }
          return settle(() => text!.embed(input, 'RETRIEVAL_DOCUMENT'));
        },
        embedMedia: media && (input => settle(() => media.embedMedia(input))),
      };
    },
  };
  return { media, spend };
}
