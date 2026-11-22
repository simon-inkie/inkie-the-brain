import { createRequire } from 'node:module';
import type { WorkspaceExecutionDependencies } from '../../core/indexer/workspace-execution.js';
import type { WorkspaceStoreTarget } from '../../core/workspace-collection.js';
import type { Workspace } from '../../core/workspace.js';
import { caughtFailure, day } from './workspace-pdf-receipts.js';
import { installPdfPreload, type Fault } from './workspace-pdf-preload.js';
import { fileTransport, guardedFetch, pinnedHttp, type DisposableEndpoint, type StoreRequest } from './workspace-pdf-transport.js';

export interface PdfChildConfig {
  tag: string;
  collection: string;
  endpoint: DisposableEndpoint;
  fakeFile?: string;
  route: 'watcher' | 'reindex' | 'reader';
  pause?: 'caught' | 'kill';
  failSecond?: boolean;
  fault?: Fault;
  incomplete?: boolean;
}

interface Command {
  tag: string;
  action: 'trigger' | 'stop' | 'release-ack' | 'release-close' | 'abort';
}

const config: PdfChildConfig = JSON.parse(process.argv[2]);
if (!process.send || !process.connected || (!config.fakeFile && (config.fault || config.incomplete)))
  throw new Error('3E entry requires fixture IPC and restricts faults to offline stores');

function event(name: string, data?: unknown) {
  return new Promise<void>((resolve, reject) => {
    process.send!({ tag: config.tag, name, data }, error => error ? reject(error) : resolve());
  });
}
function record(name: string, data?: unknown) {
  void event(name, data).catch(error => {
    process.exitCode = 1;
    console.error(error);
  });
}
function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const trigger = latch();
const stop = latch();
const ackRelease = latch();
const closeRelease = latch();
let aborted = false;
function abort() {
  aborted = true;
  trigger.release();
  stop.release();
  ackRelease.release();
  closeRelease.release();
}
process.on('disconnect', abort);
process.on('message', (message: Command) => {
  if (message.tag !== config.tag) return;
  switch (message.action) {
    case 'trigger': trigger.release(); break;
    case 'stop': stop.release(); break;
    case 'release-ack': ackRelease.release(); break;
    case 'release-close': closeRelease.release(); break;
    case 'abort': abort(); break;
  }
});

const failure = (error: unknown) => ({
  message: (error as Error).message, code: (error as NodeJS.ErrnoException).code,
});

async function run() {
  installPdfPreload(config.fault);
  const transport = config.fakeFile ? fileTransport(config.fakeFile, config.incomplete) : pinnedHttp(config.endpoint);
  const upserts: { request: StoreRequest; status: string }[] = [];
  globalThis.fetch = guardedFetch(config.endpoint.origin, [config.collection],
    config.route === 'reader' ? 'reader' : 'watcher', async (url, init, request) => {
      const response = await transport(url, init, request);
      if (request.method === 'PUT') {
        const receipt = { request, status: (await response.clone().json()).result.status };
        upserts.push(receipt);
        record('store-response', receipt);
      }
      return response;
    }, request => record('store-request', request));

  const { openWorkspaceQdrant } = await import('../../core/qdrant/workspace-read.js');
  const { loadWorkspace } = await import('../../core/workspace.js');
  const { observePdfState } = await import('./workspace-pdf-state.js');
  if (config.route === 'reader') {
    const ws = loadWorkspace(process.env)!;
    const client = await openWorkspaceQdrant({ qdrantUrl: config.endpoint.origin, collections: [config.collection] });
    const page = await client.scroll(config.collection, { limit: 100, with_payload: true, with_vector: true, consistency: 'all' });
    if (page.next_page_offset != null) throw new Error('3E fixture readback exceeded bound');
    const points = page.points.map(({ id, payload, vector }) => {
      if (typeof id !== 'string' || !payload || !Array.isArray(vector) ||
          vector.length !== 2 || vector.some(value => typeof value !== 'number'))
        throw new Error('3E invalid readback point');
      return { id, payload, vector };
    });
    await event('reader', { state: observePdfState(ws), points });
    return;
  }

  const { handleWorkspaceIndexEntrypoint } = await import('../../core/indexer/workspace-plan.js');
  const { workspaceWriteAdapter } = await import('../../core/qdrant/workspace-write.js');
  const { readWorkspaceLedger } = await import('../../core/embedder/workspace-ledger.js');
  const { spend } = await import('./workspace-asset-fixture.js');
  const require = createRequire(import.meta.url);
  let workspace: Workspace;
  let target: WorkspaceStoreTarget;
  let expectedFailure = false;
  let firstAck = false;
  const deps: WorkspaceExecutionDependencies = {
    async openStore(binding, apiKey) {
      workspace ??= loadWorkspace(process.env)!;
      if (apiKey || binding.qdrantUrl !== config.endpoint.origin ||
          binding.collections.length !== 1 || binding.collections[0] !== config.collection)
        throw new Error('3E child store binding refused');
      target = binding;
      const client = await openWorkspaceQdrant(binding);
      if (config.fault === 'reuse') {
        Object.assign(globalThis, {
          async __fixtureForbiddenReuse(collection: string, unit: { payload: { contentHash: string } }) {
            const { points } = await client.scroll(collection, {
              limit: 5, filter: { must: [{ key: 'contentHash', match: { value: unit.payload.contentHash } }] },
              with_payload: true, with_vector: true, consistency: 'all',
            });
            record('forbidden-reuse', points);
            return points[0]?.vector;
          },
        });
      }
      const store = workspaceWriteAdapter(client, binding);
      return {
        ...store,
        async validateTarget(...args) {
          if (expectedFailure) throw new Error(caughtFailure);
          await store.validateTarget(...args);
        },
        async upsert(collection, points) {
          await store.upsert(collection, points);
          const ack = upserts.at(-1);
          if (!ack) throw new Error('3E missing SDK receipt');
          await event('adapter-resolved', { collection, ids: points.map(p => p.id), ...ack });
          firstAck ||= ack.status === 'completed';
          if (config.pause && upserts.length === 1) {
            await event('ack-paused', { status: ack.status, state: observePdfState(workspace) });
            await ackRelease.wait;
            // This fence lies outside ingest's upsert exception handler. The first write already settled.
            expectedFailure = config.pause === 'caught';
          }
        },
      };
    },
    providerOptions() {
      const before = readWorkspaceLedger(workspace, target).days[day]?.calls ?? 0;
      return {
        media: {
          dimensions: 2, supports: mime => mime === 'application/pdf',
          async embedMedia() { throw new Error('3E paid media must use the reserved provider path'); },
        },
        spend: {
          ...spend,
          createProvider() {
            const provider = require('./workspace-pdf-provider.ts') as typeof import('./workspace-pdf-provider.js');
            record('provider-evaluation');
            record('provider-construction');
            return provider.fakeProvider(workspace, target, before, !!config.failSecond, record, () => firstAck);
          },
        },
      };
    },
  };

  if (config.route === 'reindex') {
    const { workspaceExecutionDependencies } = await import('../../core/indexer/workspace-execution.js');
    Object.assign(workspaceExecutionDependencies, deps);
    process.argv.splice(2, process.argv.length - 2, 'reindex', '--apply', '--spend');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); log(line); };
    try {
      await import('../../cli/index.js');
    } finally {
      console.log = log;
    }
    if (process.exitCode || lines.length !== 1) throw new Error('3E CLI reindex did not emit one result');
    await event('reindex', JSON.parse(lines[0]));
    return;
  }

  const { startWorkspaceWatcher } = await import('../../daemon/workspace-watcher.js');
  const { observeWorkspaceWatchRoot } = await import('../../daemon/workspace-watch-evidence.js');
  let flush!: () => Promise<void>;
  let subscribed = false;
  await handleWorkspaceIndexEntrypoint('watcher', ['--apply', '--spend'], async (ws, registry, route, readRegistry) => {
    if (route.kind !== 'apply') throw new Error('3E watcher apply was not selected');
    workspace = ws;
    const handle = await startWorkspaceWatcher(ws, registry, route.spend, readRegistry, {
      ...deps,
      observeRoot: observeWorkspaceWatchRoot,
      report: result => record('watcher-report', result),
      clock: () => performance.now(),
      limits: { maxUnlinksPerBurst: 2, maxIdsPerDelete: 4, maxIdsPerWindow: 8, windowMs: 5000, deleteTimeoutMs: 50 },
      async subscribe(_ws, _roots, handlers) {
        subscribed = true;
        flush = async () => {
          handlers.ready();
          record('flush-entered');
          await handlers.flush();
        };
        return async () => {
          record('close-started');
          await closeRelease.wait;
          subscribed = false;
          await event('subscription-closed');
        };
      },
    });
    if (handle.status !== 'watching') throw new Error('3E watcher did not subscribe');
    await event('ready');
    await trigger.wait;
    const settlement = aborted ? undefined : flush().then(
      () => ({ status: 'fulfilled' }),
      error => ({ status: 'rejected', ...failure(error) }),
    );
    await stop.wait;
    const outcome = await settlement ?? { status: 'aborted' };
    await event('flush-settled', outcome);
    const closing = handle.close();
    if (config.fault !== 'close') await closing;
    await event('terminal', { ...outcome, subscriptionClosed: !subscribed });
    await closing;
  });
}

try {
  await run();
} catch (error) {
  const refusal = failure(error);
  if (refusal.code !== 'WORKSPACE_LOCK_BUSY' || !process.connected) process.exitCode = 1;
  if (process.connected) await event('entry-refused', refusal);
} finally {
  if (process.connected) process.disconnect();
}
