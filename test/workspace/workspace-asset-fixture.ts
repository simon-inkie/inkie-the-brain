import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WORKSPACE_LEDGER_LEAF } from '../../core/embedder/workspace-ledger.js';
import { ingestWorkspaceAssets, type WorkspaceAssetOptions, type WorkspaceAssetStore } from '../../core/indexer/workspace-assets.js';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';
import { bindWorkspaceStoreTarget } from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { fixture } from './fixtures.js';

export const collection = 'fixture-assets';
export const endpoint = 'https://fixture.invalid';
export const clock = () => new Date('2026-11-21T12:00:00Z');
export const spend = { estimate: () => ({ tokens: 7, costUsd: 0.25 }), clock };

export function fakeAssetStore(profile = { collection, endpoint }) {
  const points = new Map<string, StoredPoint>();
  const deletes: string[] = [];
  const batches: string[][] = [];
  const store: WorkspaceAssetStore = {
    async validateTarget(target, name) {
      if (name !== profile.collection || target.qdrantUrl !== profile.endpoint || !target.collections.includes(name))
        throw new Error('fake target conflict');
    },
    async findOwnedSource(_name, source) {
      return [...points.values()].filter(point => point.payload.source === source);
    },
    async findAssetCandidates(_name, source, hash, limit) {
      const found = [...points.values()].filter(point => point.payload.source === source || point.payload.fileHash === hash);
      if (found.length > limit) throw new Error('fake target overflow');
      return found;
    },
    async hasAssetPointId(_name, id) { return points.has(id); },
    async upsert(_name, batch) {
      batches.push(batch.map(point => point.id));
      for (const point of batch) points.set(point.id, point);
    },
    async deleteOwned(_name, ids) { deletes.push(...ids); },
  };
  return { store, points, deletes, batches };
}

export function assetFixture(roots = ['attachments'], profile = { collection, endpoint }) {
  const f = fixture();
  const put = (source: string, data: Uint8Array | string) => {
    const path = join(f.root, source);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return path;
  };
  for (const root of roots) mkdirSync(join(f.root, root), { recursive: true });
  put('runtime.json', JSON.stringify({
    schemaVersion: 1,
    index: {
      collections: { assets: profile.collection },
      sources: roots.map((path, index) => ({ id: `asset-${index}`, role: 'assets', path })),
    },
  }));
  const ws = f.ws();
  const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json');
  const target = bindWorkspaceStoreTarget(registry, profile.endpoint);
  const ledger = put(join(ws.indexDir.slice(ws.root.length + 1), WORKSPACE_LEDGER_LEAF), JSON.stringify({
    schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: {},
  }));
  const fake = fakeAssetStore(profile);
  const apply = (options: Partial<WorkspaceAssetOptions> = {}) =>
    ingestWorkspaceAssets(ws, registry, target, { dimensions: 2, store: fake.store, ...options });
  return { ...f, ...fake, put, ws, registry, target, ledger, apply };
}

export function wave() {
  const bytes = Buffer.alloc(46);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(38, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(2, 40);
  return bytes;
}
