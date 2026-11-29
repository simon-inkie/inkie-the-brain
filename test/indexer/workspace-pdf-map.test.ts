import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeWorkspaceTick } from '../../core/indexer/workspace-execution.js';
import { WORKSPACE_ASSET_MAP_LEAF } from '../../core/indexer/workspace-assets.js';
import { rawAssetHash } from '../../core/indexer/workspace-pdf.js';
import { readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import { bindWorkspaceStoreTarget, matchesWorkspaceStoreTarget } from '../../core/workspace-collection.js';
import * as workspaceFs from '../../core/workspace-fs.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { assetFixture, collection, endpoint, spend, wave } from '../workspace/workspace-asset-fixture.js';
import { makePdf, source } from '../workspace/workspace-pdf-builders.js';

const legacy = vi.hoisted(() => ({
  config: { indexStatePath: '', workspaceRoot: '', collections: { brain: 'fixture-legacy-notes' } },
  ensureCollections: vi.fn(async () => {}),
  embedTexts: vi.fn(async (_texts: string[], _task: string) => [[0.25, 0.5]]),
  upsertPoints: vi.fn(async (_collection: string, _points: unknown[]) => {}),
}));

vi.mock('../../core/config.js', () => ({ config: legacy.config }));
vi.mock('../../core/embedder/text.js', () => ({ embedTexts: legacy.embedTexts }));
vi.mock('../../core/embedder/provider.js', () => { throw new Error('real provider forbidden'); });
vi.mock('@google/genai', () => { throw new Error('real provider SDK forbidden'); });
vi.mock('@qdrant/js-client-rest', () => { throw new Error('real store SDK forbidden'); });
vi.mock('../../core/qdrant/client.js', () => ({
  ensureCollections: legacy.ensureCollections,
  upsertPoints: legacy.upsertPoints,
  deleteBySource: () => { throw new Error('unexpected legacy delete'); },
  getCollectionPointCount: () => { throw new Error('unexpected legacy count'); },
}));

type MapFault = 'drop-prior' | 'fabricate-absent';
const skipped = 'attachments/retained.wav';
const unrecorded = 'attachments/unrecorded.wav';
const opaque = 'attachments/unvisited.bin';
const previous = { hash: 'opaque-generation', extra: { untouched: [true, null, 7] } };
const note = 'brain/notes/text.md';
const notes = 'fixture-workspace-notes';
const body = '# Fixture note\n\nA synthetic entry.';

async function mixed(f: ReturnType<typeof assetFixture>, fault?: MapFault) {
  const pdf = await makePdf(7);
  f.put(source, pdf);
  f.put(skipped, wave());
  f.put(unrecorded, wave());
  const notePath = f.put(note, body);
  f.put('runtime.json', JSON.stringify({
    schemaVersion: 1,
    index: {
      collections: { assets: collection, brain: notes },
      sources: [{ id: 'attachments', role: 'assets', path: 'attachments' },
        { id: 'notes', role: 'brain', path: 'brain/notes' }],
    },
  }));
  const registry = loadWorkspaceIndexRegistry(f.ws, 'runtime.json');
  const target = bindWorkspaceStoreTarget(registry, endpoint);
  writeFileSync(f.ledger, JSON.stringify({ schemaVersion: 1, workspaceId: f.ws.workspaceId, storeTarget: target, days: {} }));
  const map = join(f.ws.indexDir, WORKSPACE_ASSET_MAP_LEAF);
  writeFileSync(map, JSON.stringify({ assets: { [skipped]: previous, [opaque]: [2, 'opaque'] }, totalAssetsIndexed: 99 }));
  const realPublish = workspaceFs.atomicDerivedSync;
  using publish = vi.spyOn(workspaceFs, 'atomicDerivedSync').mockImplementation((path, bytes, authorise) => {
    if (fault && path === map && bytes) {
      const state = JSON.parse(Buffer.from(bytes).toString());
      if (fault === 'drop-prior') delete state.assets[skipped];
      else state.assets[unrecorded] = { hash: 'fabricated' };
      state.totalAssetsIndexed = Object.keys(state.assets).length;
      bytes = Buffer.from(JSON.stringify(state));
    }
    return realPublish(path, bytes, authorise);
  });

  const embedMedia = vi.fn(async () => [0.25, 0.5]);
  const embedText = vi.fn(async () => [0.5, 0.25]);
  const result = await executeWorkspaceTick(f.ws, registry, target, {
    dimensions: 2, media: { dimensions: 2, supports: mime => mime === 'application/pdf', embedMedia },
    spend: { ...spend, createProvider: () => ({ dimensions: 2, embedText, embedMedia }) },
    store: {
      ...f.store,
      async validateTarget(binding, name) {
        expect(matchesWorkspaceStoreTarget(binding, target)).toBe(true);
        expect(target.collections).toContain(name);
      },
    },
  });
  expect(result).toMatchObject({
    status: 'partial',
    skipped: [skipped, unrecorded].map(source => ({ source, reason: 'media capability unavailable' })),
    sources: [{ source: note, acceptedUnits: 1 }, { source, acceptedUnits: 2 }],
  });
  expect(embedMedia).toHaveBeenCalledTimes(2);
  expect(embedText).toHaveBeenCalledOnce();
  expect(f.batches).toHaveLength(3);
  expect(f.deletes).toEqual([]);
  const textCheckpoint = readWorkspaceCheckpoint(f.ws, {
    target, collection: notes, source: note, generation: rawAssetHash(body),
  }, 'units');
  expect(textCheckpoint).toEqual({ kind: 'units', acceptedUnits: 1 });
  const pdfCheckpoint = readWorkspaceCheckpoint(f.ws, {
    target, collection, source, generation: rawAssetHash(pdf),
  }, 'units');
  expect(pdfCheckpoint).toEqual({ kind: 'units', acceptedUnits: 2 });

  const verifyMap = () => {
    const { assets, totalAssetsIndexed } = JSON.parse(readFileSync(map, 'utf8'));
    expect(assets[skipped], 'skipped record must retain its opaque prior value').toEqual(previous);
    expect(assets[unrecorded], 'skip must not create a record').toBeUndefined();
    expect(assets[opaque]).toEqual([2, 'opaque']);
    expect(assets[source]).toMatchObject({ assetType: 'pdf', chunks: 2, hash: `sha256:${rawAssetHash(pdf)}` });
    expect(Object.keys(assets).sort()).toEqual([opaque, skipped, source].sort());
    expect(totalAssetsIndexed).toBe(3);
  };
  return { verifyMap, map, notePath };
}

describe.skipIf(process.platform !== 'linux')('3E mixed workspace tick and legacy file-map', () => {
  let f: ReturnType<typeof assetFixture> | undefined;
  afterEach(() => f?.clean());

  it('merges only completed PDF records beside the shared text checkpoint and ordinary legacy file-map merge', async () => {
    f = assetFixture();
    const { verifyMap, map, notePath } = await mixed(f);
    verifyMap();
    const workspaceBytes = readFileSync(map);
    Object.assign(legacy.config, { workspaceRoot: f.root, indexStatePath: join(f.base, 'legacy-index-state.json') });
    const prior = { hash: 'previous', indexedAt: 'previous', collection: legacy.config.collections.brain, chunks: 3 };
    const sibling = 'brain/notes/other.md';
    writeFileSync(legacy.config.indexStatePath, JSON.stringify({ files: { [sibling]: prior, [note]: prior }, lastFullIndex: null }));
    const { indexFile } = await import('../../core/indexer/files.js');
    await indexFile(notePath);
    const legacyBytes = readFileSync(legacy.config.indexStatePath);
    const receipt = JSON.parse(legacyBytes.toString());
    expect(receipt.files[sibling]).toEqual(prior);
    expect(receipt.files[note]).toEqual({
      hash: rawAssetHash(body), collection: legacy.config.collections.brain, chunks: 1, indexedAt: expect.any(String),
    });
    expect(Object.keys(receipt.files).sort()).toEqual([note, sibling].sort());
    expect(receipt.lastFullIndex).toBeNull();
    expect(legacy.embedTexts).toHaveBeenCalledExactlyOnceWith([body], 'RETRIEVAL_DOCUMENT');
    expect(legacy.upsertPoints).toHaveBeenCalledExactlyOnceWith(legacy.config.collections.brain, [
      expect.objectContaining({ payload: expect.objectContaining({ source: note, totalChunks: 1 }) }),
    ]);
    await indexFile(notePath);
    expect(legacy.embedTexts).toHaveBeenCalledOnce();
    expect(legacy.upsertPoints).toHaveBeenCalledOnce();
    expect(readFileSync(legacy.config.indexStatePath)).toEqual(legacyBytes);
    expect(readFileSync(map)).toEqual(workspaceBytes);
  });

  it.each([
    ['drop-prior', 'skipped record must retain its opaque prior value'],
    ['fabricate-absent', 'skip must not create a record'],
  ] as const)('skip-map-retains-only-existing: rejects map publication fault %s', async (fault, message) => {
    f = assetFixture();
    const { verifyMap } = await mixed(f, fault);
    expect(verifyMap).toThrow(message);
  });
});
