import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { classifyWorkspaceFileEvent, type WorkspaceAssetType } from '../workspace-file-events.js';
import { getMimeType, type WorkspaceMediaCapability } from '../embedder/workspace-media.js';
import type { WorkspaceSpendAmount } from '../embedder/workspace-ledger.js';
import { bindWorkspaceStoreTarget, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget } from '../workspace-collection.js';
import { atomicDerivedSync, entryExists, fail, inside, listHeldSync, readHeldFileSync, readHeldSync, sameIdentity, WorkspaceError } from '../workspace-fs.js';
import { isExcludedSessionPath, workspaceSourceKey, type IndexSource, type WorkspaceIndexRegistry } from '../workspace-index-registry.js';
import { assertWorkspaceWriter, type WorkspaceWriterLock } from '../workspace-lock.js';
import { resolveWorkspaceRead, resolveWorkspaceWrite, type Workspace } from '../workspace.js';
import {
  ingestWorkspaceSources, validVector, type StoredPoint, type WorkspaceIngestOptions, type WorkspaceIngestResult, type WorkspacePoint,
  type WorkspaceSourceWork, type WorkspaceStore, type WorkspaceWorkUnit,
} from './workspace-ingest.js';
import { MAX_MEDIA_UNIT_BYTES, planWorkspacePdf, rawAssetHash, validateNativePdfGroup } from './workspace-pdf.js';
import { hasWorkspaceCheckpoint, readWorkspaceCheckpoint } from './workspace-state.js';

export { classifyWorkspaceAsset } from '../workspace-file-events.js';

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SIDECAR_BYTES = 256 * 1024;
const MAX_PLANNED_BYTES = 64 * 1024 * 1024;
const MAX_PATHS = 2048;
const MAX_CANDIDATES = 1024;
const MAX_ID_ATTEMPTS = 1024;
const MAP_LIMIT = 4 * 1024 * 1024;
export const WORKSPACE_ASSET_MAP_LEAF = 'io-asset-index-state.json';

export interface WorkspaceAssetStore extends WorkspaceStore {
  /** All current-source records (including conflicts) and all exact file-hash
   * matches in this concrete collection. Refuse overflow, without truncating. */
  findAssetCandidates(
    collection: string, source: string, fileHash: string, limit: number,
  ): Promise<readonly StoredPoint[]>;
  /** Occupancy only. A point outside a validated group supplies no vector. */
  hasAssetPointId(collection: string, id: string): Promise<boolean>;
}

export interface WorkspaceAssetOptions extends Pick<WorkspaceIngestOptions, 'dimensions'> {
  readonly store: WorkspaceAssetStore;
  readonly media?: WorkspaceMediaCapability;
  readonly spend?: {
    readonly estimate: (unit: Omit<WorkspaceWorkUnit, 'media'> & {
      readonly media: { readonly mimeType: string; readonly byteLength: number };
    }) => WorkspaceSpendAmount;
    readonly clock?: () => Date;
  };
}

export interface WorkspaceAssetResult extends WorkspaceIngestResult {
  readonly skipped: readonly { readonly source: string; readonly reason: string }[];
}

interface AssetWork {
  readonly type: WorkspaceAssetType;
  readonly collection: string;
  readonly source: string;
  readonly generation: string;
  readonly rawHash: string;
  readonly pages?: number;
  readonly units: readonly WorkspaceWorkUnit[];
}

interface AssetRecord {
  readonly hash: string;
  readonly assetType: WorkspaceAssetType;
  readonly chunks: number;
  readonly indexedAt: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Existing map records are opaque. They never establish ownership or reuse. */
function openAssetMap(ws: Workspace) {
  const path = join(ws.indexDir, WORKSPACE_ASSET_MAP_LEAF);
  const authorise = (requested: string) => {
    if (requested !== path || resolveWorkspaceWrite(ws, requested, { within: ws.indexDir }) !== path)
      fail('WORKSPACE_ASSET_MAP_INVALID', 'asset map must use its fixed workspace slot');
    return path;
  };
  let snapshot = entryExists(authorise(path)) ? readHeldFileSync(path, authorise, MAP_LIMIT) : undefined;
  const assets = new Map<string, unknown>();
  let total: unknown;
  if (snapshot) {
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(snapshot.bytes)); }
    catch { fail('WORKSPACE_ASSET_MAP_INVALID', 'asset map is not valid UTF-8 JSON'); }
    if (!object(parsed) || !object(parsed.assets))
      fail('WORKSPACE_ASSET_MAP_INVALID', 'asset map must contain an assets object');
    total = parsed.totalAssetsIndexed;
    for (const [source, record] of Object.entries(parsed.assets)) assets.set(source, record);
  }
  const indexedAt = new Date().toISOString();
  const entryFor = ({ type, units, rawHash }: AssetWork): AssetRecord =>
    ({ hash: `sha256:${rawHash}`, assetType: type, chunks: units.length, indexedAt });
  const recordFor = (work: AssetWork) => {
    const previous = assets.get(work.source);
    const entry = entryFor(work);
    return object(previous) && previous.hash === entry.hash &&
      previous.assetType === entry.assetType && previous.chunks === entry.chunks ? previous : entry;
  };
  const encode = (merged: ReadonlyMap<string, unknown>) => Buffer.from(JSON.stringify({
    assets: Object.fromEntries(merged), lastRun: indexedAt, totalAssetsIndexed: merged.size,
  }) + '\n');
  return {
    has: (source: string) => assets.has(source),
    checkCapacity(work: readonly AssetWork[]) {
      if (!work.length) return;
      const largest = new Map(assets);
      for (const item of work) {
        const before = assets.get(item.source);
        const after = recordFor(item);
        if (before === undefined || Buffer.byteLength(JSON.stringify(after)) > Buffer.byteLength(JSON.stringify(before)))
          largest.set(item.source, after);
      }
      if (encode(largest).byteLength > MAP_LIMIT)
        fail('WORKSPACE_ASSET_MAP_INVALID', 'asset map exceeds its byte limit');
    },
    complete(writer: WorkspaceWriterLock, work: AssetWork) {
      const { source } = work;
      const record = recordFor(work);
      if (record === assets.get(source) && total === assets.size) return;
      const merged = new Map(assets).set(source, record);
      const bytes = encode(merged);
      atomicDerivedSync(path, bytes, requested => {
        assertWorkspaceWriter(ws, writer);
        const slot = authorise(requested);
        const current = entryExists(slot) ? lstatSync(slot) : undefined;
        if (snapshot ? !current || !sameIdentity(snapshot.info, current) : current)
          fail('WORKSPACE_IDENTITY_CHANGED', 'asset map changed before publication');
        return slot;
      });
      snapshot = readHeldFileSync(path, authorise, MAP_LIMIT);
      assets.set(source, record);
      total = merged.size;
    },
  };
}

function authoriseAssetPath(ws: Workspace, entry: IndexSource, requested: string): string {
  const path = resolveWorkspaceRead(ws, requested);
  if (path !== requested || !inside(entry.path, path) || isExcludedSessionPath(ws, path))
    fail('WORKSPACE_ASSET_PATH_INVALID', 'asset path changed or left its declared source');
  workspaceSourceKey(ws, path);
  return path;
}

function uuid(seed: string): string {
  const hash = rawAssetHash(seed);
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

async function discoverAssets(ws: Workspace, registry: WorkspaceIndexRegistry) {
  const work: AssetWork[] = [];
  const unmapped: { collection: string; source: string }[] = [];
  let bytesPlanned = 0;
  let pathsSeen = 0;
  for (const entry of registry.sources) {
    if (entry.role !== 'assets') continue;
    const { collection } = entry;
    const authorise = (requested: string) => authoriseAssetPath(ws, entry, requested);
    const pending = [authorise(entry.path)];
    while (pending.length) {
      if (++pathsSeen > MAX_PATHS) fail('WORKSPACE_ASSET_INPUT_LIMIT', 'too many declared asset paths');
      const path = pending.pop()!;
      const info = lstatSync(path);
      if (info.isDirectory()) {
        for (const name of listHeldSync(path, authorise).reverse()) {
          if (!name.startsWith('.')) pending.push(join(path, name));
        }
        continue;
      }
      if (isExcludedSessionPath(ws, path)) continue;
      const source = workspaceSourceKey(ws, authorise(path));
      const event = classifyWorkspaceFileEvent(
        registry, path, false, candidate => isExcludedSessionPath(ws, candidate), () => info.isFile() ? 'file' : 'unsafe',
      );
      if (event.kind !== 'add' || !event.assetType) {
        unmapped.push({ collection, source });
        continue;
      }
      const type = event.assetType;
      const bytes = readHeldSync(path, authorise, MAX_FILE_BYTES);
      const rawHash = rawAssetHash(bytes);
      const mimeType = getMimeType(path);
      const filename = basename(source);
      let generation = rawHash;
      let pages: number | undefined;
      let planned: { media: { mimeType: string; bytes: Uint8Array }; payload: Record<string, unknown> }[];
      if (type === 'pdf') {
        const pdf = await planWorkspacePdf(bytes, filename, rawHash);
        pages = pdf.pages;
        planned = pdf.units;
      } else {
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_MEDIA_UNIT_BYTES)
          fail('WORKSPACE_MEDIA_UNIT_LIMIT', 'media unit is empty or exceeds its byte limit');
        const sidecar = path + '.transcript.txt';
        let transcript: string | undefined;
        if (type === 'audio' && inside(entry.path, sidecar) && entryExists(sidecar)) {
          const sidecarBytes = readHeldSync(sidecar, authorise, MAX_SIDECAR_BYTES);
          transcript = new TextDecoder('utf-8', { fatal: true }).decode(sidecarBytes);
          generation = rawAssetHash(`${rawHash}:${rawAssetHash(sidecarBytes)}`);
          bytesPlanned += sidecarBytes.byteLength;
        }
        planned = [{
          media: { mimeType, bytes },
          payload: { title: filename, content: `[Attachment: ${filename}]`, chunk: 0, totalChunks: 1,
            assetType: type, mimeType, contentHash: rawHash, ...(transcript === undefined ? {} : { transcript }) },
        }];
      }
      const units = planned.map(({ media, payload }, chunk) => Object.freeze({
        id: uuid(`${collection}:${source}:${chunk}`), text: '', media: Object.freeze(media),
        payload: Object.freeze({ ...payload, fileHash: `sha256:${rawHash}` }),
      }));
      bytesPlanned += planned.reduce((sum, unit) => sum + unit.media.bytes.byteLength, 0);
      if (bytesPlanned > MAX_PLANNED_BYTES) fail('WORKSPACE_ASSET_INPUT_LIMIT', 'planned media exceeds its byte limit');
      work.push({ type, collection, source, generation, rawHash, pages, units });
    }
  }
  return { work, unmapped };
}

function validStoredSource(source: unknown): source is string {
  // Historical complete groups can have absolute source markers.
  return typeof source === 'string' && !/[\\\0]/.test(source) &&
    source.replace(/^\//, '').split('/').every(part => part && part !== '.' && part !== '..');
}

export async function ingestWorkspaceAssets(
  ws: Workspace, registry: WorkspaceIndexRegistry, target: WorkspaceStoreTarget, options: WorkspaceAssetOptions,
): Promise<WorkspaceAssetResult> {
  const bound = bindWorkspaceStoreTarget(registry, target.qdrantUrl);
  if (!matchesWorkspaceStoreTarget(target, bound))
    fail('WORKSPACE_TARGET_INVALID', 'target does not match the registry binding');
  const { store, media, dimensions, spend } = options;
  const skipped: { source: string; reason: string }[] = [];
  const result = await ingestWorkspaceSources(ws, bound, prepareWorkspaceAssets(ws, registry, bound, { ...options, allowSpend: !!spend }, skipped), {
    store, dimensions, spend: spend && {
      clock: spend.clock,
      estimate: unit => {
        const { mimeType, bytes } = unit.media!;
        return spend.estimate({ ...unit, media: { mimeType, byteLength: bytes.byteLength } });
      },
      createProvider: () => ({
        dimensions: media?.dimensions ?? dimensions,
        embedText: () => fail('WORKSPACE_MEDIA_CAPABILITY_INVALID', 'asset units require the declared media capability'),
        embedMedia: media && (input => media.embedMedia({ ...input, bytes: Buffer.from(input.bytes) })),
      }),
    },
  });
  return { ...result, status: skipped.length ? 'partial' : result.status, skipped };
}

export async function* prepareWorkspaceAssets(
  ws: Workspace, registry: WorkspaceIndexRegistry, bound: WorkspaceStoreTarget,
  { store, media, dimensions, allowSpend }: Omit<WorkspaceAssetOptions, 'spend'> & { allowSpend: boolean }, skipped: { source: string; reason: string }[],
): AsyncGenerator<WorkspaceSourceWork> {
  const skip = (source: string, reason: string) => { skipped.push({ source, reason }); };
  const map = openAssetMap(ws);
  const { work, unmapped } = await discoverAssets(ws, registry);
  for (const { collection, source } of unmapped) {
    // The asset map can be absent after an ACK or after interrupted publication.
    if (map.has(source) || hasWorkspaceCheckpoint(ws, source)) {
      skip(source, 'unmapped');
      continue;
    }
    await store.validateTarget(bound, collection);
    if ((await store.findOwnedSource(collection, source)).length) skip(source, 'unmapped');
  }
  const ready: WorkspaceSourceWork[] = [];
  const publishable: AssetWork[] = [];
  const allocated = new Map<string, Set<string>>();
  for (const item of work) {
    const { collection, source, generation, rawHash, pages } = item;
    let checkpoint: ReturnType<typeof readWorkspaceCheckpoint>;
    try {
      checkpoint = readWorkspaceCheckpoint(ws, { target: bound, collection, source, generation }, 'units');
    } catch (error) {
      if (!(error instanceof WorkspaceError) || error.code !== 'WORKSPACE_CHECKPOINT_GENERATION_MISMATCH') throw error;
      skip(source, 'replacement-required');
      continue;
    }
    await store.validateTarget(bound, collection);
    const hash = `sha256:${rawHash}`;
    const candidates = await store.findAssetCandidates(collection, source, hash, MAX_CANDIDATES);
    const groups = new Map<string, StoredPoint[]>();
    const valid = candidates.length <= MAX_CANDIDATES && candidates.every(point => {
      const p = point.payload;
      if (!validStoredSource(p.source) || p.collection !== collection || p.fileHash !== hash ||
          (['workspaceId', 'storeTarget', 'generation'].some(key => key in p) &&
            (p.workspaceId !== ws.workspaceId || !matchesWorkspaceStoreTarget(p.storeTarget, bound) ||
              p.generation !== (p.source === source ? generation : rawHash)))) return false;
      const group = groups.get(p.source) ?? [];
      group.push(point);
      groups.set(p.source, group);
      return true;
    });
    if (!valid) {
      skip(source, 'conflicting asset points');
      continue;
    }

    const local = groups.get(source);
    const group = local ?? (groups.size === 1 ? groups.values().next().value : undefined);
    const present = new Map<number, StoredPoint>();
    let relocated = false;
    if (pages !== undefined && groups.size) {
      const layout = group && validateNativePdfGroup(group, source, rawHash, pages, dimensions);
      if (!group || !layout || (layout.partial && (!local || groups.size !== 1))) {
        skip(source, 'incomplete, malformed or ambiguous native PDF group');
        continue;
      }
      relocated = !local;
      for (const point of group) {
        const chunk = point.payload.chunk as number;
        present.set(layout.layout === 'producer' ? chunk / 6 : chunk, point);
      }
    } else if (local) {
      const [point] = local;
      if (local.length !== 1 || !point.id || !validVector(point.vector, dimensions) ||
          !Object.entries(item.units[0].payload).every(([key, value]) => isDeepStrictEqual(point.payload[key], value))) {
        skip(source, 'conflicting asset points');
        continue;
      }
      present.set(0, point);
    }

    if (checkpoint && (checkpoint.acceptedUnits > item.units.length ||
        item.units.slice(0, checkpoint.acceptedUnits).some((_, i) => relocated || !present.has(i))))
      fail('WORKSPACE_CHECKPOINT_INVALID', 'accepted media units are missing from the concrete target');
    if (present.size < item.units.length) {
      if (!media || media.dimensions !== dimensions || item.units.some(unit => !media.supports(unit.media!.mimeType))) {
        skip(source, 'media capability unavailable');
        continue;
      }
      if (!allowSpend) {
        skip(source, 'spend-required');
        continue;
      }
    }

    const reserved = allocated.get(collection) ?? new Set<string>();
    allocated.set(collection, reserved);
    const ids = new Set<string>();
    const relocation: WorkspacePoint[] = [];
    const units: WorkspaceWorkUnit[] = [];
    for (const [i, unit] of item.units.entries()) {
      const accepted = present.get(i);
      if (accepted && !relocated) {
        ids.add(accepted.id);
        reserved.add(accepted.id);
        units.push({ ...unit, id: accepted.id });
        continue;
      }
      const seed = accepted ? uuid(`${collection}:${source}:${accepted.payload.chunk}`) : unit.id;
      let id = seed;
      // Missing units only test occupancy. No ID, content or file-hash match can supply a vector.
      for (let suffix = 1; reserved.has(id) || await store.hasAssetPointId(collection, id); suffix++) {
        if (suffix >= MAX_ID_ATTEMPTS) fail('WORKSPACE_ASSET_ID_LIMIT', 'asset point ID allocation exceeded its limit');
        id = uuid(`${seed}:${suffix}`);
      }
      reserved.add(id);
      units.push({ ...unit, id });
      if (accepted) {
        relocation.push({
          id, vector: [...accepted.vector],
          payload: { ...accepted.payload, contentHash: unit.payload.contentHash,
            source, collection, workspaceId: ws.workspaceId, storeTarget: bound, generation },
        });
      }
    }
    ready.push({ collection, source, generation, units, asset: {
      present: ids, relocation: relocated ? relocation : undefined, complete: writer => map.complete(writer, item),
    } });
    publishable.push(item);
  }
  map.checkCapacity(publishable);
  yield* ready;
}
