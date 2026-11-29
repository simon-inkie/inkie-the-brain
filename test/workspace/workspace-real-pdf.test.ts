import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as nodeModule from 'node:module';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';
import { WORKSPACE_ASSET_MAP_LEAF } from '../../core/indexer/workspace-assets.js';
import { rawAssetHash } from '../../core/indexer/workspace-pdf.js';
import { readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import { openWorkspaceQdrant } from '../../core/qdrant/workspace-read.js';
import { WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { describe, expect, it, vi } from 'vitest';
import { assetFixture } from './workspace-asset-fixture.js';
import { maintenance, makePdf, oldSource, patch, producer, source, uuid } from './workspace-pdf-builders.js';
import { caughtFailure, day, firstVector, reservationFailure, secondFailure, secondVector } from './workspace-pdf-receipts.js';
import { observePdfState, reconcilePdfWriter, type PdfState } from './workspace-pdf-state.js';
import { spawnPdfChild, type PdfChild } from './workspace-pdf-supervisor.js';
import {
  collectionName, disposableEndpoint, fakeOrigin, fileTransport, guardedFetch, OwnedCollections, pinnedHttp,
  receiptKey, requiredKey, skipMessage, urlKey, type DisposableEndpoint, type StoreRequest,
} from './workspace-pdf-transport.js';
import type { PdfChildConfig } from './workspace-pdf-watcher-entry.js';

const offlineEndpoint = { origin: fakeOrigin, peer: '127.0.0.1', version: '1.17.0', commit: 'abcdef0', run: 'offline' };
const charges = (calls: number) => ({ calls, tokens: 7 * calls, costUsd: 0.25 * calls });
const spent = (state: PdfState) => JSON.parse(state.files['embed-spend-ledger.json']).days[day];

function normalExit(child: PdfChild) {
  expect(child.exit, child.journal).toEqual({ code: 0, signal: null });
  expect(child.get('entry-refused'), child.journal).toEqual([]);
}

function terminalProof(child: PdfChild, expected?: { message?: string; code?: string }) {
  normalExit(child);
  expect(child.get('terminal'), 'terminal must capture an already closed subscription').toEqual([{
    status: expected ? 'rejected' : 'fulfilled', ...expected, subscriptionClosed: true,
  }]);
  expect(child.messages.map(m => m.name).filter(n =>
    ['flush-entered', 'flush-settled', 'close-started', 'subscription-closed', 'terminal'].includes(n)),
  'settlement and closure must precede terminal IPC').toEqual([
    'flush-entered', 'flush-settled', 'close-started', 'subscription-closed', 'terminal',
  ]);
}

function noProvider(child: PdfChild) {
  expect(child.get('fake-embed'), 'expected zero fake embed calls').toEqual([]);
  expect(child.get('provider-evaluation')).toEqual([]);
  expect(child.get('provider-construction')).toEqual([]);
}

const writes = (child: PdfChild) => child.get('store-request').filter(r => r.method === 'PUT' || r.path.endsWith('/delete'));
const sortPoints = (points: StoredPoint[]) => [...points].sort((a, b) => a.id.localeCompare(b.id));

function immutable<T>(value: T): T {
  const clone = structuredClone(value);
  function freeze(item: unknown) {
    if (item && typeof item === 'object') {
      Object.values(item).forEach(freeze);
      Object.freeze(item);
    }
  }
  freeze(clone);
  return clone;
}

async function withPdf(
  endpoint: DisposableEndpoint, offline: boolean, run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  const f = await setup(endpoint, offline);
  let success = false;
  try {
    await run(f);
    success = true;
  } catch (error) {
    f.record({ error: String(error), preserveService: !offline });
    throw error;
  } finally {
    try {
      if (success || offline) await f.cleanup();
      if (success && offline) f.clean();
    } finally {
      vi.unstubAllGlobals();
      if (!success) console.error(`3E preserved fixture evidence at ${f.base}`);
    }
  }
}

async function setup(endpoint: DisposableEndpoint, offline: boolean) {
  const owned = new OwnedCollections();
  const collection = owned.allocate();
  const f = assetFixture(['attachments'], { collection, endpoint: endpoint.origin });
  const ws = f.ws;
  const fakeFile = offline ? join(f.base, 'offline-qdrant.json') : undefined;
  if (fakeFile) writeFileSync(fakeFile, '{}');
  const journal = join(f.base, 'supervisor.jsonl');
  const record = (entry: unknown) => appendFileSync(journal, JSON.stringify(entry) + '\n');
  const transport = fakeFile ? fileTransport(fakeFile) : pinnedHttp(endpoint);
  const safeFetch = guardedFetch(endpoint.origin, [collection], 'supervisor', transport, record);
  vi.stubGlobal('fetch', safeFetch);
  const identity = async () => {
    const value = await (await safeFetch(endpoint.origin + '/')).json();
    expect(value).toMatchObject({ version: endpoint.version, commit: endpoint.commit });
    record({ version: value.version, commit: value.commit, peer: endpoint.peer, run: endpoint.run });
  };
  let active = 0;
  const child = async (settings: Partial<PdfChildConfig> = {}, atPause?: Parameters<typeof spawnPdfChild>[3]) => {
    active++;
    const result = await spawnPdfChild(f.base, f.root, { route: 'watcher', collection, endpoint, fakeFile, ...settings }, atPause);
    active--;
    return result;
  };
  const read = async () => {
    const reader = await child({ route: 'reader' });
    normalExit(reader);
    expect(reader.get('reader')).toHaveLength(1);
    const [{ points, state }] = reader.get('reader');
    return { points: sortPoints(points), state };
  };
  const cleanup = async () => {
    if (active !== 0) throw new Error(`3E incomplete cleanup: children not reaped; evidence at ${f.base}`);
    const { state } = await read();
    if (state.writer || state.reservation)
      throw new Error(`3E incomplete cleanup: lock release unproved; evidence at ${f.base}`);
    await identity();
    const exact = owned.cleanupName(collection);
    expect(await client.getAliases()).toEqual({ aliases: [] });
    expect(await client.getCollections()).toEqual({ collections: [{ name: exact }] });
    expect(await client.deleteCollection(exact)).toBe(true);
    expect(await client.getCollections()).toEqual({ collections: [] });
    expect(await client.getAliases()).toEqual({ aliases: [] });
    record({ deleted: exact, verifiedAbsent: true });
    if (!offline) console.log(JSON.stringify({ collection: exact, run: endpoint.run, journal }));
  };
  let client: Awaited<ReturnType<typeof openWorkspaceQdrant>>;
  let raw: Buffer;
  try {
    await identity();
    client = await openWorkspaceQdrant(f.target);
    expect(await client.getCollections()).toEqual({ collections: [] });
    expect(await client.getAliases()).toEqual({ aliases: [] });
    expect(await client.createCollection(collection, { vectors: { size: 2, distance: 'Dot' } })).toBe(true);
    owned.created(collection);
    raw = await makePdf(7);
    f.put(source, raw);
  } catch (error) {
    vi.unstubAllGlobals();
    console.error(`3E setup evidence at ${f.base}`);
    throw error;
  }
  const hash = rawAssetHash(raw);
  const checkpoint = () => readWorkspaceCheckpoint(ws, { target: f.target, collection, source, generation: hash }, 'units');
  return {
    ...f, collection, raw, hash, checkpoint, child, read, cleanup, record,
    async seed(...points: StoredPoint[]) {
      expect((await client.upsert(collection, { wait: true, ordering: 'strong',
        points: points.map(point => ({ ...point, vector: [...point.vector] })),
      })).status).toBe('completed');
    },
    reconcile(state: PdfState) {
      reconcilePdfWriter({ root: f.root, indexDir: ws.indexDir, quiescent: active === 0 }, ws, state, record);
    },
  };
}

type Pdf = Awaited<ReturnType<typeof setup>>;

function expectedPoint(f: Pdf, chunk: number, id = uuid(`${f.collection}:${source}:${chunk}`)): StoredPoint {
  const { payload } = maintenance(f.hash, source, chunk);
  return {
    id, vector: chunk === 0 ? firstVector : secondVector,
    payload: { ...payload, collection: f.collection, generation: f.hash, workspaceId: f.ws.workspaceId, storeTarget: f.target },
  };
}

function noCompletion(state: PdfState) {
  expect(Object.keys(state.files)).toEqual(['embed-spend-ledger.json']);
}

function completedAck(child: PdfChild, f: Pdf, chunk: number) {
  const ack = child.get('adapter-resolved')[0];
  expect(ack).toMatchObject({
    status: 'completed', collection: f.collection, ids: [expectedPoint(f, chunk).id],
    request: { method: 'PUT', query: { wait: 'true', ordering: 'strong' } },
  });
}

async function firstFailure(f: Pdf, caught = false) {
  const failed = await f.child(caught ? { pause: 'caught' } : { failSecond: true }, pause => {
    expect(pause.status).toBe('completed');
    expect(spent(pause.state)).toEqual(charges(1));
    expect(pause.state.writer).not.toBeNull();
    noCompletion(pause.state);
  });
  terminalProof(failed, { message: caught ? caughtFailure : secondFailure });
  completedAck(failed, f, 0);
  expect(failed.get('fake-embed')).toMatchObject([
    { ordinal: 1, pages: 6, range: [1, 6], hash: expect.stringMatching(/^[a-f0-9]{64}$/), ledger: charges(1) },
    ...caught ? [] : [{ ordinal: 2, pages: 1, range: [7, 7], hash: expect.stringMatching(/^[a-f0-9]{64}$/), ledger: charges(2) }],
  ]);
  if (!caught) {
    const names = failed.messages.map(m => m.name);
    expect(names.indexOf('adapter-resolved')).toBeLessThan(names.lastIndexOf('fake-embed'));
  }
  const { state, points } = await f.read();
  expect(state.writer).toBeNull();
  expect(state.reservation).toBeNull();
  expect(spent(state)).toEqual(charges(caught ? 1 : 2));
  noCompletion(state);
  expect(points).toEqual([expectedPoint(f, 0)]);
  expect(f.checkpoint()).toBeNull();
}

async function retry(f: Pdf, previousCalls: number, options: { decoy?: boolean; mutateReuse?: boolean } = {}) {
  const candidate = expectedPoint(f, 1);
  const decoys = options.decoy ? [{
    id: candidate.id, vector: [2, 3],
    payload: { ...candidate.payload, source: 'attachments/decoy.pdf', fileHash: 'sha256:' + '0'.repeat(64) },
  }] : [];
  if (decoys.length) await f.seed(...decoys);
  const before = immutable(await f.read());
  expect(before.points).toEqual(sortPoints([expectedPoint(f, 0), ...decoys]));
  const again = await f.child({ fault: options.mutateReuse ? 'reuse' : undefined });
  terminalProof(again);
  const after = await f.read();
  const newId = options.decoy ? uuid(`${candidate.id}:1`) : candidate.id;
  const assertMissingEmbed = () => {
    expect(again.get('fake-embed'), 'retry embeds only the missing unit').toMatchObject([
      { ordinal: 1, pages: 1, range: [7, 7], ledger: charges(previousCalls + 1) },
    ]);
    expect(after.points).toEqual(sortPoints([...before.points, { ...candidate, id: newId }]));
  };
  if (options.mutateReuse) {
    expect(again.get('forbidden-reuse')).toEqual([decoys]);
    expect(after.points.find(point => point.id === newId)?.vector).toEqual(decoys[0].vector);
    expect(assertMissingEmbed).toThrow('retry embeds only the missing unit');
    return after;
  }
  assertMissingEmbed();
  expect(writes(again)).toHaveLength(1);
  expect(writes(again)[0].body.points).toEqual([{ ...candidate, id: newId }]);
  const reads = again.get('store-request').filter(request => request.method === 'POST');
  expect(reads.filter(request => request.path.endsWith('/scroll')).map(request => request.body.filter)).toEqual([
    { should: [{ key: 'source', match: { value: source } }, { key: 'fileHash', match: { value: `sha256:${f.hash}` } }] },
  ]);
  expect(reads.filter(request => !request.path.endsWith('/scroll')).map(request => request.body)).toEqual([
    ...options.decoy ? [{ ids: [candidate.id], with_payload: false, with_vector: false }] : [],
    { ids: [newId], with_payload: false, with_vector: false },
  ]);
  expect(after.state.writer).toBeNull();
  expect(after.state.reservation).toBeNull();
  expect(spent(after.state)).toEqual(charges(previousCalls + 1));
  expect(f.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 2 });
  expect(JSON.parse(after.state.files[WORKSPACE_ASSET_MAP_LEAF])).toMatchObject({
    assets: { [source]: { hash: `sha256:${f.hash}`, chunks: 2, assetType: 'pdf' } }, totalAssetsIndexed: 1,
  });
  return after;
}

async function zeroRepeat(f: Pdf, completed: Awaited<ReturnType<Pdf['read']>>) {
  const repeat = await f.child();
  terminalProof(repeat);
  noProvider(repeat);
  expect(writes(repeat)).toEqual([]);
  expect(await f.read()).toEqual(completed);
}

async function reindexControls(f: Pdf, completed: Awaited<ReturnType<Pdf['read']>>) {
  const unchanged = await f.child({ route: 'reindex' });
  normalExit(unchanged);
  expect(unchanged.get('reindex')).toMatchObject([{ status: 'complete', sources: [{ source, acceptedUnits: 2 }] }]);
  noProvider(unchanged);
  expect(writes(unchanged)).toEqual([]);
  expect(await f.read()).toEqual(completed);
  const different = await makePdf(7, 80);
  expect(rawAssetHash(different)).not.toBe(f.hash);
  f.put(source, different);
  const changed = await f.child({ route: 'reindex' });
  normalExit(changed);
  replacementRequired(changed);
  noProvider(changed);
  expect(writes(changed)).toEqual([]);
  expect(await f.read()).toEqual(completed);
}

function replacementRequired(child: PdfChild) {
  expect(child.get('reindex'), 'changed PDF requires replacement').toMatchObject([
    { status: 'partial', sources: [], skipped: [{ source, reason: 'replacement-required' }] },
  ]);
}

async function killedAtAck(f: Pdf) {
  const killed = await f.child({ pause: 'kill' }, pause => {
    expect(pause.status).toBe('completed');
    expect(pause.state.writer).not.toBeNull();
    expect(pause.state.reservation).toBeNull();
    expect(spent(pause.state)).toEqual(charges(1));
    noCompletion(pause.state);
  });
  expect(killed.exit).toEqual({ code: null, signal: 'SIGKILL' });
  completedAck(killed, f, 0);
  expect(killed.get('ack-paused')).toHaveLength(1);
  expect(killed.messages.map(m => m.name).slice(-2)).toEqual(['adapter-resolved', 'ack-paused']);
  expect(killed.get('terminal')).toEqual([]);
  const saved = immutable(await f.read());
  expect(saved.state).toEqual(killed.get('ack-paused')[0].state);
  expect(saved.points).toEqual([expectedPoint(f, 0)]);
  return saved;
}

function busyProof(busy: PdfChild) {
  expect(busy.exit).toEqual({ code: 0, signal: null });
  expect(busy.get('entry-refused'), 'restart must refuse the abandoned writer').toMatchObject([{ code: 'WORKSPACE_LOCK_BUSY' }]);
  expect(busy.get('flush-entered')).toEqual([]);
  noProvider(busy);
  expect(writes(busy)).toEqual([]);
}

async function hardDeath(f: Pdf) {
  const saved = await killedAtAck(f);
  const busy = await f.child();
  busyProof(busy);
  expect(await f.read()).toEqual(saved);
  f.reconcile(saved.state);
  expect((await f.read()).state).toEqual({ ...saved.state, writer: null });
  const completed = await retry(f, 1);
  await zeroRepeat(f, completed);
}

async function malformedGroup(f: Pdf, variant: 'malformed' | 'relocated' | 'ambiguous' | 'producer', prior: boolean) {
  const point = { ...expectedPoint(f, 0), id: randomUUID() };
  if (variant === 'malformed') await f.seed(patch(point, { totalChunks: 3 }));
  if (variant === 'relocated') await f.seed(patch(point, { source: 'attachments/previous/current.pdf' }));
  if (variant === 'producer') await f.seed(patch({ ...producer(f.hash), id: randomUUID() }, { collection: f.collection }));
  if (variant === 'ambiguous') await f.seed(point, patch({ ...point, id: randomUUID() }, { source: oldSource }));
  const map = join(f.ws.indexDir, WORKSPACE_ASSET_MAP_LEAF);
  if (prior) writeFileSync(map, JSON.stringify({
    assets: { [source]: { hash: 'opaque', metadata: { preserve: [1, true] } } }, totalAssetsIndexed: 1,
  }, null, 3));
  const before = immutable(await f.read());
  const check = async (fault?: PdfChildConfig['fault'], expectAdmission = false) => {
    const child = await f.child({ fault });
    terminalProof(child);
    const after = await f.read();
    const verify = () => {
      expect(child.get('watcher-report'), 'only an unambiguous same-source maintenance partial is eligible').toMatchObject([
        { status: 'partial', skipped: [{ source, reason: 'incomplete, malformed or ambiguous native PDF group' }] },
      ]);
      noProvider(child);
      expect(writes(child)).toEqual([]);
      expect(after).toEqual(before);
      expect(f.checkpoint()).toBeNull();
    };
    if (expectAdmission) {
      expect(verify).toThrow('only an unambiguous same-source maintenance partial is eligible');
      expect(writes(child).length).toBeGreaterThan(0);
      expect(f.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 2 });
    } else verify();
  };
  return check;
}

const supported = process.platform === 'linux' && 'registerHooks' in nodeModule;
const realRequested = process.env[urlKey] !== undefined || process.env[requiredKey] === '1';
if (!realRequested) console.info(skipMessage);
if (realRequested && !supported) throw new Error('3E real PDF fixture requires Linux and Node module hooks');
const modes = [{ name: 'offline SDK transport', endpoint: () => offlineEndpoint, offline: true },
  { name: skipMessage, endpoint: () => disposableEndpoint(process.env)!, offline: false }];

for (const mode of modes) {
  describe.skipIf(!supported || !mode.offline && !realRequested)(mode.offline || !realRequested ? mode.name : 'disposable real Qdrant', () => {
    const run = (body: (f: Pdf) => Promise<void>) => withPdf(mode.endpoint(), mode.offline, body);
    it('settles a second-unit failure, retries only the missing unit, and reindexes both generations', () =>
      run(async f => {
        await firstFailure(f);
        const completed = await retry(f, 2, { decoy: true });
        await zeroRepeat(f, completed);
        await reindexControls(f, completed);
      }), 60_000);
    it('closes after caught post-ACK failure and retries from independently read state', () =>
      run(async f => {
        await firstFailure(f, true);
        await zeroRepeat(f, await retry(f, 1));
      }), 60_000);
    it('reaps SIGKILL, refuses busy and reconciles only the reaped writer before retry', () => run(hardDeath), 60_000);
    it.each([true, false])('preserves a malformed partial and map bytes with prior entry %s', prior =>
      run(async f => { await (await malformedGroup(f, 'malformed', prior))(); }), 60_000);
    it('refuses a same-file-hash point outside the local partial group', () =>
      run(async f => { await (await malformedGroup(f, 'ambiguous', false))(); }), 60_000);
  });
}

describe.skipIf(!supported)('3E guard-removal controls (offline)', () => {
  const run = (body: (f: Pdf) => Promise<void>) => withPdf(offlineEndpoint, true, body);

  it('disposable-endpoint-only: rejects unsafe destinations and missing or mismatched receipts before transport', async () => {
    const local = { kind: 'local', ephemeral: true, ...offlineEndpoint };
    // Synthetic RFC 1918 address for the offline receipt test. No connection is made.
    const syntheticPeer = [10, 0, 0, 42].join('.');
    const ci = { ...local, kind: 'ci', origin: 'http://qdrant-test:6333', peer: syntheticPeer };
    const env = (url: string, proof: unknown = local) => ({ [urlKey]: url, [receiptKey]: JSON.stringify(proof) });
    expect(disposableEndpoint({ QDRANT_URL: fakeOrigin })).toBeUndefined();
    expect(() => disposableEndpoint({ [requiredKey]: '1' })).toThrow('required real PDF fixture has no ' + urlKey);
    expect(disposableEndpoint(env(fakeOrigin + '/'))).toEqual(offlineEndpoint);
    expect(disposableEndpoint({ ...env(ci.origin, ci), [requiredKey]: '1' })?.peer).toBe(ci.peer);
    expect(() => disposableEndpoint(env(ci.origin, ci))).toThrow('launch receipt refused');
    expect(() => disposableEndpoint({ ...env(ci.origin, { ...ci, peer: '203.0.113.9' }), [requiredKey]: '1' }))
      .toThrow('launch receipt refused');
    for (const url of [
      'http://127.0.0.1:6333', 'http://127.0.0.1:80', 'http://127.0.0.1:065535', 'http://127.0.0.1:65536',
      'http://127.0.0.1', 'http://localhost:49171', 'http://127.1:49171', 'http://2130706433:49171',
      'http://[::1]:49171', 'http://127.0.0.2:49171', 'http://' + [10, 2, 3, 4].join('.') + ':49171', 'http://203.0.113.9:49171',
      'https://127.0.0.1:49171', 'http://u:p@127.0.0.1:49171', fakeOrigin + '/collection',
      fakeOrigin + '?', fakeOrigin + '#', fakeOrigin + '/%2e', ' ' + fakeOrigin, '',
    ]) {
      expect(() => disposableEndpoint(env(url, { ...local, origin: url })), url).toThrow('launch receipt refused');
    }
    for (const invalid of [null, { ...local, ephemeral: false }, { ...local, run: '' }, { ...local, origin: ci.origin }]) {
      expect(() => disposableEndpoint(env(fakeOrigin, invalid))).toThrow('launch receipt refused');
    }
    const recorded = vi.fn(async () => Response.json({}));
    const guarded = guardedFetch(fakeOrigin, [], 'reader', recorded);
    await expect(guarded('http://outside.invalid/collections')).rejects.toThrow('request destination refused');
    expect(recorded).not.toHaveBeenCalled();
    await guarded(fakeOrigin + '/collections');
    expect(recorded).toHaveBeenCalledOnce();
    const redirect = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://outside.invalid/' } }));
    await expect(guardedFetch(fakeOrigin, [], 'reader', redirect)(fakeOrigin + '/collections'))
      .rejects.toThrow('redirects refused');
    expect(redirect).toHaveBeenCalledOnce();
  });

  it('test-owned-collection-only: refuses uncreated names, other runs and unapproved requests', async () => {
    const runA = new OwnedCollections();
    const name = runA.allocate();
    const unused = runA.allocate();
    const runB = new OwnedCollections();
    const other = runB.allocate();
    runB.created(other);
    runA.created(name);
    expect(new Set([name, unused, other, collectionName()]).size).toBe(4);
    expect(runA.cleanupName(name)).toBe(name);
    expect(() => runA.cleanupName(unused)).toThrow('not created by this run');
    expect(() => runA.cleanupName(other)).toThrow('not created by this run');
    expect(() => runA.created(other)).toThrow('not allocated by this run');
    const transport = vi.fn(async () => Response.json({}));
    const owner = guardedFetch(fakeOrigin, [name], 'supervisor', transport);
    const watcher = guardedFetch(fakeOrigin, [name], 'watcher', transport);
    const reader = guardedFetch(fakeOrigin, [name], 'reader', transport);
    const path = fakeOrigin + '/collections/';
    await expect(owner(path + other, { method: 'DELETE' })).rejects.toThrow('not test-owned');
    await expect(owner(path + name + 'a', { method: 'DELETE' })).rejects.toThrow('not test-owned');
    await expect(watcher(path + name, { method: 'DELETE' })).rejects.toThrow('method or ACK options refused');
    await expect(watcher(path + name + '/points?wait=false&ordering=strong', { method: 'PUT' }))
      .rejects.toThrow('method or ACK options refused');
    await expect(reader(path + name + '/points?wait=true&ordering=strong', { method: 'PUT' }))
      .rejects.toThrow('method or ACK options refused');
    await expect(watcher(path + name + '/points?wait=false&wait=true&ordering=strong', { method: 'PUT' }))
      .rejects.toThrow('duplicate request options refused');
    expect(transport).not.toHaveBeenCalled();
    await owner(path + runA.cleanupName(name), { method: 'DELETE' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('await-watcher-close-before-terminal: premature terminal fails with the disposer held', () =>
    run(async f => {
      const mutant = await f.child({ fault: 'close' });
      completedAck(mutant, f, 0);
      expect(mutant.get('flush-settled')).toEqual([{ status: 'fulfilled' }]);
      expect(mutant.exit).toEqual({ code: 0, signal: null });
      expect(mutant.get('terminal')).toMatchObject([{ subscriptionClosed: false }]);
      expect(mutant.messages.map(m => m.name).indexOf('terminal'))
        .toBeLessThan(mutant.messages.map(m => m.name).indexOf('subscription-closed'));
      expect(() => terminalProof(mutant)).toThrow('terminal must capture an already closed subscription');
      await zeroRepeat(f, await f.read());
    }), 60_000);

  it('await-completed-ack-before-checkpoint: acknowledged status cannot open the checkpoint gate', async () => {
    await run(async f => {
      const child = await f.child({ incomplete: true });
      terminalProof(child, {
        code: 'WORKSPACE_WRITE_UNCERTAIN', message: '[workspace] WORKSPACE_WRITE_UNCERTAIN: store upsert settlement is unknown and requires writer lock reconciliation',
      });
      expect(child.get('adapter-resolved')).toEqual([]);
      const { points, state } = await f.read();
      expect(points).toEqual([expectedPoint(f, 0)]);
      expect(state.writer).not.toBeNull();
      expect(spent(state)).toEqual(charges(1));
      noCompletion(state);
      expect(f.checkpoint()).toBeNull();
      f.reconcile(state);
    });
    await run(async f => {
      const child = await f.child({ incomplete: true, fault: 'ack' });
      terminalProof(child);
      expect(child.get('adapter-resolved')).toMatchObject([{ status: 'acknowledged' }, { status: 'acknowledged' }]);
      expect(() => completedAck(child, f, 0)).toThrow();
      expect(f.checkpoint()).toEqual({ kind: 'units', acceptedUnits: 2 });
    });
  }, 60_000);

  it('reserve-before-fake-embed: removing the reservation trips the fake at its first call', () =>
    run(async f => {
      const mutant = await f.child({ fault: 'reserve' });
      terminalProof(mutant, { message: reservationFailure });
      expect(mutant.get('fake-embed')).toMatchObject([{ ordinal: 1, pages: 6 }]);
      expect(writes(mutant)).toEqual([]);
      const { state } = await f.read();
      expect(spent(state)).toBeUndefined();
      noCompletion(state);
      await firstFailure(f);
    }), 60_000);

  it('same-source-maintenance-partial: independent source checks both protect a relocated partial', () =>
    run(async f => {
      const check = await malformedGroup(f, 'relocated', false);
      await check();
      await check('local');
      await check('partial-source');
      await check('relocated-partial', true);
    }), 60_000);

  it.each([
    ['ambiguous', 'single-group'], ['producer', 'producer-partial'],
  ] as const)('same-source-maintenance-partial: removing the %s fence admits an invalid group', (variant, fault) =>
    run(async f => {
      const check = await malformedGroup(f, variant, false);
      await check();
      await check(fault, true);
    }), 60_000);

  it('missing-unit-bypasses-vector-reuse: injected content-hash lookup substitutes the occupied UUID decoy', () =>
    run(async f => {
      await firstFailure(f);
      await retry(f, 2, { decoy: true, mutateReuse: true });
    }), 60_000);

  it('unchanged-generation-no-embedding: reopening completed units trips the zero-call assertion', () =>
    run(async f => {
      await firstFailure(f);
      const completed = await retry(f, 2);
      await zeroRepeat(f, completed);
      const mutant = await f.child({ route: 'reindex', fault: 'unchanged' });
      normalExit(mutant);
      expect(mutant.get('fake-embed')).toMatchObject([{ pages: 6 }, { pages: 1 }]);
      expect(() => noProvider(mutant)).toThrow('expected zero fake embed calls');
    }), 60_000);

  it('changed-generation-refuses-replacement: bypassing the generation result trips the replacement assertion', () =>
    run(async f => {
      await firstFailure(f);
      const completed = await retry(f, 2);
      await reindexControls(f, completed);
      const mutant = await f.child({ route: 'reindex', fault: 'changed' });
      normalExit(mutant);
      expect(mutant.get('reindex')).toMatchObject([{ skipped: [{ reason: 'conflicting asset points' }] }]);
      expect(() => replacementRequired(mutant)).toThrow('changed PDF requires replacement');
    }), 60_000);

  it('busy-after-sigkill: disabling exclusive acquisition trips the busy assertion', () =>
    run(async f => {
      const after = await killedAtAck(f);
      busyProof(await f.child());
      expect(await f.read()).toEqual(after);
      const admitted = await f.child({ fault: 'busy' });
      terminalProof(admitted);
      expect(admitted.get('fake-embed')).toMatchObject([{ pages: 1 }]);
      expect(() => busyProof(admitted)).toThrow('restart must refuse the abandoned writer');
    }), 60_000);

  it('no-refund-after-ack-crash: an injected refund changes the persisted reservation', () =>
    run(async f => {
      const after = await killedAtAck(f);
      const original = readFileSync(f.ledger);
      const refunded = JSON.parse(original.toString());
      refunded.days = {};
      writeFileSync(f.ledger, JSON.stringify(refunded));
      const mutated = await f.read();
      expect(() => expect(spent(mutated.state), 'crash must retain the first reservation').toEqual(charges(1)))
        .toThrow('crash must retain the first reservation');
      expect(mutated.points).toEqual(after.points);
      writeFileSync(f.ledger, original);
      expect(await f.read()).toEqual(after);
      f.reconcile(after.state);
    }), 60_000);

  it('reconcile-only-owned-test-lock: rejects substituted token, inode, parent and unproved quiescence', () =>
    run(async f => {
      const after = await killedAtAck(f);
      const slot = join(f.ws.indexDir, WORKSPACE_WRITER_LOCK);
      const original = readFileSync(slot);
      expect(() => reconcilePdfWriter({
        root: f.root, indexDir: f.ws.indexDir, quiescent: false,
      }, f.ws, after.state, f.record)).toThrow('requires a reaped test-owned workspace');
      const substituted = JSON.parse(original.toString());
      substituted.ownerToken = randomUUID();
      writeFileSync(slot, JSON.stringify(substituted));
      expect(() => f.reconcile(after.state)).toThrow('receipt or state changed');
      expect(JSON.parse(readFileSync(slot, 'utf8')).ownerToken).toBe(substituted.ownerToken);
      writeFileSync(slot, original);

      const saved = join(f.base, 'original-lock');
      renameSync(slot, saved);
      copyFileSync(saved, slot);
      expect(() => f.reconcile(after.state)).toThrow('receipt or state changed');
      expect(readFileSync(slot)).toEqual(original);
      renameSync(saved, slot);

      const parent = join(f.base, 'original-index');
      renameSync(f.ws.indexDir, parent);
      mkdirSync(f.ws.indexDir);
      for (const name of Object.keys(after.state.files))
        copyFileSync(join(parent, name), join(f.ws.indexDir, name));
      renameSync(join(parent, WORKSPACE_WRITER_LOCK), slot);
      expect(() => f.reconcile(after.state)).toThrow('parent identity changed');
      expect(readFileSync(slot)).toEqual(original);
      renameSync(slot, join(parent, WORKSPACE_WRITER_LOCK));
      renameSync(f.ws.indexDir, join(f.base, 'substituted-index'));
      renameSync(parent, f.ws.indexDir);
      expect(observePdfState(f.ws)).toEqual(after.state);
      f.reconcile(after.state);
    }), 60_000);
});
