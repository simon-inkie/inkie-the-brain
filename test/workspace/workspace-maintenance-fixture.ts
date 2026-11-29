import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindWorkspaceStoreTarget } from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { fixture } from './fixtures.js';
import { workspaceRouteChild } from './workspace-routes-fixture.js';

const loader = String.raw`
import { resolve as baseResolve, load as baseLoad } from './base-loader.mjs';
const repo = process.env.FIXTURE_REPO_URL;
const legacy = process.env.FIXTURE_LEGACY === 'true';
const plan = process.env.FIXTURE_MODE === 'plan';

export async function resolve(specifier, context, next) {
  if (legacy && specifier === '@google/genai')
    return { url: new URL('./no-provider.mjs', import.meta.url).href, shortCircuit: true };
  if (legacy && /provider\.(?:js|ts)$/.test(specifier)) return next(specifier, context);
  if (specifier === '@qdrant/js-client-rest' || /^(?:node:)?(?:http2?|https|net|tls|dns(?:\/promises)?|dgram|quic)$/.test(specifier))
    return baseResolve(specifier, context, next);
  const resolved = await next(specifier, context);
  const path = resolved.url.startsWith(repo) ? resolved.url.slice(repo.length) : '';
  if (legacy && /^(?:cli\/legacy-index|core\/(?:config|qdrant\/client|embedder\/[\w-]+))\.ts$/.test(path))
    return resolved;
  if (legacy && path === 'core/qdrant/write-gate.ts' &&
      ['cli/legacy-index.ts', 'core/qdrant/client.ts'].some(parent => context.parentURL === repo + parent)) return resolved;
  if (path === 'cli/workspace-index.ts' && process.env.FIXTURE_UNSUPPORTED === 'true')
    throw new Error('FORBIDDEN_RUNTIME_IMPORT: workspace operator');
  if (plan && ['cli/workspace-index.ts', 'core/workspace-lock.ts', 'core/embedder/workspace-ledger.ts'].includes(path))
    return resolved;
  return baseResolve(specifier, context, async () => resolved);
}

export async function load(url, context, next) {
  const loaded = await baseLoad(url, context, next);
  if (url === repo + 'core/embedder/workspace-provider.ts')
    return { ...loaded, source: 'recordWorkspaceFixture("provider", { operation: "evaluate-options" });\n' + loaded.source };
  if (url === repo + 'core/qdrant/workspace-write.ts')
    return { ...loaded, source: 'recordWorkspaceFixture("runtime", { adapter: "write" });\n' + loaded.source };
  if (url !== repo + 'cli/workspace-scaffold.ts' || !process.env.FIXTURE_TEMPLATES) return loaded;
  const source = String(loaded.source).replace(/new URL\((?:"|')\.\.\/templates(?:"|'),\s*import\.meta\.url\)/,
    'new URL(' + JSON.stringify(process.env.FIXTURE_TEMPLATES) + ')');
  if (source === String(loaded.source)) throw new Error('fixture template redirect did not activate');
  return { ...loaded, source };
}
`;

const effects = String.raw`
import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
const raw = { ...fs };
const root = process.env.WORKSPACE_ROOT;
const external = process.env.FIXTURE_EXTERNAL;
const latch = JSON.parse(process.env.FIXTURE_LATCH || 'null');
const describe = path => (typeof path === 'number' ? '/proc/self/fd/' + path : String(path))
  .replace(/^\/proc\/self\/fd\/(\d+)(?=\/|$)/, (_, fd) => raw.readlinkSync('/proc/self/fd/' + fd));
const within = (parent, path) => parent && (path === parent || path.startsWith(parent + '/'));

if (process.env.FIXTURE_UNSUPPORTED === 'true') Object.defineProperty(process, 'platform', { value: 'darwin' });

function record(operation, path) {
  if (process.env.FIXTURE_LEGACY === 'true') return;
  const name = describe(path);
  const area = within(root, name) ? name.slice(root.length + 1) : name;
  recordWorkspaceFixture('effects', { operation, name: area });
  if (within(external, name)) throw new Error('FORBIDDEN_EXTERNAL_WRITE');
  if (process.env.FIXTURE_MODE === 'plan') throw new Error('FORBIDDEN_FS_MUTATION');
}
function releaseLatch(boundary, path) {
  if (!latch || latch.boundary !== boundary) return;
  if (boundary === 'writer' && basename(path) !== 'workspace-writer.lock') return;
  if (boundary === 'publish' && !String(path).endsWith('/OBSERVATION-PROMPT.md')) return;
  if (latch.replaceRoot) {
    const parent = dirname(latch.path);
    const moved = parent + '.substitute';
    raw.renameSync(parent, moved);
    raw.mkdirSync(parent);
    raw.renameSync(join(moved, basename(latch.path)), latch.path);
    raw.rmdirSync(moved);
  } else if (latch.replace) {
    const staged = latch.path + '.substitute';
    raw.writeFileSync(staged, latch.content);
    raw.renameSync(staged, latch.path);
  } else raw.writeFileSync(latch.path, latch.content);
  if (latch.also) raw.writeFileSync(latch.also.path, latch.also.content);
  recordWorkspaceFixture('runtime', boundary === 'publish'
    ? { latch: boundary, inode: raw.lstatSync(latch.path).ino } : { latch: boundary });
}
if (process.env.FIXTURE_MODE === 'apply') {
  for (const stem of [
    'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'fchmod', 'fchown', 'ftruncate', 'futimes',
    'lchmod', 'lchown', 'link', 'lutimes', 'mkdir', 'mkdtemp', 'rename', 'rm',
    'rmdir', 'symlink', 'truncate', 'unlink', 'utimes', 'write', 'writeFile', 'writev',
  ]) {
    const pathIndex = ['link', 'rename', 'symlink', 'copyFile', 'cp'].includes(stem) ? 1 : 0;
    for (const method of [stem, stem + 'Sync']) {
      if (!raw[method]) continue;
      fs[method] = (...args) => {
        record(method, args[pathIndex]);
        if (method === 'linkSync' || method === 'renameSync') releaseLatch('publish', args[pathIndex]);
        return raw[method](...args);
      };
    }
    if (fs.promises[stem]) {
      const method = fs.promises[stem];
      fs.promises[stem] = (...args) => {
        record('promises.' + stem, args[pathIndex]);
        return method(...args);
      };
    }
  }
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT |
    fs.constants.O_TRUNC | fs.constants.O_APPEND;
  const writing = flags => typeof flags === 'number' ? (flags & writeFlags) !== 0 : /[wa+]/.test(String(flags));
  for (const method of ['open', 'openSync']) {
    fs[method] = (path, flags, ...args) => {
      if (writing(flags)) {
        releaseLatch('writer', path);
        record(method, path);
      }
      return raw[method](path, flags, ...args);
    };
  }
  const open = fs.promises.open;
  fs.promises.open = async (path, flags, ...args) => {
    if (writing(flags)) record('promises.open', path);
    const handle = await open(path, flags, ...args);
    for (const method of ['appendFile', 'chmod', 'chown', 'truncate', 'utimes', 'write', 'writeFile', 'writev', 'createWriteStream']) {
      const original = handle[method].bind(handle);
      handle[method] = (...input) => { record('FileHandle.' + method, path); return original(...input); };
    }
    return handle;
  };
  fs.createWriteStream = (path, ...args) => { record('createWriteStream', path); return raw.createWriteStream(path, ...args); };
  fs.fsyncSync = fd => { record('fsyncSync', fd); return raw.fsyncSync(fd); };
}
`;

const provider = String.raw`
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const log = (operation, details) => recordWorkspaceFixture('provider', { operation, ...details });
log('evaluate');
export function createProvider(env) {
  log('construct');
  return { async embed(text, task) {
    const index = process.env.FIXTURE_INDEX;
    const ledger = JSON.parse(readFileSync(join(index, 'embed-spend-ledger.json'), 'utf8'));
    log('embed', { text, task, calls: Object.values(ledger.days).reduce((n, day) => n + day.calls, 0),
      writer: existsSync(join(index, 'workspace-writer.lock')) });
    return Array.from({ length: Number(env.EMBED_DIMENSIONS) }, (_, index) => index === 0 ? 1 : 0);
  } };
}
`;

const store = String.raw`
const log = (operation, details) => recordWorkspaceFixture('store', { operation, ...details });
log('evaluate');
const points = JSON.parse(process.env.FIXTURE_POINTS || '[]');
const names = JSON.parse(process.env.FIXTURE_COLLECTIONS || '[]');
const aliases = JSON.parse(process.env.FIXTURE_ALIASES || '[]');
const aliasAfter = Number(process.env.FIXTURE_ALIAS_AFTER);
const missingAfter = Number(process.env.FIXTURE_MISSING_AFTER);
let reads = 0;
export class QdrantClient {
  constructor() { log('construct'); }
  getCollections() {
    reads++;
    log('getCollections');
    const concrete = (aliasAfter && reads >= aliasAfter) || (missingAfter && reads >= missingAfter) ? names.slice(1) : names;
    return { collections: concrete.map(name => ({ name })) };
  }
  getAliases() {
    log('getAliases');
    return { aliases: aliasAfter && reads >= aliasAfter
      ? [{ alias_name: names[0], collection_name: 'fixture-alias-destination' }] : aliases };
  }
  scroll(collection, options) {
    log('scroll', { collection });
    return { points: points.filter(point => point.payload.collection === collection &&
      point.payload.source === options.filter.must[0].match.value), next_page_offset: null };
  }
  upsert(collection, { points: batch }) {
    log('upsert', { collection, batch });
    points.push(...batch);
    return { status: 'completed' };
  }
  delete(collection) { log('delete', { collection }); throw new Error('FORBIDDEN_STORE_DELETE'); }
}
`;

export function legacyInitChild(home: string, args: string[]) {
  const child = workspaceRouteChild(home, { HOME: home, FIXTURE_LEGACY: 'true' }, [], effects);
  installMocks(home);
  return child.run(['cli/index.ts', ...args], { mode: 'apply' });
}

function installMocks(dir: string) {
  const hook = join(dir, 'loader.mjs');
  renameSync(hook, join(dir, 'base-loader.mjs'));
  writeFileSync(hook, loader);
  writeFileSync(join(dir, 'provider.mjs'), provider);
  writeFileSync(join(dir, 'store.mjs'), store);
  writeFileSync(join(dir, 'no-provider.mjs'), 'export class GoogleGenAI { constructor() { throw new Error("FORBIDDEN_PROVIDER"); } }\n');
}

export const initialCollection = 'fixture-sessions';
export const otherCollection = 'fixture-other-sessions';
export const endpoint = 'https://store.fixture.invalid/base';

export function transcript(runtime: 'claude' | 'codex', text: string, initial = false) {
  const timestamp = '2026-01-05T00:00:00Z';
  const records = runtime === 'claude' ? [
    { type: 'user', agentId: 'finch', timestamp, uuid: text + '-u', message: { role: 'user', content: text } },
    { type: 'assistant', agentId: 'finch', timestamp, uuid: text + '-a', message: { role: 'assistant', content: 'Fixture response.' } },
  ] : [
    ...(initial ? [{ type: 'session_meta', payload: { id: 'session', agentId: 'finch' } }] : []),
    { type: 'response_item', timestamp, payload: { type: 'message', role: 'user',
      content: [{ type: 'input_text', text }] } },
  ];
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

export function maintenanceFixture() {
  const f = fixture();
  const workspace = f.ws();
  const dir = join(f.base, 'harness');
  const templateDir = join(f.base, 'template-pack');
  cpSync(resolve('templates'), templateDir, { recursive: true });
  mkdirSync(dir);
  const external = join(f.base, 'external');
  const sources = {
    claude: f.putPath(join(external, 'session.jsonl'), transcript('claude', 'First synthetic entry')),
    codex: f.putPath(join(f.root, 'projects/codex/2026/01/05/session.jsonl'), transcript('codex', 'First synthetic entry', true)),
  };
  f.manifest.externalReadOnlyEnv.push('EXTERNAL_SESSIONS');
  f.save();
  const registry = {
    schemaVersion: 1, agents: [{ id: 'finch', memoryPath: 'silos/finch/memory' }, { id: 'tern', memoryPath: 'silos/tern/memory' }],
    sessionRoots: [
      { id: 'external-claude', runtime: 'claude', externalEnv: 'EXTERNAL_SESSIONS' },
      { id: 'local-codex', runtime: 'codex', path: 'projects/codex' },
    ],
    index: { collections: { messages: initialCollection }, sources: [
      { id: 'claude-sessions', role: 'messages', sessionRoot: 'external-claude' },
      { id: 'codex-sessions', role: 'messages', sessionRoot: 'local-codex' },
    ] },
  };
  const config = f.putPath(join(f.root, 'runtime.json'), JSON.stringify(registry));
  Object.assign(f.env, { BRAIN_RUNTIME_CONFIG: config, EXTERNAL_SESSIONS: external, EMBED_DIMENSIONS: '2',
    EMBED_DAILY_HARD_CAP_USD: '10', QDRANT_URL: endpoint, GEMINI_API_KEY: 'fixture-embedding-key',
    FIXTURE_EXTERNAL: external, FIXTURE_INDEX: workspace.indexDir });
  const ledgerPath = join(workspace.indexDir, 'embed-spend-ledger.json');
  function provisionFixtureLedger() {
    const target = bindWorkspaceStoreTarget(loadWorkspaceIndexRegistry(f.ws(), config), f.env.QDRANT_URL!);
    f.putPath(ledgerPath, JSON.stringify({ schemaVersion: 1, workspaceId: workspace.workspaceId, storeTarget: target, days: {} }));
  }
  const points: unknown[] = [];
  function run(args: string[], options: { entry?: string; offline?: boolean; realTemplates?: boolean; env?: NodeJS.ProcessEnv } = {}) {
    const child = workspaceRouteChild(dir, f.env, [], effects);
    installMocks(dir);
    const result = child.run([options.entry ?? 'cli/index.ts', ...args], {
      mode: options.offline ? 'plan' : 'apply',
      env: {
        FIXTURE_COLLECTIONS: JSON.stringify([initialCollection, otherCollection]),
        FIXTURE_POINTS: JSON.stringify(points),
        FIXTURE_TEMPLATES: options.realTemplates ? undefined : pathToFileURL(templateDir).href,
        ...options.env,
      },
    });
    const [calls, events, writes, runtime] = (['provider', 'store', 'effects', 'runtime'] as const).map(child.journal);
    for (const event of events) if (event.operation === 'upsert') points.push(...event.batch);
    return { ...result, calls, events, writes, runtime };
  }
  function snapshot(root = f.root): unknown {
    if (!existsSync(root)) return null;
    return readdirSync(root, { recursive: true }).map(String).sort().map(path => {
      const full = join(root, path);
      const entry = lstatSync(full);
      return [relative(root, full), entry.ino, entry.mode,
        entry.isFile() ? readFileSync(full).toString('base64') : entry.isSymbolicLink() ? readlinkSync(full) : null];
    });
  }
  return { ...f, sources, external, templateDir, registry, config, workspace, ledgerPath, points, run, snapshot, provisionFixtureLedger };
}
