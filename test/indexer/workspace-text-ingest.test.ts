import '../workspace/mutation-runtime-trap.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceLedger, WORKSPACE_LEDGER_LEAF } from '../../core/embedder/workspace-ledger.js';
import {
  WorkspaceUpsertNotAppliedError, type StoredPoint, type WorkspaceIngestOptions, type WorkspacePoint, type WorkspaceStore,
} from '../../core/indexer/workspace-ingest.js';
import { advanceWorkspaceCheckpoint, readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import { ingestWorkspaceText, planWorkspaceText } from '../../core/indexer/workspace-text.js';
import { bindWorkspaceStoreTarget, verifyWorkspaceStoreTarget, type WorkspaceTargetMatch } from '../../core/workspace-collection.js';
import * as workspaceFs from '../../core/workspace-fs.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { acquireWorkspaceWriter, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { fixture, type Fixture } from '../workspace/fixtures.js';

const collection = 'fixture-notes';
const source = 'brain/notes/2026-11-21 draft é.md';
const day = '2026-11-21';
const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const text = '---\ntitle: Fixture Note\ntags: [fixture]\n---\n# Note\n\nHello\n';
const twoChunks = '# Note\n\n' + 'a'.repeat(7990) + '\n\n## Second\n\nMore\n';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

describe.skipIf(!supported)('workspace text ingest', () => {
  let f: Fixture;
  beforeEach(() => { f = fixture(); });
  afterEach(() => f.clean());

  function setup(input = text, env: NodeJS.ProcessEnv = {}) {
    Object.assign(f.env, env);
    const file = f.putPath(join(f.root, source), input);
    f.putPath(join(f.root, 'brain/undeclared.md'), 'unselected');
    f.putPath(join(f.root, 'attachments/caption.md'), 'asset');
    f.putPath(join(f.root, 'projects/sessions/ignored.md'), 'transcript');
    symlinkSync(join(f.root, 'brain/undeclared.md'), join(f.root, 'brain/notes/link.md'));
    f.putPath(join(f.root, 'runtime.json'), JSON.stringify({
      schemaVersion: 1,
      sessionRoots: [{ id: 'sessions', runtime: 'claude', path: 'projects/sessions' }],
      index: {
        collections: { brain: collection, assets: 'fixture-assets', messages: 'fixture-messages' },
        sources: [
          { id: 'notes', role: 'brain', path: 'brain/notes' },
          { id: 'assets', role: 'assets', path: 'attachments' },
          { id: 'sessions', role: 'messages', sessionRoot: 'sessions' },
        ],
      },
    }));
    const ws = f.ws();
    const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json');
    const target = bindWorkspaceStoreTarget(registry, 'https://fixture.invalid');
    const binding = { target, collection, source, generation: hash(input) };
    const ledger = f.putPath(join(ws.indexDir, WORKSPACE_LEDGER_LEAF), JSON.stringify({
      schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: {},
    }));
    const lock = join(ws.indexDir, WORKSPACE_WRITER_LOCK);
    const checkpoint = () => readWorkspaceCheckpoint(ws, binding);
    const checkpointPath = join(ws.indexDir, `workspace-source-${hash(source)}.json`);
    const spent = () => readWorkspaceLedger(ws, target).days[day];
    const points = new Map<string, StoredPoint>();
    const lookupTarget = vi.fn(async (name: string): Promise<readonly WorkspaceTargetMatch[]> =>
      [{ kind: 'collection', collection: name }]);
    const validateTarget = vi.fn<WorkspaceStore['validateTarget']>(async (binding, name) => {
      expect(name).toBe(collection);
      await verifyWorkspaceStoreTarget(binding, { qdrantUrl: target.qdrantUrl, lookupTarget });
    });
    const findOwnedSource = vi.fn<WorkspaceStore['findOwnedSource']>(async (name, key) => {
      expect([name, key]).toEqual([collection, source]);
      return [...points.values()];
    });
    const persist = (batch: readonly WorkspacePoint[]) => {
      for (const point of batch) points.set(point.id, point);
    };
    const upsert = vi.fn<WorkspaceStore['upsert']>(async (name, batch) => {
      expect(name).toBe(collection);
      persist(batch);
    });
    const deleteOwned = vi.fn<WorkspaceStore['deleteOwned']>();
    const store = { validateTarget, findOwnedSource, upsert, deleteOwned };
    const embedText = vi.fn(async (_input: string) => [0.2, 0.4]);
    const createProvider = vi.fn(() => ({ dimensions: 2, embedText }));
    const estimate = vi.fn(() => ({ tokens: 7, costUsd: 0.25 }));
    const spend = { createProvider, estimate, clock: () => new Date(day + 'T12:00:00Z') };
    const apply = (options: Partial<WorkspaceIngestOptions> = {}) =>
      ingestWorkspaceText(ws, registry, target, { store, dimensions: 2, spend, ...options });
    return {
      apply, binding, checkpoint, checkpointPath, createProvider, embedText, estimate, file, ledger, lock, lookupTarget,
      persist, points, registry, spent, store, ws,
    };
  }

  it('dry-run fences text before provider calls or writes', async () => {
    const s = setup(text, { EMBED_DRY_RUN: 'true' });
    const ledger = readFileSync(s.ledger, 'utf8');
    const files = readdirSync(s.ws.indexDir);
    using writeState = vi.spyOn(workspaceFs, 'atomicDerivedSync');

    const result = await s.apply();

    expect(s.embedText).not.toHaveBeenCalled();
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.estimate).not.toHaveBeenCalled();
    for (const call of Object.values(s.store)) expect(call).not.toHaveBeenCalled();
    expect(writeState).not.toHaveBeenCalled();
    expect(readFileSync(s.ledger, 'utf8')).toBe(ledger);
    expect(s.checkpoint()).toBeNull();
    expect(readdirSync(s.ws.indexDir)).toEqual(files);
    expect(result).toEqual({ status: 'dry-run', sources: [] });
  });

  it('plans immutable text units only for declared text sources with the public ID formula', () => {
    const s = setup();
    const [plan, ...rest] = planWorkspaceText(s.ws, s.registry);
    expect(rest).toEqual([]);
    expect(plan).toMatchObject({
      source, collection, generation: hash(text),
      units: [{
        id: '65174062-f003-8b68-2625-2dbd45a22a44', text: '# Note\n\nHello',
        payload: { title: 'Fixture Note', tags: ['fixture'] },
      }],
    });
    expect([plan, plan.units, plan.units[0], plan.units[0].payload, plan.units[0].payload.tags].every(Object.isFrozen)).toBe(true);
    expect(s.store.validateTarget).not.toHaveBeenCalled();
    expect(s.createProvider).not.toHaveBeenCalled();
  });

  it('refuses executable frontmatter during planning', () => {
    const s = setup('---js\n({ title: "Fixture" })\n---\nBody');
    expect(() => [...planWorkspaceText(s.ws, s.registry)])
      .toThrow('WORKSPACE_TEXT_FRONTMATTER_INVALID');
  });

  it('reuses an exact owned current-generation point without a checkpoint or spend permission', async () => {
    const s = setup();
    const [plan] = planWorkspaceText(s.ws, s.registry);
    const [unit] = plan.units;
    s.persist([{
      id: unit.id, vector: [0.2, 0.4],
      payload: { ...unit.payload, workspaceId: s.ws.workspaceId, storeTarget: s.binding.target, collection, source, generation: plan.generation },
    }]);
    expect(s.checkpoint()).toBeNull();
    expect(await s.apply({ spend: undefined })).toEqual({
      status: 'complete', sources: [{ source, status: 'complete', acceptedUnits: 1 }],
    });
    expect(s.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 1 });
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.spent()).toBeUndefined();
  });

  it.each(['store', 'checkpoint'])('reports a replacement required by the changed generation in the %s', async retained => {
    const s = setup();
    await s.apply();
    if (retained === 'checkpoint') s.points.clear();
    else unlinkSync(s.checkpointPath);
    writeFileSync(s.file, '# Rewritten\n');
    const before = [...s.points.values()];
    const result = await s.apply();
    expect(result).toEqual({
      status: 'partial', sources: [{ source, status: 'replacement-required', acceptedUnits: 0 }],
    });
    expect(s.embedText).toHaveBeenCalledTimes(1);
    expect(s.store.upsert).toHaveBeenCalledTimes(1);
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect([...s.points.values()]).toEqual(before);
    expect(s.checkpoint()).toEqual(retained === 'checkpoint' ? { kind: 'units', acceptedUnits: 1 } : null);
  });

  it('rejects a session checkpoint in a text slot even at an older generation', async () => {
    const s = setup();
    const writer = acquireWorkspaceWriter(s.ws);
    try {
      advanceWorkspaceCheckpoint(s.ws, s.binding, writer, {
        kind: 'session', acceptedUnits: 1, consumedBytes: 10,
        prefixSha256: hash('prefix'), fingerprintSha256: hash('session entry'),
      });
    } finally {
      writer.release();
    }

    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_CHECKPOINT_INVALID' });
    writeFileSync(s.file, '# Rewritten\n');
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_CHECKPOINT_INVALID' });
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    expect(s.createProvider).not.toHaveBeenCalled();
  });

  it('bounds a tick, keeps the acknowledged prefix and resumes with only the remaining paid unit', async () => {
    const s = setup(twoChunks, { MAX_EMBEDS_PER_TICK: '1' });
    expect(await s.apply()).toEqual({
      status: 'partial', sources: [{ source, status: 'tick-limit', acceptedUnits: 1 }],
    });
    expect(s.spent()).toEqual({ calls: 1, tokens: 7, costUsd: 0.25 });
    expect(s.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 1 });
    expect(s.store.upsert).toHaveBeenCalledTimes(1);
    expect((await s.apply()).status).toBe('complete');
    expect(s.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 2 });
    expect(s.embedText).toHaveBeenCalledTimes(2);
    expect(s.embedText).toHaveBeenLastCalledWith('## Second\n\nMore');
  });

  it('revalidates the concrete target before later reservations and stops when it becomes an alias', async () => {
    const s = setup(twoChunks);
    const upsert = s.store.upsert.getMockImplementation()!;
    s.store.upsert.mockImplementationOnce(async (...args) => {
      await upsert(...args);
      s.lookupTarget.mockResolvedValue([{ kind: 'alias', collection: 'other' }]);
    });
    await expect(s.apply()).rejects.toThrow('is an alias');
    expect(s.embedText).toHaveBeenCalledTimes(1);
    expect(s.store.upsert).toHaveBeenCalledTimes(1);
    expect(s.spent()?.calls).toBe(1);
    expect(s.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 1 });
  });

  it('revalidates the target again after provider settlement and before upsert', async () => {
    const s = setup();
    s.embedText.mockImplementationOnce(async () => {
      s.lookupTarget.mockResolvedValue([]);
      return [0.2, 0.4];
    });
    await expect(s.apply()).rejects.toThrow('missing collection');
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.spent()?.calls).toBe(1);
    expect(s.checkpoint()).toBeNull();
  });

  it('keeps the writer through provider and store settlement and permits retry after a confirmed non-write', async () => {
    const s = setup();
    const embed = deferred<number[]>();
    const embedStarted = deferred<void>();
    const ack = deferred<void>();
    const upsertStarted = deferred<void>();
    s.embedText.mockImplementationOnce(() => {
      embedStarted.resolve();
      return embed.promise;
    });
    s.store.upsert.mockImplementationOnce(async () => {
      upsertStarted.resolve();
      await ack.promise;
    });
    const pending = s.apply();
    const rejection = expect(pending).rejects.toBeInstanceOf(WorkspaceUpsertNotAppliedError);
    await embedStarted.promise;
    expect(s.spent()).toEqual({ calls: 1, tokens: 7, costUsd: 0.25 });
    expect(() => acquireWorkspaceWriter(s.ws)).toThrow('WORKSPACE_LOCK_BUSY');
    expect(s.store.upsert).not.toHaveBeenCalled();
    embed.resolve([0.2, 0.4]);

    await upsertStarted.promise;
    expect(() => acquireWorkspaceWriter(s.ws)).toThrow('WORKSPACE_LOCK_BUSY');
    expect(s.checkpoint()).toBeNull();
    ack.reject(new WorkspaceUpsertNotAppliedError('store rejected the write before applying it'));
    await rejection;
    expect(s.checkpoint()).toBeNull();
    expect(existsSync(s.lock)).toBe(false);
    expect(s.points.size).toBe(0);

    expect((await s.apply()).status).toBe('complete');
    expect(s.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 1 });
    expect(s.embedText).toHaveBeenCalledTimes(2);
    expect(s.store.upsert).toHaveBeenCalledTimes(2);
  });

  it('blocks retries and newer generations while a timed-out upsert can still land', async () => {
    const s = setup();
    let landLate!: () => void;
    const timeout = new Error('upsert timed out');
    s.store.upsert.mockImplementationOnce(async (_name, batch) => {
      landLate = () => s.persist(batch);
      throw timeout;
    });

    const failure = await s.apply().catch((error: unknown) => error);
    expect(s.checkpoint()).toBeNull();
    const retry = await s.apply({ spend: undefined }).catch((error: unknown) => error);
    writeFileSync(s.file, '# Newer generation\n');
    const newer = await s.apply().catch((error: unknown) => error);
    landLate();

    expect(newer).toMatchObject({ code: 'WORKSPACE_LOCK_BUSY' });
    expect(retry).toMatchObject({ code: 'WORKSPACE_LOCK_BUSY' });
    expect(failure).toMatchObject({ code: 'WORKSPACE_WRITE_UNCERTAIN', cause: timeout });
    expect(existsSync(s.lock)).toBe(true);
    expect(s.checkpoint()).toBeNull();
    expect(s.spent()).toEqual({ calls: 1, tokens: 7, costUsd: 0.25 });
    expect(s.store.upsert).toHaveBeenCalledTimes(1);

    writeFileSync(s.file, text);
    await expect(s.apply({ spend: undefined })).rejects.toMatchObject({ code: 'WORKSPACE_LOCK_BUSY' });
    // Simulate operator reconciliation after the fake store confirms settlement.
    unlinkSync(s.lock);
    expect((await s.apply({ spend: undefined })).status).toBe('complete');
    expect(s.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 1 });
    expect(s.store.upsert).toHaveBeenCalledTimes(1);
  });

  it('makes no provider or upsert calls on a complete repeat', async () => {
    const s = setup();
    expect((await s.apply()).status).toBe('complete');
    const before = [readFileSync(s.checkpointPath, 'utf8'), readFileSync(s.ledger, 'utf8')];
    s.store.upsert.mockClear();
    s.createProvider.mockClear();
    s.estimate.mockClear();
    s.embedText.mockClear();
    expect((await s.apply()).status).toBe('complete');
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.estimate).not.toHaveBeenCalled();
    expect(s.embedText).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect([readFileSync(s.checkpointPath, 'utf8'), readFileSync(s.ledger, 'utf8')]).toEqual(before);
  });

  it('recovers from a checkpoint publication failure after a successful store ACK', async () => {
    const s = setup();
    s.store.upsert.mockImplementationOnce(async (_name, batch) => {
      s.persist(batch);
      mkdirSync(s.checkpointPath);
    });
    await expect(s.apply()).rejects.toThrow();
    expect(s.points.size).toBe(1);
    expect(s.spent()?.calls).toBe(1);
    rmdirSync(s.checkpointPath);
    expect((await s.apply({ spend: undefined })).status).toBe('complete');
    expect(s.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 1 });
    expect(s.embedText).toHaveBeenCalledTimes(1);
    expect(s.store.upsert).toHaveBeenCalledTimes(1);
  });

  it('rejects a short vector before upsert or checkpoint', async () => {
    const s = setup();
    s.embedText.mockResolvedValueOnce([0.2]);
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_VECTOR_INVALID' });
    expect(s.spent()?.calls).toBe(1);
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.checkpoint()).toBeNull();
  });

  it('refuses to overwrite a conflicting owner even when the point ID matches', async () => {
    const s = setup();
    await s.apply();
    const [point] = s.points.values();
    s.points.set(point.id, { ...point, payload: { ...point.payload, workspaceId: 'foreign' } });
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_POINT_CONFLICT' });
    expect(s.embedText).toHaveBeenCalledTimes(1);
    expect(s.store.upsert).toHaveBeenCalledTimes(1);
  });

  it('refuses upsert when the writer is replaced during the final target validation', async () => {
    const s = setup();
    const validateTarget = s.store.validateTarget.getMockImplementation()!;
    s.store.validateTarget.mockImplementation(async (...args) => {
      await validateTarget(...args);
      if (s.embedText.mock.calls.length === 1) {
        renameSync(s.lock, s.lock + '.old');
        writeFileSync(s.lock, 'replacement writer', { mode: 0o600 });
      }
    });
    const failure = await s.apply().catch((error: unknown) => error);
    expect(s.embedText).toHaveBeenCalledTimes(1);
    expect(s.spent()?.calls).toBe(1);
    expect(s.store.validateTarget).toHaveBeenCalledTimes(3);
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(AggregateError);
    expect(s.checkpoint()).toBeNull();
    expect(readFileSync(s.lock, 'utf8')).toBe('replacement writer');
  });
});
