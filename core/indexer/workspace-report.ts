import { createHash } from 'node:crypto';
import { closeSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { WORKSPACE_LEDGER_LEAF, readWorkspaceLedger } from '../embedder/workspace-ledger.js';
import { bindWorkspaceStoreTarget, canonicalQdrantUrl, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget } from '../workspace-collection.js';
import { fail, inside, listHeldSync, missing, openHeldSync, readHeldFileSync, revalidateHeld, type Authorise } from '../workspace-fs.js';
import { classifyWorkspaceFileEvent } from '../workspace-file-events.js';
import {
  authoriseSessionPath, isExcludedSessionPath, workspaceSourceKey, type IndexSource, type WorkspaceIndexRegistry,
} from '../workspace-index-registry.js';
import { WORKSPACE_RESERVATION_LOCK, WORKSPACE_WRITER_LOCK } from '../workspace-lock.js';
import { resolveWorkspaceRead, resolveWorkspaceWrite, type Workspace } from '../workspace.js';
import { discoverCCSessions } from './cc-session-discovery.js';
import { discoverWorkspaceSessions } from './workspace-sessions.js';
import { readWorkspaceCheckpoint } from './workspace-state.js';

const CHECKPOINT = /^workspace-source-[0-9a-f]{64}\.json$/;
const ASSET_MAP = 'io-asset-index-state.json';

interface CheckpointObservation {
  slot: string;
  status: string;
  collection?: string;
  source?: string;
  generation?: string;
  observation?: string;
  acceptedUnits?: number;
  ageSeconds?: number;
}

function stateOf(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (missing(error) || code === 'WORKSPACE_LEDGER_MISSING') return 'missing';
  if (error instanceof SyntaxError || [
    'WORKSPACE_REPORT_INVALID', 'WORKSPACE_FILE_TYPE', 'WORKSPACE_CHECKPOINT_INVALID',
    'WORKSPACE_LEDGER_INVALID', 'WORKSPACE_LEDGER_PATH_INVALID', 'WORKSPACE_LEDGER_BINDING_MISMATCH',
  ].includes(code ?? '')) return 'invalid';
  return 'uncertain';
}

function exactPath(requested: string, path: string) {
  if (requested !== path) fail('WORKSPACE_REPORT_INVALID', 'report path changed');
  return path;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!object(value)) fail('WORKSPACE_REPORT_INVALID', 'expected a state object');
  return value;
}

function readState(path: string, authorise: Authorise, limit: number) {
  const { bytes, info } = readHeldFileSync(path, authorise, limit);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('WORKSPACE_REPORT_INVALID', 'expected UTF-8 JSON state'); }
  return { value: requireObject(value), info };
}

function inspectPath(path: string, authorise: Authorise, directory: boolean | 'either' = 'either') {
  const { fd, target } = openHeldSync(path, authorise, directory);
  try { return revalidateHeld(fd, target, path, authorise); }
  finally { closeSync(fd); }
}

function discoverFiles(ws: Workspace, registry: WorkspaceIndexRegistry, source: IndexSource, authorise: Authorise) {
  const pending = [source.path];
  const eligible: string[] = [];
  const unmapped: string[] = [];
  let inspected = 0;
  while (pending.length) {
    const path = pending.pop()!;
    if (isExcludedSessionPath(ws, path)) continue;
    if (++inspected > 1000) fail('WORKSPACE_INPUT_LIMIT', 'source inventory exceeds the report limit');
    const info = inspectPath(path, authorise);
    if (info.isDirectory()) {
      for (const name of listHeldSync(path, authorise).reverse()) {
        if (!name.startsWith('.')) pending.push(join(path, name));
      }
    } else {
      const event = classifyWorkspaceFileEvent(registry, path, false, candidate => isExcludedSessionPath(ws, candidate), () => 'file');
      if (event.kind === 'add') eligible.push(workspaceSourceKey(ws, path));
      else if (source.role !== 'assets') unmapped.push(workspaceSourceKey(ws, path));
    }
  }
  return { eligible, unmapped };
}

async function inspectSource(ws: Workspace, registry: WorkspaceIndexRegistry, source: IndexSource) {
  try {
    const root = source.sessionRoot;
    const authorise = (path: string) => exactPath(path, root
      ? authoriseSessionPath(ws, root, path) : resolveWorkspaceRead(ws, path));
    const info = inspectPath(source.path, authorise, root ? true : 'either');
    const discovered = root?.runtime === 'claude' ? await discoverCCSessions({ ws, registry, root })
      : root ? await discoverWorkspaceSessions(ws, registry, root) : undefined;
    const inventory = discovered
      ? { eligible: discovered.sessions.map(session => session.sourceKey), unmapped: discovered.unmappedDirs }
      : discoverFiles(ws, registry, source, authorise);
    return { id: source.id, collection: source.collection, status: 'present', directory: info.isDirectory(), ...inventory };
  } catch (error) {
    return { id: source.id, collection: source.collection, status: stateOf(error), directory: false, eligible: [], unmapped: [] };
  }
}

function locateSource(ws: Workspace, registry: WorkspaceIndexRegistry, collection: string, source: unknown) {
  if (typeof source !== 'string') return;
  const external = /^external:\/\/([a-z0-9][a-z0-9-]*)\/(.+)$/s.exec(source);
  const key = external?.[2] ?? source;
  if (/[\\\0]/.test(key) || key.split('/').some(part => !part || part === '.' || part === '..')) return;
  for (const entry of registry.sources) {
    if (entry.collection !== collection) continue;
    if (external) {
      const root = entry.sessionRoot;
      if (root?.externalEnv && root.id === external[1]) return { entry, path: join(entry.path, key) };
    } else if (!entry.sessionRoot?.externalEnv) {
      const path = resolve(ws.root, key);
      if (inside(entry.path, path) && !isExcludedSessionPath(ws, path)) return { entry, path };
    }
  }
}

export async function reportWorkspace(
  ws: Workspace, registry: WorkspaceIndexRegistry, command: 'doctor' | 'health' | 'prune-orphans', compare: boolean,
) {
  const prune = command === 'prune-orphans';
  const now = Date.now();
  const age = (mtime: number) => Math.max(0, Math.floor((now - mtime) / 1000));
  const indexPath = (path: string) => exactPath(path, resolveWorkspaceWrite(ws, path, {
    within: path === ws.indexDir ? ws.paths.local : ws.indexDir,
  }));
  const slot = (leaf: string) => relative(ws.root, join(ws.indexDir, leaf));
  const target: WorkspaceStoreTarget | undefined = registry.targets.length
    ? bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL ?? '') : undefined;
  if (!target && ws.env.QDRANT_URL !== undefined) canonicalQdrantUrl(ws.env.QDRANT_URL);

  const locks = [WORKSPACE_WRITER_LOCK, WORKSPACE_RESERVATION_LOCK].map((leaf, i) => {
    let status;
    try {
      const { value, info } = readState(join(ws.indexDir, leaf), indexPath, 4096);
      status = Object.keys(value).length === 4 && value.schemaVersion === 1 && value.workspaceId === ws.workspaceId &&
        value.kind === (i === 0 ? 'writer' : 'reservation') && typeof value.ownerToken === 'string' &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.ownerToken) &&
        (info.mode & 0o777) === 0o600 ? 'uncertain' : 'invalid';
    } catch (error) { status = stateOf(error); }
    return { slot: slot(leaf), status, blocking: status !== 'missing' };
  });

  let index: string;
  let leaves: string[] = [];
  try {
    leaves = listHeldSync(ws.indexDir, indexPath);
    index = 'present';
  } catch (error) { index = stateOf(error); }
  const sources = await Promise.all(registry.sources.map(source => inspectSource(ws, registry, source)));
  const checkpoints: CheckpointObservation[] = [];
  for (const leaf of leaves.filter(name => CHECKPOINT.test(name))) {
    try {
      const { value, info } = readState(join(ws.indexDir, leaf), indexPath, 512 * 1024);
      const { collection, source, generation } = value;
      if (!target || typeof collection !== 'string' || typeof source !== 'string' || typeof generation !== 'string' ||
          leaf !== `workspace-source-${createHash('sha256').update(source).digest('hex')}.json`)
        fail('WORKSPACE_REPORT_INVALID', 'checkpoint slot or target is invalid');
      const scope = locateSource(ws, registry, collection, source);
      const kind = scope ? scope.entry.role === 'messages' ? 'session' : 'units' : undefined;
      const boundary = readWorkspaceCheckpoint(ws, { target, collection, source, generation }, kind);
      if (!boundary) fail('WORKSPACE_IDENTITY_CHANGED', 'checkpoint disappeared during report');
      let observation = 'outside-enabled-source';
      if (scope) {
        const root = sources.find(item => item.id === scope.entry.id);
        observation = 'source-unavailable';
        if (root?.status === 'present') {
          const session = scope.entry.sessionRoot;
          const authorise = (path: string) => exactPath(path, session
            ? authoriseSessionPath(ws, session, path) : resolveWorkspaceRead(ws, path));
          try {
            inspectPath(scope.path, authorise, false);
            observation = 'present';
          } catch (error) {
            if (missing(error) && root.directory) {
              // Check the root again so an unavailable mount is not reported as an orphan.
              try {
                inspectPath(scope.entry.path, authorise, true);
                observation = 'missing';
              } catch { /* The root is no longer observable. */ }
            }
          }
        }
      }
      checkpoints.push({ slot: slot(leaf), status: 'present', collection, source, generation, observation,
        acceptedUnits: boundary.acceptedUnits, ageSeconds: age(info.mtimeMs) });
    } catch (error) {
      const status = stateOf(error);
      checkpoints.push({ slot: slot(leaf), status: status === 'missing' ? 'uncertain' : status });
    }
  }

  let ledger = { slot: slot(WORKSPACE_LEDGER_LEAF), status: 'unbound', ageSeconds: undefined as number | undefined };
  if (target) {
    try {
      const info = inspectPath(join(ws.indexDir, WORKSPACE_LEDGER_LEAF), indexPath, false);
      readWorkspaceLedger(ws, target);
      ledger = { ...ledger, status: info.mode & 0o222 ? 'present' : 'read-only', ageSeconds: age(info.mtimeMs) };
    } catch (error) { ledger.status = stateOf(error); }
  }
  let assetMap: { slot: string; status: string; ageSeconds?: number } | undefined;
  if (registry.sources.some(source => source.role === 'assets')) {
    assetMap = { slot: slot(ASSET_MAP), status: 'missing' };
    try {
      const { value, info } = readState(join(ws.indexDir, ASSET_MAP), indexPath, 4 * 1024 * 1024);
      requireObject(value.assets);
      assetMap = { ...assetMap, status: 'present', ageSeconds: age(info.mtimeMs) };
    } catch (error) { assetMap.status = stateOf(error); }
  }

  const observed = compare && target
    ? await (await import('../qdrant/workspace-read.js')).inspectWorkspaceStore(target, ws.env.QDRANT_API_KEY, prune)
    : [];
  const sourceReports = sources.map(({ eligible, directory: _directory, ...source }) => ({
    ...source,
    withoutCheckpoint: eligible.filter(key => !checkpoints.some(item =>
      item.status === 'present' && item.collection === source.collection && item.source === key)),
  }));
  const localUnknown = index !== 'present' || locks.some(lock => lock.blocking) ||
    checkpoints.some(item => item.status !== 'present' || item.observation !== 'present') ||
    sourceReports.some(source => source.status !== 'present' || source.unmapped.length || source.withoutCheckpoint.length) ||
    (assetMap && assetMap.status !== 'present');
  const collections = (target?.collections ?? []).map(collection => {
    const store = observed.find(item => item.collection === collection);
    const acceptedUnits = index === 'present' && !checkpoints.some(item => item.status !== 'present')
      ? checkpoints.filter(item => item.collection === collection).reduce((sum, item) => sum + (item.acceptedUnits ?? 0), 0)
      : undefined;
    const drift = !compare ? 'unobserved' : localUnknown || store?.status === 'unavailable' || store?.count === undefined ||
      acceptedUnits === undefined ? 'uncertain' : store.count === acceptedUnits ? 'counts-match' : 'count-mismatch';
    return { collection, countStatus: store?.status ?? 'unobserved', count: store?.count, acceptedUnits, drift,
      ...(prune && { inventory: store?.inventory ?? 'unobserved' }) };
  });
  const readiness = locks.some(lock => lock.blocking) ? 'blocked'
    : !target ? (index === 'invalid' || index === 'uncertain' ? 'uncertain' : 'empty')
      : localUnknown || ledger.status !== 'present' || collections.some(c => c.drift !== 'counts-match') ? 'uncertain' : 'ready';
  const operatorReview = locks.some(lock => lock.blocking)
    ? 'Stop all participating writers, establish quiescence and reconcile the exact receipt, ledger, checkpoints and store evidence before any separately authorised clearance.'
    : undefined;

  const localCandidates = checkpoints.filter(item => item.observation === 'missing' || item.observation === 'outside-enabled-source')
    .map(({ slot, collection, source, observation }) => ({ slot, collection, source, reason: observation }));
  const storeCandidates = observed.flatMap(({ collection, points }) => points.flatMap(({ id, payload }) => {
    const scope = locateSource(ws, registry, collection, payload?.source);
    const checkpoint = scope && checkpoints.find(item => item.status === 'present' &&
      item.collection === collection && item.source === payload?.source);
    const bindingMatches = target && checkpoint && payload?.workspaceId === ws.workspaceId &&
      payload.collection === collection && payload.generation === checkpoint.generation &&
      matchesWorkspaceStoreTarget(payload.storeTarget, target);
    if (bindingMatches && checkpoint.observation === 'present') return [];
    return [{ collection, id, ...(scope && { source: payload?.source }),
      reason: bindingMatches ? checkpoint.observation : 'ownership-unproved',
      ownership: 'unproved' }];
  }));

  return { workspaceId: ws.workspaceId, report: command, readiness, index, locks, operatorReview,
    ledger, assetMap, sources: sourceReports, checkpoints, collections,
    ...(prune && { localCandidates, storeCandidates }) };
}
