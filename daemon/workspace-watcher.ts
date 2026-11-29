import { isEmbedDryRun } from "../core/dry-run.mjs";
import { lstatSync } from 'node:fs';
import { relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { classifyWorkspaceAsset } from '../core/workspace-file-events.js';
import { fail, inside, missing, WorkspaceError } from '../core/workspace-fs.js';
import {
  isExcludedSessionPath, sessionSourceKey, workspaceSourceKey,
  type IndexSource, type WorkspaceIndexRegistry,
} from '../core/workspace-index-registry.js';
import {
  executeWorkspaceTick, openWorkspaceExecution, workspaceExecutionDependencies, workspaceExecutionTarget,
  type WorkspaceExecutionDependencies,
} from '../core/indexer/workspace-execution.js';
import {
  createWorkspaceRemovalEngine, type WorkspaceRemovalOptions, type WorkspaceRemovalRequest,
} from '../core/indexer/workspace-removal.js';
import { hasWorkspaceCheckpoint, observeWorkspaceUnitGeneration } from '../core/indexer/workspace-state.js';
import { createWorkspaceSpendTick } from '../core/embedder/workspace-ledger.js';
import { withWorkspaceWriter } from '../core/workspace-lock.js';
import type { Workspace } from '../core/workspace.js';
import { classifyWorkspaceFileEvent, type WorkspacePathKind } from './workspace-file-events.js';
import { observeWorkspaceWatchRoot } from './workspace-watch-evidence.js';

const BURST_QUIET_MS = 300;

type Change = 'add' | 'change' | 'unlink' | 'unlinkDir' | 'addDir';
interface WatchHandlers {
  ready(): void;
  change(event: Change, path: string): void;
  error(error: unknown): void;
  flush(): Promise<void>;
}

interface WorkspaceWatcherDependencies extends WorkspaceExecutionDependencies {
  subscribe(ws: Workspace, entries: readonly IndexSource[], handlers: WatchHandlers): Promise<() => Promise<void>>;
  observeRoot(ws: Workspace, entry: IndexSource): string;
  report(result: unknown): void;
  clock(): number;
  limits: WorkspaceRemovalOptions['limits'];
}

const watcherDependencies: WorkspaceWatcherDependencies = {
  ...workspaceExecutionDependencies,
  observeRoot: observeWorkspaceWatchRoot,
  report: result => console.log(JSON.stringify(result)),
  clock: () => performance.now(),
  limits: { maxUnlinksPerBurst: 20, maxIdsPerDelete: 100, maxIdsPerWindow: 200, windowMs: 60_000, deleteTimeoutMs: 10_000 },
  async subscribe(ws, entries, handlers) {
    const { watch } = await import('chokidar');
    const watcher = watch(entries.map(entry => entry.path), {
      ignoreInitial: true, followSymlinks: false, ignorePermissionErrors: false,
      ignored: path => isExcludedSessionPath(ws, path) || entries.some(entry =>
        inside(entry.path, path, true) && relative(entry.path, path).split('/').some(part => part.startsWith('.'))),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { void handlers.flush().catch(() => {}); }, BURST_QUIET_MS);
    };
    watcher.on('ready', () => { handlers.ready(); flush(); });
    const events: Change[] = ['add', 'change', 'unlink', 'unlinkDir', 'addDir'];
    for (const event of events) watcher.on(event, path => { handlers.change(event, path); flush(); });
    watcher.on('error', handlers.error);
    return async () => { clearTimeout(timer); await watcher.close(); };
  },
};

function observePath(path: string): WorkspacePathKind {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'unsafe';
  } catch (error) {
    if (missing(error)) return 'absent';
    throw error;
  }
}

export async function startWorkspaceWatcher(
  ws: Workspace, registry: WorkspaceIndexRegistry, spend: boolean, readRegistry: () => WorkspaceIndexRegistry,
  deps: WorkspaceWatcherDependencies = watcherDependencies,
) {
  if (isEmbedDryRun(ws.env.EMBED_DRY_RUN)) return { status: 'dry-run' as const };
  if (!spend) fail('WORKSPACE_WATCH_SPEND_REQUIRED', 'workspace watcher apply requires explicit spend opt-in');
  const target = workspaceExecutionTarget(ws, registry);
  const options = await openWorkspaceExecution(ws, target, true, deps);
  await withWorkspaceWriter(ws, writer => createWorkspaceSpendTick(ws, target, writer));

  const roots = new Map(registry.sources.map(entry => [entry.id, deps.observeRoot(ws, entry)]));
  let ready = false;
  let stopped = false;
  let scan = false;
  let active: Promise<void> | undefined;
  let changedWhileActive = false;
  let burst = { count: 0, last: -Infinity };
  const unproved = new Map<string, { collection: string; source: string; burst: typeof burst }>();
  const pending = new Map<string, { request: WorkspaceRemovalRequest; burst: typeof burst }>();
  let removalBurst: typeof burst | undefined;
  const { maxUnlinksPerBurst } = deps.limits;
  const oversized = (candidate: typeof burst) => candidate.count > maxUnlinksPerBurst;

  function currentRegistry() {
    const current = readRegistry();
    if (!isDeepStrictEqual(current, registry))
      fail('WORKSPACE_WATCH_SCOPE', 'workspace watch inventory changed');
    return current;
  }

  function isReadyAndMounted(entry: IndexSource) {
    return ready && !stopped && roots.get(entry.id) === deps.observeRoot(ws, entry);
  }

  function assertReady() {
    if (!currentRegistry().sources.every(isReadyAndMounted))
      fail('WORKSPACE_WATCH_READINESS', 'a declared watch root is unready or its mount changed');
  }

  const remove = createWorkspaceRemovalEngine(ws, target, {
    store: options.store, readRegistry: currentRegistry, isReadyAndMounted,
    countBurstUnlinks: () => removalBurst?.count ?? 0, limits: deps.limits, clock: deps.clock,
    checkLedger: writer => { createWorkspaceSpendTick(ws, target, writer); },
  });

  function discardOversizedRemovals(): boolean {
    const queued = pending.size + unproved.size;
    for (const [path, item] of pending) if (oversized(item.burst)) pending.delete(path);
    for (const [path, item] of unproved) if (oversized(item.burst)) unproved.delete(path);
    return pending.size + unproved.size < queued;
  }

  function oversizedBurstError() {
    return new WorkspaceError('WORKSPACE_REMOVAL_BURST', 'unlink burst exceeds the removal limit');
  }

  function reportRefusal(error: unknown) {
    deps.report({ status: 'refused', error: (error as Error).message });
  }

  async function run() {
    if (oversized(burst)) throw oversizedBurstError();
    if (discardOversizedRemovals()) reportRefusal(oversizedBurstError());
    assertReady();
    for (const [path, item] of unproved) {
      await options.store.validateTarget(target, item.collection);
      if ((await options.store.findOwnedSource(item.collection, item.source)).length)
        fail('WORKSPACE_WATCH_SCOPE', 'absent source has surviving points without a unit checkpoint');
      if (unproved.get(path) === item) unproved.delete(path);
    }
    if (scan) {
      scan = false;
      const result = await executeWorkspaceTick(ws, registry, target, options, assertReady);
      deps.report(result);
    }
    for (const [path, item] of [...pending]) {
      if (pending.get(path) !== item) continue;
      removalBurst = item.burst;
      const result = await remove(item.request);
      if (pending.get(path) === item) pending.delete(path);
      deps.report(result);
    }
  }

  const handlers: WatchHandlers = {
    ready() { ready = true; scan = true; },
    change(kind, path) {
      if (!ready || stopped) return;
      try {
        const now = deps.clock();
        if (!active && now - burst.last >= BURST_QUIET_MS) burst = { count: 0, last: now };
        burst.last = now;
        if (kind === 'unlink' || kind === 'unlinkDir') burst.count++;
        changedWhileActive ||= !!active;
        if (kind === 'addDir' || kind === 'unlinkDir') return;

        const current = currentRegistry();
        const excluded = (candidate: string) => isExcludedSessionPath(ws, candidate);
        const eligibility = classifyWorkspaceFileEvent(current, path, kind === 'unlink', excluded, observePath);
        const owner = 'entry' in eligibility ? eligibility.entry : undefined;
        if (owner?.role === 'messages') {
          if (kind !== 'unlink') scan = true;
          return;
        }
        if (owner && eligibility.kind === 'unlink') {
          const source = workspaceSourceKey(ws, path);
          const generation = observeWorkspaceUnitGeneration(ws, { target, collection: owner.collection, source });
          if (generation) pending.set(path, { request: { path, entry: owner, source, generation }, burst });
          else unproved.set(path, { collection: owner.collection, source, burst });
          return;
        }
        if (owner) {
          pending.delete(path);
          unproved.delete(path);
          scan = true;
          return;
        }

        if (classifyWorkspaceAsset(path) === 'sidecar') {
          const parent = path.replace(/\.transcript\.txt$/i, '');
          const asset = classifyWorkspaceFileEvent(current, parent, false, excluded, observePath);
          if (!excluded(path) && asset.kind === 'add' && asset.assetType === 'audio') scan = true;
        }
        // A known path whose eligibility changes must refuse the tick.
        const declared = current.sources.find(entry => inside(entry.path, path));
        if (declared && !excluded(path)) {
          const source = declared.sessionRoot
            ? sessionSourceKey(ws, declared.sessionRoot, path)
            : workspaceSourceKey(ws, path);
          if (hasWorkspaceCheckpoint(ws, source))
            fail('WORKSPACE_WATCH_SCOPE', 'previously indexed path is no longer eligible');
        }
      } catch (error) {
        handlers.error(error);
      }
    },
    error(error) {
      stopped = true;
      reportRefusal(error);
    },
    async flush() {
      if (stopped || !ready) return;
      if (active) return active;
      active = (async () => {
        do {
          changedWhileActive = false;
          await run();
        } while (changedWhileActive && !stopped);
      })();
      try {
        await active;
      } catch (error) {
        if (error instanceof WorkspaceError) {
          if (error.code === 'WORKSPACE_WRITE_UNCERTAIN') stopped = true;
          if (error.code === 'WORKSPACE_REMOVAL_BURST') discardOversizedRemovals();
        }
        reportRefusal(error);
        throw error;
      } finally {
        active = undefined;
        removalBurst = undefined;
      }
    },
  };
  const close = await deps.subscribe(ws, registry.sources, handlers);
  return { status: 'watching' as const, async close() {
    stopped = true;
    await close();
    await active;
  } };
}
