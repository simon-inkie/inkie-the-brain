import '../workspace/mutation-runtime-trap.js';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyWorkspaceReindex } from '../../cli/workspace-index.js';
import { startWorkspaceWatcher } from '../../daemon/workspace-watcher.js';
import { readWorkspaceLedger, WORKSPACE_LEDGER_LEAF } from '../../core/embedder/workspace-ledger.js';
import { readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import { WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { workspaceWriteAdapter } from '../../core/qdrant/workspace-write.js';
import { assets, messages, notes, recordingWorkspace, snapshot } from '../workspace/workspace-recording-subprocess.js';
import { routeFixture, supported } from '../workspace/workspace-routes-fixture.js';

type WatchDeps = NonNullable<Parameters<typeof startWorkspaceWatcher>[4]>;
type Handlers = Parameters<WatchDeps['subscribe']>[2];
const fixtures: ReturnType<typeof routeFixture>[] = [];
afterEach(() => { for (const s of fixtures.splice(0)) s.f.clean(); });

function setup(env?: NodeJS.ProcessEnv) {
  const s = routeFixture(env);
  fixtures.push(s);
  let handlers!: Handlers;
  let now = 0;
  const deps = {
    ...s.deps,
    observeRoot: vi.fn(() => 'mount-a'),
    report: vi.fn(),
    clock: () => now,
    limits: { maxUnlinksPerBurst: 2, maxIdsPerDelete: 4, maxIdsPerWindow: 8, windowMs: 5000, deleteTimeoutMs: 50 },
    subscribe: vi.fn<WatchDeps['subscribe']>(async (_ws, _entries, input) => {
      handlers = input;
      return async () => {};
    }),
  };
  async function seed() {
    s.ledger();
    const binding = s.reuseNote();
    await applyWorkspaceReindex(s.ws, s.registry, false, deps);
    return binding;
  }
  const start = (spend = true) => startWorkspaceWatcher(s.ws, s.registry, spend, s.readRegistry, deps);
  async function ready() {
    await start();
    handlers.ready();
    await handlers.flush();
  }
  function unlink(path = s.note) {
    rmSync(path);
    handlers.change('unlink', path);
  }
  return { ...s, deps, seed, start, ready, unlink, handlers: () => handlers, advance: (ms: number) => { now += ms; } };
}

describe.skipIf(!supported)('workspace watcher execution', () => {
  it('refuses watcher apply without its own explicit spend opt-in', async () => {
    const s = setup();
    s.ledger();
    const before = s.state();
    await expect(s.start(false)).rejects.toThrow('WORKSPACE_WATCH_SPEND_REQUIRED');
    expect(s.deps.openStore).not.toHaveBeenCalled();
    expect(s.deps.subscribe).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('requires an existing healthy ledger and never allocates it or a collection', async () => {
    const s = setup();
    await expect(s.start()).rejects.toThrow();
    expect(s.state()).toBeNull();
    expect(s.deps.openStore).not.toHaveBeenCalled();
    expect(s.deps.subscribe).not.toHaveBeenCalled();
    s.f.putPath(s.ledgerPath, 'wrong');
    const before = s.state();
    await expect(s.start()).rejects.toThrow('WORKSPACE_LEDGER_INVALID');
    expect(s.state()).toEqual(before);
    s.ledger();
    s.lookupTarget.mockResolvedValue([]);
    await expect(s.start()).rejects.toThrow('ambiguous or missing collection');
    expect(s.deps.subscribe).not.toHaveBeenCalled();
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
  });

  it('fences dry-run before touching mounted roots, the store, ledger or subscription', async () => {
    const s = setup({ EMBED_DRY_RUN: 'true' });
    s.ledger();
    const before = s.state();
    await expect(s.start()).resolves.toEqual({ status: 'dry-run' });
    expect(s.deps.openStore).not.toHaveBeenCalled();
    expect(s.deps.subscribe).not.toHaveBeenCalled();
    expect(s.deps.observeRoot).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('does no watch work before ready and removes an exact owned unlink after ready', async () => {
    const s = setup();
    const binding = await s.seed();
    await s.start();
    const ready = s.handlers();
    const before = s.state();
    s.store.findOwnedSource.mockClear();
    ready.change('unlink', s.note);
    await ready.flush();
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
    ready.ready();
    await ready.flush();
    s.unlink();
    await ready.flush();
    expect(s.store.deleteOwned).toHaveBeenCalledExactlyOnceWith(binding.collection, [binding.units[0].id], {
      workspaceId: s.ws.workspaceId, storeTarget: s.target, collection: binding.collection,
      generation: binding.generation, source: binding.source,
    });
    expect(readWorkspaceCheckpoint(s.ws, binding, 'units')).toBeNull();
    expect(s.createProvider).not.toHaveBeenCalled();
  });

  it('counts unlinks before eligibility filtering and refuses an oversized burst', async () => {
    const s = setup();
    await s.seed();
    await s.ready();
    s.unlink();
    s.handlers().change('unlink', join(s.f.root, 'brain/notes/unmapped.bin'));
    s.handlers().change('unlinkDir', join(s.f.root, 'brain/notes/directory'));
    const before = s.state();
    await expect(s.handlers().flush()).rejects.toThrow('WORKSPACE_REMOVAL_BURST');
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('refuses an oversized unlink burst before a coalesced scan can write', async () => {
    const s = setup();
    await s.seed();
    await s.ready();
    s.unlink();
    s.handlers().change('unlink', join(s.f.root, 'brain/notes/unmapped.bin'));
    s.handlers().change('unlinkDir', join(s.f.root, 'brain/notes/directory'));
    const added = s.f.putPath(join(s.f.root, 'brain/notes/new.md'), 'A new synthetic note');
    s.handlers().change('add', added);
    const before = s.state();
    const [settlement] = await Promise.allSettled([s.handlers().flush()]);
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
    expect(settlement).toMatchObject({ status: 'rejected', reason: { code: 'WORKSPACE_REMOVAL_BURST' } });
  });

  it.each([false, true])('processes a later valid burst after an oversized unlink burst (already queued: %s)', async queued => {
    const s = setup();
    const binding = await s.seed();
    const second = s.f.putPath(join(s.f.root, 'brain/notes/second.md'), 'Another synthetic note');
    await s.ready();
    const retained = s.points.filter(point => point.payload.source === 'brain/notes/note.md');
    const later = s.points.find(point => point.payload.source === 'brain/notes/second.md')!;
    expect(retained).toHaveLength(1);
    expect(later).toBeDefined();
    s.createProvider.mockClear();
    s.embedText.mockClear();
    s.store.upsert.mockClear();
    s.deps.report.mockClear();

    s.unlink();
    s.handlers().change('unlink', join(s.f.root, 'brain/notes/unmapped.bin'));
    s.handlers().change('unlinkDir', join(s.f.root, 'brain/notes/directory'));
    if (!queued) {
      const before = s.state();
      await expect(s.handlers().flush()).rejects.toThrow('WORKSPACE_REMOVAL_BURST');
      expect(s.store.deleteOwned).not.toHaveBeenCalled();
      expect(s.points).toEqual([...retained, later]);
      expect(s.state()).toEqual(before);
    }

    s.advance(350);
    s.unlink(second);
    const [settlement] = await Promise.allSettled([s.handlers().flush()]);
    expect(s.store.deleteOwned).toHaveBeenCalledExactlyOnceWith(later.payload.collection, [later.id], {
      workspaceId: s.ws.workspaceId, storeTarget: s.target, collection: later.payload.collection,
      source: later.payload.source, generation: later.payload.generation,
    });
    expect(settlement.status).toBe('fulfilled');
    expect(s.deps.report.mock.calls).toEqual([
      [{ status: 'refused', error: expect.stringContaining('WORKSPACE_REMOVAL_BURST') }],
      [{ status: 'removed', ids: [later.id] }],
    ]);
    expect(s.points).toEqual(retained);
    expect(readWorkspaceCheckpoint(s.ws, binding, 'units')).toEqual({ kind: 'units', acceptedUnits: 1 });
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.embedText).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
  });

  it('passes the exact-point bulk limit to removal', async () => {
    const s = setup();
    s.deps.limits.maxIdsPerDelete = 1;
    s.f.putPath(s.note, 'A'.repeat(9000));
    await s.seed();
    await s.ready();
    s.unlink();
    const before = s.state();
    await expect(s.handlers().flush()).rejects.toThrow('WORKSPACE_REMOVAL_BULK');
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('reuses the rate limit across separate watch batches', async () => {
    const s = setup();
    s.deps.limits.maxIdsPerWindow = 1;
    await s.seed();
    await s.ready();
    s.unlink();
    await s.handlers().flush();
    s.f.putPath(s.note, 'A synthetic note');
    s.reuseNote();
    s.handlers().change('add', s.note);
    await s.handlers().flush();
    s.advance(350);
    s.unlink();
    await expect(s.handlers().flush()).rejects.toThrow('WORKSPACE_REMOVAL_RATE');
    expect(s.store.deleteOwned).toHaveBeenCalledOnce();
  });

  it('refuses a mount that changes after candidate lookup at the final delete boundary', async () => {
    const s = setup();
    await s.seed();
    await s.ready();
    s.unlink();
    const lookup = s.store.findOwnedSource.getMockImplementation()!;
    s.store.findOwnedSource.mockImplementationOnce(async (...args) => {
      s.deps.observeRoot.mockReturnValue('replacement-mount');
      return lookup(...args);
    });
    const before = s.state();
    await expect(s.handlers().flush()).rejects.toThrow('WORKSPACE_REMOVAL_NOT_READY');
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('refuses a removal when the ledger becomes malformed during candidate lookup', async () => {
    const s = setup();
    await s.seed();
    await s.ready();
    s.unlink();
    const before = s.state();
    const points = [...s.points];
    const lookup = s.store.findOwnedSource.getMockImplementation()!;
    s.store.findOwnedSource.mockImplementationOnce(async (...args) => {
      expect(existsSync(join(s.ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(true);
      const candidates = await lookup(...args);
      s.f.putPath(s.ledgerPath, 'malformed ledger');
      return candidates;
    });

    const [settlement] = await Promise.allSettled([s.handlers().flush()]);
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(settlement).toMatchObject({ status: 'rejected', reason: { code: 'WORKSPACE_LEDGER_INVALID' } });
    expect(s.points).toEqual(points);
    expect(s.state()).toEqual({ ...before, [WORKSPACE_LEDGER_LEAF]: 'malformed ledger' });
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
  });

  it('refuses a reservation when the mount changes during its target validation', async () => {
    const s = setup();
    s.ledger();
    await s.start();
    const lookup = s.store.findOwnedSource.getMockImplementation()!;
    const validate = s.store.validateTarget.getMockImplementation()!;
    s.store.findOwnedSource.mockImplementationOnce(async (...args) => {
      s.store.validateTarget.mockImplementationOnce(async (...target) => {
        await validate(...target);
        s.deps.observeRoot.mockReturnValue('replacement-mount');
      });
      return lookup(...args);
    });
    const before = s.state();
    s.handlers().ready();

    const [settlement] = await Promise.allSettled([s.handlers().flush()]);
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(settlement).toMatchObject({ status: 'rejected', reason: { code: 'WORKSPACE_WATCH_READINESS' } });
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.points).toEqual([]);
    expect(s.state()).toEqual(before);
  });

  it('refuses an upsert when the mount changes during embedding and retains the charge', async () => {
    const s = setup();
    s.ledger();
    const { [WORKSPACE_LEDGER_LEAF]: _ledger, ...before } = s.state()!;
    const charge = [{ tokens: 1, costUsd: 0.01, calls: 1 }];
    s.embedText.mockImplementationOnce(async () => {
      expect(Object.values(readWorkspaceLedger(s.ws, s.target).days)).toEqual(charge);
      s.deps.observeRoot.mockReturnValue('replacement-mount');
      return [1, 0];
    });
    await s.start();
    s.handlers().ready();

    const [settlement] = await Promise.allSettled([s.handlers().flush()]);
    expect(s.embedText).toHaveBeenCalledOnce();
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(settlement).toMatchObject({ status: 'rejected', reason: { code: 'WORKSPACE_WATCH_READINESS' } });
    expect(Object.values(readWorkspaceLedger(s.ws, s.target).days)).toEqual(charge);
    expect(s.points).toEqual([]);
    const { [WORKSPACE_LEDGER_LEAF]: _chargedLedger, ...after } = s.state()!;
    expect(after).toEqual(before);
  });

  it('retains state and the writer when deletion times out', async () => {
    const s = setup();
    const binding = await s.seed();
    await s.ready();
    s.unlink();
    s.store.deleteOwned.mockImplementationOnce(() => new Promise(() => {}));
    await expect(s.handlers().flush()).rejects.toThrow('WORKSPACE_WRITE_UNCERTAIN');
    expect(existsSync(join(s.ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(true);
    expect(readWorkspaceCheckpoint(s.ws, binding, 'units')).toEqual({ kind: 'units', acceptedUnits: 1 });
  });

  it('refuses an absent source with surviving points and no accepted checkpoint', async () => {
    const s = setup();
    s.ledger();
    await s.start();
    s.handlers().ready();
    s.reuseNote();
    s.unlink();
    const before = s.state();
    await expect(s.handlers().flush()).rejects.toThrow('absent source has surviving points');
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });
});

it('sends a conditional exact-ID deletion and preserves transcript-bearing points', async () => {
  const target = { qdrantUrl: 'https://store.fixture.invalid/base', collections: ['fixture-other', 'fixture-primary'] };
  const fence = { workspaceId: 'test-workspace', storeTarget: target,
    collection: 'fixture-primary', source: 'attachments/song.mp3', generation: 'a'.repeat(64) };
  const remove = vi.fn(async () => ({ status: 'completed' as const, operation_id: 1 }));
  const adapter = workspaceWriteAdapter({ delete: remove } as unknown as Parameters<typeof workspaceWriteAdapter>[0], target);
  await adapter.deleteOwned(fence.collection, ['owned-a', 'owned-b'], fence);
  expect(remove).toHaveBeenCalledExactlyOnceWith(fence.collection, {
    wait: true, ordering: 'strong', filter: {
      must: [
        { has_id: ['owned-a', 'owned-b'] },
        { key: 'workspaceId', match: { value: fence.workspaceId } },
        { key: 'collection', match: { value: fence.collection } },
        { key: 'source', match: { value: fence.source } },
        { key: 'generation', match: { value: fence.generation } },
        { key: 'storeTarget.qdrantUrl', match: { value: target.qdrantUrl } },
        { key: 'storeTarget.collections', values_count: { gte: 2, lte: 2 } },
        { key: 'storeTarget.collections', match: { value: 'fixture-other' } },
        { key: 'storeTarget.collections', match: { value: 'fixture-primary' } },
        { is_empty: { key: 'transcript' } },
      ],
      must_not: [{ is_null: { key: 'transcript' } }],
    },
  });
});

describe.skipIf(!supported)('recorded watcher removal refusals', () => {
  const fixtures: ReturnType<typeof recordingWorkspace>[] = [];
  afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.clean())); });

  async function setup(options?: Parameters<typeof recordingWorkspace>[0]) {
    const f = recordingWorkspace(options);
    fixtures.push(f);
    const child = f.start('watcher');
    await child.ready();
    expect(child.reports()).toEqual([expect.objectContaining({ status: 'complete', sources: [] })]);
    return { f, child };
  }

  function noDelete(f: Awaited<ReturnType<typeof setup>>['f'], child: Awaited<ReturnType<typeof setup>>['child'],
    before: ReturnType<typeof snapshot>, points: ReturnType<ReturnType<typeof recordingWorkspace>['points']>, since = 0) {
    expect(child.journal('store').slice(since).filter(event => /^(delete|upsert)/.test(event.operation))).toEqual([]);
    expect(child.journal('provider')).toEqual([]);
    expect(existsSync(f.writer)).toBe(false);
    expect(existsSync(f.reservation)).toBe(false);
    expect(snapshot(f.root)).toEqual(before);
    expect(f.points()).toEqual(points);
  }

  it.each(['wrong owner', 'wrong generation', 'old target', 'transcript payload', 'alias at delete fence'] as const)(
    'owned-id-and-target-only refuses %s in actual watcher removal', async problem => {
      const { f, child } = await setup({ withAssets: true });
      const owned = await f.seedOwned('attachments/media/cover.png', assets);
      const [point] = owned.points;
      const invalid = {
        'wrong owner': { workspaceId: 'b2222222-2222-4333-8444-555555555555' },
        'wrong generation': { generation: 'f'.repeat(64) },
        'old target': { storeTarget: { qdrantUrl: 'https://old-store.fixture.invalid/base', collections: f.target.collections } },
        'transcript payload': { transcript: 'A synthetic caption protected from deletion' },
        'alias at delete fence': {},
      }[problem];
      f.setPoints([{ ...point, payload: { ...point.payload, ...invalid } }]);
      if (problem === 'alias at delete fence') child.control({ afterScroll: { names: [notes, 'brain-vault'],
        aliases: [{ alias_name: assets, collection_name: 'brain-vault' }] } });
      rmSync(owned.path);
      const before = snapshot(f.root);
      const points = f.points();
      const initialStoreEvents = child.journal('store').length;
      await child.flush(['unlink', owned.path]);
      const error = problem === 'alias at delete fence' ? 'is an alias' : problem === 'transcript payload'
        ? 'WORKSPACE_REMOVAL_TRANSCRIPT' : 'WORKSPACE_REMOVAL_OWNERSHIP';
      expect(child.reports().at(-1)).toEqual({ status: 'refused', error: expect.stringContaining(error) });
      expect(child.journal('store').slice(initialStoreEvents).map(entry => entry.operation)).toEqual([
        'getCollections', 'getAliases', 'scroll', ...(problem === 'alias at delete fence' ? ['getCollections', 'getAliases'] : []),
      ]);
      noDelete(f, child, before, points);
      child.control({});
      f.setPoints(owned.points);
      await child.flush(['unlink', owned.path]);
      expect(child.reports().at(-1)).toEqual({ status: 'removed', ids: owned.ids });
      expect(f.points()).toEqual([]);
    }, 45_000);

  it.each(['partial readiness', 'absent mount'] as const)('removal-ready-and-mounted refuses %s after candidate lookup', async problem => {
    const { f, child } = await setup({ withAssets: true });
    const owned = await f.seedOwned('brain/notes/note.md');
    const otherRoot = join(f.root, 'attachments/media');
    child.control(problem === 'partial readiness' ? { swapDirectory: otherRoot } : { missingMount: true });
    rmSync(owned.path);
    const before = snapshot(f.root);
    await child.flush(['unlink', owned.path]);
    const diagnostic = problem === 'partial readiness' ? 'WORKSPACE_REMOVAL_NOT_READY' : 'mount identity is unavailable';
    expect(child.reports().at(-1)).toEqual({ status: 'refused', error: expect.stringContaining(diagnostic) });
    if (problem === 'partial readiness') {
      expect(child.journal('watch')).toContainEqual({ operation: 'mount-replaced', name: otherRoot });
      rmSync(otherRoot, { recursive: true });
      renameSync(otherRoot + '-mounted', otherRoot);
    }
    noDelete(f, child, before, owned.points);
    const retry = f.start('watcher');
    await retry.ready();
    await retry.flush(['unlink', owned.path]);
    expect(retry.reports().at(-1)).toEqual({ status: 'removed', ids: owned.ids });
  }, 45_000);

  it.each(['burst', 'bulk', 'rate'] as const)('removal-rate-burst-bulk refuses a %s above its exact ceiling', async limit => {
    const { f, child } = await setup();
    if (limit === 'rate') {
      for (const label of ['first', 'second']) {
        const prior = await f.seedOwned('brain/notes/' + label + '.md', notes, 100);
        rmSync(prior.path);
        await child.flush(['unlink', prior.path]);
        expect(child.reports().at(-1)).toEqual({ status: 'removed', ids: prior.ids });
      }
    }
    const owned = await f.seedOwned('brain/notes/next.md', notes, limit === 'bulk' ? 101 : 1);
    rmSync(owned.path);
    const before = snapshot(f.root);
    const initialStoreEvents = child.journal('store').length;
    const extra = Array.from({ length: 20 }, (_, i): ['unlinkDir', string] =>
      ['unlinkDir', join(f.root, 'brain/notes', 'gone-' + i)]);
    await child.flush(['unlink', owned.path], ...(limit === 'burst' ? extra : []));
    expect(child.reports().at(-1)).toEqual({
      status: 'refused', error: expect.stringContaining('WORKSPACE_REMOVAL_' + limit.toUpperCase()),
    });
    noDelete(f, child, before, owned.points, initialStoreEvents);
    const retry = f.start('watcher');
    await retry.ready();
    if (limit === 'bulk') {
      // Seed a genuinely bounded accepted generation for the successful control.
      rmSync(owned.checkpoint);
      f.setPoints([]);
      await f.seedOwned(owned.source, notes, 100);
      rmSync(owned.path);
    }
    await retry.flush(['unlink', owned.path]);
    expect(retry.reports().at(-1)).toMatchObject({ status: 'removed' });
    expect(f.points()).toEqual([]);
  }, 45_000);

  it.each(['transcript', 'independent sidecar'] as const)('no-transcript-or-independent-sidecar-delete preserves %s', async kind => {
    const { f, child } = await setup({ withAssets: true, withSessions: true });
    const owned = kind === 'transcript'
      ? await f.seedOwned('projects/sessions/project/session.jsonl', messages)
      : await f.seedOwned('attachments/media/sound.mp3.transcript.txt', assets);
    const parent = await f.seedOwned('attachments/media/cover.png', assets);
    rmSync(owned.path);
    rmSync(parent.path);
    const before = snapshot(f.root);
    const points = f.points();
    const reads = child.journal('store').length;
    await child.flush(['unlink', owned.path]);
    if (kind === 'transcript') expect(child.reports()).toHaveLength(1);
    else expect(child.reports().at(-1)).toEqual({
      status: 'refused', error: expect.stringContaining('previously indexed path is no longer eligible'),
    });
    expect(child.journal('store')).toHaveLength(reads);
    noDelete(f, child, before, points);
    const retry = f.start('watcher');
    await retry.ready();
    await retry.flush(['unlink', parent.path]);
    expect(retry.reports().at(-1)).toEqual({ status: 'removed', ids: parent.ids });
    expect(f.points()).toEqual(owned.points);
    expect(existsSync(owned.checkpoint)).toBe(true);
  }, 45_000);
});
