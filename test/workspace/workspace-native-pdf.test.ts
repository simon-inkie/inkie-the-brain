import './mutation-runtime-trap.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceLedger } from '../../core/embedder/workspace-ledger.js';
import { WORKSPACE_ASSET_MAP_LEAF } from '../../core/indexer/workspace-assets.js';
import type { StoredPoint, WorkspaceMediaUnit } from '../../core/indexer/workspace-ingest.js';
import { rawAssetHash } from '../../core/indexer/workspace-pdf.js';
import { readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import * as workspaceFs from '../../core/workspace-fs.js';
import { WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { startWorkspaceWatcher } from '../../daemon/workspace-watcher.js';
import { assetFixture, collection, spend, wave } from './workspace-asset-fixture.js';

const source = 'attachments/current.pdf';
const oldSource = 'attachments/previous.pdf';
const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;
const nativeSuffix = '— native multimodal embedding';

async function makePdf(pages: number) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < pages; i++) pdf.addPage([72 + i, 72]);
  return Buffer.from(await pdf.save());
}

function uuid(seed: string) {
  const h = rawAssetHash(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function maintenance(hash: string, key = source, chunk = 0): StoredPoint {
  return {
    id: `maintenance-${key}-${chunk}`, vector: [chunk + 0.25, 0.5],
    payload: {
      source: key, collection, fileHash: `sha256:${hash}`, assetType: 'pdf',
      title: basename(key), chunk, totalChunks: 2,
      content: `[PDF: ${basename(key)}, pages ${chunk === 0 ? '1-6' : '7-7'}]`,
      contentHash: rawAssetHash(`${hash}:${chunk}`),
    },
  };
}

function producer(hash: string, key = source, chunk = 0, pages = 7): StoredPoint {
  const small = pages <= 6;
  const span = `${chunk + 1}-${Math.min(pages, chunk + 6)}`;
  return {
    id: `producer-${key}-${chunk}`, vector: [chunk + 0.75, 0.25],
    payload: {
      source: key, collection, fileHash: `sha256:${hash}`, assetType: 'pdf', mimeType: 'application/pdf',
      title: small ? 'Document' : `Document (p${span})`, chunk, totalChunks: small ? 1 : pages,
      totalPages: pages, pageNumber: small ? null : chunk + 1,
      content: `[PDF: Document, ${small ? `${pages} pages` : `pages ${span}`} ${nativeSuffix}]`,
    },
  };
}

function patch(point: StoredPoint, payload: Record<string, unknown>): StoredPoint {
  return { ...point, payload: { ...point.payload, ...payload } };
}

function freeze(point: StoredPoint) {
  Object.freeze(point.vector);
  Object.freeze(point.payload);
  return Object.freeze(point);
}

describe.skipIf(!supported)('R26 workspace native PDF', () => {
  let s: ReturnType<typeof assetFixture> | undefined;
  afterEach(() => s?.clean());

  async function setup(pages = 7) {
    s = assetFixture();
    const raw = await makePdf(pages);
    s.put(source, raw);
    const hash = rawAssetHash(raw);
    const binding = { target: s.target, collection, source, generation: hash };
    const ws = s.ws;
    const checkpoint = () => readWorkspaceCheckpoint(ws, binding, 'units');
    const map = join(ws.indexDir, WORKSPACE_ASSET_MAP_LEAF);
    const embedMedia = vi.fn(async (_input: WorkspaceMediaUnit) => [0.1, 0.2]);
    const media = { dimensions: 2, supports: () => true, embedMedia };
    const points = s.points;
    const seed = (...stored: StoredPoint[]) => {
      for (const point of stored) points.set(point.id, freeze(point));
    };
    return { ...s, raw, hash, checkpoint, map, media, embedMedia, seed };
  }

  it.each(['producer', 'maintenance'] as const)('adopts a complete same-source %s group in place', async layout => {
    const f = await setup();
    const group = layout === 'producer'
      ? [producer(f.hash, source, 6), producer(f.hash)]
      : [maintenance(f.hash, source, 1), maintenance(f.hash)];
    f.seed(...group);
    expect(await f.apply()).toMatchObject({ status: 'complete', sources: [{ acceptedUnits: 2 }] });
    expect(f.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 2 });
    expect([...f.points.values()]).toEqual(group);
    expect(f.batches).toEqual([]);
    expect(f.deletes).toEqual([]);
    const state = readFileSync(f.map, 'utf8');
    expect(JSON.parse(state).assets[source].chunks).toBe(2);
    expect((await f.apply()).status).toBe('complete');
    expect(readFileSync(f.map, 'utf8')).toBe(state);
    expect(f.batches).toEqual([]);
  });

  it('adopts the distinct single-unit producer layout', async () => {
    const f = await setup(2);
    f.seed(producer(f.hash, source, 0, 2));
    expect(await f.apply()).toMatchObject({ status: 'complete', sources: [{ acceptedUnits: 1 }] });
    expect(f.batches).toEqual([]);
  });

  it('dry-run fences zero-spend PDF relocation before any writes', async () => {
    const f = await setup();
    const group = [producer(f.hash, oldSource), producer(f.hash, oldSource, 6)];
    f.seed(...group);
    f.ws.env.EMBED_DRY_RUN = 'true';
    const ledger = readFileSync(f.ledger, 'utf8');
    using validateTarget = vi.spyOn(f.store, 'validateTarget');
    using writeState = vi.spyOn(workspaceFs, 'atomicDerivedSync');

    const result = await f.apply({ media: f.media });

    expect(f.batches).toEqual([]);
    expect(f.deletes).toEqual([]);
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(writeState).not.toHaveBeenCalled();
    expect([...f.points.values()]).toEqual(group);
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
    expect(f.checkpoint()).toBeNull();
    expect(existsSync(f.map)).toBe(false);
    expect(validateTarget).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'dry-run', sources: [], skipped: [] });
  });

  it.each(['producer', 'maintenance'] as const)('relocates a complete %s group in one batch with compatible collision handling', async layout => {
    const f = await setup();
    const donor = layout === 'producer' ? producer : maintenance;
    const group = [donor(f.hash, oldSource), donor(f.hash, oldSource, layout === 'producer' ? 6 : 1)];
    const seed = uuid(`${collection}:${source}:0`);
    const collision = { id: seed, vector: [8, 9], payload: { source: 'unrelated.pdf', collection, fileHash: 'other' } };
    f.seed(...group, collision);
    expect((await f.apply()).status).toBe('complete');
    const expectedIds = [uuid(`${seed}:1`), uuid(`${collection}:${source}:${group[1].payload.chunk}`)];
    expect(f.batches).toEqual([expectedIds]);
    expect(expectedIds.map(id => f.points.get(id)?.vector)).toEqual(group.map(point => point.vector));
    expect(expectedIds.map(id => f.points.get(id)?.payload)).toEqual(group.map((point, i) => expect.objectContaining({
      source, chunk: point.payload.chunk, workspaceId: f.ws.workspaceId, storeTarget: f.target,
      contentHash: rawAssetHash(`${f.hash}:${i}`),
    })));
    expect(f.points.get(seed)).toEqual(collision);
    expect(group.map(point => f.points.get(point.id))).toEqual(group);
    expect(f.deletes).toEqual([]);
    expect((await f.apply()).status).toBe('complete');
    expect(f.batches).toEqual([expectedIds]);
  });

  it('refuses watcher PDF relocation when the mount changes during final target validation', async () => {
    const f = await setup();
    f.ws.env.QDRANT_URL = f.target.qdrantUrl;
    f.ws.env.EMBED_DIMENSIONS = '2';
    const group = [producer(f.hash, oldSource), producer(f.hash, oldSource, 6)];
    f.seed(...group);
    const ledger = readFileSync(f.ledger, 'utf8');
    const createProvider = vi.fn(() => ({ dimensions: 2, embedText: vi.fn(), embedMedia: f.embedMedia }));
    const validate = f.store.validateTarget.bind(f.store);
    using validateTarget = vi.spyOn(f.store, 'validateTarget');
    using checkId = vi.spyOn(f.store, 'hasAssetPointId');
    let mount = 'mount-a';
    let armed = false;
    let flush!: () => Promise<void>;
    const watcher = await startWorkspaceWatcher(f.ws, f.registry, true, () => f.registry, {
      openStore: async () => f.store,
      providerOptions: () => ({ media: f.media, spend: { ...spend, createProvider } }),
      observeRoot: () => {
        if (!armed && checkId.mock.calls.length) {
          armed = true;
          validateTarget.mockImplementationOnce(async (...args) => {
            await validate(...args);
            mount = 'replacement-mount';
          });
        }
        return mount;
      },
      report: vi.fn(), clock: () => 0,
      limits: { maxUnlinksPerBurst: 2, maxIdsPerDelete: 4, maxIdsPerWindow: 8, windowMs: 5000, deleteTimeoutMs: 50 },
      async subscribe(_ws, _entries, handlers) {
        flush = async () => { handlers.ready(); await handlers.flush(); };
        return async () => {};
      },
    });
    expect(watcher.status).toBe('watching');

    const [settlement] = await Promise.allSettled([flush()]);
    expect(mount).toBe('replacement-mount');
    expect(f.batches).toEqual([]);
    expect(settlement).toMatchObject({ status: 'rejected', reason: { code: 'WORKSPACE_WATCH_READINESS' } });
    expect([...f.points.values()]).toEqual(group);
    expect(f.deletes).toEqual([]);
    expect(f.checkpoint()).toBeNull();
    expect(existsSync(f.map)).toBe(false);
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('retries after one ACK in a fresh process and embeds the missing unit despite reusable-looking decoys', async () => {
    const f = await setup();
    f.embedMedia.mockImplementationOnce(async input => {
      expect((await PDFDocument.load(input.bytes)).getPageCount()).toBe(6);
      return [0.25, 0.5];
    }).mockImplementationOnce(async input => {
      expect((await PDFDocument.load(input.bytes)).getPageCount()).toBe(1);
      expect(f.batches).toHaveLength(1);
      expect(f.checkpoint()).toBeNull();
      throw new Error('second unit failed after first ACK');
    });
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('second unit failed after first ACK');
    const first = [...f.points.values()][0];
    expect(first.payload.contentHash).toBe(rawAssetHash(`${f.hash}:0`));
    expect(f.checkpoint()).toBeNull();
    expect(existsSync(f.map)).toBe(false);
    expect(existsSync(join(f.ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(false);
    expect(readWorkspaceLedger(f.ws, f.target).days['2026-11-21'].calls).toBe(2);
    const missing = maintenance(f.hash, source, 1);
    const decoy = {
      id: uuid(`${collection}:${source}:1`), vector: [9, 9],
      payload: { ...missing.payload, source: 'attachments/decoy.pdf', fileHash: 'sha256:' + '0'.repeat(64) },
    };
    f.seed(decoy);
    const fakeStorePath = join(f.base, 'fake-store.json');
    const receiptPath = join(f.base, 'retry-receipt.json');
    writeFileSync(fakeStorePath, JSON.stringify([...f.points.values()]));
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { PDFDocument } from 'pdf-lib';
      import { loadWorkspace } from './core/workspace.ts';
      import { loadWorkspaceIndexRegistry } from './core/workspace-index-registry.ts';
      import { bindWorkspaceStoreTarget } from './core/workspace-collection.ts';
      import { ingestWorkspaceAssets } from './core/indexer/workspace-assets.ts';
      import { fakeAssetStore, endpoint, spend } from './test/workspace/workspace-asset-fixture.ts';
      globalThis.fetch = () => { throw new Error('offline fixture'); };
      const ws = loadWorkspace({ WORKSPACE_ROOT: process.argv[1], HOME: process.env.HOME });
      const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json');
      const target = bindWorkspaceStoreTarget(registry, endpoint);
      const { store, points, batches, deletes } = fakeAssetStore();
      for (const point of JSON.parse(readFileSync(process.argv[2], 'utf8'))) points.set(point.id, point);
      const pages = [];
      const media = { dimensions: 2, supports: () => true, async embedMedia({ bytes }) {
        pages.push((await PDFDocument.load(bytes)).getPageCount());
        return [0.6, 0.7];
      }};
      const options = { store, dimensions: 2, media, spend };
      const result = await ingestWorkspaceAssets(ws, registry, target, options);
      const repeat = await ingestWorkspaceAssets(ws, registry, target, options);
      writeFileSync(process.argv[3], JSON.stringify({ result, repeat, points: [...points.values()], pages, batches, deletes }));
    `, f.root, fakeStorePath, receiptPath], { encoding: 'utf8', timeout: 15000 });
    expect(child.status, child.stderr || String(child.error)).toBe(0);
    expect(existsSync(receiptPath), child.stderr).toBe(true);
    const retry = JSON.parse(readFileSync(receiptPath, 'utf8'));
    expect(retry.pages).toEqual([1]);
    expect(retry.batches).toEqual([[uuid(`${decoy.id}:1`)]]);
    expect(retry.points).toEqual([first, decoy, expect.objectContaining({
      vector: [0.6, 0.7], payload: expect.objectContaining(missing.payload),
    })]);
    expect(retry.deletes).toEqual([]);
    expect(retry.result.status).toBe('complete');
    expect(retry.repeat.status).toBe('complete');
    expect(f.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 2 });
    expect(readWorkspaceLedger(f.ws, f.target).days['2026-11-21'].calls).toBe(3);
  });

  const malformed: [string, (hash: string) => StoredPoint[]][] = [
    ['producer partial', h => [producer(h)]],
    ['mixed layouts', h => [maintenance(h), producer(h, source, 6)]],
    ['text bearing', h => [patch(maintenance(h), { textContent: 'text' }), maintenance(h, source, 1)]],
    ['duplicate chunk', h => [maintenance(h), { ...maintenance(h), id: 'duplicate-chunk' }]],
    ['fractional chunk', h => [patch(maintenance(h), {
      chunk: 0.5, content: '[PDF: current.pdf, pages 4-7]', contentHash: rawAssetHash(`${h}:0.5`),
    })]],
    ['out of bounds chunk', h => [patch(maintenance(h), {
      chunk: 2, content: '[PDF: current.pdf, pages 13-7]', contentHash: rawAssetHash(`${h}:2`),
    })]],
    ['bad producer offset', h => [producer(h), producer(h, source, 1)]],
    ['bad range', h => [patch(maintenance(h), { content: '[PDF: current.pdf, pages 1-5]' }), maintenance(h, source, 1)]],
    ['bad count', h => [patch(maintenance(h), { totalChunks: 3 })]],
    ['bad native marker', h => [patch(producer(h), { pageNumber: 2 }), producer(h, source, 6)]],
    ['bad unit hash', h => [patch(maintenance(h), { contentHash: 'unproved' })]],
    ['different generation', h => [patch(maintenance(h), { fileHash: 'sha256:' + '0'.repeat(64) })]],
    ['wrong dimensions', h => [{ ...maintenance(h), vector: [1] }]],
    ['nonfinite vector', h => [{ ...maintenance(h), vector: [1, Infinity] }]],
    ['unproved filename', h => [patch(maintenance(h), { content: '[PDF: previous.pdf, pages 1-6]' })]],
    ['wrong title', h => [patch(maintenance(h), { title: 'previous.pdf' })]],
    ['relocated partial', h => [maintenance(h, oldSource)]],
    ['ambiguous partial', h => [maintenance(h), maintenance(h, oldSource)]],
    ['ambiguous relocation', h => [maintenance(h, oldSource), maintenance(h, oldSource, 1), producer(h, 'other.pdf')]],
    ['invalid historical source', h => [maintenance(h, '../outside.pdf'), maintenance(h, '../outside.pdf', 1)]],
    ['wrong concrete collection', h => [patch(maintenance(h), { collection: 'wrong' })]],
    ['incomplete ownership fence', h => [patch(maintenance(h), { workspaceId: 'foreign' })]],
  ];

  it.each(malformed)('refuses %s without spend, checkpoint, deletion or map replacement', async (_name, make) => {
    const f = await setup();
    const group = make(f.hash);
    f.seed(...group);
    const original = { assets: { [source]: { hash: 'old', extra: ['keep', 'exactly'] } }, totalAssetsIndexed: 1 };
    writeFileSync(f.map, JSON.stringify(original, null, 3));
    const state = readFileSync(f.map, 'utf8');
    const ledger = readFileSync(f.ledger, 'utf8');
    expect(await f.apply({ spend, media: f.media })).toMatchObject({ status: 'partial', sources: [], skipped: [{ source }] });
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(f.deletes).toEqual([]);
    expect([...f.points.values()]).toEqual(group);
    expect(f.checkpoint()).toBeNull();
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
    expect(readFileSync(f.map, 'utf8')).toBe(state);
  });

  it('refuses duplicate point IDs returned by candidate lookup', async () => {
    const f = await setup();
    const first = maintenance(f.hash);
    vi.spyOn(f.store, 'findAssetCandidates').mockResolvedValue([first, { ...maintenance(f.hash, source, 1), id: first.id }]);
    expect((await f.apply({ spend, media: f.media })).status).toBe('partial');
    expect(f.checkpoint()).toBeNull();
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
  });

  it('refuses incomplete target evidence after a completion checkpoint', async () => {
    const f = await setup();
    const group = [maintenance(f.hash), maintenance(f.hash, source, 1)];
    f.seed(...group);
    await f.apply();
    f.points.delete(group[1].id);
    f.put('attachments/aaa.wav', wave());
    const state = readFileSync(f.map, 'utf8');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_CHECKPOINT_INVALID');
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(readFileSync(f.map, 'utf8')).toBe(state);
  });

  it('refuses an overflowing lookup without truncating it to an admissible group', async () => {
    const f = await setup();
    vi.spyOn(f.store, 'findAssetCandidates').mockResolvedValue(
      Array.from({ length: 1025 }, (_, i) => maintenance(f.hash, `donor-${i}.pdf`)),
    );
    const result = await f.apply({ spend, media: f.media });
    expect(result.skipped).toEqual([{ source, reason: 'conflicting asset points' }]);
    expect(f.checkpoint()).toBeNull();
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
  });

  it('bounds destination ID collision resolution before reserving spend', async () => {
    const f = await setup();
    const occupied = vi.spyOn(f.store, 'hasAssetPointId').mockImplementation(async () => {
      if (occupied.mock.calls.length > 1024) throw new Error('unexpected additional ID lookup');
      return true;
    });
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_ASSET_ID_LIMIT');
    expect(f.checkpoint()).toBeNull();
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
  });

  it('requires permission and a ledger before embedding a validated missing unit', async () => {
    const f = await setup();
    f.seed(maintenance(f.hash));
    expect(await f.apply({ media: f.media })).toMatchObject({
      status: 'partial', skipped: [{ source, reason: 'spend-required' }],
    });
    writeFileSync(f.ledger, '{}');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_LEDGER_INVALID');
    expect(f.checkpoint()).toBeNull();
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(existsSync(f.map)).toBe(false);
  });

  it('rejects excess PDF pages before any store or embed call', async () => {
    const f = await setup(51);
    const validateTarget = vi.spyOn(f.store, 'validateTarget');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_PDF_PAGE_LIMIT');
    expect(validateTarget).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.checkpoint()).toBeNull();
  });

  it('rejects an oversized native PDF unit before any store or embed call', async () => {
    const f = await setup(1);
    f.put(source, Buffer.concat([f.raw, Buffer.alloc(8 * 1024 * 1024, 32)]));
    const validateTarget = vi.spyOn(f.store, 'validateTarget');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_MEDIA_UNIT_LIMIT');
    expect(validateTarget).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
  });
});
