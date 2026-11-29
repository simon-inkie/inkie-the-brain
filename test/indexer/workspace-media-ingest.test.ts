import '../workspace/mutation-runtime-trap.js';
import { existsSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceLedger } from '../../core/embedder/workspace-ledger.js';
import { workspaceGeminiMedia } from '../../core/embedder/workspace-media.js';
import { classifyWorkspaceAsset, ingestWorkspaceAssets, WORKSPACE_ASSET_MAP_LEAF } from '../../core/indexer/workspace-assets.js';
import { rawAssetHash } from '../../core/indexer/workspace-pdf.js';
import { readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import * as workspaceFs from '../../core/workspace-fs.js';
import { WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { assetFixture, collection, spend, wave } from '../workspace/workspace-asset-fixture.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6nKcAAAAASUVORK5CYII=', 'base64');
const source = 'attachments/image.png';
const audio = 'attachments/clip.wav';
const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;

describe.skipIf(!supported)('workspace media ingest', () => {
  let s: ReturnType<typeof assetFixture> | undefined;
  afterEach(() => s?.clean());

  function setup(roots?: string[]) {
    s = assetFixture(roots);
    const embedMedia = vi.fn(async () => [0.5, 0.75]);
    const media = { dimensions: 2, supports: vi.fn((_mimeType: string) => true), embedMedia };
    const map = join(s.ws.indexDir, WORKSPACE_ASSET_MAP_LEAF);
    return { ...s, embedMedia, media, map };
  }

  it('dry-run fences audio before provider calls or writes', async () => {
    const f = setup();
    const bytes = wave();
    f.put(audio, bytes);
    f.ws.env.EMBED_DRY_RUN = 'true';
    const ledger = readFileSync(f.ledger, 'utf8');
    using validateTarget = vi.spyOn(f.store, 'validateTarget');
    using writeState = vi.spyOn(workspaceFs, 'atomicDerivedSync');

    const result = await f.apply({ spend, media: f.media });

    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(f.deletes).toEqual([]);
    expect(writeState).not.toHaveBeenCalled();
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
    expect(readWorkspaceCheckpoint(f.ws, {
      target: f.target, collection, source: audio, generation: rawAssetHash(bytes),
    }, 'units')).toBeNull();
    expect(existsSync(f.map)).toBe(false);
    expect(validateTarget).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'dry-run', sources: [], skipped: [] });
  });

  it('dry-run suppresses Gemini media capability even with a key', () => {
    expect(workspaceGeminiMedia({ EMBED_DRY_RUN: 'true', GEMINI_API_KEY: 'fixture' }, 2)).toBeUndefined();
  });

  it('routes declared binaries and companions, binds raw bytes and skips an unchanged repeat', async () => {
    const f = setup();
    f.put(source, png);
    f.put(audio, wave());
    f.put(audio + '.transcript.txt', 'A synthetic recording.');
    f.put(source + '.md', 'A synthetic caption.');
    f.put('brain/outside.png', png);
    expect([source, audio, 'preview.PDF', source + '.md', audio + '.transcript.txt', 'notes.md'].map(classifyWorkspaceAsset))
      .toEqual(['image', 'audio', 'pdf', 'sidecar', 'sidecar', undefined]);
    f.embedMedia.mockImplementation(async () => {
      expect(readWorkspaceLedger(f.ws, f.target).days['2026-11-21'].calls).toBeGreaterThan(f.batches.length);
      return [0.5, 0.75];
    });

    expect(await f.apply({ spend, media: f.media })).toMatchObject({ status: 'complete', skipped: [] });
    expect(f.embedMedia).toHaveBeenCalledTimes(2);
    expect(f.embedMedia).toHaveBeenCalledWith({ mimeType: 'image/png', bytes: png });
    expect(f.embedMedia).toHaveBeenCalledWith({ mimeType: 'audio/wav', bytes: wave() });
    const expected = [...f.points.values()].find(point => point.payload.source === source);
    expect(expected?.payload).toMatchObject({
      source, collection, storeTarget: f.target, workspaceId: f.ws.workspaceId, generation: rawAssetHash(png),
      fileHash: `sha256:${rawAssetHash(png)}`, contentHash: rawAssetHash(png),
    });
    expect([...f.points.values()].find(point => point.payload.source === audio)?.payload.transcript).toBe('A synthetic recording.');
    const state = readFileSync(f.map, 'utf8');
    expect(JSON.parse(state).totalAssetsIndexed).toBe(2);
    expect((await f.apply()).status).toBe('complete');
    expect(f.embedMedia).toHaveBeenCalledTimes(2);
    expect(f.batches).toHaveLength(2);
    expect(readFileSync(f.map, 'utf8')).toBe(state);
    f.put(source, Buffer.concat([png, Buffer.of(0)]));
    expect(await f.apply({ spend, media: f.media })).toMatchObject({
      status: 'partial', skipped: [{ source, reason: 'replacement-required' }],
    });
    expect(f.embedMedia).toHaveBeenCalledTimes(2);
    expect(readFileSync(f.map, 'utf8')).toBe(state);
  });

  it('retains unavailable records, adds only completed records and recomputes the merged total', async () => {
    const f = setup();
    f.put(source, png);
    f.put(audio, wave());
    f.put('attachments/new.wav', wave());
    const previous = { hash: 'original', chunks: 7, indexedAt: 'then', assetType: 'audio', extra: { untouched: true } };
    const unaffected = { hash: 'other', chunks: 1, assetType: 'image', indexedAt: 'then' };
    f.put(f.map.slice(f.root.length + 1), JSON.stringify({
      assets: { [audio]: previous, 'attachments/elsewhere.png': unaffected }, totalAssetsIndexed: 20,
    }));
    f.media.supports.mockImplementation(mimeType => mimeType === 'image/png');
    expect(await f.apply({ spend, media: f.media })).toMatchObject({
      status: 'partial', skipped: [
        { source: audio, reason: 'media capability unavailable' },
        { source: 'attachments/new.wav', reason: 'media capability unavailable' },
      ],
    });
    expect(f.embedMedia).toHaveBeenCalledExactlyOnceWith({ mimeType: 'image/png', bytes: png });
    expect(JSON.parse(readFileSync(f.map, 'utf8'))).toMatchObject({
      assets: { [audio]: previous, 'attachments/elsewhere.png': unaffected, [source]: { chunks: 1 } },
      totalAssetsIndexed: 3,
    });
    expect(JSON.parse(readFileSync(f.map, 'utf8')).assets).not.toHaveProperty(['attachments/new.wav']);
    expect(readdirSync(f.ws.indexDir).filter(x => x.startsWith('workspace-source-'))).toHaveLength(1);
    expect(f.deletes).toEqual([]);
  });

  it('refuses absent and dimension-incompatible capability without spend or state changes', async () => {
    const f = setup();
    f.put(source, png);
    const ledger = readFileSync(f.ledger, 'utf8');
    for (const media of [undefined, { ...f.media, dimensions: 3 }]) {
      const [result] = await Promise.allSettled([f.apply({ spend, media })]);
      expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
      expect(result).toMatchObject({ status: 'fulfilled', value: {
        status: 'partial', sources: [], skipped: [{ source, reason: 'media capability unavailable' }],
      } });
    }
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(existsSync(f.map)).toBe(false);
  });

  it('describes Gemini compatibility without a paid runtime import', () => {
    expect(workspaceGeminiMedia({ EMBED_PROVIDER: 'openai', GEMINI_API_KEY: 'fixture' }, 2)).toBeUndefined();
    expect(workspaceGeminiMedia({ EMBED_MODEL: 'text-only', GEMINI_API_KEY: 'fixture' }, 2)).toBeUndefined();
    expect(workspaceGeminiMedia({}, 2)).toBeUndefined();
    const capability = workspaceGeminiMedia({ GEMINI_API_KEY: 'fixture' }, 2);
    expect(capability?.dimensions).toBe(2);
    expect(capability?.supports('application/pdf')).toBe(true);
    expect(capability?.supports('application/octet-stream')).toBe(false);
  });

  it.each([
    [17 * 1024 * 1024, 'WORKSPACE_INPUT_LIMIT'],
    [9 * 1024 * 1024, 'WORKSPACE_MEDIA_UNIT_LIMIT'],
  ])('checks a later root for oversized input (%i bytes) before store or spend', async (length, error) => {
    const f = setup(['attachments/first', 'attachments/second']);
    f.put('attachments/first/image.png', png);
    f.put('attachments/second/oversize.png', Buffer.alloc(length));
    const lookup = vi.spyOn(f.store, 'validateTarget');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow(error);
    expect(lookup).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(existsSync(f.map)).toBe(false);
  });

  it('rejects a symlinked audio transcript before spending', async () => {
    const f = setup();
    const clip = f.put(audio, wave());
    const transcript = f.put('attachments/transcript.txt', 'synthetic');
    symlinkSync(transcript, clip + '.transcript.txt');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_ASSET_PATH_INVALID');
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
  });

  it('bounds the transcript sidecar before contacting the store', async () => {
    const f = setup();
    f.put(audio, wave());
    f.put(audio + '.transcript.txt', Buffer.alloc(256 * 1024 + 1));
    const lookup = vi.spyOn(f.store, 'validateTarget');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_INPUT_LIMIT');
    expect(lookup).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
  });

  it('bounds the combined unit bytes across all declared roots', async () => {
    const f = setup();
    const bytes = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < 9; i++) f.put(`attachments/${i}.wav`, bytes);
    const lookup = vi.spyOn(f.store, 'validateTarget');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_ASSET_INPUT_LIMIT');
    expect(lookup).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
  });

  it('bounds the combined path count before looking up even unmapped files', async () => {
    const f = setup();
    for (let i = 0; i < 2050; i++) f.put(`attachments/${i % 3}/${i}.bin`, '');
    const lookup = vi.spyOn(f.store, 'validateTarget');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_ASSET_INPUT_LIMIT');
    expect(lookup).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
  });

  it('rejects a mismatched target before discovering work', async () => {
    const f = setup();
    f.put(source, png);
    const lookup = vi.spyOn(f.store, 'validateTarget');
    await expect(ingestWorkspaceAssets(f.ws, f.registry, { ...f.target, collections: ['wrong-collection'] }, {
      dimensions: 2, store: f.store, spend, media: f.media,
    })).rejects.toThrow('WORKSPACE_TARGET_INVALID');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects a malformed map before any paid or store work', async () => {
    const f = setup();
    f.put(source, png);
    const lookup = vi.spyOn(f.store, 'validateTarget');
    for (const state of ['{', '{"assets":[]}']) {
      writeFileSync(f.map, state);
      await expect(f.apply({ media: f.media, spend })).rejects.toThrow('WORKSPACE_ASSET_MAP_INVALID');
      expect(readFileSync(f.map, 'utf8')).toBe(state);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
  });

  it('checks that the completed map fits before any provider or checkpoint effect', async () => {
    const f = setup();
    f.put(source, png);
    const state = JSON.stringify({ assets: { 'unaffected.bin': 'x'.repeat(4 * 1024 * 1024 - 64) } });
    writeFileSync(f.map, state);
    await expect(f.apply({ media: f.media, spend })).rejects.toThrow('WORKSPACE_ASSET_MAP_INVALID');
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(readFileSync(f.map, 'utf8')).toBe(state);
  });

  it('preserves a replacement asset map observed after a known ACK', async () => {
    const f = setup();
    f.put(source, png);
    const state = JSON.stringify({ assets: { 'unaffected.bin': 'keep' } });
    const upsert = f.store.upsert.bind(f.store);
    vi.spyOn(f.store, 'upsert').mockImplementation(async (...args) => {
      await upsert(...args);
      writeFileSync(f.map, state);
    });
    await expect(f.apply({ media: f.media, spend })).rejects.toThrow('WORKSPACE_IDENTITY_CHANGED');
    expect(readFileSync(f.map, 'utf8')).toBe(state);
    expect(f.batches).toHaveLength(1);
  });

  it('reports an unmapped prior map record even with no surviving points', async () => {
    const f = setup();
    const unknown = 'attachments/former.bin';
    f.put(unknown, png);
    const state = JSON.stringify({ assets: { [unknown]: { extra: 'retain' } } });
    writeFileSync(f.map, state);
    expect((await f.apply()).skipped).toEqual([{ source: unknown, reason: 'unmapped' }]);
    expect(readFileSync(f.map, 'utf8')).toBe(state);
  });

  it('reports an unmapped source whose points survive without a map entry', async () => {
    const f = setup();
    const unknown = 'attachments/former.bin';
    f.put(unknown, png);
    f.points.set('stored', { id: 'stored', vector: [0.5, 0.75], payload: { source: unknown, collection } });
    expect(await f.apply({ spend, media: f.media })).toEqual({
      status: 'partial', sources: [], skipped: [{ source: unknown, reason: 'unmapped' }],
    });
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
    expect(existsSync(f.map)).toBe(false);
  });

  it('checks boundary kind before reporting a changed generation', async () => {
    const f = setup();
    f.put(source, png);
    f.put(f.ws.indexDir.slice(f.root.length + 1) + `/workspace-source-${rawAssetHash(source)}.json`, JSON.stringify({
      schemaVersion: 1, workspaceId: f.ws.workspaceId, storeTarget: f.target, collection, source,
      generation: '0'.repeat(64),
      boundary: { kind: 'session', acceptedUnits: 1, consumedBytes: 1, prefixSha256: '0'.repeat(64), fingerprintSha256: '0'.repeat(64) },
    }));
    const lookup = vi.spyOn(f.store, 'findAssetCandidates');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_CHECKPOINT_INVALID');
    expect(lookup).not.toHaveBeenCalled();
    expect(f.embedMedia).not.toHaveBeenCalled();
    expect(f.batches).toEqual([]);
  });

  it('holds the writer and reservation after an unknown store write', async () => {
    const f = setup();
    f.put(source, png);
    const upsert = f.store.upsert.bind(f.store);
    vi.spyOn(f.store, 'upsert').mockImplementation(async (...args) => {
      await upsert(...args);
      throw new Error('timeout after possible application');
    });
    const binding = { target: f.target, collection, source, generation: rawAssetHash(png) };
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_WRITE_UNCERTAIN');
    expect(existsSync(join(f.ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(true);
    expect(readWorkspaceLedger(f.ws, f.target).days['2026-11-21'].calls).toBe(1);
    expect(readWorkspaceCheckpoint(f.ws, binding, 'units')).toBeNull();
    expect(existsSync(f.map)).toBe(false);
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_LOCK_BUSY');
    expect(f.embedMedia).toHaveBeenCalledTimes(1);
    expect(f.batches).toHaveLength(1);
  });

  it('requires the healthy ledger for spend-enabled reuse and rejects invalid returned vectors before upsert', async () => {
    const f = setup();
    f.put(source, png);
    f.embedMedia.mockResolvedValueOnce([Number.NaN, 1]);
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_VECTOR_INVALID');
    expect(f.batches).toEqual([]);
    expect(existsSync(f.map)).toBe(false);
    await f.apply({ spend, media: f.media });
    renameSync(f.ledger, f.ledger + '.removed');
    await expect(f.apply({ spend, media: f.media })).rejects.toThrow('WORKSPACE_LEDGER_MISSING');
    unlinkSync(f.ledger + '.removed');
    expect(f.batches).toHaveLength(1);
    expect(f.embedMedia).toHaveBeenCalledTimes(2);
  });
});
