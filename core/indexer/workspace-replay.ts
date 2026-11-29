import { isEmbedDryRun } from "../dry-run.mjs";
import { closeSync, fstatSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { bindWorkspaceStoreTarget } from '../workspace-collection.js';
import { classifyWorkspaceFileEvent } from '../workspace-file-events.js';
import { fail, openHeldSync, readHeldFileSync, revalidateHeld } from '../workspace-fs.js';
import {
  authoriseSessionPath, isExcludedSessionPath, sessionSourceKey, type SessionRuntime,
} from '../workspace-index-registry.js';
import {
  entryIdentity, planSha256, planVersion, requireCurrentPlan, workspacePlanDigest, workspacePlanIdentity,
  type ReloadWorkspacePlan,
} from './workspace-operation-plan.js';
import { ingestWorkspaceSources, type WorkspaceIngestOptions, type WorkspaceStore } from './workspace-ingest.js';
import { MAX_SESSION_BYTES, planSession } from './workspace-session-ingest.js';
import { attributeWorkspaceSession } from './workspace-sessions.js';
import { readWorkspaceCheckpoint } from './workspace-state.js';

export type ReplaySelection = { runtime: SessionRuntime; source: string; agent: string };

function observeReplay(reload: ReloadWorkspacePlan, { runtime, source, agent }: ReplaySelection) {
  const { ws, registry } = reload();
  if (!source || /[\\\0]/.test(source) || source.split('/').includes('..'))
    fail('WORKSPACE_SESSION_IDENTITY_INVALID', 'expected a declared transcript path');
  const path = resolve(ws.root, source);
  const selection = classifyWorkspaceFileEvent(registry, path, false, path => isExcludedSessionPath(ws, path), () => 'file');
  if (selection.kind !== 'add' || selection.entry.sessionRoot?.runtime !== runtime)
    fail('WORKSPACE_SESSION_IDENTITY_INVALID', 'replay requires an enabled declared transcript for the selected runtime');
  const { sessionRoot: root, collection } = selection.entry;
  const selectedAgent = registry.agents.find(entry => entry.id === agent);
  if (!selectedAgent) fail('WORKSPACE_SESSION_IDENTITY_INVALID', 'replay agent is undeclared');

  const authorise = (requested: string) => {
    const canonical = authoriseSessionPath(ws, root, requested);
    if (canonical !== requested) fail('WORKSPACE_SESSION_IDENTITY_INVALID', 'selected transcript or root must use its direct path');
    return canonical;
  };
  const { fd, target: heldRoot } = openHeldSync(root.path, authorise, true);
  try {
    const sourceKey = sessionSourceKey(ws, root, path);
    const { bytes, info } = readHeldFileSync(path, authorise, MAX_SESSION_BYTES);
    revalidateHeld(fd, heldRoot, root.path, authorise);
    const sessionId = basename(path, '.jsonl');
    const attribution = attributeWorkspaceSession(ws, registry, root, sessionId, bytes);
    if (attribution.agentId !== agent)
      fail('WORKSPACE_SESSION_IDENTITY_INVALID', 'selected agent does not match transcript attribution');
    const work = planSession(ws, root, {
      sourceKey, agentName: agent, filePath: path, projectDir: '', sessionId,
    }, collection, bytes);

    const target = bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL ?? '');
    const dimensions = Number(ws.env.EMBED_DIMENSIONS || '768');
    if (!Number.isSafeInteger(dimensions) || dimensions < 1)
      fail('WORKSPACE_VECTOR_INVALID', 'expected vector dimensions must be a positive integer');
    const acceptedBoundary = readWorkspaceCheckpoint(ws, {
      target, collection, source: work.source, generation: work.generation,
    }, 'session');
    const planDigest = workspacePlanDigest('replay', [
      runtime, sourceKey, agent, workspacePlanIdentity(ws),
      [root.id, heldRoot, root.externalEnv ?? null, entryIdentity(fstatSync(fd))],
      entryIdentity(info), [selection.entry.id, selectedAgent, attribution.reason],
      target, dimensions, planSha256(bytes), work.generation, acceptedBoundary,
    ]);
    return { ws, target, work, dimensions, acceptedBoundary, plan: {
      status: 'plan', planVersion, planDigest, workspaceId: ws.workspaceId, runtime, source: sourceKey, agent,
      target, collection, storePresence: 'unobserved', generation: work.generation, acceptedBoundary,
      units: work.units.length, pendingInput: work.session!.pendingInput,
    } };
  } finally { closeSync(fd); }
}

async function verifyConcreteTarget({ ws, target, work }: ReturnType<typeof observeReplay>) {
  const { openWorkspaceQdrant, workspaceTargetValidator } = await import('../qdrant/workspace-read.js');
  const client = await openWorkspaceQdrant(target, ws.env.QDRANT_API_KEY);
  try { await workspaceTargetValidator(client, target)(target, work.collection); }
  catch (error) {
    // The shared target validator reports concrete inventory mismatches as plain errors.
    if (error instanceof Error && /^Invalid workspace store target: (?:ambiguous or missing collection |collection [\w-]+ is an alias$)/.test(error.message))
      fail('WORKSPACE_PLAN_STALE', 'the planned target is absent or aliased; display a fresh plan before applying');
    throw error;
  }
}

export async function replayWorkspaceSession(
  reload: ReloadWorkspacePlan, selection: ReplaySelection, digest: string | undefined, allowSpend: boolean,
) {
  const readPlan = () => observeReplay(reload, selection);
  const before = readPlan();
  if (digest === undefined) return before.plan;

  function verifyPrefix({ work, acceptedBoundary }: ReturnType<typeof observeReplay>) {
    if (acceptedBoundary?.kind === 'session') work.session!.verify(acceptedBoundary);
  }

  requireCurrentPlan(digest, before.plan.planDigest);
  await verifyConcreteTarget(before);
  verifyPrefix(before);
  if (isEmbedDryRun(before.ws.env.EMBED_DRY_RUN)) return { status: 'dry-run', sources: [] };

  const ws = { ...before.ws };
  let dryRun = false;
  let liveStore: WorkspaceStore;
  let paid: NonNullable<WorkspaceIngestOptions['spend']>;
  const store: WorkspaceStore = {
    validateTarget: (...args) => liveStore.validateTarget(...args),
    findOwnedSource: (...args) => liveStore.findOwnedSource(...args),
    upsert: (...args) => liveStore.upsert(...args),
    deleteOwned: () => fail('WORKSPACE_REMOVAL_SCOPE', 'replay cannot delete points'),
  };
  const spend: WorkspaceIngestOptions['spend'] = allowSpend ? {
    estimate: unit => paid.estimate(unit),
    createProvider: () => paid.createProvider(),
  } : undefined;

  async function* work() {
    // The shared ingest acquires and retains its writer before iterating work.
    // Only a matching under-writer plan can load the execution adapters.
    await verifyConcreteTarget(before);
    const current = readPlan();
    requireCurrentPlan(digest!, current.plan.planDigest);
    verifyPrefix(current);
    ws.env = current.ws.env;
    dryRun = isEmbedDryRun(ws.env.EMBED_DRY_RUN);
    if (dryRun) return;
    const { applyFoundationEnv } = await import('../workspace-env.js');
    applyFoundationEnv({ workspace: current.ws, values: current.ws.env, warnings: [] });
    if (allowSpend) {
      const { openWorkspaceExecution, workspaceExecutionDependencies } = await import('./workspace-execution.js');
      const options = await openWorkspaceExecution(current.ws, current.target, true, workspaceExecutionDependencies);
      liveStore = options.store;
      paid = options.spend!;
    } else {
      const { openWorkspaceWriteStore } = await import('../qdrant/workspace-write.js');
      liveStore = await openWorkspaceWriteStore(current.target, ws.env.QDRANT_API_KEY);
    }
    yield current.work;
  }

  const result = await ingestWorkspaceSources(ws, before.target, work, { store, spend, dimensions: before.dimensions });
  return dryRun ? { status: 'dry-run', sources: [] } : result;
}
