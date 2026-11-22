import '../workspace/mutation-runtime-trap.js';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyWorkspaceReindex } from '../../cli/workspace-index.js';
import { classifyWorkspaceFileEvent } from '../../core/workspace-file-events.js';
import { planWorkspaceText } from '../../core/indexer/workspace-text.js';
import { readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import { prepareWorkspaceSessions } from '../../core/indexer/workspace-session-ingest.js';
import { withWorkspaceWriter, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { endpoint, messages, notes, reflections, reportRouteFixture } from '../workspace/workspace-report-route-fixture.js';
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

const fence = [{ operation: 'getCollections' }, { operation: 'getAliases' }];
const storeOpened = [
  { operation: 'evaluate' },
  { operation: 'construct', url: 'https://store.fixture.invalid', prefix: '/base', port: 443, checkCompatibility: false },
];
const writer = 'workspace-writer.lock';
const reservation = 'embed-spend-ledger.json.lock';
const ledgerName = 'embed-spend-ledger.json';
const query = ['search', 'find it'];
const boundAdapter = [{ adapter: 'workspace-read.ts' }];
const ordered = [notes, reflections, messages].sort();

function output(result: { status: number | null; stdout: string; stderr: string }) {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout);
}

function refusal(result: { status: number | null; stdout: string; stderr: string }, diagnostic: string) {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe('');
  const prefix = diagnostic.startsWith('WORKSPACE_') ? 'Error: [workspace] ' : 'Error: ';
  expect(result.stderr.trim().startsWith(prefix + diagnostic), result.stderr).toBe(true);
}

const exactCount = (collection: string) => ({ operation: 'count', collection, options: { exact: true } });
const searchRead = (collection: string, filter?: object) => ({
  operation: 'search', collection,
  options: { vector: [1, 0], limit: 10, score_threshold: 0.3, with_payload: true, ...(filter && { filter }) },
});
const scrollRead = (collection: string, offset?: number) => ({
  operation: 'scroll', collection,
  options: { ...(offset !== undefined && { offset }), limit: 64, with_vector: false,
    with_payload: ['workspaceId', 'storeTarget', 'collection', 'source', 'generation'] },
});

function paidReceipt(days: object) {
  const state = { days, writer: true, reservation: false };
  return [
    { operation: 'evaluate', ...state },
    { operation: 'construct', backend: 'openai', model: 'fixture-embed', dimensions: '2', prefix: 'look: ', ...state },
    { operation: 'embed', text: 'find it', task: 'RETRIEVAL_QUERY', ...state },
  ];
}

const operation = (operation: string, name: string) => ({ operation, name });
const lockOpen = (leaf: string) => [
  operation('create', leaf), operation('write', leaf), operation('sync', leaf), operation('sync', 'index'),
];
const lockClose = (leaf: string) => [operation('unlink', leaf), operation('sync', 'index')];
const durableEffects = [
  ...lockOpen(writer),
  ...lockOpen(reservation), ...lockClose(reservation),
  ...lockOpen(reservation), operation('create', 'stage'), operation('write', 'stage'), operation('sync', 'stage'),
  operation('rename', ledgerName), operation('sync', 'index'), ...lockClose(reservation),
  { operation: 'provider-evaluate' }, { operation: 'provider-construct' }, { operation: 'provider-embed' },
];
const dayCharge = { tokens: 4, costUsd: 0.04, calls: 1 };

describe.skipIf(!supported)('workspace reports and registry search through the public CLI', () => {
  let s: ReturnType<typeof reportRouteFixture>;
  beforeEach(() => { s = reportRouteFixture(); });
  afterEach(() => { s.f.clean(); });

  function seedTextPoints() {
    const target = s.binding();
    return [...planWorkspaceText(s.ws, s.registry())].flatMap(work => work.units.map(unit => ({
      id: unit.id, collection: work.collection, score: 0.61, vector: [1, 0],
      payload: { ...unit.payload, workspaceId: s.ws.workspaceId, storeTarget: target,
        collection: work.collection, source: work.source, generation: work.generation },
    })));
  }

  function seedCheckpoints() {
    for (const work of planWorkspaceText(s.ws, s.registry())) {
      const { collection, source, generation, units } = work;
      const slot = `workspace-source-${createHash('sha256').update(source).digest('hex')}.json`;
      s.f.putPath(join(s.ws.indexDir, slot), JSON.stringify({
        schemaVersion: 1, workspaceId: s.ws.workspaceId, storeTarget: s.binding(), collection, source, generation,
        boundary: { kind: 'units', acceptedUnits: units.length },
      }) + '\n');
    }
  }

  function noEffects(child: ReturnType<typeof s.child>, before: unknown) {
    expect(child.journal('provider')).toEqual([]);
    expect(child.journal('effects')).toEqual([]);
    expect(s.snapshot()).toEqual(before);
  }

  it('compare-is-explicit keeps default doctor, health, prune and reindex offline', () => {
    s.ledger();
    seedCheckpoints();
    const before = s.snapshot();
    const points = seedTextPoints();
    for (const verb of ['doctor', 'health', 'prune-orphans', 'reindex']) {
      const child = s.child({ points });
      const first = child.run([verb]);
      const report = output(first);
      expect(child.run([verb])).toEqual(first);
      if (verb === 'reindex') {
        expect(report.targets).toEqual(s.names);
        expect(report).not.toHaveProperty('storeCounts');
      } else {
        expect(report.readiness).toBe('uncertain');
        expect(report.collections).toEqual(ordered.map(collection => ({
          collection, countStatus: 'unobserved', acceptedUnits: collection === messages ? 0 : 1, drift: 'unobserved',
          ...(verb === 'prune-orphans' && { inventory: 'unobserved' }),
        })));
      }
      expect(child.journal('runtime')).toEqual([]);
      expect(child.journal('store')).toEqual([]);
      noEffects(child, before);
    }
    const child = s.child({ points });
    expect(output(child.run(['doctor', '--compare-store'])).readiness).toBe('ready');
    expect(child.journal('store')).toEqual([...storeOpened, ...ordered.flatMap(name => [...fence, exactCount(name)])]);
  });

  it('read-adapter-only compares populated and empty targets without either lock or a provider', () => {
    s.ledger();
    seedCheckpoints();
    const before = s.snapshot();
    const points = seedTextPoints();
    for (const verb of ['doctor', 'health', 'reindex']) {
      const child = s.child({ points });
      const report = output(child.run([verb, '--compare-store']));
      if (verb === 'reindex') {
        expect(report.storeCounts).toEqual(ordered.map(collection => ({ collection, count: collection === messages ? 0 : 1 })));
      } else {
        expect(report.readiness).toBe('ready');
        expect(report.collections).toEqual(ordered.map(collection => ({
          collection, countStatus: collection === messages ? 'empty' : 'observed',
          count: collection === messages ? 0 : 1, acceptedUnits: collection === messages ? 0 : 1, drift: 'counts-match',
        })));
      }
      expect(child.journal('runtime')).toEqual(boundAdapter);
      expect(child.journal('store')).toEqual([...storeOpened, ...ordered.flatMap(name => [...fence, exactCount(name)])]);
      noEffects(child, before);
    }
    const drift = s.child({ points: [...points, { ...points[0], id: 'extra-point' }] });
    const actual = output(drift.run(['health', '--compare-store']));
    expect(actual.readiness).toBe('uncertain');
    expect(actual.collections[0]).toEqual({ collection: notes, countStatus: 'observed', count: 2,
      acceptedUnits: 1, drift: 'count-mismatch' });
    expect(drift.journal('store')).toEqual([...storeOpened, ...ordered.flatMap(name => [...fence, exactCount(name)])]);
    noEffects(drift, before);
  });

  it('query-enabled-set uses the same registry for plan, counts, query, event routing and a tick', async () => {
    s.ledger();
    const points = seedTextPoints();
    const session = 'projects/codex/2026/11/22/session.jsonl';
    s.f.putPath(join(s.f.root, session), [
      { type: 'session_meta', payload: { agentId: 'finch' } },
      { type: 'response_item', timestamp: '2026-01-03T00:00:00Z', payload: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'A synthetic session' }],
      } },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    const registry = s.registry();
    const target = s.binding();
    const unexpected = async () => { throw new Error('fixture seed must be local'); };
    for await (const work of prepareWorkspaceSessions(s.ws, registry, target, {
      validateTarget: unexpected, findOwnedSource: unexpected, upsert: unexpected, deleteOwned: unexpected,
    }, [])) {
      expect(work.source).toBe(session);
      for (const unit of work.units) points.push({
        id: unit.id, collection: messages, score: 0.61, vector: [1, 0],
        payload: { ...unit.payload, workspaceId: s.ws.workspaceId, storeTarget: target,
          collection: messages, source: session, generation: work.generation },
      });
    }
    const plan = s.child({ points });
    const planned = output(plan.run(['reindex']));
    expect(planned.targets).toEqual(s.names);
    expect(planned.sources.at(-1).sessions).toEqual([{ sessionId: 'session', agentName: 'finch', sourceKey: session }]);
    const count = s.child({ points });
    expect(output(count.run(['reindex', '--compare-store'])).storeCounts.map(({ collection }: { collection: string }) => collection))
      .toEqual(ordered);
    for (const [path, collection] of [...s.docs.map((p, i) => [p, s.names[i]]),
      [join(s.f.root, session), messages]]) {
      const event = classifyWorkspaceFileEvent(registry, path, false, () => false, () => 'file');
      expect(event).toMatchObject({ kind: 'add', entry: { collection } });
    }
    const tick = s.child({ points });
    expect(output(tick.run(['reindex', '--apply'], 'apply'))).toMatchObject({ status: 'complete', sources: [
      { source: 'brain/notes/note.md', acceptedUnits: 1 }, { source: 'brain/reflections/entry.md', acceptedUnits: 1 },
      { source: session, acceptedUnits: 1 },
    ] });
    expect(tick.journal('store').filter(entry => !fence.some(item => item.operation === entry.operation)))
      .toEqual([...storeOpened, ...points.map(point => ({ operation: 'scroll', collection: point.collection,
        options: { filter: { must: [{ key: 'source', match: { value: point.payload.source } }] },
          limit: 256, with_payload: true, with_vector: true, consistency: 'all' } }))]);
    expect(tick.journal('provider')).toEqual([]);
    const child = s.child({ points, collections: [...ordered, 'fixture-unlisted'] });
    expect(output(child.run([...query, '--spend'], 'apply')).results.map(({ collection }: { collection: string }) => collection))
      .toEqual([notes, reflections, messages]);
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...fence, ...ordered.flatMap(name => [...fence, searchRead(name)])]);
    expect(child.journal('runtime')).toEqual(boundAdapter);
    expect(child.journal('provider')).toEqual(paidReceipt(JSON.parse(readFileSync(s.ledgerPath, 'utf8')).days));

    const changed = { ...s.runtime, index: { ...s.runtime.index, sources: s.runtime.index.sources.filter(source => source.role === 'brain') } };
    s.save(changed);
    s.ledger();
    const reduced = s.child({ points });
    expect(output(reduced.run(['reindex'])).targets).toEqual([notes]);
    const narrowedCount = s.child({ points });
    expect(output(narrowedCount.run(['reindex', '--compare-store'])).storeCounts).toEqual([{ collection: notes, count: 1 }]);
    expect(classifyWorkspaceFileEvent(s.registry(), s.docs[1], false, () => false, () => 'file')).toEqual({ kind: 'ignore' });
    const narrowed = s.child({ points });
    expect(output(narrowed.run([...query, '--spend'], 'apply')).results.map(({ collection }: { collection: string }) => collection))
      .toEqual([notes]);
    expect(narrowed.journal('store')).toEqual([...storeOpened, ...fence, ...fence, ...fence, searchRead(notes)]);
    const disabled = s.child({ points });
    refusal(disabled.run([...query, '--collection', reflections, '--spend']), 'WORKSPACE_QUERY_INVALID');
    expect(disabled.journal('store')).toEqual([]);
    expect(disabled.journal('provider')).toEqual([]);

    s.save({ schemaVersion: 1 });
    const before = s.snapshot();
    const empty = s.child();
    expect(output(empty.run([...query, '--spend']))).toEqual({ status: 'empty', results: [] });
    expect(empty.journal('runtime')).toEqual([]);
    expect(empty.journal('store')).toEqual([]);
    noEffects(empty, before);
  });

  it('uses a permitted subset, workspace payload filters and public message weighting', () => {
    s.ledger();
    const points = [...seedTextPoints(), { id: 'synthetic-message', collection: messages, score: 0.65,
      payload: { collection: 'misreported-collection', source: 'synthetic', role: 'user', timestamp: '2026-01-03T00:00:00Z' } }];
    const flags = ['--agents', 'bird,__own__', '--from', '2026-01-01', '--to', '2026-01-04'];
    const agent = { key: 'agentName', match: { any: ['bird', 'finch'] } };
    const sameDay = { key: 'date', range: { gte: '2026-01-01T00:00:00Z', lte: '2026-01-04T23:59:59.999Z' } };
    const iso = { key: 'timestamp', range: { gte: '2026-01-01T00:00:00.000Z', lte: '2026-01-04T00:00:00.000Z' } };
    const child = s.child({ points });
    const result = output(child.run([...query, ...flags, '--spend'], 'apply'));
    expect(result.results.map((r: { collection: string }) => r.collection)).toEqual([notes, reflections, messages]);
    expect(result.results.at(-1)).toMatchObject({ collection: messages, title: 'user message', rawScore: 0.65, score: 0.65 * 0.93 });
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...fence, ...ordered.flatMap(name =>
      [...fence, searchRead(name, { must: [agent, name === messages ? iso : sameDay] })])]);
    s.ledger();
    const subset = s.child({ points });
    expect(output(subset.run([...query, '--collection', messages, ...flags, '--spend'], 'apply')).results).toEqual([result.results.at(-1)]);
    expect(subset.journal('store')).toEqual([...storeOpened, ...fence, ...fence, ...fence, searchRead(messages, { must: [agent, iso] })]);
    expect(subset.journal('provider')).toEqual(paidReceipt(JSON.parse(readFileSync(s.ledgerPath, 'utf8')).days));
  });

  it('query-target-validation-before-embed checks the full enabled set for a subset', () => {
    s.ledger();
    const before = s.snapshot();
    for (const [collections, aliases, error] of [
      [[notes, messages], [], 'Invalid workspace store target: ambiguous or missing collection ' + reflections],
      [[notes, messages], [{ alias_name: reflections, collection_name: 'other' }], 'Invalid workspace store target: collection ' + reflections + ' is an alias'],
      [ordered, [{ alias_name: reflections, collection_name: 'other' }], 'Invalid workspace store target: ambiguous or missing collection ' + reflections],
    ] as const) {
      const child = s.child({ collections: [...collections], aliases: [...aliases] });
      refusal(child.run([...query, '--collection', notes, '--spend'], 'apply'), error);
      expect(child.journal('runtime')).toEqual(boundAdapter);
      expect(child.journal('store')).toEqual([...storeOpened, ...fence]);
      noEffects(child, before);
    }
  });

  it('checks the target fence before every query batch and retains a settled reservation', () => {
    s.ledger();
    const child = s.child({ points: seedTextPoints(), aliasAfter: 4, aliasTarget: reflections });
    refusal(child.run([...query, '--spend'], 'apply'), 'Invalid workspace store target: ambiguous');
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...fence, ...fence, searchRead(notes), ...fence]);
    const days = JSON.parse(readFileSync(s.ledgerPath, 'utf8')).days;
    expect(Object.values(days)).toEqual([dayCharge]);
    expect(child.journal('provider')).toEqual(paidReceipt(days));
    expect(child.journal('effects')).toEqual([...durableEffects, ...lockClose(writer)]);
  });

  it('rechecks the target under the writer and refuses before reservation or provider work', () => {
    s.ledger();
    const before = s.snapshot();
    const child = s.child({ points: seedTextPoints(), aliasAfter: 2, aliasTarget: reflections });
    refusal(child.run([...query, '--spend'], 'apply'), 'Invalid workspace store target: ambiguous');
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...fence]);
    expect(child.journal('provider')).toEqual([]);
    expect(child.journal('effects')).toEqual([...lockOpen(writer), ...lockClose(writer)]);
    expect(s.snapshot()).toEqual(before);
  });

  it('query-explicit-spend requires consent for this invocation even on local OpenAI-compatible settings', () => {
    s.ledger();
    const before = s.snapshot();
    const child = s.child({ points: seedTextPoints() });
    expect(output(child.run(query, 'apply'))).toEqual({ status: 'spend-required', results: [] });
    expect(child.journal('store')).toEqual([...storeOpened, ...fence]);
    noEffects(child, before);
  });

  it('query-dry-run-before-provider suppresses provider evaluation, calls, vector reads and ledger writes with spend', () => {
    s.ledger();
    const before = s.snapshot();
    const child = s.child({ env: { EMBED_DRY_RUN: 'true' }, points: seedTextPoints() });
    expect(output(child.run([...query, '--spend'], 'apply'))).toEqual({ status: 'dry-run', results: [] });
    expect(child.journal('store')).toEqual([...storeOpened, ...fence]);
    noEffects(child, before);
  });

  it('query-reserve-before-provider syncs one full-binding reservation before evaluating the provider', () => {
    s.ledger();
    const before = lstatSync(s.ledgerPath).ino;
    const child = s.child({ points: seedTextPoints() });
    expect(output(child.run([...query, '--spend'], 'apply')).status).toBe('complete');
    const buckets = JSON.parse(readFileSync(s.ledgerPath, 'utf8')).days;
    expect(Object.keys(buckets)).toEqual([new Date().toISOString().slice(0, 10)]);
    expect(Object.values(buckets)).toEqual([dayCharge]);
    expect(readFileSync(s.ledgerPath, 'utf8')).toBe(JSON.stringify({
      schemaVersion: 1, workspaceId: s.ws.workspaceId, storeTarget: s.binding(), days: buckets,
    }) + '\n');
    expect(lstatSync(s.ledgerPath).ino).not.toBe(before);
    expect(child.journal('effects')).toEqual([...durableEffects, ...lockClose(writer)]);
    expect(child.journal('provider')).toEqual(paidReceipt(buckets));
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...fence, ...ordered.flatMap(name => [...fence, searchRead(name)])]);
    expect(readdirSync(s.ws.indexDir)).toEqual([ledgerName]);
  });

  it.each(['invalid', 'reject'])('retains a reservation after a provider %s outcome', outcome => {
    s.ledger();
    const child = s.child({ env: { FIXTURE_PROVIDER_OUTCOME: outcome } });
    refusal(child.run([...query, '--spend'], 'apply'), outcome === 'invalid' ? 'WORKSPACE_VECTOR_INVALID' : 'WORKSPACE_WRITE_UNCERTAIN');
    const days = JSON.parse(readFileSync(s.ledgerPath, 'utf8')).days;
    expect(Object.values(days)).toEqual([dayCharge]);
    expect(child.journal('provider')).toEqual(paidReceipt(days));
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...fence]);
    expect(child.journal('effects')).toEqual(outcome === 'invalid' ? [...durableEffects, ...lockClose(writer)] : durableEffects);
    expect(readdirSync(s.ws.indexDir).sort()).toEqual(outcome === 'invalid' ? [ledgerName] : [ledgerName, writer]);
  });

  it.each([
    ['empty text', ['search', '  ', '--spend'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['unknown flag', [...query, '--apply'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['duplicate flag', [...query, '--spend', '--spend'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['agent filter', [...query, '--agents', 'finch,,bird', '--spend'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['calendar filter', [...query, '--from', '2026-02-31', '--spend'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['reversed dates', [...query, '--from', '2026-04-01', '--to', '2026-02-01', '--spend'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['unlisted target', [...query, '--collection', 'fixture-unlisted', '--spend'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['legacy target', [...query, '--collection', 'brain-vault', '--spend'], {}, 'WORKSPACE_QUERY_INVALID'],
    ['endpoint', [...query, '--spend'], { QDRANT_URL: 'http://store.fixture.invalid?unexpected=1' }, 'Invalid workspace store target'],
  ] as const)('rejects invalid %s with zero adapter or provider work', (_name, args, env, error) => {
    const before = s.snapshot();
    const child = s.child({ env });
    refusal(child.run([...args], 'apply'), error);
    expect(child.journal('runtime')).toEqual([]);
    expect(child.journal('store')).toEqual([]);
    noEffects(child, before);
  });

  it('rejects an invalid registry before opening the store or provider', () => {
    s.save({ schemaVersion: 9 });
    const before = s.snapshot();
    const child = s.child();
    refusal(child.run([...query, '--spend'], 'apply'), 'Invalid workspace runtime configuration');
    expect(child.journal('runtime')).toEqual([]);
    expect(child.journal('store')).toEqual([]);
    noEffects(child, before);
  });

  it.each([
    ['backend', { EMBED_PROVIDER: 'unknown' }, 'WORKSPACE_QUERY_PROVIDER_INVALID'],
    ['missing model', { EMBED_MODEL: undefined }, 'WORKSPACE_QUERY_PROVIDER_INVALID'],
    ['embedding endpoint', { EMBED_BASE_URL: 'invalid' }, 'WORKSPACE_QUERY_PROVIDER_INVALID'],
    ['dimensions', { EMBED_DIMENSIONS: '2.5' }, 'WORKSPACE_QUERY_PROVIDER_INVALID'],
    ['malformed cap', { EMBED_DAILY_HARD_CAP_USD: '1bad' }, 'WORKSPACE_SPEND_CAP_INVALID'],
    ['denied reservation', { EMBED_DAILY_HARD_CAP_USD: '0.04' }, 'WORKSPACE_SPEND_HARD_CAP'],
    ['missing ledger', {}, 'WORKSPACE_LEDGER_MISSING'],
    ['corrupt ledger', {}, 'WORKSPACE_LEDGER_INVALID'],
    ['busy writer', {}, 'WORKSPACE_LOCK_BUSY'],
  ] as const)('refuses %s before provider evaluation, construction or call', (name, env, error) => {
    if (name !== 'missing ledger') s.ledger();
    if (name === 'corrupt ledger') s.f.putPath(s.ledgerPath, 'invalid ledger');
    if (name === 'busy writer') s.f.putPath(join(s.ws.indexDir, writer), 'untouchable');
    const before = s.snapshot();
    const child = s.child({ env });
    refusal(child.run([...query, '--spend'], 'apply'), error);
    expect(child.journal('provider')).toEqual([]);
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...(name === 'denied reservation' ? fence : [])]);
    expect(child.journal('effects')).toEqual(name === 'denied reservation'
      ? [...lockOpen(writer), ...lockOpen(reservation), ...lockClose(reservation),
        ...lockOpen(reservation), ...lockClose(reservation), ...lockClose(writer)] : []);
    expect(s.snapshot()).toEqual(before);
  });

  it('report-never-clears-or-repairs preserves malformed and abandoned receipts, ledger and checkpoints', () => {
    s.ledger();
    seedCheckpoints();
    const writerSlot = s.f.putPath(join(s.ws.indexDir, writer), 'malformed');
    const reservationSlot = s.f.putPath(join(s.ws.indexDir, reservation), JSON.stringify({
      schemaVersion: 1, workspaceId: s.ws.workspaceId, kind: 'reservation', ownerToken: '00000000-1111-4222-8333-444444444444',
    }));
    chmodSync(reservationSlot, 0o600);
    utimesSync(reservationSlot, 1, 1);
    const before = s.snapshot();
    for (const verb of ['doctor', 'health', 'prune-orphans']) {
      const child = s.child({ points: seedTextPoints() });
      const report = output(child.run([verb, '--compare-store']));
      expect(report.readiness).toBe('blocked');
      expect(report.locks).toEqual([
        { slot: relative(s.f.root, writerSlot), status: 'invalid', blocking: true },
        { slot: relative(s.f.root, reservationSlot), status: 'uncertain', blocking: true },
      ]);
      expect(report.operatorReview).toMatch(/establish quiescence and reconcile the exact receipt, ledger, checkpoints and store evidence/);
      noEffects(child, before);
    }
  });

  it('prune-never-deletes separates missing local sources, store evidence and unproved ownership in bounded pages', () => {
    s.ledger();
    seedCheckpoints();
    const [notePoint, reflectionPoint] = seedTextPoints();
    rmSync(s.docs[0]);
    const points = [notePoint, { ...notePoint, id: 'unproved', payload: { ...notePoint.payload, workspaceId: 'foreign' } }, reflectionPoint];
    const before = s.snapshot();
    const child = s.child({ points, pageSize: 1 });
    const report = output(child.run(['prune-orphans', '--compare-store']));
    expect(report.localCandidates).toEqual([expect.objectContaining({
      collection: notes, source: 'brain/notes/note.md', reason: 'missing',
    })]);
    expect(report.storeCandidates).toEqual([
      { collection: notes, id: notePoint.id, source: 'brain/notes/note.md', reason: 'missing', ownership: 'unproved' },
      { collection: notes, id: 'unproved', source: 'brain/notes/note.md', reason: 'ownership-unproved', ownership: 'unproved' },
    ]);
    expect(child.journal('runtime')).toEqual(boundAdapter);
    expect(child.journal('store')).toEqual([
      ...storeOpened, ...fence, exactCount(notes), ...fence, scrollRead(notes), ...fence, scrollRead(notes, 1),
      ...fence, exactCount(reflections), ...fence, scrollRead(reflections), ...fence, exactCount(messages),
    ]);
    noEffects(child, before);
    const rejected = s.child({ points });
    refusal(rejected.run(['prune-orphans', '--apply']), 'Unsupported workspace indexing arguments');
    expect(rejected.journal('store')).toEqual([]);
    noEffects(rejected, before);
    const changed = s.child({ points, pageSize: 1, aliasAfter: 3 });
    const partial = output(changed.run(['prune-orphans', '--compare-store']));
    expect(partial.collections[0]).toMatchObject({ collection: notes, countStatus: 'unavailable', inventory: 'unavailable' });
    expect(changed.journal('store')).toEqual([
      ...storeOpened, ...fence, exactCount(notes), ...fence, scrollRead(notes), ...fence,
      ...fence, exactCount(reflections), ...fence, scrollRead(reflections), ...fence, exactCount(messages),
    ]);
    noEffects(changed, before);
    const bounded = s.child({ pageSize: 1, points: Array.from({ length: 9 }, (_, i) => ({
      ...notePoint, id: 'unproved-' + i, payload: { ...notePoint.payload, workspaceId: 'foreign' },
    })) });
    const limited = output(bounded.run(['prune-orphans', '--compare-store']));
    expect(limited.collections[0]).toMatchObject({ collection: notes, count: 9, inventory: 'partial' });
    expect(limited.storeCandidates.map(({ id }: { id: string }) => id)).toEqual(
      Array.from({ length: 8 }, (_, i) => 'unproved-' + i));
    expect(bounded.journal('store')).toEqual([
      ...storeOpened, ...fence, exactCount(notes),
      ...Array.from({ length: 8 }, (_, i) => [...fence, scrollRead(notes, i || undefined)]).flat(),
      ...fence, exactCount(reflections), ...fence, exactCount(messages),
    ]);
    noEffects(bounded, before);
  });

  it('report-unknown-is-not-ready distinguishes aliased targets and absent mounts from a valid empty target', () => {
    s.ledger();
    seedCheckpoints();
    const points = seedTextPoints();
    rmSync(join(s.f.root, 'brain/notes'), { recursive: true });
    const checkpoint = readdirSync(s.ws.indexDir).filter(leaf => leaf.startsWith('workspace-source-')).find(leaf =>
      JSON.parse(readFileSync(join(s.ws.indexDir, leaf), 'utf8')).collection === reflections)!;
    s.f.putPath(join(s.ws.indexDir, checkpoint), 'broken checkpoint');
    s.f.putPath(join(s.f.root, 'brain/reflections/unmapped.txt'), 'synthetic file outside indexing eligibility');
    const before = s.snapshot();
    const child = s.child({ points, collections: [reflections, messages], aliases: [{ alias_name: notes, collection_name: 'other' }] });
    const report = output(child.run(['health', '--compare-store']));
    expect(report.readiness).toBe('uncertain');
    expect(report.sources).toContainEqual({ id: 'notes', collection: notes, status: 'missing', unmapped: [], withoutCheckpoint: [] });
    expect(report.sources).toContainEqual({ id: 'reflections', collection: reflections, status: 'present',
      unmapped: ['brain/reflections/unmapped.txt'], withoutCheckpoint: ['brain/reflections/entry.md'] });
    expect(report.checkpoints).toContainEqual({ slot: relative(s.f.root, join(s.ws.indexDir, checkpoint)), status: 'invalid' });
    expect(report.checkpoints).toContainEqual(expect.objectContaining({ source: 'brain/notes/note.md', observation: 'source-unavailable' }));
    expect(report.collections).toEqual([
      { collection: notes, countStatus: 'unavailable', drift: 'uncertain' },
      { collection: reflections, countStatus: 'observed', count: 1, drift: 'uncertain' },
      { collection: messages, countStatus: 'empty', count: 0, drift: 'uncertain' },
    ]);
    expect(child.journal('store')).toEqual([...storeOpened, ...fence, ...fence, exactCount(reflections), ...fence, exactCount(messages)]);
    noEffects(child, before);
  });

  it('routes the health shell wrapper before legacy HOME lookups and preserves legacy shell and CLI dispatch', () => {
    s.ledger();
    seedCheckpoints();
    s.f.putPath(join(s.f.env.HOME!, '.the-brain', '.env'), 'QDRANT_URL=https://legacy.fixture.invalid\n');
    const before = s.snapshot();
    const points = seedTextPoints();
    const workspace = s.child({ points });
    const workspaceShell = workspace.shell('--compare-store');
    expect(output(workspaceShell).report).toBe('health');
    expect(workspaceShell.probes).toBe('');
    expect(workspace.journal('store')).toEqual([...storeOpened, ...ordered.flatMap(name => [...fence, exactCount(name)])]);
    noEffects(workspace, before);
    const legacy = s.child({ env: { WORKSPACE_ROOT: undefined, QDRANT_URL: undefined } });
    const shell = legacy.shell();
    expect(shell.status).toBe(0);
    expect(shell.stdout).toContain('# the-brain health check');
    expect(shell.probes).toContain('curl -s --max-time 3 https://legacy.fixture.invalid/healthz');
    expect(legacy.journal('runtime')).toEqual([]);
    expect(legacy.journal('store')).toEqual([]);
    const cli = s.child({ env: { WORKSPACE_ROOT: undefined } });
    expect(output(cli.run(['search', 'legacy query'], 'legacy'))).toEqual({ legacy: 'cli', endpoint });
  });
});
