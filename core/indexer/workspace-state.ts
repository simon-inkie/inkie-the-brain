import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  assertWorkspaceStoreTarget, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget,
} from '../workspace-collection.js';
import { atomicDerivedSync, entryExists, fail, readHeldFileSync, sameIdentity, type Authorise } from '../workspace-fs.js';
import { assertWorkspaceWriter, type WorkspaceWriterLock } from '../workspace-lock.js';
import { resolveWorkspaceWrite, type Workspace } from '../workspace.js';

const CHECKPOINT_LIMIT_BYTES = 512 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

export interface WorkspaceCheckpointBinding {
  readonly target: WorkspaceStoreTarget;
  readonly collection: string;
  readonly source: string;
  readonly generation: string;
}

export type WorkspaceAcceptedBoundary =
  | { readonly kind: 'units'; readonly acceptedUnits: number }
  | {
      readonly kind: 'session';
      readonly acceptedUnits: number;
      readonly consumedBytes: number;
      readonly prefixSha256: string;
      readonly fingerprintSha256: string;
    };

interface WorkspaceCheckpoint {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly storeTarget: WorkspaceStoreTarget;
  readonly collection: string;
  readonly source: string;
  readonly generation: string;
  readonly boundary: WorkspaceAcceptedBoundary;
}

function invalid(reason: string): never {
  fail('WORKSPACE_CHECKPOINT_INVALID', reason);
}

function validRelativeSource(source: string): boolean {
  return !/[\\\0]/.test(source) &&
    source.split('/').every(part => part && part !== '.' && part !== '..');
}

function validSource(source: unknown): source is string {
  if (typeof source !== 'string') return false;
  const external = /^external:\/\/([a-z0-9][a-z0-9-]*)\/(.+)$/s.exec(source);
  return validRelativeSource(external?.[2] ?? source);
}

function sha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function fields(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function parseBoundary(value: unknown): WorkspaceAcceptedBoundary {
  if (fields(value, ['kind', 'acceptedUnits']) && value.kind === 'units' && counter(value.acceptedUnits))
    return Object.freeze({ kind: value.kind, acceptedUnits: value.acceptedUnits });
  if (fields(value, ['kind', 'acceptedUnits', 'consumedBytes', 'prefixSha256', 'fingerprintSha256']) &&
      value.kind === 'session' && counter(value.acceptedUnits) && counter(value.consumedBytes) &&
      sha256(value.prefixSha256) && sha256(value.fingerprintSha256)) {
    const { kind, acceptedUnits, consumedBytes, prefixSha256, fingerprintSha256 } = value;
    return Object.freeze({ kind, acceptedUnits, consumedBytes, prefixSha256, fingerprintSha256 });
  }
  return invalid('checkpoint boundary has invalid fields');
}

function checkpointSourceSlot(ws: Workspace, source: string, writer?: WorkspaceWriterLock) {
  if (!validSource(source)) invalid('checkpoint source or generation is invalid');
  const path = join(ws.indexDir, `workspace-source-${createHash('sha256').update(source).digest('hex')}.json`);
  const authorise: Authorise = requested => {
    if (writer) assertWorkspaceWriter(ws, writer);
    if (requested !== path || resolveWorkspaceWrite(ws, requested, { within: ws.indexDir }) !== path)
      invalid(`checkpoint must use its fixed slot ${basename(path)}`);
    return path;
  };
  return { path, authorise };
}

function checkpointSlot(ws: Workspace, binding: WorkspaceCheckpointBinding, writer?: WorkspaceWriterLock) {
  const { target, collection, source, generation } = binding;
  if (!sha256(generation)) invalid('checkpoint source or generation is invalid');
  const slot = checkpointSourceSlot(ws, source, writer);
  assertWorkspaceStoreTarget(target);
  if (!target.collections.includes(collection)) invalid('checkpoint collection is not enabled');
  const identity = { schemaVersion: 1, workspaceId: ws.workspaceId, collection, source, generation } as const;
  return { ...slot, identity, target };
}

function readCheckpoint(slot: ReturnType<typeof checkpointSlot>, expectedKind?: WorkspaceAcceptedBoundary['kind'], discoverGeneration = false) {
  const { path, authorise, identity, target } = slot;
  authorise(path);
  if (!entryExists(path)) return null;
  const { bytes, info } = readHeldFileSync(path, authorise, CHECKPOINT_LIMIT_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return invalid('checkpoint is not valid UTF-8 JSON');
  }
  const { generation, ...sourceIdentity } = identity;
  if (!fields(parsed, ['schemaVersion', 'workspaceId', 'storeTarget', 'collection', 'source', 'generation', 'boundary']) ||
      Object.entries(sourceIdentity).some(([key, expected]) => parsed[key] !== expected) || !sha256(parsed.generation) ||
      !matchesWorkspaceStoreTarget(parsed.storeTarget, target))
    invalid('checkpoint identity does not match this workspace, target, source and generation');
  const boundary = parseBoundary(parsed.boundary);
  if (expectedKind !== undefined && boundary.kind !== expectedKind)
    invalid('checkpoint boundary kind does not match this source');
  if (!discoverGeneration && parsed.generation !== generation)
    fail('WORKSPACE_CHECKPOINT_GENERATION_MISMATCH', 'checkpoint identity has a different source generation');
  return { boundary, info, generation: parsed.generation };
}

/** Absent state starts a new source. Present corrupt or foreign state refuses. */
export function readWorkspaceCheckpoint(
  ws: Workspace, binding: WorkspaceCheckpointBinding, expectedKind?: WorkspaceAcceptedBoundary['kind'],
): WorkspaceAcceptedBoundary | null {
  return readCheckpoint(checkpointSlot(ws, binding), expectedKind)?.boundary ?? null;
}

/** Observe the validated unit generation to pass to the removal engine, which rechecks it under the writer. */
export function observeWorkspaceUnitGeneration(ws: Workspace, binding: Omit<WorkspaceCheckpointBinding, 'generation'>) {
  const slot = checkpointSlot(ws, { ...binding, generation: '0'.repeat(64) });
  return readCheckpoint(slot, 'units', true)?.generation;
}

/** Check for existing state when attribution cannot supply a generation. */
export function hasWorkspaceCheckpoint(ws: Workspace, source: string): boolean {
  const { path, authorise } = checkpointSourceSlot(ws, source);
  return entryExists(authorise(path));
}

function checkAdvance(previous: WorkspaceAcceptedBoundary, next: WorkspaceAcceptedBoundary): void {
  if (next.acceptedUnits < previous.acceptedUnits)
    invalid('checkpoint boundary accepted unit count regressed');
  if (previous.kind !== 'session' || next.kind !== 'session') return;
  if (next.consumedBytes < previous.consumedBytes ||
      (next.consumedBytes === previous.consumedBytes && next.prefixSha256 !== previous.prefixSha256) ||
      (next.acceptedUnits === previous.acceptedUnits && next.fingerprintSha256 !== previous.fingerprintSha256))
    invalid('checkpoint session boundary regressed or conflicts with accepted input');
}

/** Publish only after the caller has received store acknowledgement. Session
 * callers must first verify the previously consumed input prefix. */
export function advanceWorkspaceCheckpoint(
  ws: Workspace,
  binding: WorkspaceCheckpointBinding,
  writer: WorkspaceWriterLock,
  boundary: WorkspaceAcceptedBoundary,
): void {
  if (!writer) invalid('checkpoint publication requires this workspace writer');
  const next = parseBoundary(boundary);
  const slot = checkpointSlot(ws, binding, writer);
  const previous = readCheckpoint(slot, next.kind);
  if (previous) {
    checkAdvance(previous.boundary, next);
    if (JSON.stringify(previous.boundary) === JSON.stringify(next)) return;
  }
  const record: WorkspaceCheckpoint = { ...slot.identity, storeTarget: slot.target, boundary: next };
  const bytes = Buffer.from(JSON.stringify(record) + '\n');
  if (bytes.length > CHECKPOINT_LIMIT_BYTES) invalid('checkpoint exceeds its byte limit');
  atomicDerivedSync(slot.path, bytes, requested => {
    const path = slot.authorise(requested);
    const current = entryExists(path) ? lstatSync(path) : undefined;
    if (previous ? !current || !sameIdentity(previous.info, current) : current)
      fail('WORKSPACE_IDENTITY_CHANGED', 'checkpoint changed before publication');
    return path;
  });
}

/** Retire a unit checkpoint after acknowledged removal of its exact owned set. */
export function retireWorkspaceUnitCheckpoint(
  ws: Workspace, binding: WorkspaceCheckpointBinding, writer: WorkspaceWriterLock, acceptedUnits: number,
): void {
  assertWorkspaceWriter(ws, writer);
  const slot = checkpointSlot(ws, binding, writer);
  const previous = readCheckpoint(slot, 'units');
  if (!previous || previous.boundary.acceptedUnits !== acceptedUnits)
    invalid('checkpoint changed before retirement');
  atomicDerivedSync(slot.path, null, requested => {
    const path = slot.authorise(requested);
    if (!sameIdentity(previous.info, lstatSync(path)))
      fail('WORKSPACE_IDENTITY_CHANGED', 'checkpoint changed before retirement');
    return path;
  });
}
