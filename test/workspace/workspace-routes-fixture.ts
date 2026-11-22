import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { WorkspaceAssetStore } from '../../core/indexer/workspace-assets.js';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';
import { planWorkspaceText } from '../../core/indexer/workspace-text.js';
import { bindWorkspaceStoreTarget, verifyWorkspaceStoreTarget, type WorkspaceTargetMatch } from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { fixture } from './fixtures.js';

export const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;

export function routeFixture(extra: NodeJS.ProcessEnv = {}) {
  const f = fixture();
  Object.assign(f.env, { QDRANT_URL: 'https://store.fixture.invalid/base', EMBED_DIMENSIONS: '2' }, extra);
  const note = f.putPath(join(f.root, 'brain/notes/note.md'), 'A synthetic note');
  const runtime = {
    schemaVersion: 1, index: { collections: { brain: 'fixture-notes' },
      sources: [{ id: 'notes', role: 'brain', path: 'brain/notes' }] },
  };
  const selector = f.putPath(join(f.root, 'runtime.json'), JSON.stringify(runtime));
  const ws = f.ws();
  const readRegistry = () => loadWorkspaceIndexRegistry(ws, selector);
  const registry = readRegistry();
  const target = bindWorkspaceStoreTarget(registry, f.env.QDRANT_URL!);
  const ledgerPath = join(ws.indexDir, 'embed-spend-ledger.json');
  const ledger = () => f.putPath(ledgerPath, JSON.stringify({ schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: {} }));
  const state = () => existsSync(ws.indexDir) ? Object.fromEntries(readdirSync(ws.indexDir).map(
    name => [name, readFileSync(join(ws.indexDir, name), 'utf8')],
  )) : null;
  const points: StoredPoint[] = [];
  const lookupTarget = vi.fn(async (name: string): Promise<WorkspaceTargetMatch[]> => [{ kind: 'collection', collection: name }]);
  const store = {
    validateTarget: vi.fn<WorkspaceAssetStore['validateTarget']>(async binding => {
      await verifyWorkspaceStoreTarget(binding, { qdrantUrl: target.qdrantUrl, lookupTarget });
    }),
    findOwnedSource: vi.fn<WorkspaceAssetStore['findOwnedSource']>(async (collection, source) =>
      points.filter(point => point.payload.collection === collection && point.payload.source === source)),
    findAssetCandidates: vi.fn<WorkspaceAssetStore['findAssetCandidates']>(async () => []),
    hasAssetPointId: vi.fn<WorkspaceAssetStore['hasAssetPointId']>(async () => false),
    upsert: vi.fn<WorkspaceAssetStore['upsert']>(async (_collection, batch) => { points.push(...batch); }),
    deleteOwned: vi.fn<WorkspaceAssetStore['deleteOwned']>(async (_collection, ids) => {
      for (let i = points.length - 1; i >= 0; i--) if (ids.includes(points[i].id)) points.splice(i, 1);
    }),
  };
  const embedText = vi.fn(async () => [1, 0]);
  const createProvider = vi.fn(() => ({ dimensions: 2, embedText }));
  const deps = {
    openStore: vi.fn(async () => store),
    providerOptions: vi.fn(() => ({ spend: { createProvider, estimate: () => ({ tokens: 1, costUsd: 0.01 }) } })),
  };
  function reuseNote() {
    const [work] = planWorkspaceText(ws, registry);
    for (const unit of work.units) {
      points.push({ id: unit.id, vector: [1, 0], payload: { ...unit.payload, workspaceId: ws.workspaceId,
        storeTarget: target, collection: work.collection, source: work.source, generation: work.generation } });
    }
    return { ...work, target };
  }
  return { f, ws, registry, target, runtime, selector, readRegistry, ledger, ledgerPath, state, note, points, reuseNote,
    lookupTarget, store, deps, createProvider, embedText };
}
