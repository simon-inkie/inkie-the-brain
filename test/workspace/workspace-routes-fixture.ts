import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { vi } from 'vitest';
import type { WorkspaceAssetStore } from '../../core/indexer/workspace-assets.js';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';
import { planWorkspaceText } from '../../core/indexer/workspace-text.js';
import { bindWorkspaceStoreTarget, verifyWorkspaceStoreTarget, type WorkspaceTargetMatch } from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { fixture } from './fixtures.js';

export const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;

type ChildMode = 'plan' | 'compare' | 'apply' | 'dry-run' | 'session' | 'legacy' | 'provision' | 'provision-plan';
type ChildOptions = { env?: NodeJS.ProcessEnv; mode?: ChildMode; probe?: string };
const journalNames = ['runtime', 'store', 'provider', 'effects'] as const;

export function workspaceRouteChild(dir: string, env: NodeJS.ProcessEnv, collections: readonly string[], effects?: string) {
  const loader = join(dir, 'loader.mjs');
  const preload = join(dir, 'preload.mjs');
  const tsxDist = new URL('.', pathToFileURL(realpathSync('node_modules/tsx/dist/loader.mjs'))).href;
  const journalPath = (name: typeof journalNames[number]) => join(dir, name + '.jsonl');
  for (const name of journalNames) writeFileSync(journalPath(name), '');
  if (effects) writeFileSync(join(dir, 'effects.mjs'), effects);

  writeFileSync(loader, String.raw`
const mode = process.env.FIXTURE_MODE;
const fixture = name => ({ url: new URL(name, import.meta.url).href, shortCircuit: true });
const refuse = specifier => {
  const message = 'FORBIDDEN_RUNTIME_IMPORT: ' + specifier;
  console.error(message);
  throw new Error(message);
};
const network = /^(?:node:)?(?:http2?|https|net|tls|dns(?:\/promises)?|dgram|quic)$/;
const sdk = /^(?:@qdrant\/js-client-rest|@google\/genai|undici|chokidar)(?:\/|$)/;
const sdkPath = /\/node_modules\/(?:@qdrant\/js-client-rest|@google\/genai|undici|chokidar)\//;
const repo = process.env.FIXTURE_REPO_URL;
const tsx = process.env.FIXTURE_TSX_DIST;

export async function resolve(specifier, context, nextResolve) {
  // tsx imports node:net from its own distribution during bootstrap.
  if (specifier === 'node:net' && context.parentURL?.startsWith(tsx)) return nextResolve(specifier, context);
  if (network.test(specifier)) refuse(specifier);
  if (sdk.test(specifier)) {
    if (specifier === '@qdrant/js-client-rest' && ['compare', 'apply', 'provision'].includes(mode)) return fixture('store.mjs');
    if (specifier === 'chokidar' && mode === 'apply') return fixture('watch-events.mjs');
    refuse(specifier);
  }
  const resolved = await nextResolve(specifier, context);
  if (sdkPath.test(resolved.url)) refuse(specifier);
  if (!resolved.url.startsWith(repo)) return resolved;
  const path = resolved.url.slice(repo.length);
  if (/^(?:cli\/legacy-index|daemon\/legacy-watcher)\.[jt]s$/.test(path)) {
    if (mode === 'legacy') return fixture('legacy.mjs');
    refuse(specifier);
  }
  if (path === 'cli/workspace-index.ts' &&
      ['compare', 'apply', 'dry-run', 'provision', 'provision-plan'].includes(mode)) return resolved;
  if (path === 'core/qdrant/workspace-read.ts' && ['compare', 'apply', 'provision'].includes(mode)) return resolved;
  if (path === 'core/qdrant/write-gate.ts' && context.parentURL === repo + 'core/qdrant/workspace-read.ts' &&
      ['compare', 'apply', 'provision'].includes(mode)) return resolved;
  if (path === 'core/qdrant/workspace-write.ts' && mode === 'apply') return resolved;
  if (path === 'core/embedder/provider-config.ts') return resolved;
  if (mode === 'apply' && path === 'core/embedder/provider.ts') return fixture('provider.mjs');
  if (['apply', 'dry-run'].includes(mode) && /^(?:daemon\/workspace-watcher\.ts|core\/(?:indexer\/workspace-execution\.ts|workspace-lock\.ts|embedder\/workspace-[\w-]+\.ts))$/.test(path))
    return resolved;
  if (['session', 'provision'].includes(mode) &&
      ['core/embedder/workspace-ledger.ts', 'core/workspace-lock.ts'].includes(path)) return resolved;
  if (/^(?:cli\/workspace-index\.|daemon\/workspace-watcher\.|core\/(?:config\.|indexer\/workspace-execution\.|workspace-lock\.|qdrant\/|embedder\/))/.test(path))
    refuse(specifier);
  return resolved;
}

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url !== repo + 'core/indexer/workspace-execution.ts') return loaded;
  // Evaluate the sentinel as the real execution module's first dependency.
  const sentinel = new URL('runtime.mjs', import.meta.url).href;
  return { ...loaded, source: 'import ' + JSON.stringify(sentinel) + ';\n' + loaded.source };
}
`);

  writeFileSync(preload, String.raw`
import fs from 'node:fs';
import { register, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

register('./loader.mjs', import.meta.url);
const mode = process.env.FIXTURE_MODE;
const dir = process.env.FIXTURE_DIR;
const { openSync: openJournal, writeSync: writeJournal, closeSync } = fs;
globalThis.recordWorkspaceFixture = (channel, entry) => {
  const fd = openJournal(join(dir, channel + '.jsonl'), 'a');
  try { writeJournal(fd, JSON.stringify(entry) + '\n'); } finally { closeSync(fd); }
};
const refuse = (kind, operation) => {
  process.exitCode = 1;
  const error = new Error('FORBIDDEN_' + kind + ': ' + operation);
  console.error(error.message);
  throw error;
};
globalThis.fetch = () => refuse('FETCH', 'global fetch');
net.Socket.prototype.connect = () => refuse('NETWORK', 'net.Socket.connect');
// tsx probes its parent's Unix socket even when Node starts it via --import.
// Report that specific socket as absent without attempting a connection.
const tsxPipe = join(tmpdir(), 'tsx-' + process.geteuid(), process.ppid + '.pipe');
const createConnection = net.createConnection;
net.createConnection = (path, ...args) => {
  if (path !== tsxPipe) return createConnection(path, ...args);
  const socket = new net.Socket();
  queueMicrotask(() => socket.destroy(Object.assign(new Error('tsx parent socket is absent'), { code: 'ENOENT' })));
  return socket;
};

if (!['apply', 'session', 'provision'].includes(mode)) {
  const mutators = [
    'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'fchmod', 'fchown', 'ftruncate', 'futimes',
    'lchmod', 'lchown', 'link', 'lutimes', 'mkdir', 'mkdtemp', 'mkdtempDisposable', 'rename', 'rm',
    'rmdir', 'symlink', 'truncate', 'unlink', 'utimes', 'write', 'writeFile', 'writev',
  ];
  for (const name of mutators) {
    for (const method of [name, name + 'Sync']) {
      if (method in fs) fs[method] = () => refuse('FS_MUTATION', method);
    }
    if (name in fs.promises) fs.promises[name] = () => refuse('FS_MUTATION', 'promises.' + name);
  }
  fs.createWriteStream = () => refuse('FS_MUTATION', 'createWriteStream');
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  const writeFlags = O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND;
  function assertReadOnly(flags, operation) {
    if (flags === undefined || flags === 'r' || flags === 'rs' || typeof flags === 'function') return;
    if (typeof flags === 'number' && (flags & writeFlags) === 0) return;
    refuse('FS_MUTATION', operation);
  }
  for (const method of ['open', 'openSync']) {
    const open = fs[method];
    fs[method] = (path, flags, ...rest) => {
      assertReadOnly(flags, method);
      return open(path, flags, ...rest);
    };
  }
  const open = fs.promises.open;
  fs.promises.open = async (path, flags, ...rest) => {
    assertReadOnly(flags, 'promises.open');
    const handle = await open(path, flags, ...rest);
    for (const method of ['appendFile', 'chmod', 'chown', 'truncate', 'utimes', 'write', 'writeFile', 'writev', 'createWriteStream'])
      handle[method] = () => refuse('FS_MUTATION', 'FileHandle.' + method);
    return handle;
  };
}
if (process.env.FIXTURE_EFFECTS === 'true') await import('./effects.mjs');
syncBuiltinESMExports();

// Run a single probe after the real entrypoint prints a valid plan.
const probe = process.env.FIXTURE_PLAN_PROBE;
if (probe) process.once('beforeExit', async code => {
  if (code !== 0) return;
  const scratch = join(dir, 'scratch');
  const runtime = path => new URL(path, process.env.FIXTURE_REPO_URL).href;
  const probes = {
    operator: () => import(runtime('cli/workspace-index.ts')),
    runtime: () => import(runtime('core/indexer/workspace-execution.ts')),
    store: () => import(runtime('core/qdrant/workspace-read.ts')),
    'store-sdk': () => import('@qdrant/js-client-rest'),
    'provider-sdk': () => import('@google/genai'),
    'network-import': () => import('node:https'),
    'network-connect': () => net.connect({}),
    fetch: () => fetch('invalid-url'),
    mkdir: () => fs.mkdirSync(scratch),
    lock: () => fs.closeSync(fs.openSync(join(dir, 'workspace-writer.lock'),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)),
    'transient-write': () => {
      fs.writeFileSync(scratch, 'temporary');
      fs.unlinkSync(scratch);
    },
    unlink: () => fs.unlinkSync(join(dir, 'victim')),
    'promise-open': async () => (await import('node:fs/promises')).open(scratch, 'w'),
    'handle-write': async () => {
      const handle = await fs.promises.open(join(dir, 'victim'), 'r');
      try { await handle.writeFile('temporary'); } finally { await handle.close(); }
    },
  };
  try { await probes[probe](); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
});
`);

  writeFileSync(join(dir, 'runtime.mjs'), `
const { QDRANT_URL, EMBED_DRY_RUN } = process.env;
recordWorkspaceFixture('runtime', { endpoint: QDRANT_URL, dryRun: EMBED_DRY_RUN });
`);
  writeFileSync(join(dir, 'legacy.mjs'), `
console.log(JSON.stringify({ legacy: process.argv[1].endsWith('watcher.ts') ? 'watcher' : 'cli', endpoint: process.env.QDRANT_URL }));
`);
  writeFileSync(join(dir, 'watch-events.mjs'), `
export function watch() {
  return { on(event, handler) { if (event === 'ready') queueMicrotask(handler); }, async close() {} };
}
`);
  writeFileSync(join(dir, 'provider.mjs'), `
recordWorkspaceFixture('provider', { operation: 'evaluate' });
export function createProvider() { throw new Error('fixture has no units to embed'); }
`);
  writeFileSync(join(dir, 'store.mjs'), `
const log = (operation, details) => recordWorkspaceFixture('store', { operation, ...details });
log('evaluate');
export class QdrantClient {
  constructor(options) { log('construct', { url: options.url, prefix: options.prefix }); }
  getCollections() { log('getCollections'); return { collections: ${JSON.stringify(collections)}.map(name => ({ name })) }; }
  getAliases() { log('getAliases'); return { aliases: [] }; }
  count(name, options) {
    if (options?.exact !== true) throw new Error('comparison must request exact counts');
    log('count', { name });
    return { count: name === 'portable_notes' ? 4 : 2 };
  }
}
`);

  function capture(args: string[], options: ChildOptions) {
    const stdout = join(dir, 'stdout');
    const stderr = join(dir, 'stderr');
    const out = openSync(stdout, 'w');
    const err = openSync(stderr, 'w');
    const cwd = resolve('.');
    return {
      args: ['--import', preload, '--import', 'tsx', ...args],
      options: {
        // File descriptors avoid a stdio socket pair in restricted environments.
        cwd, stdio: ['ignore', out, err], timeout: 8000,
        env: {
          PATH: process.env.PATH, TMPDIR: dir, TSX_DISABLE_CACHE: '1', ...env, ...options.env,
          FIXTURE_DIR: dir, FIXTURE_MODE: options.mode ?? 'plan', FIXTURE_PLAN_PROBE: options.probe,
          FIXTURE_REPO_URL: pathToFileURL(cwd + '/').href, FIXTURE_TSX_DIST: tsxDist,
          FIXTURE_EFFECTS: effects ? 'true' : undefined,
        },
      } satisfies import('node:child_process').SpawnOptions,
      close() { closeSync(out); closeSync(err); },
      result(status: number | null, error?: Error) {
        try {
          if (error) throw error;
          const errors = readFileSync(stderr, 'utf8');
          if (status === 0 && errors.includes('FORBIDDEN_RUNTIME_IMPORT:'))
            throw new Error('Child suppressed an import trap: ' + errors);
          return { status, stdout: readFileSync(stdout, 'utf8'), stderr: errors };
        } finally {
          rmSync(stdout);
          rmSync(stderr);
        }
      },
    };
  }
  return {
    run(args: string[], options: ChildOptions = {}) {
      const captureRun = capture(args, options);
      const child = spawnSync(process.execPath, captureRun.args, captureRun.options);
      captureRun.close();
      return captureRun.result(child.status, child.error);
    },
    start(args: string[], options: ChildOptions = {}) {
      const captureRun = capture(args, options);
      const child = spawn(process.execPath, captureRun.args, captureRun.options);
      captureRun.close();
      const done = new Promise<ReturnType<typeof captureRun.result>>((resolve, reject) => {
        let error: Error | undefined;
        child.once('error', cause => { error = cause; });
        child.once('close', (status, signal) => {
          try { resolve(captureRun.result(status, error ?? (signal ? new Error(`Child terminated with ${signal}`) : undefined))); }
          catch (cause) { reject(cause); }
        });
      });
      return { child, done };
    },
    journal(name: typeof journalNames[number]) {
      return readFileSync(journalPath(name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
  };
}

export function routeFixture(extra: NodeJS.ProcessEnv = {}) {
  const f = fixture();
  Object.assign(f.env, { QDRANT_URL: 'https://store.fixture.invalid/base', EMBED_DIMENSIONS: '2' }, extra);
  const note = f.putPath(join(f.root, 'brain/notes/note.md'), 'A synthetic note');
  const runtime = {
    schemaVersion: 1, index: { collections: { brain: 'fixture-notes' },
      sources: [{ id: 'notes', role: 'brain', path: 'brain/notes' }] },
  };
  const selector = f.putPath(join(f.root, 'runtime.json'), JSON.stringify(runtime));
  const ws = f.ws();
  const readRegistry = () => loadWorkspaceIndexRegistry(ws, selector);
  const registry = readRegistry();
  const target = bindWorkspaceStoreTarget(registry, f.env.QDRANT_URL!);
  const ledgerPath = join(ws.indexDir, 'embed-spend-ledger.json');
  const ledger = () => f.putPath(ledgerPath, JSON.stringify({ schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: {} }));
  const state = () => existsSync(ws.indexDir) ? Object.fromEntries(readdirSync(ws.indexDir).map(
    name => [name, readFileSync(join(ws.indexDir, name), 'utf8')],
  )) : null;
  const points: StoredPoint[] = [];
  const lookupTarget = vi.fn(async (name: string): Promise<WorkspaceTargetMatch[]> => [{ kind: 'collection', collection: name }]);
  const store = {
    validateTarget: vi.fn<WorkspaceAssetStore['validateTarget']>(async binding => {
      await verifyWorkspaceStoreTarget(binding, { qdrantUrl: target.qdrantUrl, lookupTarget });
    }),
    findOwnedSource: vi.fn<WorkspaceAssetStore['findOwnedSource']>(async (collection, source) =>
      points.filter(point => point.payload.collection === collection && point.payload.source === source)),
    findAssetCandidates: vi.fn<WorkspaceAssetStore['findAssetCandidates']>(async () => []),
    hasAssetPointId: vi.fn<WorkspaceAssetStore['hasAssetPointId']>(async () => false),
    upsert: vi.fn<WorkspaceAssetStore['upsert']>(async (_collection, batch) => { points.push(...batch); }),
    deleteOwned: vi.fn<WorkspaceAssetStore['deleteOwned']>(async (_collection, ids) => {
      for (let i = points.length - 1; i >= 0; i--) if (ids.includes(points[i].id)) points.splice(i, 1);
    }),
  };
  const embedText = vi.fn(async () => [1, 0]);
  const createProvider = vi.fn(() => ({ dimensions: 2, embedText }));
  const deps = {
    openStore: vi.fn(async () => store),
    providerOptions: vi.fn(() => ({ spend: { createProvider, estimate: () => ({ tokens: 1, costUsd: 0.01 }) } })),
  };
  function reuseNote() {
    const [work] = planWorkspaceText(ws, registry);
    for (const unit of work.units) {
      points.push({ id: unit.id, vector: [1, 0], payload: { ...unit.payload, workspaceId: ws.workspaceId,
        storeTarget: target, collection: work.collection, source: work.source, generation: work.generation } });
    }
    return { ...work, target };
  }
  return { f, ws, registry, target, runtime, selector, readRegistry, ledger, ledgerPath, state, note, points, reuseNote,
    lookupTarget, store, deps, createProvider, embedText };
}
