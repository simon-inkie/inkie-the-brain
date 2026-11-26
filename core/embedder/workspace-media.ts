import { isEmbedDryRun } from "../dry-run.mjs";
import { DEFAULT_GEMINI_MODEL, preflightTextEmbedding, providerName } from './provider-config.js';
export { getMimeType } from '../workspace-file-events.js';
import type { WorkspaceMediaUnit } from '../indexer/workspace-ingest.js';

export interface WorkspaceMediaCapability {
  readonly dimensions: number;
  supports(mimeType: string): boolean;
  embedMedia(input: WorkspaceMediaUnit): Promise<readonly number[]>;
}

/** Describe compatibility without constructing an SDK client. The driver calls
 * embedMedia only after reserving the unit under the workspace spend gate. */
export function workspaceGeminiMedia(
  env: NodeJS.ProcessEnv, dimensions: number,
): WorkspaceMediaCapability | undefined {
  if (isEmbedDryRun(env.EMBED_DRY_RUN)) return undefined;
  if (providerName(env) !== 'gemini') return undefined;
  let settings;
  try {
    settings = preflightTextEmbedding(env, 'RETRIEVAL_DOCUMENT');
  } catch {
    return undefined;
  }
  if (settings.name !== 'gemini' ||
      ![DEFAULT_GEMINI_MODEL, 'gemini-embedding-2'].includes(settings.model)) return undefined;
  const { apiKey, model } = settings;
  const supported = new Set([
    'image/png', 'image/jpeg', 'application/pdf', 'audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/ogg',
  ]);
  let client: import('@google/genai').GoogleGenAI | undefined;
  return {
    dimensions,
    supports: mimeType => supported.has(mimeType),
    async embedMedia({ mimeType, bytes }) {
      if (!supported.has(mimeType)) throw new Error('Unsupported workspace media MIME type');
      const { GoogleGenAI } = await import('@google/genai');
      client ??= new GoogleGenAI({ apiKey });
      const response = await client.models.embedContent({
        model,
        contents: [{ parts: [{ inlineData: { mimeType, data: Buffer.from(bytes).toString('base64') } }] }],
        config: { outputDimensionality: dimensions, taskType: 'RETRIEVAL_DOCUMENT' },
      });
      const vector = response.embeddings?.[0]?.values;
      if (!vector) throw new Error('No workspace media embedding returned');
      return vector;
    },
  };
}
