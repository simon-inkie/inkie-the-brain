import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindWorkspaceStoreTarget } from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { fixture } from './fixtures.js';
import { workspaceRouteChild } from './workspace-routes-fixture.js';

export const notes = 'fixture-notes';
export const reflections = 'fixture-reflections';
export const messages = 'fixture-sessions';
export const endpoint = 'https://store.fixture.invalid/base';

const effects = String.raw`
import fs from 'node:fs';
import { basename, join } from 'node:path';

const index = process.env.FIXTURE_INDEX;
const log = (operation, name) => recordWorkspaceFixture('effects', { operation, name });
const raw = { ...fs };
const describe = path => (typeof path === 'number' ? '/proc/self/fd/' + path : String(path))
  .replace(/^\/proc\/self\/fd\/(\d+)(?=\/|$)/, (_, fd) => raw.readlinkSync('/proc/self/fd/' + fd));
const tracked = name => name === index || name.startsWith(index + '/');
const tag = path => basename(path).startsWith('.workspace-') ? 'stage' : basename(path);
Date.now = () => Number(process.env.FIXTURE_NOW);

if (process.env.FIXTURE_MODE === 'apply') {
  for (const [method, operation] of Object.entries({
    mkdirSync: 'mkdir', writeSync: 'write', fsyncSync: 'sync', renameSync: 'rename', unlinkSync: 'unlink',
  })) {
    fs[method] = (...args) => {
      const name = describe(args[method === 'renameSync' ? 1 : 0]);
      const result = raw[method](...args);
      if (tracked(name)) log(operation, tag(name));
      return result;
    };
  }
  fs.openSync = (path, flags, ...rest) => {
    const fd = raw.openSync(path, flags, ...rest);
    if (typeof flags === 'number' && (flags & fs.constants.O_CREAT)) {
      const name = describe(path);
      if (tracked(name)) log('create', tag(name));
    }
    return fd;
  };
}
`;

const loader = String.raw`
import { resolve as baseResolve, load as baseLoad } from './base-loader.mjs';

const repo = process.env.FIXTURE_REPO_URL;
const mode = process.env.FIXTURE_MODE;

export async function resolve(specifier, context, next) {
  if (/^(?:\.\.\/core\/embedder\/|\.\/)provider\.(?:js|ts)$/.test(specifier))
    return { url: new URL('./provider.mjs', import.meta.url).href, shortCircuit: true };
  if (/(?:workspace-lock|workspace-ledger|workspace-provider|\/config)\.(?:js|ts)$/.test(specifier)) {
    const result = await next(specifier, context);
    if (result.url.startsWith(repo) && (mode === 'apply' ||
      ['core/workspace-lock.ts', 'core/embedder/workspace-ledger.ts'].includes(result.url.slice(repo.length))))
      return result;
  }
  return baseResolve(specifier, context, next);
}

export async function load(url, context, next) {
  const loaded = await baseLoad(url, context, next);
  if (!url.startsWith(repo + 'core/qdrant/workspace-')) return loaded;
  const adapter = url.slice((repo + 'core/qdrant/').length);
  return { ...loaded, source: 'recordWorkspaceFixture("runtime", ' + JSON.stringify({ adapter }) + ');\n' + loaded.source };
}
`;

const provider = String.raw`
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const index = process.env.FIXTURE_INDEX;
const log = (operation, details) => {
  recordWorkspaceFixture('effects', { operation: 'provider-' + operation });
  const ledger = join(index, 'embed-spend-ledger.json');
  recordWorkspaceFixture('provider', {
    operation, ...details,
    days: existsSync(ledger) ? JSON.parse(readFileSync(ledger, 'utf8')).days : null,
    writer: existsSync(join(index, 'workspace-writer.lock')),
    reservation: existsSync(join(index, 'embed-spend-ledger.json.lock')),
  });
};
log('evaluate');
export function createProvider(env) {
  log('construct', { backend: env.EMBED_PROVIDER, model: env.EMBED_MODEL,
    dimensions: env.EMBED_DIMENSIONS, prefix: env.EMBED_QUERY_PREFIX });
  return { async embed(text, task) {
    log('embed', { text, task });
    if (process.env.FIXTURE_PROVIDER_OUTCOME === 'reject') throw new Error('synthetic unsettled provider');
    if (process.env.FIXTURE_PROVIDER_OUTCOME === 'invalid') return [0];
    return [1, 0];
  } };
}
`;

const store = String.raw`
const log = (operation, details) => recordWorkspaceFixture('store', { operation, ...details });
const names = JSON.parse(process.env.FIXTURE_COLLECTIONS);
const aliases = JSON.parse(process.env.FIXTURE_ALIASES);
const points = JSON.parse(process.env.FIXTURE_POINTS);
const invalidAfter = Number(process.env.FIXTURE_ALIAS_AFTER);
const changedTarget = process.env.FIXTURE_ALIAS_TARGET;
const pageSize = Number(process.env.FIXTURE_PAGE_SIZE);
const targetPoints = name => points.filter(point => point.collection === name);
let fences = 0;
log('evaluate');
export class QdrantClient {
  constructor({ url, prefix, port, checkCompatibility }) { log('construct', { url, prefix, port, checkCompatibility }); }
  getCollections() {
    fences++;
    log('getCollections');
    return { collections: names.map(name => ({ name })) };
  }
  getAliases() {
    log('getAliases');
    return { aliases: invalidAfter && fences >= invalidAfter
      ? [...aliases, { alias_name: changedTarget, collection_name: 'fixture-unlisted' }] : aliases };
  }
  count(collection, options) {
    log('count', { collection, options });
    return { count: targetPoints(collection).length };
  }
  search(collection, options) {
    log('search', { collection, options });
    return targetPoints(collection);
  }
  scroll(collection, options) {
    log('scroll', { collection, options });
    const all = targetPoints(collection);
    if (options.filter) return {
      points: all.filter(point => point.payload.source === options.filter.must[0].match.value),
      next_page_offset: null,
    };
    const offset = options.offset ?? 0;
    const end = offset + Math.min(pageSize, options.limit);
    return { points: all.slice(offset, end), next_page_offset: end < all.length ? end : null };
  }
  delete(collection) { log('delete', { collection }); throw new Error('unexpected delete'); }
  upsert(collection) { log('upsert', { collection }); throw new Error('unexpected upsert'); }
}
`;

type Point = { collection: string; id: string; score: number; payload: Record<string, unknown>; vector?: readonly number[] };

export function reportRouteFixture() {
  const f = fixture();
  const ws = f.ws();
  const now = Date.now();
  const ledgerPath = join(ws.indexDir, 'embed-spend-ledger.json');
  const names = [notes, reflections, messages];
  const docs = [
    f.putPath(join(f.root, 'brain/notes/note.md'), 'A synthetic note'),
    f.putPath(join(f.root, 'brain/reflections/entry.md'), 'A synthetic reflection'),
  ];
  mkdirSync(join(f.root, 'projects/codex'), { recursive: true });
  const runtime = {
    schemaVersion: 1, agents: [{ id: 'finch', memoryPath: 'silos/finch/memory' }],
    sessionRoots: [{ id: 'sessions', runtime: 'codex', path: 'projects/codex' }],
    index: {
      collections: { brain: notes, reflections, messages },
      sources: [
        { id: 'notes', role: 'brain', path: 'brain/notes' },
        { id: 'reflections', role: 'reflections', path: 'brain/reflections' },
        { id: 'sessions', role: 'messages', sessionRoot: 'sessions' },
      ],
    },
  };
  const selector = join(f.root, 'runtime.json');
  const save = (raw: unknown = runtime) => f.putPath(selector, JSON.stringify(raw));
  save();
  const registry = () => loadWorkspaceIndexRegistry(ws, selector);
  const binding = () => bindWorkspaceStoreTarget(registry(), endpoint);
  const ledger = (days = {}) => f.putPath(ledgerPath, JSON.stringify({
    schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: binding(), days,
  }) + '\n');
  function snapshot(path = f.root): unknown {
    const info = lstatSync(path);
    const entry = { mode: info.mode, ino: info.ino };
    if (info.isSymbolicLink()) return { ...entry, link: readlinkSync(path) };
    if (info.isDirectory()) return { ...entry, children: Object.fromEntries(
      readdirSync(path).sort().map(name => [name, snapshot(join(path, name))]),
    ) };
    return { ...entry, bytes: readFileSync(path).toString('base64') };
  }
  function child(options: {
    env?: NodeJS.ProcessEnv; collections?: string[]; aliases?: { alias_name: string; collection_name: string }[];
    points?: Point[]; aliasAfter?: number; aliasTarget?: string; pageSize?: number;
  } = {}) {
    const env = {
      ...f.env, BRAIN_RUNTIME_CONFIG: selector, QDRANT_URL: endpoint, EMBED_DIMENSIONS: '2',
      EMBED_PROVIDER: 'openai', EMBED_MODEL: 'fixture-embed', EMBED_QUERY_PREFIX: 'look: ', EMBED_DOCUMENT_PREFIX: 'ignored document: ',
      GEMINI_EMBED_USD_PER_1K_TOKENS: '10', AGENT_NAME: 'finch',
      FIXTURE_NOW: String(now), FIXTURE_INDEX: ws.indexDir, FIXTURE_COLLECTIONS: JSON.stringify(options.collections ?? names),
      FIXTURE_ALIASES: JSON.stringify(options.aliases ?? []), FIXTURE_POINTS: JSON.stringify(options.points ?? []),
      FIXTURE_ALIAS_AFTER: String(options.aliasAfter ?? 0), FIXTURE_ALIAS_TARGET: options.aliasTarget ?? notes,
      FIXTURE_PAGE_SIZE: String(options.pageSize ?? 64), ...options.env,
    };
    const runner = workspaceRouteChild(f.base, env, names, effects);
    renameSync(join(f.base, 'loader.mjs'), join(f.base, 'base-loader.mjs'));
    writeFileSync(join(f.base, 'loader.mjs'), loader);
    writeFileSync(join(f.base, 'provider.mjs'), provider);
    writeFileSync(join(f.base, 'store.mjs'), store);
    const shell = (...args: string[]) => {
      const stdout = join(f.base, 'shell-out');
      const stderr = join(f.base, 'shell-err');
      const probes = join(f.base, 'shell-probes');
      writeFileSync(probes, '');
      // The shell launches the actual CLI in workspace mode. Stub every legacy probe.
      const bin = join(f.base, 'bin');
      mkdirSync(bin, { recursive: true });
      const commands = {
        curl: 'printf "passed\\n"',
        docker: 'printf "fixture /qdrant/storage ext4\\n"',
        systemctl: 'printf "active\\n"',
        journalctl: 'printf "Indexed: fixture\\n"',
        python3: 'case "$*" in *points_count*) printf "1\\n";; *) printf "green\\n";; esac',
        date: 'printf "1700000000\\n"',
      };
      for (const [name, command] of Object.entries(commands)) {
        writeFileSync(join(bin, name), '#!/bin/bash\nprintf "%s\\n" "${0##*/} $*" >> "$FIXTURE_PROBES"\n' + command + '\n',
          { mode: 0o700 });
      }
      const result = spawnSync('/bin/bash', ['-c', 'exec /bin/bash "$@" > "$FIXTURE_STDOUT" 2> "$FIXTURE_STDERR"', 'health', 'scripts/health-check.sh', ...args], {
        stdio: 'ignore', timeout: 8000,
        env: {
          ...env, PATH: bin + ':' + process.env.PATH, TMPDIR: f.base, TSX_DISABLE_CACHE: '1',
          NODE_OPTIONS: '--import=' + join(f.base, 'preload.mjs'), FIXTURE_DIR: f.base, FIXTURE_MODE: 'compare',
          FIXTURE_REPO_URL: pathToFileURL(process.cwd() + '/').href,
          FIXTURE_TSX_DIST: pathToFileURL(realpathSync('node_modules/tsx/dist') + '/').href,
          FIXTURE_EFFECTS: 'true', FIXTURE_STDOUT: stdout, FIXTURE_STDERR: stderr, FIXTURE_PROBES: probes,
        },
      });
      if (result.error) throw result.error;
      return { status: result.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8'),
        probes: readFileSync(probes, 'utf8') };
    };
    return { run: (args: string[], mode: 'compare' | 'apply' | 'legacy' = 'compare') =>
      runner.run(['cli/index.ts', ...args], { mode }), journal: runner.journal, shell };
  }
  return { f, ws, now, names, docs, runtime, registry, binding, save, ledger, ledgerPath, snapshot, child };
}

