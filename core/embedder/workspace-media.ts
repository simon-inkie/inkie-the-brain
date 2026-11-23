import { isEmbedDryRun } from "../dry-run.mjs";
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
  const provider = (env.EMBED_PROVIDER || 'gemini').trim().toLowerCase();
  const model = env.EMBED_MODEL || 'gemini-embedding-2-preview';
  const apiKey = env.GEMINI_API_KEY;
  if (provider !== 'gemini' || !['gemini-embedding-2-preview', 'gemini-embedding-2'].includes(model) || !apiKey)
    return undefined;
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
