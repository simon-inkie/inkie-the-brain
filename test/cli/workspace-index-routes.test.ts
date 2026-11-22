import '../workspace/mutation-runtime-trap.js';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyWorkspaceReindex } from '../../cli/workspace-index.js';
import { readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import { withWorkspaceWriter, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { routeFixture, supported } from '../workspace/workspace-routes-fixture.js';

const fixtures: ReturnType<typeof routeFixture>[] = [];
function setup(env?: NodeJS.ProcessEnv) {
  const s = routeFixture(env);
  fixtures.push(s);
  return { ...s, apply: (spend = false) => applyWorkspaceReindex(s.ws, s.registry, spend, s.deps) };
}
afterEach(() => { for (const s of fixtures.splice(0)) s.f.clean(); });

describe.skipIf(!supported)('workspace reindex apply routes', () => {
  it('publishes an exact existing vector checkpoint without loading a provider or provisioning', async () => {
    const s = setup();
    const binding = s.reuseNote();
    await expect(s.apply()).resolves.toMatchObject({ status: 'complete', obsoleteAndUnownedPoints: 'retained' });
    expect(readWorkspaceCheckpoint(s.ws, binding, 'units')).toEqual({ kind: 'units', acceptedUnits: 1 });
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.store.deleteOwned).not.toHaveBeenCalled();
    expect(s.deps.providerOptions).not.toHaveBeenCalled();
    expect(existsSync(s.ledgerPath)).toBe(false);
  });

  it('refuses no-spend for the whole tick if a later source needs paid work', async () => {
    const s = setup();
    s.reuseNote();
    s.f.putPath(join(s.f.root, 'brain/notes/z.md'), 'Needs a vector');
    await expect(s.apply()).resolves.toMatchObject({ status: 'partial', sources: [
      { source: 'brain/notes/z.md', status: 'spend-required' },
    ] });
    expect(existsSync(s.ws.indexDir)).toBe(false);
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.createProvider).not.toHaveBeenCalled();
  });

  it('refuses an aliased target before loading paid code or changing state', async () => {
    const s = setup();
    s.ledger();
    const before = s.state();
    s.lookupTarget.mockResolvedValue([{ kind: 'alias', collection: 'other-target' }]);
    await expect(s.apply(true)).rejects.toThrow('is an alias');
    expect(s.deps.providerOptions).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('refuses writer contention before provider construction', async () => {
    const s = setup();
    s.ledger();
    await withWorkspaceWriter(s.ws, async () => {
      const held = s.state();
      await expect(s.apply(true)).rejects.toThrow('WORKSPACE_LOCK_BUSY');
      expect(s.state()).toEqual(held);
    });
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
  });

  it('requires a healthy ledger even on an all-reuse spend-enabled tick', async () => {
    const s = setup();
    s.reuseNote();
    await expect(s.apply(true)).rejects.toThrow();
    expect(s.deps.openStore).not.toHaveBeenCalled();
    expect(s.state()).toBeNull();
    s.f.putPath(s.ledgerPath, 'corrupt ledger');
    const before = s.state();
    await expect(s.apply(true)).rejects.toThrow('WORKSPACE_LEDGER_INVALID');
    expect(s.state()).toEqual(before);
    expect(s.createProvider).not.toHaveBeenCalled();
  });

  it('refuses malformed caps and denies a reservation that reaches the hard cap', async () => {
    const malformed = setup({ EMBED_DAILY_HARD_CAP_USD: '0.02bad' });
    malformed.ledger();
    await expect(malformed.apply(true)).rejects.toThrow('WORKSPACE_SPEND_CAP_INVALID');
    expect(malformed.deps.openStore).not.toHaveBeenCalled();
    const s = setup({ EMBED_DAILY_HARD_CAP_USD: '0.01' });
    s.ledger();
    const before = s.state();
    await expect(s.apply(true)).resolves.toMatchObject({ status: 'partial', sources: [{ status: 'hard-cap' }] });
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('reserves before constructing the provider and keeps unknown settlement locked', async () => {
    const s = setup();
    s.ledger();
    s.createProvider.mockImplementationOnce(() => {
      expect(existsSync(join(s.ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(true);
      expect(JSON.parse(s.state()!['embed-spend-ledger.json']).days).toEqual({
        [new Date().toISOString().slice(0, 10)]: { tokens: 1, costUsd: 0.01, calls: 1 },
      });
      return { dimensions: 2, embedText: s.embedText };
    });
    await expect(s.apply(true)).resolves.toMatchObject({ status: 'complete' });
    expect(s.store.upsert).toHaveBeenCalledOnce();
    expect(existsSync(join(s.ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(false);
    s.f.putPath(join(s.f.root, 'brain/notes/second.md'), 'A second note');
    s.store.upsert.mockRejectedValueOnce(new Error('acknowledgement timed out'));
    await expect(s.apply(true)).rejects.toThrow('WORKSPACE_WRITE_UNCERTAIN');
    expect(existsSync(join(s.ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(true);
  });

  it('checks a later declared root before any mapped work is applied', async () => {
    const s = setup();
    const later = 'attachments/later';
    mkdirSync(join(s.f.root, later), { recursive: true });
    s.f.putPath(s.selector, JSON.stringify({
      ...s.runtime, index: {
        collections: { ...s.runtime.index.collections, assets: 'fixture-assets' },
        sources: [...s.runtime.index.sources, { id: 'later', role: 'assets', path: later }],
      },
    }));
    const registry = s.readRegistry();
    const target = { ...s.target, collections: [...registry.targets].sort() };
    s.f.putPath(s.ledgerPath, JSON.stringify({ schemaVersion: 1, workspaceId: s.ws.workspaceId, storeTarget: target, days: {} }));
    rmSync(join(s.f.root, later), { recursive: true });
    const before = s.state();
    await expect(applyWorkspaceReindex(s.ws, registry, true, s.deps)).rejects.toThrow('ENOENT');
    expect(s.store.upsert).not.toHaveBeenCalled();
    expect(s.createProvider).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });

  it('fences dry-run before opening the store or writing any state', async () => {
    const s = setup({ EMBED_DRY_RUN: 'true' });
    s.ledger();
    const before = s.state();
    for (const spend of [false, true]) await expect(s.apply(spend)).resolves.toEqual({ status: 'dry-run', sources: [] });
    expect(s.deps.openStore).not.toHaveBeenCalled();
    expect(s.deps.providerOptions).not.toHaveBeenCalled();
    expect(s.state()).toEqual(before);
  });
});
