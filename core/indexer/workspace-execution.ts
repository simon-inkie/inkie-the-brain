import { readWorkspaceLedger, readWorkspaceSpendCaps } from '../embedder/workspace-ledger.js';
import { workspaceProviderOptions } from '../embedder/workspace-provider.js';
import { bindWorkspaceStoreTarget, type WorkspaceStoreTarget } from '../workspace-collection.js';
import { fail } from '../workspace-fs.js';
import type { WorkspaceIndexRegistry } from '../workspace-index-registry.js';
import type { Workspace } from '../workspace.js';
import { prepareWorkspaceAssets, type WorkspaceAssetOptions, type WorkspaceAssetStore } from './workspace-assets.js';
import { ingestWorkspaceSources, type WorkspaceIngestOptions } from './workspace-ingest.js';
import { prepareWorkspaceSessions } from './workspace-session-ingest.js';
import { hasWorkspaceCheckpoint } from './workspace-state.js';
import { planWorkspaceText } from './workspace-text.js';

export interface WorkspaceExecutionDependencies {
  readonly openStore: (target: WorkspaceStoreTarget, apiKey?: string) => Promise<WorkspaceAssetStore>;
  readonly providerOptions: (env: NodeJS.ProcessEnv, dimensions: number) => {
    readonly media?: WorkspaceAssetOptions['media'];
    readonly spend: NonNullable<WorkspaceIngestOptions['spend']>;
  };
}

export const workspaceExecutionDependencies: WorkspaceExecutionDependencies = {
  async openStore(target, apiKey) {
    const { openWorkspaceWriteStore } = await import('../qdrant/workspace-write.js');
    return openWorkspaceWriteStore(target, apiKey);
  },
  providerOptions: workspaceProviderOptions,
};

export function workspaceExecutionTarget(ws: Workspace, registry: WorkspaceIndexRegistry) {
  // Workspace writes require the dedicated, explicitly configured endpoint.
  return bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL ?? '');
}

export async function openWorkspaceExecution(
  ws: Workspace, target: WorkspaceStoreTarget, allowSpend: boolean, deps: WorkspaceExecutionDependencies,
) {
  if (allowSpend) {
    readWorkspaceSpendCaps(ws.env);
    readWorkspaceLedger(ws, target, true);
  }
  const store = await deps.openStore(target, ws.env.QDRANT_API_KEY);
  await store.validateTarget(target, target.collections[0]);
  const dimensions = Number(ws.env.EMBED_DIMENSIONS || '768');
  if (!Number.isSafeInteger(dimensions) || dimensions < 1)
    fail('WORKSPACE_VECTOR_INVALID', 'expected vector dimensions must be a positive integer');
  const paid = allowSpend ? deps.providerOptions(ws.env, dimensions) : undefined;
  return { store, dimensions, ...paid };
}

export async function executeWorkspaceTick(
  ws: Workspace, registry: WorkspaceIndexRegistry, target: WorkspaceStoreTarget,
  options: Awaited<ReturnType<typeof openWorkspaceExecution>>, assertReady?: () => void,
) {
  const { store, dimensions, media, spend } = options;
  const skipped: { source: string; reason: string }[] = [];
  const unmapped: string[] = [];
  async function* work() {
    skipped.length = unmapped.length = 0;
    const unmappedText: { collection: string; source: string }[] = [];
    const text = [...planWorkspaceText(ws, registry, ({ collection }, source) => unmappedText.push({ collection, source }))];
    for (const { collection, source } of unmappedText) {
      if (hasWorkspaceCheckpoint(ws, source))
        fail('WORKSPACE_TEXT_PATH_INVALID', 'previously indexed text source is now unmapped');
      await store.validateTarget(target, collection);
      if ((await store.findOwnedSource(collection, source)).length)
        fail('WORKSPACE_TEXT_PATH_INVALID', 'unmapped text source has surviving store points');
    }
    yield* text;
    yield* prepareWorkspaceSessions(ws, registry, target, store, unmapped);
    if (registry.sources.some(source => source.role === 'assets')) {
      yield* prepareWorkspaceAssets(ws, registry, target, {
        store, dimensions, media,
        allowSpend: !!spend,
      }, skipped);
    }
  }
  const result = await ingestWorkspaceSources(ws, target, work, {
    store, dimensions, spend,
    preflight: { assertReady, blocked: () => skipped.some(item => item.reason === 'unmapped' ||
      !spend && (item.reason === 'spend-required' || item.reason === 'media capability unavailable')) },
  });
  return { ...result, status: skipped.length ? 'partial' : result.status, unmapped, skipped };
}
