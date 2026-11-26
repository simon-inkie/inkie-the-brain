import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_LEDGER_LEAF, type WorkspaceSpendLedger } from '../../core/embedder/workspace-ledger.js';
import { WORKSPACE_RESERVATION_LOCK, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { fixture } from './fixtures.js';
import { workspaceRouteChild } from './workspace-routes-fixture.js';

export const providerOrder = ['evaluate', 'construct', 'embed'];
export const collections = ['fixture-notes', 'fixture-zulu'];
export const fictionalKey = 'synthetic-credential-ledger-test';
export const qdrantUrl = 'https://store.fixture.invalid/base';
export const reindex = ['cli/index.ts', 'reindex', '--apply'];
export const provision = ['test/workspace/workspace-ledger-entry.ts'];
export const apply = [...provision, '--apply'];

const effects = String.raw`
import fs from 'node:fs';
import { basename, join } from 'node:path';

const { FIXTURE_INDEX: index, FIXTURE_FAULT: fault } = process.env;
const raw = { ...fs };
const log = entry => recordWorkspaceFixture('effects', entry);
const ledger = join(index, 'embed-spend-ledger.json');
const stagePrefix = '.workspace-';
let published = false;
const error = code => Object.assign(new Error('fixture: ' + code), { code });
const describe = path => {
  if (typeof path === 'number') return raw.readlinkSync('/proc/self/fd/' + path);
  return path.replace(/^\/proc\/self\/fd\/(\d+)(?=\/|$)/, (_, fd) => raw.readlinkSync('/proc/self/fd/' + fd));
};
const file = path => path === index ? 'index' : basename(path);
const isStage = path => file(path).startsWith(stagePrefix);
const relevant = path => path === index || path.startsWith(index + '/');
const replaceStage = path => {
  raw.renameSync(path, join(index, 'displaced-stage'));
  raw.writeFileSync(path, 'foreign stage bytes', { mode: 0o600 });
  log({ operation: 'replace-stage', name: file(path), inode: raw.lstatSync(path).ino });
};
if (process.env.FIXTURE_UID === 'true') log({ operation: 'identity', uid: process.geteuid() });

fs.openSync = (path, flags, ...rest) => {
  const name = describe(path);
  const create = typeof flags === 'number' && !!(flags & fs.constants.O_CREAT);
  const track = name === ledger || create && relevant(name) || name === join(process.env.WORKSPACE_ROOT, 'runtime.json');
  if (!track) return raw.openSync(path, flags, ...rest);
  try {
    const fd = raw.openSync(path, flags, ...rest);
    const { ino, mode } = raw.fstatSync(fd);
    log({ operation: create ? 'create' : 'open', name: file(name), flags, mode: mode & 0o777, inode: ino });
    return fd;
  } catch (cause) {
    log({ operation: 'open-failed', name: file(name), code: cause.code });
    throw cause;
  }
};
fs.mkdirSync = (path, ...rest) => {
  const name = describe(path);
  if (name.startsWith(process.env.WORKSPACE_ROOT + '/')) log({ operation: 'mkdir', name: file(name) });
  return raw.mkdirSync(path, ...rest);
};
fs.writeSync = (fd, ...rest) => {
  const name = describe(fd);
  if (relevant(name)) log({ operation: 'write', name: file(name) });
  return raw.writeSync(fd, ...rest);
};
fs.fsyncSync = fd => {
  const name = describe(fd);
  if (relevant(name)) log({ operation: 'sync', name: file(name), published });
  if (isStage(name) && fault === 'stage-sync') throw error('EOPNOTSUPP');
  if (name === index && published && fault === 'directory-sync' && !failedDirectorySync) {
    failedDirectorySync = true;
    throw error('EIO');
  }
  raw.fsyncSync(fd);
  if (isStage(name) && fault === 'stage-before-link') replaceStage(name);
};
let failedDirectorySync = false;
function beforePublication(method, stage, destination) {
  const name = describe(destination);
  if (name === ledger && process.env.FIXTURE_MODE === 'provision') {
    log({ operation: method, name: file(name), source: describe(stage) });
    if (method === 'link' && fault === 'link') throw error('EOPNOTSUPP');
    if (fault === 'appearing-destination') {
      raw.writeFileSync(destination, 'arriving ledger bytes');
      log({ operation: 'destination-arrived', inode: raw.lstatSync(destination).ino });
    }
    return true;
  }
  return false;
}
fs.linkSync = (stage, destination) => {
  const isLedger = beforePublication('link', stage, destination);
  raw.linkSync(stage, destination);
  if (isLedger) {
    published = true;
    if (fault === 'stage-after-link') replaceStage(describe(stage));
  }
};
fs.renameSync = (from, to) => {
  const name = describe(to);
  if (!beforePublication('rename', from, to) && relevant(name)) log({ operation: 'rename', name: file(name) });
  return raw.renameSync(from, to);
};
fs.unlinkSync = path => {
  const name = describe(path);
  if (relevant(name)) log({ operation: 'unlink', name: file(name) });
  return raw.unlinkSync(path);
};
`;

const store = String.raw`
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
const { FIXTURE_INDEX: index, FIXTURE_POINTS: pointsPath, FIXTURE_DIR: dir } = process.env;
const log = (operation, details) => recordWorkspaceFixture('store', { operation, ...details });
const points = () => JSON.parse(readFileSync(pointsPath, 'utf8'));
log('evaluate');
export class QdrantClient {
  constructor({ url, prefix, port, apiKey }) { log('construct', { url, prefix, port, apiKey }); }
  async getCollections() {
    log('getCollections', {
      writer: existsSync(join(index, 'workspace-writer.lock')),
      reservation: existsSync(join(index, 'embed-spend-ledger.json.lock')),
    });
    recordWorkspaceFixture('effects', { operation: 'target-read' });
    if (process.env.FIXTURE_PAUSE === 'true') {
      const release = join(dir, 'release-target-read');
      const deadline = performance.now() + 5000;
      while (!existsSync(release)) {
        if (performance.now() >= deadline) throw new Error('target-read latch expired');
        await delay(10);
      }
    }
    const names = JSON.parse(process.env.FIXTURE_COLLECTIONS);
    return { collections: names.map(name => ({ name })) };
  }
  getAliases() { log('getAliases'); return { aliases: JSON.parse(process.env.FIXTURE_ALIASES) }; }
  scroll(collection, { filter }) {
    const [{ key, match }] = filter.must;
    if (key !== 'source') throw new Error('Unexpected fixture scroll filter');
    log('scroll', { collection, source: match.value });
    return { points: points().filter(point => point.payload.collection === collection && point.payload.source === match.value) };
  }
  upsert(collection, { points: incoming }) {
    log('upsert', { collection, ids: incoming.map(point => point.id) });
    writeFileSync(pointsPath, JSON.stringify([...points(), ...incoming]));
    return { status: 'completed' };
  }
  createCollection() { log('createCollection'); throw new Error('Unexpected collection allocation'); }
  delete() { log('delete'); throw new Error('Unexpected point deletion'); }
}
`;

const provider = String.raw`
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const index = process.env.FIXTURE_INDEX;
function log(operation, details) {
  const path = join(index, 'embed-spend-ledger.json');
  const days = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).days : {};
  recordWorkspaceFixture('provider', {
    operation, days, writer: existsSync(join(index, 'workspace-writer.lock')),
    reservation: existsSync(join(index, 'embed-spend-ledger.json.lock')), ...details,
  });
  recordWorkspaceFixture('effects', { operation: 'provider-' + operation });
}
log('evaluate');
export function createProvider() {
  log('construct');
  return {
    async embed(input, task) {
      log('embed', { input, task });
      if (process.env.FIXTURE_PROVIDER === 'unknown') throw new Error('fixture provider settlement unknown');
      return process.env.FIXTURE_PROVIDER === 'settled-invalid' ? [1] : [1, 0];
    },
  };
}
`;

export function ledgerRouteFixture() {
  const f = fixture();
  const ws = f.ws();
  const points = join(f.base, 'points.json');
  const runtime = join(f.root, 'runtime.json');
  const envFile = join(f.root, 'fixture.env');
  const ledger = join(ws.indexDir, WORKSPACE_LEDGER_LEAF);
  const writer = join(ws.indexDir, WORKSPACE_WRITER_LOCK);
  const reservation = join(ws.indexDir, WORKSPACE_RESERVATION_LOCK);
  const binding = { qdrantUrl, collections };
  const empty: WorkspaceSpendLedger = { schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: binding, days: {} };
  const raw = (value: unknown) => JSON.stringify(value) + '\n';
  const note = (name: string, input: string) => f.putPath(join(f.root, 'brain/notes', name + '.md'), input);
  const setRegistry = (later = collections[1]) => f.putPath(runtime, raw({
    schemaVersion: 1,
    index: {
      collections: { brain: collections[0], observations: later },
      sources: [
        { id: 'later', role: 'observations', path: 'silos/observations' },
        { id: 'notes', role: 'brain', path: 'brain/notes' },
      ],
    },
  }));
  f.manifest.externalReadOnlyEnv.push('BRAIN_ENV_FILE');
  f.save();
  f.putPath(envFile, 'QDRANT_URL=HTTPS://STORE.FIXTURE.INVALID:443/base///\nQDRANT_API_KEY=' + fictionalKey + '\n');
  mkdirSync(join(f.root, 'silos/observations'), { recursive: true });
  setRegistry();
  note('a', 'Seed');
  writeFileSync(points, '[]');
  let sequence = 0;
  function child() {
    const dir = join(f.base, 'child-' + ++sequence);
    mkdirSync(dir);
    const branch = workspaceRouteChild(dir, {
      ...f.env, BRAIN_RUNTIME_CONFIG: 'runtime.json', BRAIN_ENV_FILE: envFile,
      EMBED_DRY_RUN: 'false', EMBED_DIMENSIONS: '2', GEMINI_EMBED_USD_PER_1K_TOKENS: '125',
      GEMINI_API_KEY: 'fixture-embedding-key',
      FIXTURE_INDEX: ws.indexDir, FIXTURE_POINTS: points, FIXTURE_COLLECTIONS: JSON.stringify(collections),
      FIXTURE_ALIASES: '[]',
    }, collections, effects);
    writeFileSync(join(dir, 'store.mjs'), store);
    writeFileSync(join(dir, 'provider.mjs'), provider);
    return { ...branch, release: () => writeFileSync(join(dir, 'release-target-read'), '') };
  }
  function snapshot(root = ws.indexDir): Record<string, unknown> | null {
    if (!existsSync(root)) return null;
    return Object.fromEntries(readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      .map(entry => {
        const path = join(root, entry.name);
        const { ino, mode } = lstatSync(path);
        const data: unknown = entry.isDirectory() ? snapshot(path) : entry.isSymbolicLink() ? readlinkSync(path)
          : (mode & 0o400) === 0 ? null : readFileSync(path, 'utf8');
        return [entry.name, { ino, mode, data }];
      }));
  }
  return {
    f, ws, points, runtime, envFile, ledger, writer, reservation, binding, empty, raw, note, setRegistry, child, snapshot,
    seed: (value: unknown = empty) => f.putPath(ledger, raw(value)),
    ledgerBytes: () => readFileSync(ledger, 'utf8'),
    readLedger: () => JSON.parse(readFileSync(ledger, 'utf8')) as WorkspaceSpendLedger,
  };
}
