import {
  closeSync, constants, fstatSync, lstatSync, openSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  assertWorkspaceStoreTarget, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget,
} from '../workspace-collection.js';
import {
  atomicDerivedSync, canonicalLoose, createDerivedSync, entryExists, fail, openHeldSync, readHeldFileSync, revalidateHeld,
  sameIdentity, WorkspaceError, type Authorise,
} from '../workspace-fs.js';
import {
  acquireWorkspaceReservation, type WorkspaceReservationLock, type WorkspaceWriterLock,
} from '../workspace-lock.js';
import { resolveWorkspaceWrite, validateWorkspaceIdentity, type Workspace } from '../workspace.js';

export const WORKSPACE_LEDGER_LEAF = 'embed-spend-ledger.json';

const BYTE_LIMIT = 1024 * 1024;
const DECIMAL = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const UTC_DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface WorkspaceSpendCaps {
  readonly dailyHardCapUsd: number;
  readonly dailyBudgetUsd: number;
  readonly maxEmbedsPerTick: number;
}

export interface WorkspaceSpendAmount {
  readonly tokens: number;
  readonly costUsd: number;
}

export interface WorkspaceSpendBucket extends WorkspaceSpendAmount {
  readonly calls: number;
}

export interface WorkspaceSpendLedger {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly storeTarget: WorkspaceStoreTarget;
  readonly days: Readonly<Record<string, WorkspaceSpendBucket>>;
}

export interface WorkspaceSpendTick {
  runUnit<T>(amount: WorkspaceSpendAmount, run: (bucket: WorkspaceSpendBucket) => T | Promise<T>): Promise<T>;
}

function configuredCap(env: NodeJS.ProcessEnv, key: string, fallback: string, integer = false): number {
  const raw = env[key] ?? fallback;
  const value = Number(raw);
  if (!(integer ? /^[0-9]+$/ : DECIMAL).test(raw) || !Number.isFinite(value) || value <= 0 ||
      (integer && !Number.isSafeInteger(value))) fail('WORKSPACE_SPEND_CAP_INVALID', `${key} must be positive and finite`);
  return value;
}

export function readWorkspaceSpendCaps(env: NodeJS.ProcessEnv): WorkspaceSpendCaps {
  return Object.freeze({
    dailyHardCapUsd: configuredCap(env, 'EMBED_DAILY_HARD_CAP_USD', '20'),
    dailyBudgetUsd: configuredCap(env, 'EMBED_DAILY_BUDGET_USD', '5'),
    maxEmbedsPerTick: configuredCap(env, 'MAX_EMBEDS_PER_TICK', '5000', true),
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCost(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validDay(day: string): boolean {
  if (!UTC_DAY.test(day)) return false;
  const time = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

function parseLedger(bytes: Buffer, ws: Workspace, target: WorkspaceStoreTarget): WorkspaceSpendLedger {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('WORKSPACE_LEDGER_INVALID', 'ledger is not valid UTF-8 JSON'); }
  if (!exact(value, ['schemaVersion', 'workspaceId', 'storeTarget', 'days']) || value.schemaVersion !== 1 ||
      !record(value.days)) {
    fail('WORKSPACE_LEDGER_INVALID', 'ledger has an invalid schema or shape');
  }
  if (value.workspaceId !== ws.workspaceId || !matchesWorkspaceStoreTarget(value.storeTarget, target)) {
    fail('WORKSPACE_LEDGER_BINDING_MISMATCH', 'ledger workspace or concrete store target differs');
  }
  const days: Record<string, WorkspaceSpendBucket> = {};
  for (const [day, bucket] of Object.entries(value.days)) {
    if (!validDay(day) || !exact(bucket, ['tokens', 'costUsd', 'calls']) ||
        !isCount(bucket.tokens) || !isCost(bucket.costUsd) || !isCount(bucket.calls)) {
      fail('WORKSPACE_LEDGER_INVALID', 'ledger has an invalid UTC day or spend bucket');
    }
    days[day] = Object.freeze({ tokens: bucket.tokens, costUsd: bucket.costUsd, calls: bucket.calls });
  }
  return Object.freeze({ schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: Object.freeze(days) });
}

function authorisePath(ws: Workspace, path: string): Authorise {
  return requested => {
    validateWorkspaceIdentity(ws);
    if (resolve(requested) !== path || canonicalLoose(requested) !== path ||
        resolveWorkspaceWrite(ws, path, { within: ws.paths.local }) !== path) {
      fail('WORKSPACE_LEDGER_PATH_INVALID', 'ledger path must remain within its canonical index directory');
    }
    if (!entryExists(path)) fail('WORKSPACE_LEDGER_MISSING', 'ledger must be provisioned explicitly');
    return path;
  };
}

function ledgerPath(ws: Workspace): string { return join(ws.indexDir, WORKSPACE_LEDGER_LEAF); }

function loadLedger(ws: Workspace, target: WorkspaceStoreTarget, writable: boolean) {
  assertWorkspaceStoreTarget(target);
  const path = ledgerPath(ws);
  const authorise = authorisePath(ws, path);
  const read = readHeldFileSync(path, authorise, BYTE_LIMIT);
  if (writable) {
    const { fd } = openHeldSync(path, authorise);
    let writeFd: number | undefined;
    try {
      const held = revalidateHeld(fd, path, path, authorise);
      if (!sameIdentity(held, read.info)) fail('WORKSPACE_IDENTITY_CHANGED', 'ledger changed before writable preflight');
      if (!(held.mode & 0o222)) fail('WORKSPACE_LEDGER_READ_ONLY', 'ledger is read-only');
      try { writeFd = openSync(`/proc/self/fd/${fd}`, constants.O_RDWR | constants.O_NONBLOCK); }
      catch { fail('WORKSPACE_LEDGER_READ_ONLY', 'ledger cannot be opened writable'); }
      if (!sameIdentity(held, fstatSync(writeFd))) fail('WORKSPACE_IDENTITY_CHANGED', 'writable ledger identity differs');
      revalidateHeld(fd, path, path, authorise);
    } finally {
      try { if (writeFd !== undefined) closeSync(writeFd); }
      finally { closeSync(fd); }
    }
  }
  return { ledger: parseLedger(read.bytes, ws, target), info: read.info };
}

/** Read-only inspection does not lock, create directories or allocate state. */
export function readWorkspaceLedger(ws: Workspace, target: WorkspaceStoreTarget, writable = false): WorkspaceSpendLedger {
  return loadLedger(ws, target, writable).ledger;
}

function encode(ledger: WorkspaceSpendLedger): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(ledger)}\n`);
  if (bytes.length > BYTE_LIMIT) fail('WORKSPACE_LEDGER_INVALID', 'ledger exceeds the byte limit');
  return bytes;
}

function withReservation<T>(ws: Workspace, writer: WorkspaceWriterLock, fn: (lock: WorkspaceReservationLock) => T): T {
  const lock = acquireWorkspaceReservation(ws, writer);
  let result: T;
  try {
    result = fn(lock);
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'WORKSPACE_WRITE_UNCERTAIN') {
      lock.abandon();
      throw error;
    }
    try {
      lock.release();
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], 'Workspace reservation and lock release failed', { cause: error });
    }
    throw error;
  }
  lock.release();
  return result;
}

/** Allocate only on an explicit operator request with the writer already held. */
export function provisionWorkspaceLedger(
  ws: Workspace, target: WorkspaceStoreTarget, writer: WorkspaceWriterLock,
): WorkspaceSpendLedger {
  assertWorkspaceStoreTarget(target);
  const ledger: WorkspaceSpendLedger = {
    schemaVersion: 1,
    workspaceId: ws.workspaceId,
    storeTarget: { qdrantUrl: target.qdrantUrl, collections: target.collections },
    days: {},
  };
  const path = ledgerPath(ws);
  return withReservation(ws, writer, lock => {
    createDerivedSync(path, encode(ledger), requested => {
      lock.assertOwned();
      if (resolve(requested) !== path || dirname(path) !== ws.indexDir ||
          resolveWorkspaceWrite(ws, ws.indexDir, { within: ws.paths.local }) !== ws.indexDir) {
        fail('WORKSPACE_LEDGER_PATH_INVALID', 'ledger path must remain within its canonical index directory');
      }
      return path;
    });
    return ledger;
  });
}

function utcDay(now: Date): string {
  const day = Number.isFinite(now.getTime()) ? now.toISOString().slice(0, 10) : '';
  if (!validDay(day)) fail('WORKSPACE_SPEND_CLOCK_INVALID', 'clock must provide a valid UTC day');
  return day;
}

/** Create once for each writer-owned tick. The caller keeps the writer through store ACK and checkpoint. */
export function createWorkspaceSpendTick(
  ws: Workspace, target: WorkspaceStoreTarget, writer: WorkspaceWriterLock,
  env: NodeJS.ProcessEnv = ws.env, clock: () => Date = () => new Date(),
): WorkspaceSpendTick {
  const caps = readWorkspaceSpendCaps(env);
  assertWorkspaceStoreTarget(target);
  const binding = Object.freeze({ qdrantUrl: target.qdrantUrl, collections: Object.freeze([...target.collections]) });
  withReservation(ws, writer, () => loadLedger(ws, binding, true));
  let calls = 0;
  let active = false;
  return {
    async runUnit(amount, run) {
      if (active) fail('WORKSPACE_SPEND_ACTIVE', 'wait for the current provider unit to settle');
      if (calls >= caps.maxEmbedsPerTick) fail('WORKSPACE_SPEND_TICK_LIMIT', 'per-tick embed limit reached');
      if (!amount || !isCount(amount.tokens) || !isCost(amount.costUsd))
        fail('WORKSPACE_SPEND_AMOUNT_INVALID', 'reservation requires finite cost and safe integer tokens');
      active = true;
      try {
        const bucket = withReservation(ws, writer, lock => {
          const day = utcDay(clock());
          const { ledger, info } = loadLedger(ws, binding, true);
          const before = ledger.days[day] ?? { tokens: 0, costUsd: 0, calls: 0 };
          const after = Object.freeze({ tokens: before.tokens + amount.tokens, costUsd: before.costUsd + amount.costUsd, calls: before.calls + 1 });
          if (!isCount(after.tokens) || !isCount(after.calls) || !isCost(after.costUsd) ||
              (amount.costUsd > 0 && after.costUsd <= before.costUsd)) {
            fail('WORKSPACE_SPEND_AMOUNT_INVALID', 'reservation exceeds ledger arithmetic bounds');
          }
          if (after.costUsd >= caps.dailyHardCapUsd) fail('WORKSPACE_SPEND_HARD_CAP', 'reservation meets or exceeds daily hard cap');
          const path = ledgerPath(ws);
          const authorise = authorisePath(ws, path);
          const replacement = encode({ ...ledger, days: { ...ledger.days, [day]: after } });
          atomicDerivedSync(path, replacement, requested => {
            lock.assertOwned();
            const targetPath = authorise(requested);
            if (!sameIdentity(info, lstatSync(targetPath))) fail('WORKSPACE_IDENTITY_CHANGED', 'ledger changed before reservation');
            return targetPath;
          });
          return after;
        });
        calls++;
        writer.assertOwned();
        try { return await run(bucket); }
        finally { writer.assertOwned(); }
      } finally {
        active = false;
      }
    },
  };
}
