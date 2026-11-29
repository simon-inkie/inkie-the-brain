import { isEmbedDryRun } from "../dry-run.mjs";
import { closeSync, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { classifyWorkspaceFileEvent, type WorkspacePathKind } from '../workspace-file-events.js';
import { bindWorkspaceStoreTarget, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget } from '../workspace-collection.js';
import { fail, missing, openHeldSync, revalidateHeld, WorkspaceError } from '../workspace-fs.js';
import {
  isExcludedSessionPath, workspaceSourceKey, type IndexSource, type WorkspaceIndexRegistry,
} from '../workspace-index-registry.js';
import { assertWorkspaceWriter, withWorkspaceWriter, type WorkspaceWriterLock } from '../workspace-lock.js';
import { resolveWorkspaceRead, type Workspace } from '../workspace.js';
import type { OwnershipFence, WorkspaceStore } from './workspace-ingest.js';
import { readWorkspaceCheckpoint, retireWorkspaceUnitCheckpoint, type WorkspaceCheckpointBinding } from './workspace-state.js';

/** The adapter guarantees that nothing was deleted and nothing can apply later. */
export class WorkspaceDeleteNotAppliedError extends Error {
  override name = 'WorkspaceDeleteNotAppliedError';
}

interface WorkspaceRemovalLimits {
  readonly maxUnlinksPerBurst: number;
  readonly maxIdsPerDelete: number;
  readonly maxIdsPerWindow: number;
  readonly windowMs: number;
  readonly deleteTimeoutMs: number;
}

export interface WorkspaceRemovalOptions {
  readonly readRegistry: () => WorkspaceIndexRegistry;
  /** Recheck readiness and mount identity for this declared subtree at call time. */
  readonly isReadyAndMounted: (entry: IndexSource) => boolean;
  /** Total unlink events in the current burst across watched roots, before filtering. */
  readonly countBurstUnlinks: () => number;
  readonly limits: WorkspaceRemovalLimits;
  /** Recheck watcher ledger health using the writer that owns the delete. */
  readonly checkLedger?: (writer: WorkspaceWriterLock) => void;
  /** Resolve deleteOwned only for an acknowledged, ownership-conditional delete of the exact IDs. */
  readonly store: Pick<WorkspaceStore, 'validateTarget' | 'findOwnedSource' | 'deleteOwned'>;
  /** Monotonic milliseconds. */
  readonly clock?: () => number;
}

export interface WorkspaceRemovalRequest {
  readonly path: string;
  readonly entry: IndexSource;
  readonly source: string;
  readonly generation: string;
}

export type WorkspaceRemovalResult =
  | { readonly status: 'dry-run' | 'reappeared' | 'generation-changed' }
  | { readonly status: 'removed'; readonly ids: readonly string[] };

function uncertain(cause: unknown): never {
  throw Object.assign(new WorkspaceError(
    'WORKSPACE_WRITE_UNCERTAIN', 'store removal requires writer lock reconciliation',
  ), { cause });
}

function observeRemovalPath(ws: Workspace, entry: IndexSource, path: string): WorkspacePathKind {
  const authorise = (requested: string) => {
    if (resolveWorkspaceRead(ws, requested) !== requested)
      fail('WORKSPACE_REMOVAL_SCOPE', 'removal path changed canonical identity');
    return requested;
  };
  authorise(path);
  const base = path === entry.path ? dirname(path) : entry.path;
  let candidate = path;
  for (;;) {
    const parent = dirname(candidate);
    let held: ReturnType<typeof openHeldSync>;
    try {
      held = openHeldSync(parent, authorise, true);
    } catch (error) {
      if (!missing(error) || parent === base) throw error;
      candidate = parent;
      continue;
    }
    try {
      let kind: WorkspacePathKind;
      try {
        const stat = lstatSync(join('/proc/self/fd', String(held.fd), basename(candidate)));
        kind = stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'unsafe';
      } catch (error) {
        if (!missing(error)) throw error;
        kind = 'absent';
      }
      revalidateHeld(held.fd, held.target, parent, authorise);
      return kind;
    } finally {
      closeSync(held.fd);
    }
  }
}

function checkLimits(limits: WorkspaceRemovalLimits): void {
  const { maxUnlinksPerBurst, maxIdsPerDelete, maxIdsPerWindow, windowMs, deleteTimeoutMs } = limits;
  if ([maxUnlinksPerBurst, maxIdsPerDelete, maxIdsPerWindow, windowMs, deleteTimeoutMs]
    .some(value => !Number.isSafeInteger(value) || value < 1) || deleteTimeoutMs > 2_147_483_647)
    fail('WORKSPACE_REMOVAL_LIMIT_INVALID', 'removal limits must be positive bounded integers');
}

/** One engine per workspace writer process; reuse it across removal attempts
 * so the rolling rate limit includes previous dispatches, even failed ones. */
export function createWorkspaceRemovalEngine(
  ws: Workspace, requestedTarget: WorkspaceStoreTarget, options: WorkspaceRemovalOptions,
): (request: WorkspaceRemovalRequest) => Promise<WorkspaceRemovalResult> {
  const { store, readRegistry, isReadyAndMounted, countBurstUnlinks, clock = () => performance.now() } = options;
  const limits = { ...options.limits };
  let attempts: { time: number; count: number }[] = [];

  return async ({ path, entry, source, generation }) => {
    if (isEmbedDryRun(ws.env.EMBED_DRY_RUN)) return { status: 'dry-run' };
    checkLimits(limits);
    const target = Object.freeze({
      qdrantUrl: requestedTarget.qdrantUrl, collections: Object.freeze([...requestedTarget.collections]),
    });
    const expectedEntry = { ...entry };
    const { collection } = expectedEntry;
    const binding: WorkspaceCheckpointBinding = { target, collection, source, generation };

    function stillAbsent(): boolean {
      if (expectedEntry.role === 'messages') fail('WORKSPACE_REMOVAL_TRANSCRIPT', 'transcript removal is forbidden');
      const registry = readRegistry();
      const bound = bindWorkspaceStoreTarget(registry, target.qdrantUrl);
      if (!matchesWorkspaceStoreTarget(target, bound))
        fail('WORKSPACE_TARGET_INVALID', 'removal target no longer matches the registry');

      const event = classifyWorkspaceFileEvent(registry, path, true, candidate => isExcludedSessionPath(ws, candidate),
        () => 'absent');
      if (event.kind !== 'unlink' || event.entry.id !== expectedEntry.id ||
          event.entry.path !== expectedEntry.path || event.entry.role !== expectedEntry.role ||
          event.entry.collection !== collection || workspaceSourceKey(ws, path) !== source)
        fail('WORKSPACE_REMOVAL_SCOPE', 'source no longer matches its declared registry entry');

      if (!registry.sources.every(root => isReadyAndMounted(root) === true))
        fail('WORKSPACE_REMOVAL_NOT_READY', 'a declared subtree is unready or its mount is unverified');
      const kind = observeRemovalPath(ws, event.entry, path);
      if (kind === 'unsafe') fail('WORKSPACE_REMOVAL_SCOPE', 'source path is unsafe');
      return kind === 'absent';
    }

    function acceptedUnits(): number | null {
      try {
        const checkpoint = readWorkspaceCheckpoint(ws, binding, 'units');
        if (!checkpoint || checkpoint.acceptedUnits === 0)
          fail('WORKSPACE_REMOVAL_CHECKPOINT', 'removal requires an accepted unit checkpoint');
        return checkpoint.acceptedUnits;
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'WORKSPACE_CHECKPOINT_GENERATION_MISMATCH') return null;
        throw error;
      }
    }

    function checkBurst(): void {
      const count = countBurstUnlinks();
      if (!Number.isSafeInteger(count) || count < 1 || count > limits.maxUnlinksPerBurst)
        fail('WORKSPACE_REMOVAL_BURST', 'unlink burst exceeds the removal limit or is unverified');
    }

    if (!stillAbsent()) return { status: 'reappeared' };
    if (acceptedUnits() === null) return { status: 'generation-changed' };
    checkBurst();

    return withWorkspaceWriter(ws, async writer => {
      await store.validateTarget(target, collection);
      assertWorkspaceWriter(ws, writer);
      const points = await store.findOwnedSource(collection, source);
      const ids = new Set<string>();
      const fence: OwnershipFence = Object.freeze({ workspaceId: ws.workspaceId, storeTarget: target, collection, source, generation });
      for (const { id, payload } of points) {
        if (Object.hasOwn(payload, 'transcript'))
          fail('WORKSPACE_REMOVAL_TRANSCRIPT', 'transcript removal is forbidden');
        if (typeof id !== 'string' || !id || ids.has(id) || payload.workspaceId !== fence.workspaceId ||
            payload.collection !== collection || payload.source !== source || payload.generation !== generation ||
            !matchesWorkspaceStoreTarget(payload.storeTarget, target))
          fail('WORKSPACE_REMOVAL_OWNERSHIP', 'stored points do not prove exact source ownership');
        ids.add(id);
      }
      const exactIds = Object.freeze([...ids].sort());
      if (exactIds.length > limits.maxIdsPerDelete)
        fail('WORKSPACE_REMOVAL_BULK', 'exact point set exceeds the removal batch limit');

      await store.validateTarget(target, collection);
      checkBurst();
      const now = clock();
      if (!Number.isFinite(now) || (attempts.length && now < attempts.at(-1)!.time))
        fail('WORKSPACE_REMOVAL_RATE', 'removal clock is invalid');
      const recent = attempts.filter(attempt => now - attempt.time < limits.windowMs);
      if (recent.reduce((count, attempt) => count + attempt.count, exactIds.length) > limits.maxIdsPerWindow)
        fail('WORKSPACE_REMOVAL_RATE', 'exact point set exceeds the remaining removal rate allowance');
      const accepted = acceptedUnits();
      if (accepted === null) return { status: 'generation-changed' };
      if (accepted !== exactIds.length)
        fail('WORKSPACE_REMOVAL_OWNERSHIP', 'exact point count does not match the accepted checkpoint');
      options.checkLedger?.(writer);
      if (!stillAbsent()) return { status: 'reappeared' };
      assertWorkspaceWriter(ws, writer);

      attempts = [...recent, { time: now, count: exactIds.length }];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('delete acknowledgement timed out')), limits.deleteTimeoutMs);
        });
        await Promise.race([store.deleteOwned(collection, exactIds, fence), timeout]);
      } catch (error) {
        if (error instanceof WorkspaceDeleteNotAppliedError) throw error;
        uncertain(error);
      } finally {
        clearTimeout(timer);
      }

      try {
        assertWorkspaceWriter(ws, writer);
        await store.validateTarget(target, collection);
        assertWorkspaceWriter(ws, writer);
        if ((await store.findOwnedSource(collection, source)).length)
          fail('WORKSPACE_REMOVAL_OWNERSHIP', 'owned source still has surviving points after acknowledgement');
        retireWorkspaceUnitCheckpoint(ws, binding, writer, accepted);
      } catch (error) {
        uncertain(error);
      }
      return { status: 'removed', ids: exactIds };
    });
  };
}
