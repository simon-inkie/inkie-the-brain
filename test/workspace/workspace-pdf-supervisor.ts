import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';
import type { PdfChildConfig } from './workspace-pdf-watcher-entry.js';
import type { PdfState } from './workspace-pdf-state.js';
import type { StoreRequest } from './workspace-pdf-transport.js';

interface ChildEvents {
  'entry-refused': { code?: string; message: string };
  'flush-settled': { status: string; code?: string; message?: string };
  terminal: ChildEvents['flush-settled'] & { subscriptionClosed: boolean };
  'ack-paused': { status: string; state: PdfState };
  'adapter-resolved': { collection: string; ids: string[]; status: string; request: StoreRequest };
  'fake-embed': { ordinal: number; pages: number; range: number[]; hash: string; ledger: unknown };
  'store-request': StoreRequest;
  reader: { state: PdfState; points: StoredPoint[] };
  reindex: unknown;
  'watcher-report': unknown;
  'forbidden-reuse': StoredPoint[];
  ready: undefined;
  'flush-entered': undefined;
  'subscription-closed': undefined;
  'close-started': undefined;
  'provider-evaluation': undefined;
  'provider-construction': undefined;
  'store-response': unknown;
}

type Message = { [K in keyof ChildEvents]: { tag: string; name: K; data: ChildEvents[K] } }[keyof ChildEvents];

export function spawnPdfChild(
  base: string, root: string, settings: Omit<PdfChildConfig, 'tag'>, atPause?: (data: ChildEvents['ack-paused']) => void,
) {
  const tag = randomUUID();
  const childDir = join(base, tag);
  const home = join(childDir, 'home');
  mkdirSync(home, { recursive: true });
  const evidenceRoot = process.env.S2_PDF_CHILD_EVIDENCE_DIR;
  const evidence = evidenceRoot ? join(evidenceRoot, tag) : childDir;
  if (evidenceRoot) mkdirSync(evidence);
  const journal = join(evidence, 'ipc.jsonl');
  const stderr = join(evidence, 'stderr');
  appendFileSync(stderr, '');
  const record = (entry: unknown) => appendFileSync(journal, JSON.stringify(entry) + '\n');
  record({ route: settings.route, offline: !!settings.fakeFile });
  const child = fork(fileURLToPath(new URL('./workspace-pdf-watcher-entry.ts', import.meta.url)),
    [JSON.stringify({ ...settings, tag })], {
      execArgv: ['--experimental-transform-types', '--import', new URL('./workspace-pdf-preload.ts', import.meta.url).href],
      env: {
        PATH: process.env.PATH, HOME: home, TMPDIR: childDir, XDG_CACHE_HOME: childDir,
        COREPACK_ENABLE_NETWORK: '0', WORKSPACE_ROOT: root, BRAIN_RUNTIME_CONFIG: 'runtime.json',
        QDRANT_URL: settings.endpoint.origin, EMBED_DIMENSIONS: '2',
        ...(settings.route !== 'reader' && { EMBED_DRY_RUN: 'false' }),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
  const messages: Message[] = [];
  let fault: unknown;
  function send(action: string) {
    if (child.connected) child.send({ tag, action }, error => { if (error) fault ??= error; });
  }
  child.stdout!.on('data', data => appendFileSync(join(childDir, 'stdout'), data));
  child.stderr!.on('data', data => appendFileSync(stderr, data));
  const watchdog = setTimeout(() => {
    fault ??= new Error(`3E watchdog expired; preserve ${childDir}`);
    send('abort');
    if (child.connected) child.disconnect();
  }, 15_000);
  child.on('error', error => {
    record({ spawnError: error.message });
    fault ??= error;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => { record({ exit: { code, signal } }); resolve({ code, signal }); });
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.on('message', (message: Message) => {
    if (message.tag !== tag) {
      fault ??= new Error('3E cross-case IPC');
      send('abort');
      return;
    }
    messages.push(message);
    record(message);
    try {
      switch (message.name) {
        case 'ready':
          send('trigger');
          if (!settings.pause) send('stop');
          break;
        case 'ack-paused':
          atPause?.(message.data);
          if (settings.pause === 'kill') {
            if (!child.kill('SIGKILL')) throw new Error('3E owned watcher did not accept SIGKILL');
          } else {
            send('stop');
            send('release-ack');
          }
          break;
        case 'close-started':
          send('release-close');
          break;
      }
    } catch (error) {
      fault ??= error;
      send('abort');
    }
  });
  return (async () => {
    try {
      await closed;
      if (fault) throw fault;
      const exit = await exited;
      const get = <K extends keyof ChildEvents>(name: K): ChildEvents[K][] =>
        messages.filter(message => message.name === name).map(message => message.data as ChildEvents[K]);
      return { messages, exit, get, journal };
    } finally {
      clearTimeout(watchdog);
    }
  })();
}

export type PdfChild = Awaited<ReturnType<typeof spawnPdfChild>>;
