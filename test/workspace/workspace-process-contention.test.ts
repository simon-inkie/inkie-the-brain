import { existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { WorkspaceSpendLedger } from '../../core/embedder/workspace-ledger.js';
import { recordingWorkspace, snapshot, dataEffects } from './workspace-recording-subprocess.js';
import { supported } from './workspace-routes-fixture.js';

const fixtures: ReturnType<typeof recordingWorkspace>[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.clean())); });

it.skipIf(!supported).each([
  ['cli', 'watcher'],
  ['watcher', 'cli'],
] as const)('writer-alias-and-settlement keeps the %s owner through paid settlement and retries aliased %s', async (winner, loser) => {
  const f = recordingWorkspace();
  fixtures.push(f);
  const source = 'brain/notes/a-seed.md';
  f.putPath(join(f.root, source), 'Seed');
  const initial = await f.start('cli').result();
  expect(initial.status, initial.stderr).toBe(0);

  const alias = join(f.base, 'alias-workspace');
  symlinkSync(f.root, alias);
  const aliased = { env: { WORKSPACE_ROOT: alias } };
  const primed = loser === 'watcher' ? f.start(loser, aliased) : undefined;
  if (primed) {
    await primed.ready();
    expect(primed.reports()).toEqual([expect.objectContaining({ status: 'complete' })]);
  }
  const recordPath = f.checkpoint(source);
  const seedPoint = f.points()[0];
  expect(seedPoint.payload.source).toBe(source);
  const lock = () => readFileSync(f.writer, 'utf8');
  function expectSpend(calls: number, tokens: number) {
    const ledger: WorkspaceSpendLedger = JSON.parse(readFileSync(f.ledger, 'utf8'));
    const total = Object.values(ledger.days).reduce((sum, day) => ({
      calls: sum.calls + day.calls, tokens: sum.tokens + day.tokens, costUsd: sum.costUsd + day.costUsd,
    }), { calls: 0, tokens: 0, costUsd: 0 });
    expect(total).toEqual({ calls, tokens, costUsd: tokens * 0.125 });
  }

  const next = 'brain/notes/b-contended.md';
  f.putPath(join(f.root, next), 'Contended');
  const owner = f.start(winner, { holdInput: 'Contended' });
  if (winner === 'watcher') {
    await owner.until(() => owner.journal('watch').some(event => event.operation === 'subscribed'), 'watcher subscription');
    owner.events(['ready']);
  }
  await owner.until(owner.held, 'owner provider latch');
  expect(existsSync(f.writer), 'writer must remain published through provider settlement').toBe(true);
  expect(existsSync(f.reservation)).toBe(false);
  expectSpend(2, 4);
  expect(existsSync(f.checkpoint(next))).toBe(false);
  const contender = primed ?? f.start(loser, aliased);
  const receipt = lock();
  expect(JSON.parse(receipt)).toMatchObject({ schemaVersion: 1, workspaceId: f.manifest.workspaceId, kind: 'writer' });
  const expectedRefusal = 'WORKSPACE_LOCK_BUSY: workspace-writer.lock already exists and requires reconciliation';

  if (loser === 'watcher') {
    expect(contender.child.pid).not.toBe(owner.child.pid);
    const storeEvents = contender.journal('store');
    const providerEvents = contender.journal('provider');
    const effects = contender.journal('effects');
    const checkpoint = readFileSync(recordPath, 'utf8');
    rmSync(join(f.root, source));
    const before = snapshot(f.root);
    await contender.flush(['unlink', join(f.root, source)]);
    expect(contender.reports().at(-1), 'no-delete-while-writer-busy').toEqual({
      status: 'refused', error: expect.stringContaining(expectedRefusal),
    });
    expect(contender.journal('store')).toEqual(storeEvents);
    expect(contender.journal('provider')).toEqual(providerEvents);
    expect(contender.journal('effects').slice(effects.length)).toEqual([
      { operation: 'openSync', name: 'device/brain/index/workspace-writer.lock' },
    ]);
    expect(snapshot(f.root)).toEqual(before);
    expect(f.points()).toEqual([seedPoint]);
    expect(readFileSync(recordPath, 'utf8')).toBe(checkpoint);
  } else {
    const before = snapshot(f.root);
    const refusal = await contender.result();
    expect(refusal.stderr).toContain(expectedRefusal);
    expect(refusal.status).toBe(1);
    expect(refusal.stdout).toBe('');
    expect(contender.journal('store').map(event => event.operation)).toEqual([
      'evaluate', 'construct', 'getCollections', 'getAliases',
    ]);
    expect(contender.journal('provider')).toEqual([]);
    expect(contender.journal('effects')).toEqual([
      { operation: 'probeWritable', name: 'device/brain/index/embed-spend-ledger.json' },
      { operation: 'openSync', name: 'device/brain/index/workspace-writer.lock' },
    ]);
    expect(snapshot(f.root)).toEqual(before);
    expect(f.points()).toEqual([seedPoint]);
  }
  expect(lock()).toBe(receipt);
  expectSpend(2, 4);

  owner.release('provider');
  if (winner === 'watcher') {
    await owner.until(() => owner.flushes() === 1, 'owner flush settled');
    expect(owner.reports().at(-1)).toMatchObject({ status: 'complete' });
  } else {
    const success = await owner.result();
    expect(success.status, success.stderr).toBe(0);
    expect(JSON.parse(success.stdout)).toMatchObject({ status: 'complete' });
  }
  expect(existsSync(f.writer)).toBe(false);
  expect(existsSync(f.reservation)).toBe(false);
  expectSpend(2, 4);
  expect(owner.journal('provider')).toEqual([
    { operation: 'evaluate' }, { operation: 'construct' },
    { operation: 'embed', input: 'Contended', calls: 2, writer: true },
  ]);
  expect(existsSync(f.checkpoint(next))).toBe(true);
  expect(f.points()).toHaveLength(2);
  expect(f.points()[0]).toEqual(seedPoint);

  if (loser === 'watcher') {
    await contender.flush(['unlink', join(f.root, source)]);
    expect(contender.reports().at(-1)).toEqual({ status: 'removed', ids: [seedPoint.id] });
    expect(existsSync(recordPath)).toBe(false);
    expect(f.points().map(point => point.payload.source)).toEqual([next]);
    expect(contender.journal('provider')).toEqual([]);
    expectSpend(2, 4);
  }
  const retryPath = f.putPath(join(f.root, 'brain/notes/c-retry.md'), 'Retry');
  const retry = loser === 'watcher' ? contender : f.start(loser, aliased);
  if (loser === 'watcher') {
    await retry.flush(['add', retryPath]);
    expect(retry.reports().at(-1)).toMatchObject({ status: 'complete' });
  } else {
    const result = await retry.result();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'complete' });
  }
  expect(retry.journal('provider').filter(event => event.operation === 'embed')).toEqual([
    { operation: 'embed', input: 'Retry', calls: 3, writer: true },
  ]);
  expectSpend(3, 6);
  const remaining = f.points();
  expect(remaining.map(point => point.payload.source)).toEqual([
    ...(loser === 'cli' ? [source] : []), next, 'brain/notes/c-retry.md',
  ]);
  expect(new Set(remaining.map(point => point.id)).size).toBe(remaining.length);
  expect(existsSync(f.writer)).toBe(false);
  expect(existsSync(f.reservation)).toBe(false);
  expect(dataEffects(owner.journal('effects')).some(event => event.name?.endsWith('embed-spend-ledger.json'))).toBe(true);
}, 60_000);
