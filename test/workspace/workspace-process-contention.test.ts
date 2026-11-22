import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { WORKSPACE_LEDGER_LEAF, type WorkspaceSpendLedger } from '../../core/embedder/workspace-ledger.js';
import { WORKSPACE_RESERVATION_LOCK, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { fixture } from './fixtures.js';

const commands = {
  CLI: ['cli/index.ts', 'reindex', '--apply', '--spend'],
  watcher: ['daemon/watcher.ts', '--apply', '--spend'],
};
type Route = keyof typeof commands;
type Attempt = 'winner' | 'contender' | 'retry';
type ProcessResult = { status: number | null; stdout: string; stderr: string };
type ProcessExit = { status: number | null; signal: NodeJS.Signals | null; error?: Error };
const collection = 'fixture-notes';
const endpoint = 'https://store.fixture.invalid';
const writerWaitMs = 30_000;

function writeAdapters(dir: string) {
  // Match only the adapter imports. Any fallback to a live runtime fails closed.
  const loader = join(dir, 'contention-loader.mjs');
  writeFileSync(loader, String.raw`
export function resolve(specifier, context, nextResolve) {
  const substitutes = {
    '@qdrant/js-client-rest': 'store.mjs',
    'chokidar': 'watch-events.mjs',
  };
  const fake = substitutes[specifier] ??
    (/^\.\/provider\.[jt]s$/.test(specifier) && context.parentURL?.endsWith('/embedder/workspace-provider.ts')
      ? 'provider.mjs' : undefined);
  if (fake) return { url: new URL(fake, import.meta.url).href, shortCircuit: true };
  const tsxBootstrap = specifier === 'node:net' && context.parentURL?.includes('/node_modules/tsx/');
  if (!tsxBootstrap && /qdrant\/js-client|genai|\/provider\.[jt]s$|legacy-(index|watcher)|^(node:)?(http2?|https|net|tls|dns|dgram)$/.test(specifier))
    throw new Error('FORBIDDEN_RUNTIME_IMPORT: ' + specifier);
  return nextResolve(specifier, context);
}
`);
  const bootstrap = join(dir, 'contention-bootstrap.mjs');
  writeFileSync(bootstrap, `globalThis.fetch = () => { throw new Error('FORBIDDEN_FIXTURE_FETCH'); };\n`);
  writeFileSync(join(dir, 'watch-events.mjs'), `
export function watch() {
  return {
    on(event, handler) {
      if (event === 'ready') queueMicrotask(handler);
    },
    async close() {},
  };
}
`);
  writeFileSync(join(dir, 'store.mjs'), `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { FIXTURE_DIR: dir, FIXTURE_ATTEMPT: attempt } = process.env;
const pointsFile = join(dir, 'points.json');
const readPoints = () => JSON.parse(readFileSync(pointsFile, 'utf8'));
const preflight = operation => appendFileSync(join(dir, attempt + '.target-reads'), operation + '\\n');
const log = (operation, details) =>
  appendFileSync(join(dir, 'store.jsonl'), JSON.stringify({ attempt, operation, ...details }) + '\\n');

export class QdrantClient {
  getCollections() {
    preflight('getCollections');
    return { collections: [{ name: ${JSON.stringify(collection)} }] };
  }
  getAliases() {
    preflight('getAliases');
    return { aliases: [] };
  }
  scroll(collection, { filter }) {
    const [{ key, match }] = filter.must;
    if (key !== 'source') throw new Error('Unexpected fixture scroll filter');
    log('scroll', { collection, source: match.value });
    return { points: Object.values(readPoints()).filter(point =>
      point.payload.collection === collection && point.payload.source === match.value) };
  }
  upsert(collection, { points }) {
    log('upsert', { collection, ids: points.map(point => point.id) });
    const stored = readPoints();
    for (const point of points) stored[point.id] = point;
    writeFileSync(pointsFile, JSON.stringify(stored));
    return { status: 'completed' };
  }
  delete(collection) {
    log('delete', { collection });
    throw new Error('Unexpected fixture delete');
  }
}
`);
  writeFileSync(join(dir, 'provider.mjs'), `
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const { FIXTURE_DIR: dir, FIXTURE_ATTEMPT: attempt } = process.env;
const log = entry => appendFileSync(join(dir, 'provider.jsonl'), JSON.stringify({ attempt, ...entry }) + '\\n');
export function createProvider() {
  log({ operation: 'create' });
  return {
    async embed(input) {
      log({ operation: 'embed', input });
      if (attempt === 'winner' && input === 'Contended') {
        const release = join(dir, 'release');
        const deadline = performance.now() + 90_000;
        const marker = join(dir, 'held');
        writeFileSync(marker + '.tmp', String(process.pid));
        renameSync(marker + '.tmp', marker);
        while (!existsSync(release)) {
          if (performance.now() >= deadline) throw new Error('Fixture latch expired');
          await delay(25);
        }
      }
      return [1, 0];
    },
  };
}
`);
  return { loader, bootstrap };
}

function fingerprint(root: string) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isDirectory() ? 'directory' : fileHash(path)];
  }));
}

function fileHash(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function journal(path: string) {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

it.skipIf(process.platform !== 'linux').each([
  ['CLI', 'watcher'],
  ['watcher', 'CLI'],
] as const)('%s holds the writer lock while %s refuses, then retries', async (winner, loser) => {
  const f = fixture();
  const dir = join(f.base, 'control');
  const indexDir = f.ws().indexDir;
  const ledger = join(indexDir, WORKSPACE_LEDGER_LEAF);
  const writerLock = join(indexDir, WORKSPACE_WRITER_LOCK);
  const reservationLock = join(indexDir, WORKSPACE_RESERVATION_LOCK);
  const assetMap = join(indexDir, 'io-asset-index-state.json');
  const storeLog = join(dir, 'store.jsonl');
  const providerLog = join(dir, 'provider.jsonl');
  const points = join(dir, 'points.json');
  const held = join(dir, 'held');
  const children: { child: ChildProcess; done: Promise<ProcessExit> }[] = [];

  function launch(route: Route, attempt: Attempt, timeout = writerWaitMs) {
    const stdout = join(dir, attempt + '.stdout');
    const stderr = join(dir, attempt + '.stderr');
    const out = openSync(stdout, 'w');
    const err = openSync(stderr, 'w');
    try {
      // File descriptors for capture, with no piped stdio or child IPC.
      const child = spawn(process.execPath, [
        '--experimental-loader', loader, '--import', 'tsx', '--import', bootstrap, ...commands[route],
      ], {
        cwd: resolve('.'), stdio: ['ignore', out, err], timeout, killSignal: 'SIGKILL',
        env: {
          ...f.env, PATH: process.env.PATH, TSX_DISABLE_CACHE: '1',
          BRAIN_RUNTIME_CONFIG: 'runtime.json', FIXTURE_DIR: dir, FIXTURE_ATTEMPT: attempt,
          QDRANT_URL: endpoint, EMBED_DIMENSIONS: '2', GEMINI_EMBED_USD_PER_1K_TOKENS: '125',
        },
      });
      const done = new Promise<ProcessExit>(resolve => {
        let error: Error | undefined;
        child.once('error', cause => { error = cause; });
        child.once('close', (status, signal) => resolve({ status, signal, error }));
      });
      const run = {
        child, done, stderr: () => readFileSync(stderr, 'utf8'),
        async result(): Promise<ProcessResult> {
          const { status, signal, error } = await done;
          if (error) throw error;
          expect(signal, `${attempt} terminated before reporting a result: ${run.stderr()}`).toBeNull();
          return { status, stdout: readFileSync(stdout, 'utf8'), stderr: run.stderr() };
        },
      };
      children.push(run);
      return run;
    } finally {
      closeSync(out);
      closeSync(err);
    }
  }

  function snapshot() {
    return {
      workspace: fingerprint(f.root),
      storeCalls: fileHash(storeLog),
      points: fileHash(points),
      providerCalls: fileHash(providerLog),
    };
  }

  function expectSpend(calls: number, tokens: number) {
    const current: WorkspaceSpendLedger = JSON.parse(readFileSync(ledger, 'utf8'));
    // The test may cross midnight UTC.
    const total = Object.values(current.days).reduce((sum, day) => ({
      calls: sum.calls + day.calls, tokens: sum.tokens + day.tokens, costUsd: sum.costUsd + day.costUsd,
    }), { calls: 0, tokens: 0, costUsd: 0 });
    expect(total).toEqual({ calls, tokens, costUsd: tokens * 0.125 });
  }

  function expectComplete(result: ProcessResult, sources: number) {
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'complete',
      sources: Array.from({ length: sources }, () => ({ status: 'complete', acceptedUnits: 1 })),
    });
    expect(existsSync(writerLock)).toBe(false);
    expect(existsSync(reservationLock)).toBe(false);
  }

  mkdirSync(dir);
  mkdirSync(f.env.HOME!);
  const { loader, bootstrap } = writeAdapters(dir);
  try {
    f.putPath(join(f.root, 'runtime.json'), JSON.stringify({
      schemaVersion: 1,
      index: {
        collections: { brain: collection },
        sources: [{ id: 'notes', role: 'brain', path: 'brain/notes' }],
      },
    }));
    f.putPath(ledger, JSON.stringify({
      schemaVersion: 1, workspaceId: f.manifest.workspaceId,
      storeTarget: { qdrantUrl: endpoint, collections: [collection] }, days: {},
    }));
    writeFileSync(assetMap, '{"assets":{},"totalAssetsIndexed":0}\n');
    writeFileSync(points, '{}');
    writeFileSync(storeLog, '');
    writeFileSync(providerLog, '');
    f.putPath(join(f.root, 'brain/notes/a-seed.md'), 'Seed');
    f.putPath(join(f.root, 'brain/notes/b-contended.md'), 'Contended');

    const running = launch(winner, 'winner', 120_000);
    const deadline = performance.now() + writerWaitMs;
    while (!existsSync(held) && running.child.exitCode === null && running.child.signalCode === null &&
      performance.now() < deadline) await delay(25);
    expect(existsSync(held), `winner did not reach the latch: ${running.stderr()}`).toBe(true);
    expect(readFileSync(held, 'utf8')).toBe(String(running.child.pid));
    expect(existsSync(writerLock)).toBe(true);
    // The second reservation is already durable. The writer stays held through embedding and store ACK.
    expect(existsSync(reservationLock)).toBe(false);
    expectSpend(2, 4);
    expect(readdirSync(indexDir).filter(name => name.startsWith('workspace-source-'))).toHaveLength(1);
    const before = snapshot();

    const competing = launch(loser, 'contender');
    expect(competing.child.pid).not.toBe(running.child.pid);
    const refusal = await competing.result();
    expect(refusal.stderr, `losing process must report the writer contention refusal (exit ${refusal.status})`)
      .toContain('WORKSPACE_LOCK_BUSY: workspace-writer.lock already exists and requires reconciliation');
    expect(refusal.status).toBe(1);
    expect(refusal.stdout).toBe('');
    expect(snapshot()).toEqual(before);
    // Only the route's read-only target validation is allowed to reach the fake store.
    expect(readFileSync(join(dir, 'contender.target-reads'), 'utf8')).toBe('getCollections\ngetAliases\n');

    writeFileSync(join(dir, 'release'), '');
    expectComplete(await running.result(), 2);
    expectSpend(2, 4);

    // The refused route can reuse both checkpoints and charge once for new work.
    f.putPath(join(f.root, 'brain/notes/c-retry.md'), 'Retry');
    expectComplete(await launch(loser, 'retry').result(), 3);
    expectSpend(3, 6);
    expect(journal(providerLog)).toEqual([
      { attempt: 'winner', operation: 'create' },
      { attempt: 'winner', operation: 'embed', input: 'Seed' },
      { attempt: 'winner', operation: 'embed', input: 'Contended' },
      { attempt: 'retry', operation: 'create' },
      { attempt: 'retry', operation: 'embed', input: 'Retry' },
    ]);
    const mutations = journal(storeLog).filter(entry => entry.operation !== 'scroll');
    expect(mutations.map(({ attempt, operation }) => [attempt, operation])).toEqual([
      ['winner', 'upsert'], ['winner', 'upsert'], ['retry', 'upsert'],
    ]);
    expect(new Set(mutations.flatMap(entry => entry.ids)).size).toBe(3);
    expect(Object.keys(JSON.parse(readFileSync(points, 'utf8')))).toHaveLength(3);
  } finally {
    for (const { child } of children) child.kill('SIGKILL');
    await Promise.all(children.map(run => run.done));
    f.clean();
  }
}, 180_000);
