import '../workspace/mutation-runtime-trap.js';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredPoint, WorkspaceStore } from '../../core/indexer/workspace-ingest.js';
import {
  createWorkspaceRemovalEngine, WorkspaceDeleteNotAppliedError, type WorkspaceRemovalOptions,
} from '../../core/indexer/workspace-removal.js';
import { advanceWorkspaceCheckpoint, readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import {
  bindWorkspaceStoreTarget, verifyWorkspaceStoreTarget, type WorkspaceTargetMatch,
} from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { assertWorkspaceWriter, withWorkspaceWriter, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { fixture, type Fixture } from '../workspace/fixtures.js';
import { assets, notes, recordingWorkspace } from '../workspace/workspace-recording-subprocess.js';

const endpoint = 'https://fixture.invalid/qdrant';
const generation = 'a'.repeat(64);
const nextGeneration = 'b'.repeat(64);
const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;

describe.skipIf(!supported)('scoped workspace removal', () => {
  let f: Fixture;
  beforeEach(() => { f = fixture(); });
  afterEach(() => f.clean());

  async function setup(settings: {
    dryRun?: boolean; seedDryRun?: boolean; role?: 'assets' | 'messages'; ids?: string[]; leaf?: string;
    limits?: Partial<WorkspaceRemovalOptions['limits']>;
    checkLedger?: WorkspaceRemovalOptions['checkLedger'];
  } = {}) {
    const role = settings.role ?? 'brain';
    const root = role === 'brain' ? 'brain/notes' : role === 'assets' ? 'attachments/media' : 'projects/sessions';
    const leaf = settings.leaf ?? (role === 'brain' ? 'nested/note.md' : role === 'assets' ? 'song.mp3' : 'session.jsonl');
    const source = root + '/' + leaf;
    const path = f.putPath(join(f.root, source), 'synthetic content');
    f.putPath(join(f.root, 'projects/other/ready.md'), 'synthetic second subtree');
    f.putPath(join(f.root, 'runtime.json'), JSON.stringify({
      schemaVersion: 1,
      sessionRoots: role === 'messages' ? [{ id: 'sessions', runtime: 'claude', path: root }] : [],
      index: {
        collections: { [role]: 'fixture-primary', observations: 'fixture-other' },
        sources: [
          { id: 'primary', role, ...(role === 'messages' ? { sessionRoot: 'sessions' } : { path: root }) },
          { id: 'other', role: 'observations', path: 'projects/other' },
        ],
      },
    }));
    if (settings.dryRun) f.env.EMBED_DRY_RUN = 'true';
    const ws = f.ws();
    const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json');
    const [entry] = registry.sources;
    const { collection } = entry;
    const target = bindWorkspaceStoreTarget(registry, endpoint);
    const binding = { target, collection, source, generation };
    const fence = { workspaceId: ws.workspaceId, storeTarget: target, collection, source, generation };
    const ids = settings.ids ?? ['point-b', 'point-a'];
    const points: StoredPoint[] = ids.map(id => ({ id, payload: { ...fence }, vector: [1] }));
    const units = { kind: 'units', acceptedUnits: ids.length } as const;
    const lockPath = join(ws.indexDir, WORKSPACE_WRITER_LOCK);

    if (!settings.dryRun || settings.seedDryRun) {
      await withWorkspaceWriter(ws, writer => advanceWorkspaceCheckpoint(ws, binding, writer, units));
      f.putPath(join(ws.indexDir, 'embed-spend-ledger.json'), 'ledger sentinel');
      f.putPath(join(ws.indexDir, 'io-asset-index-state.json'), 'map sentinel');
    }
    rmSync(path);

    const lookupTarget = vi.fn(async (name: string): Promise<WorkspaceTargetMatch[]> => [{ kind: 'collection', collection: name }]);
    const store = {
      validateTarget: vi.fn<WorkspaceStore['validateTarget']>(async value => {
        await verifyWorkspaceStoreTarget(value, { qdrantUrl: endpoint, lookupTarget });
      }),
      findOwnedSource: vi.fn<WorkspaceStore['findOwnedSource']>(async (name, key) => {
        expect([name, key]).toEqual([collection, source]);
        return [...points];
      }),
      deleteOwned: vi.fn<WorkspaceStore['deleteOwned']>(async (name, exact, ownership) => {
        expect(existsSync(lockPath)).toBe(true);
        expect([name, exact, ownership]).toEqual([collection, [...ids].sort(), fence]);
        points.splice(0);
      }),
    };
    const readRegistry = vi.fn(() => registry);
    const isReadyAndMounted = vi.fn<WorkspaceRemovalOptions['isReadyAndMounted']>(() => true);
    const countBurstUnlinks = vi.fn(() => 1);
    const clock = vi.fn(() => 1);
    const options: WorkspaceRemovalOptions = {
      store, readRegistry, isReadyAndMounted, countBurstUnlinks, clock, checkLedger: settings.checkLedger,
      limits: { maxUnlinksPerBurst: 3, maxIdsPerDelete: 10, maxIdsPerWindow: 20, windowMs: 1000,
        deleteTimeoutMs: 1000, ...settings.limits },
    };
    const request = { path, entry, source, generation };
    const remove = createWorkspaceRemovalEngine(ws, target, options);
    const state = () => existsSync(ws.indexDir) ? Object.fromEntries(readdirSync(ws.indexDir)
      .map(leaf => [leaf, readFileSync(join(ws.indexDir, leaf), 'utf8')])) : null;
    return { ws, registry, request, remove, store, points, fence, binding, units, state, lockPath, lookupTarget,
      readRegistry, isReadyAndMounted, countBurstUnlinks, clock };
  }

  function expectRefused(s: Awaited<ReturnType<typeof setup>>, before: ReturnType<typeof s.state>) {
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  }

  it('removes the exact owned IDs under the writer and retires the checkpoint after ACK', async () => {
    const s = await setup();
    const originalDelete = s.store.deleteOwned.getMockImplementation()!;
    s.store.deleteOwned.mockImplementationOnce(async (...args) => {
      expect(readWorkspaceCheckpoint(s.ws, s.binding, 'units')).toEqual(s.units);
      return originalDelete(...args);
    });
    await expect(s.remove(s.request)).resolves.toEqual({ status: 'removed', ids: ['point-a', 'point-b'] });
    expect(s.store.deleteOwned).toHaveBeenCalledExactlyOnceWith(s.binding.collection, ['point-a', 'point-b'], s.fence);
    expect(s.store.findOwnedSource).toHaveBeenCalledTimes(2);
    expect(readWorkspaceCheckpoint(s.ws, s.binding, 'units')).toBeNull();
    expect(s.state()).toEqual({ 'embed-spend-ledger.json': 'ledger sentinel', 'io-asset-index-state.json': 'map sentinel' });
  });

  it('proves absence from a held ancestor when a nested directory was removed', async () => {
    const s = await setup();
    rmSync(dirname(s.request.path), { recursive: true });
    await expect(s.remove(s.request)).resolves.toMatchObject({ status: 'removed' });
  });

  it('cancels when the source reappears during the final target validation', async () => {
    const s = await setup();
    const before = s.state();
    s.store.validateTarget.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {
      f.putPath(s.request.path, 'reappeared');
    });
    await expect(s.remove(s.request)).resolves.toEqual({ status: 'reappeared' });
    expectRefused(s, before);
  });

  it('cancels when the source reappears during the final ledger check', async () => {
    const s = await setup({
      checkLedger(writer) {
        assertWorkspaceWriter(s.ws, writer);
        f.putPath(s.request.path, 'reappeared during ledger check');
      },
    });
    const before = s.state();
    const pointsBefore = [...s.points];

    await expect(s.remove(s.request)).resolves.toEqual({ status: 'reappeared' });
    expectRefused(s, before);
    expect(s.points).toEqual(pointsBefore);
    expect(readWorkspaceCheckpoint(s.ws, s.binding, 'units')).toEqual(s.units);
  });

  it('cancels a new checkpoint generation observed after the lookup', async () => {
    const s = await setup();
    const slot = Object.keys(s.state()!).find(name => name.startsWith('workspace-source-'))!;
    s.store.findOwnedSource.mockImplementationOnce(async () => {
      const [point] = s.points;
      const current = JSON.parse(readFileSync(join(s.ws.indexDir, slot), 'utf8'));
      f.putPath(join(s.ws.indexDir, slot), JSON.stringify({ ...current, generation: nextGeneration }));
      expect(point.payload.generation).toBe(generation);
      return [...s.points];
    });
    await expect(s.remove(s.request)).resolves.toEqual({ status: 'generation-changed' });
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(readWorkspaceCheckpoint(s.ws, { ...s.binding, generation: nextGeneration }, 'units')).toEqual(s.units);
  });

  it('refuses an unexpected checkpoint boundary before classifying a generation mismatch', async () => {
    const s = await setup();
    const slot = Object.keys(s.state()!).find(name => name.startsWith('workspace-source-'))!;
    const current = JSON.parse(readFileSync(join(s.ws.indexDir, slot), 'utf8'));
    f.putPath(join(s.ws.indexDir, slot), JSON.stringify({
      ...current, generation: nextGeneration,
      boundary: { kind: 'session', acceptedUnits: 2, consumedBytes: 4, prefixSha256: generation,
        fingerprintSha256: generation },
    }));
    const before = s.state();
    await expect(s.remove(s.request)).rejects.toThrow('checkpoint boundary kind');
    expectRefused(s, before);
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
  });

  it('refuses a missing checkpoint even when matching points survive', async () => {
    const s = await setup();
    const slot = Object.keys(s.state()!).find(name => name.startsWith('workspace-source-'))!;
    rmSync(join(s.ws.indexDir, slot));
    const before = s.state();
    await expect(s.remove(s.request)).rejects.toThrow('accepted unit checkpoint');
    expectRefused(s, before);
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
  });

  it.each(['id', 'path', 'role', 'collection'] as const)('refuses a changed registry entry %s', async field => {
    const s = await setup();
    const before = s.state();
    const [entry, other] = s.registry.sources;
    const modified = { ...entry, [field]: { id: 'new-id', path: dirname(s.request.path), role: 'reflections',
      collection: other.collection }[field] };
    s.readRegistry.mockReturnValueOnce(s.registry).mockReturnValue({
      ...s.registry, sources: [modified, field === 'collection' ? { ...other, collection: entry.collection } : other],
    });
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_SCOPE');
    expectRefused(s, before);
  });

  it('refuses a changed enabled target set at the final boundary', async () => {
    const s = await setup();
    const before = s.state();
    const [entry, other] = s.registry.sources;
    const collection = 'fixture-new-target';
    s.readRegistry.mockReturnValueOnce(s.registry).mockReturnValue({
      ...s.registry, sources: [entry, { ...other, collection }], targets: [entry.collection, collection],
    });
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_TARGET_INVALID');
    expectRefused(s, before);
  });

  it('refuses a request whose source key does not describe its path', async () => {
    const s = await setup();
    const before = s.state();
    const path = join(dirname(s.request.path), 'another.md');
    await expect(s.remove({ ...s.request, path })).rejects.toThrow('WORKSPACE_REMOVAL_SCOPE');
    expectRefused(s, before);
  });

  it('refuses a previously known path that becomes unmapped', async () => {
    const s = await setup({ leaf: 'nested/note.unsupported' });
    const before = s.state();
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_SCOPE');
    expectRefused(s, before);
  });

  it('refuses when another declared subtree loses readiness or mount evidence', async () => {
    const s = await setup();
    const before = s.state();
    s.isReadyAndMounted.mockImplementation(entry => s.store.findOwnedSource.mock.calls.length === 0 || entry.id === 'primary');
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_NOT_READY');
    expectRefused(s, before);
  });

  it('refuses when the declared directory itself disappears', async () => {
    const s = await setup();
    const before = s.state();
    s.store.findOwnedSource.mockImplementationOnce(async () => {
      rmSync(s.request.entry.path, { recursive: true });
      return [...s.points];
    });
    await expect(s.remove(s.request)).rejects.toThrow('ENOENT');
    expectRefused(s, before);
  });

  it('refuses when a source ancestor becomes a symlink', async () => {
    const s = await setup();
    const before = s.state();
    s.store.findOwnedSource.mockImplementationOnce(async () => {
      const parent = dirname(s.request.path);
      rmSync(parent, { recursive: true });
      symlinkSync(s.registry.sources[1].path, parent);
      return [...s.points];
    });
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_SCOPE');
    expectRefused(s, before);
  });

  it('refuses an alias before looking up source points', async () => {
    const s = await setup();
    const before = s.state();
    s.lookupTarget.mockImplementation(async name => [{ kind: 'alias', collection: name }]);
    await expect(s.remove(s.request)).rejects.toThrow('is an alias');
    expectRefused(s, before);
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
  });

  it('revalidates the concrete target after reading source points', async () => {
    const s = await setup();
    const before = s.state();
    s.lookupTarget.mockImplementation(async name => [{
      kind: s.store.findOwnedSource.mock.calls.length ? 'alias' : 'collection', collection: name,
    }]);
    await expect(s.remove(s.request)).rejects.toThrow('is an alias');
    expectRefused(s, before);
  });

  it.each(['workspaceId', 'collection', 'source', 'generation', 'storeTarget'])('refuses a stored %s mismatch', async field => {
    const s = await setup();
    const before = s.state();
    s.points[0] = { ...s.points[0], payload: { ...s.points[0].payload, [field]: 'wrong' } };
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_OWNERSHIP');
    expectRefused(s, before);
  });

  it('refuses duplicate IDs in the exact set', async () => {
    const s = await setup({ ids: ['same-id', 'same-id'] });
    const before = s.state();
    await expect(s.remove(s.request)).rejects.toThrow('stored points do not prove exact source ownership');
    expectRefused(s, before);
  });

  it('refuses a point count different from the checkpoint', async () => {
    const s = await setup();
    const before = s.state();
    s.points.pop();
    await expect(s.remove(s.request)).rejects.toThrow('exact point count does not match');
    expectRefused(s, before);
  });

  it('refuses a competing writer before the store lookup', async () => {
    const s = await setup();
    await withWorkspaceWriter(s.ws, async () => {
      const before = s.state();
      await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_LOCK_BUSY');
      expectRefused(s, before);
      expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    });
  });

  it('checks writer ownership before the store lookup', async () => {
    const s = await setup();
    s.store.validateTarget.mockImplementationOnce(async () => {
      renameSync(s.lockPath, s.lockPath + '.moved');
      f.putPath(s.lockPath, 'competing receipt');
    });
    await expect(s.remove(s.request)).rejects.toThrow();
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(readFileSync(s.lockPath, 'utf8')).toBe('competing receipt');
  });

  it('checks writer ownership again at the final delete boundary', async () => {
    const s = await setup();
    s.store.validateTarget.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {
      renameSync(s.lockPath, s.lockPath + '.moved');
      f.putPath(s.lockPath, 'competing receipt');
    });
    await expect(s.remove(s.request)).rejects.toThrow();
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(readFileSync(s.lockPath, 'utf8')).toBe('competing receipt');
    expect(readWorkspaceCheckpoint(s.ws, s.binding, 'units')).toEqual(s.units);
  });

  it('refuses a burst before taking the writer or reading points', async () => {
    const s = await setup();
    const before = s.state();
    s.countBurstUnlinks.mockReturnValue(4);
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_BURST');
    expectRefused(s, before);
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
  });

  it('refuses a burst that grows after the lookup', async () => {
    const s = await setup();
    const before = s.state();
    s.countBurstUnlinks.mockReturnValueOnce(1).mockReturnValue(4);
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_BURST');
    expectRefused(s, before);
  });

  it('refuses the entire exact set above the bulk limit', async () => {
    const s = await setup({ limits: { maxIdsPerDelete: 1 } });
    const before = s.state();
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_BULK');
    expectRefused(s, before);
  });

  it('accounts for the exact IDs in a failed dispatch until the rate window expires', async () => {
    const s = await setup({ limits: { maxIdsPerWindow: 3 } });
    const before = s.state();
    s.store.deleteOwned.mockRejectedValueOnce(new WorkspaceDeleteNotAppliedError('confirmed failed ACK'));
    await expect(s.remove(s.request)).rejects.toThrow('confirmed failed ACK');
    expect(s.state()).toEqual(before);
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_RATE');
    expect(s.store.deleteOwned).toHaveBeenCalledTimes(1);
    expect(s.state()).toEqual(before);
    s.clock.mockReturnValue(1001);
    await expect(s.remove(s.request)).resolves.toMatchObject({ status: 'removed' });
  });

  it('keeps retry state and releases the writer after a proven failed acknowledgement', async () => {
    const s = await setup();
    const before = s.state();
    s.store.deleteOwned.mockRejectedValueOnce(new WorkspaceDeleteNotAppliedError('confirmed failed ACK'));
    await expect(s.remove(s.request)).rejects.toThrow('confirmed failed ACK');
    expect(s.state()).toEqual(before);
    expect(s.points).toHaveLength(2);
    await expect(s.remove(s.request)).resolves.toMatchObject({ status: 'removed' });
  });

  it.each(['ambiguous rejection', 'timeout', 'surviving points'])('keeps the receipt and blocks retry after %s', async kind => {
    const s = await setup({ limits: { deleteTimeoutMs: 15 } });
    const before = s.state();
    if (kind === 'ambiguous rejection') s.store.deleteOwned.mockRejectedValueOnce(new Error('connection lost'));
    if (kind === 'timeout') s.store.deleteOwned.mockImplementationOnce(() => new Promise(() => {}));
    if (kind === 'surviving points') s.store.deleteOwned.mockResolvedValueOnce(undefined);
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_WRITE_UNCERTAIN');
    expect(s.state()).toEqual({ ...before, [WORKSPACE_WRITER_LOCK]: expect.stringContaining('ownerToken') });
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_LOCK_BUSY');
    expect(s.store.deleteOwned).toHaveBeenCalledTimes(1);
  });

  it('never removes a transcript source even with a matching unit checkpoint', async () => {
    const s = await setup({ role: 'messages' });
    const before = s.state();
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_TRANSCRIPT');
    expectRefused(s, before);
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
  });

  it('never removes an attachment point carrying a transcript', async () => {
    const s = await setup({ role: 'assets' });
    const before = s.state();
    s.points[0] = { ...s.points[0], payload: { ...s.points[0].payload, transcript: 'synthetic transcript' } };
    await expect(s.remove(s.request)).rejects.toThrow('WORKSPACE_REMOVAL_TRANSCRIPT');
    expectRefused(s, before);
  });

  it('returns dry-run before writer, mutable state, observations or any store call', async () => {
    const s = await setup({ dryRun: true });
    await expect(s.remove(s.request)).resolves.toEqual({ status: 'dry-run' });
    expectRefused(s, null);
    for (const mock of [s.readRegistry, s.isReadyAndMounted, s.countBurstUnlinks, s.clock,
      s.store.validateTarget, s.store.findOwnedSource, s.store.deleteOwned]) expect(mock).not.toHaveBeenCalled();
    expect(existsSync(s.ws.indexDir)).toBe(false);
  });

  it('returns dry-run with zero effects even when the exact owned set could be deleted', async () => {
    const s = await setup({ dryRun: true, seedDryRun: true });
    const before = s.state();
    const result = await s.remove(s.request);
    expectRefused(s, before);
    expect(s.store.validateTarget).not.toHaveBeenCalled();
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'dry-run' });
  });
});

describe.skipIf(!supported)('recorded watcher removal settlement', () => {
  const fixtures: ReturnType<typeof recordingWorkspace>[] = [];
  afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.clean())); });

  async function setup(withAssets = false) {
    const f = recordingWorkspace({ withAssets });
    fixtures.push(f);
    const child = f.start('watcher');
    await child.ready();
    expect(child.reports()).toEqual([expect.objectContaining({ status: 'complete', sources: [] })]);
    return { f, child };
  }

  it.each(['file', 'asset with caption'] as const)('owned-id-and-target-only and delete-ack-before-retirement remove the %s by exact ACK', async kind => {
    const { f, child } = await setup(kind !== 'file');
    const collection = kind === 'file' ? notes : assets;
    const source = kind === 'file' ? 'brain/notes/note.md' : 'attachments/media/cover.png';
    const owned = await f.seedOwned(source, collection, kind === 'file' ? 2 : 1);
    const companion = kind === 'file' ? undefined : f.putPath(owned.path + '.md', 'Synthetic caption');
    const [point] = owned.points;
    const decoys = [
      { ...point, fixtureCollection: 'brain-vault' },
      { ...point, id: 'unrelated-point', payload: { ...point.payload, source: 'brain/notes/other.md' } },
    ];
    f.setPoints([...f.points(), ...decoys]);
    const ledger = readFileSync(f.ledger, 'utf8');
    const checkpoint = readFileSync(owned.checkpoint, 'utf8');
    const checkpointLeaf = basename(owned.checkpoint);
    const beforeFlush = child.flushes();
    child.control({ holdDelete: true });
    const firstStoreEvent = child.journal('store').length;
    rmSync(owned.path);
    if (companion) rmSync(companion);
    child.events(['unlink', owned.path], ...(companion ? [['unlink', companion] as ['unlink', string]] : []));
    await child.until(() => child.journal('store').some(entry => entry.operation === 'delete'), 'delete request did not reach store');
    expect(existsSync(f.writer)).toBe(true);
    const receipt = readFileSync(f.writer, 'utf8');
    expect(existsSync(owned.checkpoint), 'accepted checkpoint must survive until the store ACK').toBe(true);
    expect(readFileSync(owned.checkpoint, 'utf8')).toBe(checkpoint);
    expect(f.points()).toEqual([...owned.points, ...decoys]);
    expect(child.flushes()).toBe(beforeFlush);
    expect(child.reports()).toHaveLength(1);
    expect(child.journal('store').slice(firstStoreEvent).map(entry => entry.operation)).toEqual([
      'getCollections', 'getAliases', 'scroll', 'getCollections', 'getAliases', 'delete',
    ]);
    expect(child.journal('store').at(-1)).toEqual({
      operation: 'delete', collection,
      receipts: { [checkpointLeaf]: checkpoint, 'workspace-writer.lock': receipt },
      request: {
        wait: true, ordering: 'strong',
        filter: {
          must: [
            { has_id: owned.ids },
            { key: 'workspaceId', match: { value: f.manifest.workspaceId } },
            { key: 'collection', match: { value: collection } },
            { key: 'source', match: { value: source } },
            { key: 'generation', match: { value: owned.generation } },
            { key: 'storeTarget.qdrantUrl', match: { value: f.target.qdrantUrl } },
            { key: 'storeTarget.collections', values_count: { gte: f.target.collections.length, lte: f.target.collections.length } },
            ...f.target.collections.map(target => ({ key: 'storeTarget.collections', match: { value: target } })),
            { is_empty: { key: 'transcript' } },
          ],
          must_not: [{ is_null: { key: 'transcript' } }],
        },
      },
    });
    child.release('delete');
    await child.until(() => child.flushes() > beforeFlush, 'removal flush did not settle');
    expect(child.journal('store').slice(firstStoreEvent + 6)).toEqual([
      { operation: 'delete-ack', removed: owned.ids, receipts: { [checkpointLeaf]: checkpoint, 'workspace-writer.lock': receipt } },
      { operation: 'getCollections' }, { operation: 'getAliases' },
      { operation: 'scroll', collection, filter: { must: [{ key: 'source', match: { value: source } }] } },
    ]);
    expect(child.reports().at(-1)).toEqual({ status: 'removed', ids: owned.ids });
    expect(f.points()).toEqual(decoys);
    expect(existsSync(owned.checkpoint)).toBe(false);
    expect(existsSync(f.writer)).toBe(false);
    expect(existsSync(f.reservation)).toBe(false);
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
    expect(child.journal('provider')).toEqual([]);
  }, 45_000);

  it('delete-ack-before-retirement retains the checkpoint and writer when the reply lacks completion', async () => {
    const { f, child } = await setup();
    const owned = await f.seedOwned('brain/notes/note.md');
    const checkpoint = readFileSync(owned.checkpoint, 'utf8');
    const ledger = readFileSync(f.ledger, 'utf8');
    child.control({ failDelete: true });
    rmSync(owned.path);
    await child.flush(['unlink', owned.path]);
    expect(child.reports().at(-1)).toEqual({ status: 'refused', error: expect.stringContaining('WORKSPACE_WRITE_UNCERTAIN') });
    const receipt = readFileSync(f.writer, 'utf8');
    expect(child.journal('store').at(-1)).toEqual({
      operation: 'delete-no-ack', receipts: { 'workspace-writer.lock': receipt, [basename(owned.checkpoint)]: checkpoint },
    });
    expect(readFileSync(owned.checkpoint, 'utf8')).toBe(checkpoint);
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
    expect(child.journal('provider')).toEqual([]);
    expect(f.points()).toEqual([]);
  }, 45_000);

  it.each(['reappearance', 'new generation'] as const)('last-absence-and-generation refuses %s after point lookup', async change => {
    const { f, child } = await setup();
    const owned = await f.seedOwned('brain/notes/note.md');
    const valid = readFileSync(owned.checkpoint, 'utf8');
    const ledger = readFileSync(f.ledger, 'utf8');
    const next = change === 'reappearance' ? { path: owned.path, content: 'Reappeared fixture source' } : {
      path: owned.checkpoint, content: JSON.stringify({ ...JSON.parse(valid), generation: 'd'.repeat(64) }),
    };
    child.control({ replace: next });
    rmSync(owned.path);
    await child.flush(['unlink', owned.path]);
    expect(child.journal('watch')).toContainEqual({ operation: 'replace', name: next.path });
    expect(child.reports().at(-1)).toEqual({ status: change === 'reappearance' ? 'reappeared' : 'generation-changed' });
    expect(child.journal('store').filter(entry => entry.operation.startsWith('delete'))).toEqual([]);
    expect(existsSync(f.writer)).toBe(false);
    expect(readFileSync(next.path, 'utf8')).toBe(next.content);
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledger);
    expect(f.points()).toEqual(owned.points);
    expect(child.journal('provider')).toEqual([]);
    child.control({});
    if (change === 'reappearance') rmSync(owned.path);
    else writeFileSync(owned.checkpoint, valid);
    await child.flush(['unlink', owned.path]);
    expect(child.reports().at(-1)).toEqual({ status: 'removed', ids: owned.ids });
    expect(f.points()).toEqual([]);
  }, 45_000);
});
