import { isEmbedDryRun } from "../dry-run.mjs";
import { isDeepStrictEqual } from 'node:util';
import {
  createWorkspaceSpendTick, type WorkspaceSpendAmount, type WorkspaceSpendTick,
} from '../embedder/workspace-ledger.js';
import {
  assertWorkspaceStoreTarget, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget,
} from '../workspace-collection.js';
import { entryExists, fail, WorkspaceError } from '../workspace-fs.js';
import { assertWorkspaceWriter, withWorkspaceWriter, type WorkspaceWriterLock } from '../workspace-lock.js';
import type { Workspace } from '../workspace.js';
import {
  advanceWorkspaceCheckpoint, readWorkspaceCheckpoint, type WorkspaceAcceptedBoundary, type WorkspaceCheckpointBinding,
} from './workspace-state.js';

export interface StoredPoint {
  readonly id: string;
  readonly vector: readonly number[];
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface OwnershipFence {
  readonly workspaceId: string;
  readonly storeTarget: WorkspaceStoreTarget;
  readonly collection: string;
  readonly source: string;
  readonly generation: string;
}

export interface WorkspacePoint extends StoredPoint {
  readonly payload: StoredPoint['payload'] & OwnershipFence;
}

/** The store guarantees that this upsert applied nothing and cannot apply later. */
export class WorkspaceUpsertNotAppliedError extends Error {
  override name = 'WorkspaceUpsertNotAppliedError';
}

export interface WorkspaceStore {
  /** Confirm the endpoint and concrete collection against the binding. */
  validateTarget(binding: WorkspaceStoreTarget, collection: string): Promise<void>;
  /** Return all source candidates, including conflicting records, for ownership checks. */
  findOwnedSource(collection: string, source: string): Promise<readonly StoredPoint[]>;
  /** Resolve only after acknowledged application. Reject with
   * WorkspaceUpsertNotAppliedError only for a confirmed non-write. */
  upsert(collection: string, points: readonly WorkspacePoint[]): Promise<void>;
  deleteOwned(collection: string, ids: readonly string[], ownership: OwnershipFence): Promise<void>;
}

export interface WorkspaceMediaUnit {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface WorkspaceEmbeddingProvider {
  readonly dimensions: number;
  /** One paid unit. The promise settles with the underlying operation. */
  embedText(input: string): Promise<readonly number[]>;
  embedMedia?(input: WorkspaceMediaUnit): Promise<readonly number[]>;
}

export interface WorkspaceWorkUnit {
  readonly id: string;
  readonly text: string;
  readonly media?: WorkspaceMediaUnit;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface WorkspaceSourceWork {
  readonly collection: string;
  readonly source: string;
  readonly generation: string;
  readonly units: readonly WorkspaceWorkUnit[];
  /** Evidence prepared by the asset planner against the concrete target under this writer. */
  readonly asset?: {
    readonly present: ReadonlySet<string>;
    readonly relocation?: readonly WorkspacePoint[];
    readonly complete: (writer: WorkspaceWriterLock) => void;
  };
  readonly session?: {
    readonly pendingInput: boolean;
    readonly verify: (boundary: SessionBoundary) => void;
    readonly boundaryAfter: (acceptedUnits: number) => SessionBoundary;
  };
}

type SessionBoundary = Extract<WorkspaceAcceptedBoundary, { kind: 'session' }>;

export interface WorkspaceIngestOptions {
  readonly store: WorkspaceStore;
  readonly dimensions: number;
  readonly preflight?: { readonly assertReady?: () => void; readonly blocked: () => boolean };
  readonly spend?: {
    readonly estimate: (unit: WorkspaceWorkUnit) => WorkspaceSpendAmount;
    readonly createProvider: () => WorkspaceEmbeddingProvider;
    readonly clock?: () => Date;
  };
}

export interface WorkspaceSourceResult {
  readonly source: string;
  readonly status: 'complete' | 'replacement-required' | 'spend-required' | 'tick-limit' | 'hard-cap' | 'pending-input';
  readonly acceptedUnits: number;
}

export interface WorkspaceIngestResult {
  readonly status: 'complete' | 'partial' | 'dry-run';
  readonly sources: readonly WorkspaceSourceResult[];
}

export function validVector(vector: readonly number[], dimensions: number): boolean {
  if (!Array.isArray(vector) || vector.length !== dimensions) return false;
  for (const value of vector) {
    if (!Number.isFinite(value)) return false;
  }
  return true;
}

function exactUnits(
  points: readonly StoredPoint[], work: WorkspaceSourceWork, fence: OwnershipFence, dimensions: number,
): ReadonlySet<string> | null {
  const planned = new Map(work.units.map(unit => [unit.id, unit]));
  let changed = false;
  const exact = new Set<string>();
  for (const { id, payload, vector } of points) {
    if (payload.source !== fence.source || payload.collection !== fence.collection ||
        payload.workspaceId !== fence.workspaceId || !matchesWorkspaceStoreTarget(payload.storeTarget, fence.storeTarget) ||
        typeof payload.generation !== 'string' || !/^[0-9a-f]{64}$/.test(payload.generation)) {
      fail('WORKSPACE_POINT_CONFLICT', 'stored point ownership does not match this source');
    }
    if (payload.generation !== fence.generation) {
      changed = true;
      continue;
    }
    const unit = planned.get(id);
    if (!unit || exact.has(id) || !validVector(vector, dimensions) ||
        !Object.entries(unit.payload).every(([key, value]) => isDeepStrictEqual(payload[key], value))) {
      fail('WORKSPACE_POINT_CONFLICT', 'stored point does not match the current work unit');
    }
    exact.add(id);
  }
  return changed ? null : exact;
}

/** Execute immutable, registry-authorised work with injected store and spend adapters. */
export async function ingestWorkspaceSources(
  ws: Workspace, target: WorkspaceStoreTarget,
  work: Iterable<WorkspaceSourceWork> | AsyncIterable<WorkspaceSourceWork> | (() => AsyncIterable<WorkspaceSourceWork>),
  options: WorkspaceIngestOptions,
): Promise<WorkspaceIngestResult> {
  assertWorkspaceStoreTarget(target);
  const { store, spend, dimensions } = options;
  if (!Number.isSafeInteger(dimensions) || dimensions < 1)
    fail('WORKSPACE_VECTOR_INVALID', 'expected vector dimensions must be a positive integer');

  // Work iterators can query the store during preparation. Stop before consuming them or taking the writer lock.
  if (isEmbedDryRun(ws.env.EMBED_DRY_RUN)) return { status: 'dry-run', sources: [] };

  const { preflight } = options;
  async function execute(writer?: WorkspaceWriterLock): Promise<WorkspaceIngestResult> {
    const assertWriter = () => { if (writer) assertWorkspaceWriter(ws, writer); };
    const requireWriter = () => writer ?? fail('WORKSPACE_LOCK_REQUIRED', 'workspace apply requires the writer');
    preflight?.assertReady?.();
    const sources: WorkspaceSourceResult[] = [];
    let tick: WorkspaceSpendTick | undefined;
    let provider: WorkspaceEmbeddingProvider | undefined;
    if (preflight && spend) {
      await store.validateTarget(target, target.collections[0]);
      tick = createWorkspaceSpendTick(ws, target, requireWriter(), ws.env, spend.clock);
    }

    async function upsert(collection: string, points: readonly WorkspacePoint[]): Promise<void> {
      await store.validateTarget(target, collection);
      assertWriter();
      preflight?.assertReady?.();
      try {
        await store.upsert(collection, points);
      } catch (error) {
        if (error instanceof WorkspaceUpsertNotAppliedError) throw error;
        // Keep the writer receipt until an operator confirms store settlement and reconciles it.
        throw Object.assign(new WorkspaceError(
          'WORKSPACE_WRITE_UNCERTAIN', 'store upsert settlement is unknown and requires writer lock reconciliation',
        ), { cause: error });
      }
    }

    async function prepareSource(item: WorkspaceSourceWork) {
      const { collection, source, generation, units, session, asset } = item;
      const result = (status: WorkspaceSourceResult['status'], acceptedUnits = 0): WorkspaceSourceResult =>
        ({ source, status, acceptedUnits });

      if (!target.collections.includes(collection)) fail('WORKSPACE_TARGET_INVALID', 'collection is not enabled');
      await store.validateTarget(target, collection);
      assertWriter();

      const binding: WorkspaceCheckpointBinding = { target, collection, source, generation };
      let checkpoint: ReturnType<typeof readWorkspaceCheckpoint>;
      try {
        checkpoint = readWorkspaceCheckpoint(ws, binding, session ? 'session' : 'units');
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'WORKSPACE_CHECKPOINT_GENERATION_MISMATCH')
          return { result: result('replacement-required') };
        throw error;
      }
      if (session && checkpoint?.kind === 'session') session.verify(checkpoint);
      const fence: OwnershipFence = { workspaceId: ws.workspaceId, storeTarget: target, collection, source, generation };
      const exact = asset?.present ?? exactUnits(await store.findOwnedSource(collection, source), item, fence, dimensions);
      assertWriter();
      if (!exact) return { result: result('replacement-required') };

      let accepted = checkpoint?.acceptedUnits ?? 0;
      if (accepted > units.length || units.slice(0, accepted).some(unit => !exact.has(unit.id)))
        fail('WORKSPACE_CHECKPOINT_INVALID', 'accepted units are missing from the concrete target');

      const needsSpend = units.slice(accepted).some(unit => !exact.has(unit.id)) && !asset?.relocation;
      if (preflight && needsSpend && !spend) return { result: result('spend-required', accepted) };

      return { apply: async (): Promise<WorkspaceSourceResult> => {
        const held = requireWriter();
        if (asset && spend)
          tick ??= createWorkspaceSpendTick(ws, target, held, ws.env, spend.clock);
        if (asset?.relocation) {
          await upsert(collection, asset.relocation);
          accepted = units.length;
        }

        while (accepted < units.length) {
          const unit = units[accepted];
          if (!exact.has(unit.id)) {
            if (!spend) return result('spend-required', accepted);
            await store.validateTarget(target, collection);
            assertWriter();
            tick ??= createWorkspaceSpendTick(ws, target, held, ws.env, spend.clock);
            const amount = spend.estimate(unit);
            let started = false;
            let vector: readonly number[];
            preflight?.assertReady?.();
            try {
              vector = await tick.runUnit(amount, async () => {
                started = true;
                provider ??= spend.createProvider();
                if (provider.dimensions !== dimensions)
                  fail('WORKSPACE_VECTOR_INVALID', 'provider dimensions do not match the expected dimensions');
                if (!unit.media) return provider.embedText(unit.text);
                if (!provider.embedMedia)
                  fail('WORKSPACE_MEDIA_CAPABILITY_INVALID', 'provider contradicts its declared media capability');
                return provider.embedMedia(unit.media);
              });
            } catch (error) {
              if (!started && error instanceof WorkspaceError) {
                if (error.code === 'WORKSPACE_SPEND_TICK_LIMIT') return result('tick-limit', accepted);
                if (error.code === 'WORKSPACE_SPEND_HARD_CAP') return result('hard-cap', accepted);
              }
              throw error;
            }
            if (!validVector(vector, dimensions))
              fail('WORKSPACE_VECTOR_INVALID', 'provider returned an invalid vector');
            const point: WorkspacePoint = {
              id: unit.id, vector: [...vector], payload: { ...unit.payload, ...fence },
            };
            await upsert(collection, [point]);
          }

          accepted++;
          const boundary: WorkspaceAcceptedBoundary = session?.boundaryAfter(accepted) ?? { kind: 'units', acceptedUnits: accepted };
          if (!asset) advanceWorkspaceCheckpoint(ws, binding, held, boundary);
        }
        if (asset) {
          if (!checkpoint || checkpoint.acceptedUnits !== accepted)
            advanceWorkspaceCheckpoint(ws, binding, held, { kind: 'units', acceptedUnits: accepted });
          asset.complete(held);
        }
        return result(session?.pendingInput ? 'pending-input' : 'complete', accepted);
      } };
    }

    const prepared: (() => Promise<WorkspaceSourceResult>)[] = [];
    for await (const item of typeof work === 'function' ? work() : work) {
      const next = await prepareSource(item);
      if (next.result) {
        sources.push(next.result);
      } else if (preflight) {
        prepared.push(next.apply);
      } else {
        const result = await next.apply();
        sources.push(result);
        if (result.status === 'tick-limit' || result.status === 'hard-cap') break;
      }
    }
    if (preflight && (preflight.blocked() || sources.some(source => source.status === 'spend-required')))
      return { status: 'partial', sources };
    if (writer) {
      preflight?.assertReady?.();
      for (const apply of prepared) {
        const result = await apply();
        sources.push(result);
        if (result.status === 'tick-limit' || result.status === 'hard-cap') break;
      }
    }
    return { status: sources.every(source => source.status === 'complete') ? 'complete' : 'partial', sources };
  }

  // Check a first no-spend run before the lock can create the index directory.
  if (preflight && !spend && !entryExists(ws.indexDir)) {
    const preview = await execute();
    if (preview.status === 'partial') return preview;
  }
  return withWorkspaceWriter(ws, execute);
}
