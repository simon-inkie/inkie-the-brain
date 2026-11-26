import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { advanceWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';
import { bindWorkspaceStoreTarget } from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { withWorkspaceWriter, WORKSPACE_RESERVATION_LOCK, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { fixture } from './fixtures.js';
import { workspaceRouteChild } from './workspace-routes-fixture.js';

export const endpoint = 'https://store.fixture.invalid/base';
export const notes = 'fixture-notes';
export const assets = 'fixture-assets';
export const messages = 'fixture-messages';
const timeout = 20_000;
const commands = {
  cli: ['cli/index.ts', 'reindex', '--apply', '--spend'],
  watcher: ['daemon/watcher.ts', '--apply', '--spend'],
  plan: ['cli/index.ts', 'reindex'],
};
type Change = ['ready'] | ['unlink' | 'unlinkDir' | 'add' | 'change', string];
type Channel = 'store' | 'provider' | 'effects' | 'io' | 'watch' | 'runtime';
type Inventory = { names?: readonly string[]; aliases?: readonly { alias_name: string; collection_name: string }[] };
type Control = {
  inventory?: Inventory; afterScroll?: Inventory; replace?: { path: string; content: string };
  missingMount?: boolean; swapDirectory?: string; holdDelete?: boolean; failDelete?: boolean;
};
type Probe = { excluded?: string[]; old?: string[]; swap?: string };
type Operation = { operation: string; name?: string };

const loader = String.raw`
import { resolve as baseResolve, load as baseLoad } from './base-loader.mjs';
export { baseResolve as resolve };
export async function load(url, context, next) {
  const loaded = await baseLoad(url, context, next);
  if (url !== process.env.FIXTURE_REPO_URL + 'daemon/workspace-watcher.ts') return loaded;
  // Observe the exact promise invoked by the real subscription's debounce callback.
  const original = 'handlers.flush().catch(() => {})';
  const source = String(loaded.source);
  if (!source.includes(original)) throw new Error('watch flush observation point moved');
  return { ...loaded, source: source.replace(original,
    original + '.finally(() => globalThis.recordWorkspaceFixture("watch", { operation: "flushed" }))') };
}
`;

const effects = String.raw`
import fs from 'node:fs';
import { join } from 'node:path';
const raw = { ...fs };
const base = process.env.FIXTURE_BASE;
const probe = JSON.parse(process.env.FIXTURE_PROBE);
const root = process.env.FIXTURE_ROOT;
const within = (path, parent) => path === parent || path.startsWith(parent + '/');
const canonical = path => (typeof path === 'number' ? '/proc/self/fd/' + path : String(path))
  .replace(/^\/proc\/self\/fd\/(\d+)(?=\/|$)/, (_, fd) => raw.readlinkSync('/proc/self/fd/' + fd));
const log = (channel, operation, name) => recordWorkspaceFixture(channel, { operation, name });
let swapped = false;
function observe(operation, path) {
  const name = canonical(path);
  if (probe.old?.some(old => within(name, old))) {
    log('io', 'old-' + operation, name);
    throw new Error('FORBIDDEN_OLD_ROOT_IO: ' + name);
  }
  if (/^(opendir|readdir)/.test(operation) && probe.excluded?.some(excluded => within(name, excluded))) {
    log('io', 'excluded-' + operation, name);
    throw new Error('FORBIDDEN_EXCLUDED_ENUMERATION: ' + name);
  }
  return name;
}
for (const operation of ['readFileSync', 'readSync', 'opendirSync', 'readdirSync', 'lstatSync', 'statSync', 'realpathSync', 'readlinkSync']) {
  fs[operation] = Object.assign((path, ...args) => {
    const name = observe(operation, path);
    if (name === '/proc/self/mountinfo' && globalThis.fixtureMissingMount) return '';
    return raw[operation](path, ...args);
  }, raw[operation]);
}
fs.realpathSync.native = (path, ...args) => {
  observe('realpathSync.native', path);
  return raw.realpathSync.native(path, ...args);
};
for (const operation of ['readdir', 'opendir', 'readFile', 'stat', 'lstat']) {
  const action = fs.promises[operation].bind(fs.promises);
  fs.promises[operation] = (path, ...args) => { observe(operation, path); return action(path, ...args); };
}
function effect(operation, path) {
  const name = observe(operation, path);
  if (within(name, root)) log('effects', operation, name.slice(root.length + 1));
  else if (within(name, base) && !within(name, process.env.FIXTURE_DIR)) log('effects', operation, name);
}
const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT |
  fs.constants.O_TRUNC | fs.constants.O_APPEND;
fs.openSync = (path, flags, ...args) => {
  const name = observe('openSync', path);
  if (typeof flags === 'number' ? flags & writeFlags : /[wa+]/.test(String(flags))) {
    const probeWritable = name.endsWith('/embed-spend-ledger.json') && typeof flags === 'number' &&
      !(flags & (fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND));
    effect(probeWritable ? 'probeWritable' : 'openSync', path);
  }
  if (!swapped && name === probe.swap) {
    swapped = true;
    log('io', 'swap-requested', name);
    const release = join(process.env.FIXTURE_DIR, 'release-swap');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 15_000;
    while (!raw.existsSync(release)) {
      if (Date.now() >= deadline) throw new Error('fixture symlink swap latch expired');
      Atomics.wait(wait, 0, 0, 15);
    }
  }
  const fd = raw.openSync(path, flags, ...args);
  if (swapped && name === probe.swap) log('io', 'opened-swapped-path', name);
  return fd;
};
if (process.env.FIXTURE_MODE === 'apply') {
  for (const operation of ['mkdirSync', 'renameSync', 'unlinkSync', 'writeSync', 'writeFileSync', 'fsyncSync', 'linkSync']) {
    fs[operation] = (...args) => {
      const path = args[operation === 'renameSync' || operation === 'linkSync' ? 1 : 0];
      effect(operation, path);
      return raw[operation](...args);
    };
  }
}
globalThis.fixtureRawFs = raw;
globalThis.fixtureControl = () => JSON.parse(raw.readFileSync(join(process.env.FIXTURE_DIR, 'control.json'), 'utf8'));
globalThis.fixtureReceipt = () => {
  const index = process.env.FIXTURE_INDEX;
  return Object.fromEntries(raw.readdirSync(index).filter(name =>
    name.startsWith('workspace-source-') || name === 'workspace-writer.lock').map(name =>
      [name, raw.readFileSync(join(index, name), 'utf8')]));
};
`;

const store = String.raw`
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const fs = globalThis.fixtureRawFs;
const dir = process.env.FIXTURE_DIR;
const state = join(process.env.FIXTURE_BASE, 'points.json');
const points = () => JSON.parse(fs.readFileSync(state, 'utf8'));
const save = value => {
  const staged = join(dir, 'staged-points.json');
  fs.writeFileSync(staged, JSON.stringify(value));
  fs.renameSync(staged, state);
};
const log = (operation, details) => recordWorkspaceFixture('store', { operation, ...details });
const defaults = JSON.parse(process.env.FIXTURE_INVENTORY);
let afterScroll = false;
let inventory = defaults;
let replaced = false;
log('evaluate');
const valueAt = (point, key) => key.split('.').reduce((value, part) => value?.[part], point.payload);
function matches(point, condition) {
  if (condition.has_id) return condition.has_id.includes(point.id);
  if (condition.is_empty) {
    const value = valueAt(point, condition.is_empty.key);
    return value == null || Array.isArray(value) && !value.length;
  }
  if (condition.is_null) return valueAt(point, condition.is_null.key) === null;
  const value = valueAt(point, condition.key);
  if (condition.values_count) return Array.isArray(value) && value.length >= condition.values_count.gte &&
    value.length <= condition.values_count.lte;
  if (!condition.match) throw new Error('Unsupported fixture store filter');
  return Array.isArray(value) ? value.includes(condition.match.value) : value === condition.match.value;
}
function select(point, { must = [], must_not = [], should = [] }) {
  return must.every(test => matches(point, test)) && must_not.every(test => !matches(point, test)) &&
    (!should.length || should.some(test => matches(point, test)));
}
export class QdrantClient {
  constructor({ url, prefix }) { log('construct', { url, prefix }); }
  getCollections() {
    const control = fixtureControl();
    inventory = { ...defaults, ...control.inventory, ...(afterScroll ? control.afterScroll : undefined) };
    log('getCollections');
    return { collections: inventory.names.map(name => ({ name })) };
  }
  getAliases() {
    log('getAliases');
    const control = fixtureControl();
    if (afterScroll && !replaced && control.replace) {
      fs.writeFileSync(control.replace.path, control.replace.content);
      recordWorkspaceFixture('watch', { operation: 'replace', name: control.replace.path });
      replaced = true;
    }
    if (afterScroll && control.swapDirectory && !replaced) {
      const directory = control.swapDirectory;
      fs.renameSync(directory, directory + '-mounted');
      fs.mkdirSync(directory);
      recordWorkspaceFixture('watch', { operation: 'mount-replaced', name: directory });
      replaced = true;
    }
    if (afterScroll && control.missingMount) globalThis.fixtureMissingMount = true;
    afterScroll = false;
    return { aliases: inventory.aliases };
  }
  scroll(collection, { filter, limit, offset }) {
    log('scroll', { collection, filter });
    const found = points().filter(point => point.fixtureCollection === collection && select(point, filter));
    const start = offset ?? 0;
    afterScroll = true;
    return { points: found.slice(start, start + limit), next_page_offset: start + limit < found.length ? start + limit : null };
  }
  retrieve(collection, { ids }) {
    log('retrieve', { collection, ids });
    return points().filter(point => point.fixtureCollection === collection && ids.includes(point.id));
  }
  upsert(collection, request) {
    log('upsert', { collection, ids: request.points.map(point => point.id) });
    const stored = points();
    save(stored.filter(point => !request.points.some(next => point.id === next.id && point.fixtureCollection === collection))
      .concat(request.points.map(point => ({ ...point, fixtureCollection: collection }))));
    return { status: 'completed' };
  }
  async delete(collection, request) {
    const control = fixtureControl();
    log('delete', { collection, request, receipts: fixtureReceipt() });
    if (control.holdDelete) {
      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(join(dir, 'release-delete'))) {
        if (Date.now() >= deadline) throw new Error('fixture delete latch expired');
        await delay(15);
      }
    }
    const stored = points();
    const retained = stored.filter(point => point.fixtureCollection !== collection || !select(point, request.filter));
    save(retained);
    if (control.failDelete) {
      log('delete-no-ack', { receipts: fixtureReceipt() });
      return { status: 'acknowledged' };
    }
    log('delete-ack', { removed: stored.filter(point => !retained.includes(point)).map(point => point.id).sort(),
      receipts: fixtureReceipt() });
    return { status: 'completed' };
  }
}
`;

const provider = String.raw`
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const { existsSync, readFileSync, writeFileSync } = globalThis.fixtureRawFs;
const dir = process.env.FIXTURE_DIR;
const log = (operation, details) => recordWorkspaceFixture('provider', { operation, ...details });
log('evaluate');
export function createProvider() {
  log('construct');
  return { async embed(input) {
    const ledger = JSON.parse(readFileSync(join(process.env.FIXTURE_INDEX, 'embed-spend-ledger.json'), 'utf8'));
    log('embed', { input, calls: Object.values(ledger.days).reduce((sum, day) => sum + day.calls, 0),
      writer: existsSync(join(process.env.FIXTURE_INDEX, 'workspace-writer.lock')) });
    if (input === process.env.FIXTURE_HOLD_INPUT) {
      writeFileSync(join(dir, 'held'), String(process.pid));
      const deadline = Date.now() + 30_000;
      while (!existsSync(join(dir, 'release-provider'))) {
        if (Date.now() >= deadline) throw new Error('fixture provider latch expired');
        await delay(15);
      }
    }
    return [1, 0];
  } };
}
`;

const subscription = String.raw`
import { join } from 'node:path';
const fs = globalThis.fixtureRawFs;
const dir = process.env.FIXTURE_DIR;
const log = (operation, details) => recordWorkspaceFixture('watch', { operation, ...details });
export function watch(paths, options) {
  const handlers = new Map();
  let delivered = 0;
  log('subscribed', { paths, followSymlinks: options.followSymlinks });
  for (const path of JSON.parse(process.env.FIXTURE_PROBE).excluded ?? []) {
    const watched = paths.some(root => path === root || path.startsWith(root + '/'));
    log('exclusion', { path, ignored: watched ? options.ignored(path) : 'outside subscription' });
  }
  const timer = setInterval(() => {
    const command = join(dir, 'event-' + delivered);
    if (!fs.existsSync(command)) return;
    const event = JSON.parse(fs.readFileSync(command, 'utf8'));
    delivered++;
    for (const [kind, path] of event) {
      log('event', { kind, path });
      handlers.get(kind)(path);
    }
  }, 15);
  // The test-owned subscription adds no OS watchers or open connections.
  return { on(event, handler) { handlers.set(event, handler); }, async close() { clearInterval(timer); } };
}
`;

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function publish(path: string, value: unknown) {
  writeFileSync(path + '.stage', JSON.stringify(value));
  renameSync(path + '.stage', path);
}

export function snapshot(root: string) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    const { ino, mode } = lstatSync(path);
    const content = entry.isDirectory() ? null : entry.isSymbolicLink() ? readlinkSync(path) : readFileSync(path, 'base64');
    return [path, { ino, mode, content }];
  }));
}

export function recordingWorkspace(options: { withAssets?: boolean; withSessions?: boolean } = {}) {
  const f = fixture();
  mkdirSync(f.env.HOME!);
  const config = {
    schemaVersion: 1,
    agents: [{ id: 'finch', memoryPath: 'silos/finch/memory' }],
    sessionRoots: options.withSessions ? [{ id: 'sessions', runtime: 'claude', path: 'projects/sessions' }] : [],
    index: {
      collections: { brain: notes, ...(options.withAssets && { assets }), ...(options.withSessions && { messages }) },
      sources: [
        { id: 'notes', role: 'brain', path: 'brain/notes' },
        ...(options.withAssets ? [{ id: 'assets', role: 'assets', path: 'attachments/media' }] : []),
        ...(options.withSessions ? [{ id: 'sessions', role: 'messages', sessionRoot: 'sessions' }] : []),
      ],
    },
  };
  const configPath = f.putPath(join(f.root, 'runtime.json'), JSON.stringify(config));
  for (const source of config.index.sources) mkdirSync(join(f.root, source.path ?? 'projects/sessions'), { recursive: true });
  Object.assign(f.env, { QDRANT_URL: endpoint, BRAIN_RUNTIME_CONFIG: 'runtime.json', EMBED_DIMENSIONS: '2',
    EMBED_PROVIDER: 'openai', EMBED_MODEL: 'fixture-embedding-model', GEMINI_EMBED_USD_PER_1K_TOKENS: '125' });
  const ws = f.ws();
  const target = bindWorkspaceStoreTarget(loadWorkspaceIndexRegistry(ws, configPath), endpoint);
  const ledger = join(ws.indexDir, 'embed-spend-ledger.json');
  f.putPath(ledger, JSON.stringify({ schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: {} }));
  const pointsPath = join(f.base, 'points.json');
  publish(pointsPath, []);
  const points = () => readJson<(StoredPoint & { fixtureCollection: string })[]>(pointsPath);
  const setPoints = (value: ReturnType<typeof points>) => publish(pointsPath, value);
  const checkpoint = (source: string, index = ws.indexDir) =>
    join(index, 'workspace-source-' + createHash('sha256').update(source).digest('hex') + '.json');
  const writer = join(ws.indexDir, WORKSPACE_WRITER_LOCK);
  const reservation = join(ws.indexDir, WORKSPACE_RESERVATION_LOCK);
  const children: { child: ReturnType<typeof spawn>; done: Promise<unknown> }[] = [];

  function start(route: keyof typeof commands, settings: {
    env?: NodeJS.ProcessEnv; probe?: Probe; inventory?: Inventory; holdInput?: string;
  } = {}) {
    const dir = join(f.base, 'child-' + children.length);
    mkdirSync(dir);
    const root = settings.env?.WORKSPACE_ROOT ?? f.root;
    const actualIndex = join(root, relative(f.root, ws.indexDir));
    workspaceRouteChild(dir, f.env, [], effects);
    renameSync(join(dir, 'loader.mjs'), join(dir, 'base-loader.mjs'));
    for (const [name, source] of Object.entries({ loader, store, provider, 'watch-events': subscription })) {
      writeFileSync(join(dir, name + '.mjs'), source);
    }
    for (const channel of ['io', 'watch']) writeFileSync(join(dir, channel + '.jsonl'), '');
    const control = (value: Control) => publish(join(dir, 'control.json'), value);
    control({});
    const cwd = resolve('.');
    const stdout = join(dir, 'stdout');
    const stderr = join(dir, 'stderr');
    const stdoutFd = openSync(stdout, 'w');
    const stderrFd = openSync(stderr, 'w');
    const env = {
      PATH: process.env.PATH, TMPDIR: dir, TSX_DISABLE_CACHE: '1', ...f.env, ...settings.env,
      FIXTURE_DIR: dir, FIXTURE_BASE: f.base, FIXTURE_MODE: route === 'plan' ? 'plan' : 'apply',
      FIXTURE_EFFECTS: 'true', FIXTURE_REPO_URL: pathToFileURL(cwd + '/').href,
      FIXTURE_TSX_DIST: new URL('.', pathToFileURL(realpathSync('node_modules/tsx/dist/loader.mjs'))).href,
      FIXTURE_ROOT: realpathSync(root), FIXTURE_INDEX: actualIndex,
      FIXTURE_PROBE: JSON.stringify(settings.probe ?? {}),
      FIXTURE_INVENTORY: JSON.stringify({ names: [...target.collections, 'brain-vault'], aliases: [], ...settings.inventory }),
      FIXTURE_HOLD_INPUT: settings.holdInput,
    };
    const child = spawn(process.execPath, ['--import', join(dir, 'preload.mjs'), '--import', 'tsx', ...commands[route]], {
      cwd, env, stdio: ['ignore', stdoutFd, stderrFd], timeout: 60_000, killSignal: 'SIGKILL',
    });
    closeSync(stdoutFd);
    closeSync(stderrFd);
    let spawnError: Error | undefined;
    let exited = false;
    const done = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('error', error => { spawnError = error; });
      child.once('close', (status, signal) => { exited = true; resolve({ status, signal }); });
    });
    children.push({ child, done });
    const output = () => ({ stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') });
    const journal = <T = Operation>(name: Channel): T[] =>
      readFileSync(join(dir, name + '.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const reports = () => output().stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    let delivered = 0;
    function events(...changes: Change[]) {
      publish(join(dir, 'event-' + delivered++), changes);
    }
    async function until(predicate: () => unknown, label: string) {
      const deadline = Date.now() + timeout;
      while (!predicate()) {
        if (spawnError) throw spawnError;
        if (exited || Date.now() >= deadline)
          throw new Error(label + ': ' + JSON.stringify(output()));
        await delay(15);
      }
    }
    const flushes = () => journal('watch').filter(event => event.operation === 'flushed').length;
    async function flush(...changes: Change[]) {
      const next = flushes() + 1;
      events(...changes);
      await until(() => flushes() >= next, 'watcher flush did not settle');
    }
    async function ready() {
      await until(() => journal('watch').some(event => event.operation === 'subscribed'), 'watcher subscription did not start');
      await flush(['ready']);
    }
    return { child, output, reports, journal, events, until, flushes, flush, ready, control,
      release: (operation: 'delete' | 'provider' | 'swap') => writeFileSync(join(dir, 'release-' + operation), ''),
      held: () => existsSync(join(dir, 'held')) && readFileSync(join(dir, 'held'), 'utf8') === String(child.pid),
      async result() {
        const { status, signal } = await done;
        if (spawnError) throw spawnError;
        if (signal) throw new Error('child terminated with ' + signal + ': ' + output().stderr);
        return { status, ...output() };
      },
    };
  }

  async function seedOwned(source: string, collection = notes, count = 1) {
    const path = f.putPath(join(f.root, source), 'Synthetic owned source');
    const generation = createHash('sha256').update(source).digest('hex');
    const payload = { workspaceId: ws.workspaceId, collection, source, generation, storeTarget: target };
    const seeded = Array.from({ length: count }, (_value, index) => ({
      id: source + '#' + (count - index), vector: [1, 0], fixtureCollection: collection, payload,
    }));
    setPoints([...points(), ...seeded]);
    await withWorkspaceWriter(ws, writer =>
      advanceWorkspaceCheckpoint(ws, { target, collection, source, generation }, writer, { kind: 'units', acceptedUnits: count }));
    return { source, path, generation, points: seeded, checkpoint: checkpoint(source), ids: seeded.map(point => point.id).sort() };
  }

  async function clean() {
    for (const { child } of children) child.kill();
    await Promise.all(children.map(run => run.done));
    f.clean();
  }
  return { ...f, config, configPath, target, ledger, writer, reservation, checkpoint, points, setPoints, seedOwned, start, clean };
}

export function dataEffects(effects: Operation[], index = 'device/brain/index') {
  return effects.filter(({ operation, name }) =>
    !([index + '/workspace-writer.lock', index + '/embed-spend-ledger.json.lock'].includes(name ?? '') && ['openSync', 'writeSync', 'fsyncSync', 'unlinkSync'].includes(operation)) &&
    !(name === index && operation === 'fsyncSync') && operation !== 'probeWritable');
}
