/** Fixed-slot workspace mutation locks.
 *
 * These are participant guards. They detect identity drift and preserve an
 * interrupted lock for operator reconciliation. They do not defend against a
 * hostile process that can write the workspace.
 */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  canonicalLoose,
  ensureParentSync,
  fail,
  openHeldSync,
  revalidateHeld,
  sameIdentity,
  WorkspaceError,
  type Authorise,
} from './workspace-fs.js';
import { validateWorkspaceIdentity, type Workspace } from './workspace.js';

export const WORKSPACE_WRITER_LOCK = 'workspace-writer.lock';
export const WORKSPACE_RESERVATION_LOCK = 'embed-spend-ledger.json.lock';

type LockKind = 'writer' | 'reservation';

export interface WorkspaceLock {
  readonly kind: LockKind;
  readonly path: string;
  assertOwned(): void;
  release(): void;
  /** Close held descriptors without clearing the fixed slot. */
  abandon(): void;
}

export interface WorkspaceWriterLock extends WorkspaceLock {
  readonly kind: 'writer';
}

export interface WorkspaceReservationLock extends WorkspaceLock {
  readonly kind: 'reservation';
}

interface LockReceipt {
  schemaVersion: 1;
  workspaceId: string;
  kind: LockKind;
  ownerToken: string;
}

function lockLeaf(kind: LockKind): string {
  return kind === 'writer' ? WORKSPACE_WRITER_LOCK : WORKSPACE_RESERVATION_LOCK;
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!written) throw new Error('short workspace lock write');
    offset += written;
  }
}

function readBounded(fd: number): Buffer {
  const info = fstatSync(fd);
  if (!info.isFile() || info.size < 1 || info.size > 4096)
    fail('WORKSPACE_LOCK_OWNERSHIP_LOST', 'workspace lock receipt is not a bounded regular file');
  const bytes = Buffer.alloc(info.size);
  let offset = 0;
  while (offset < bytes.length) {
    const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!read) fail('WORKSPACE_LOCK_OWNERSHIP_LOST', 'workspace lock receipt ended early');
    offset += read;
  }
  return bytes;
}

class HeldWorkspaceLock implements WorkspaceLock {
  readonly path: string;
  private closed = false;
  private activeReservations = 0;
  private poisoned = false;

  constructor(
    readonly kind: LockKind,
    private readonly ws: Workspace,
    private readonly lockFd: number,
    private readonly parentFd: number,
    private readonly receipt: Buffer,
    private readonly authoriseSlot: Authorise,
    private readonly authoriseParent: Authorise,
    private readonly writer?: HeldWorkspaceLock,
  ) {
    this.path = join(ws.indexDir, lockLeaf(kind));
  }

  private assertOpen(): void {
    if (this.closed) fail('WORKSPACE_LOCK_CLOSED', 'workspace lock descriptor is closed');
    if (this.poisoned) fail('WORKSPACE_LOCK_UNCERTAIN', 'workspace lock ownership is uncertain');
  }

  assertOwned(): void {
    this.assertOpen();
    this.writer?.assertOwned();
    validateWorkspaceIdentity(this.ws);
    revalidateHeld(this.parentFd, this.ws.indexDir, this.ws.indexDir, this.authoriseParent);
    const held = revalidateHeld(this.lockFd, this.path, this.path, this.authoriseSlot);
    if ((held.mode & 0o777) !== 0o600)
      fail('WORKSPACE_LOCK_OWNERSHIP_LOST', 'workspace lock mode changed');

    let namedFd: number | undefined;
    try {
      namedFd = openSync(
        `/proc/self/fd/${this.parentFd}/${lockLeaf(this.kind)}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      if (!sameIdentity(held, fstatSync(namedFd)) ||
          !readBounded(this.lockFd).equals(this.receipt) ||
          !readBounded(namedFd).equals(this.receipt))
        fail('WORKSPACE_LOCK_OWNERSHIP_LOST', 'workspace lock inode or owner token changed');
    } finally {
      if (namedFd !== undefined) closeSync(namedFd);
    }
  }

  release(): void {
    this.assertOpen();
    if (this.kind === 'writer' && this.activeReservations !== 0)
      fail('WORKSPACE_LOCK_ORDER', 'reservation lock must close before the writer lock');
    try {
      this.assertOwned();
      revalidateHeld(this.parentFd, this.ws.indexDir, this.ws.indexDir, this.authoriseParent);
      unlinkSync(`/proc/self/fd/${this.parentFd}/${lockLeaf(this.kind)}`);
      try {
        fsyncSync(this.parentFd);
      } catch {
        fail('WORKSPACE_LOCK_RELEASE_UNCERTAIN', 'workspace lock was removed but parent sync failed');
      }
      this.writer?.detachReservation();
    } catch (error) {
      this.writer?.poison();
      throw error;
    } finally {
      this.closeDescriptors();
    }
  }

  abandon(): void {
    if (this.closed) return;
    this.writer?.poison();
    this.closeDescriptors();
  }

  attachReservation(): void {
    this.assertOwned();
    if (this.kind !== 'writer' || this.activeReservations !== 0)
      fail('WORKSPACE_LOCK_ORDER', 'reservation lock requires one owned writer lock');
    this.activeReservations = 1;
  }

  detachReservation(): void {
    if (this.activeReservations !== 1)
      fail('WORKSPACE_LOCK_ORDER', 'reservation lock ownership is inconsistent');
    this.activeReservations = 0;
  }

  poison(): void {
    this.poisoned = true;
  }

  matches(ws: Workspace): boolean {
    return this.kind === 'writer' && this.ws.workspaceId === ws.workspaceId &&
      this.ws.rootIdentity.dev === ws.rootIdentity.dev && this.ws.rootIdentity.ino === ws.rootIdentity.ino &&
      this.ws.indexDir === ws.indexDir;
  }

  private closeDescriptors(): void {
    this.closed = true;
    try {
      closeSync(this.lockFd);
    } finally {
      closeSync(this.parentFd);
    }
  }
}

function acquire(ws: Workspace, kind: LockKind, writer?: HeldWorkspaceLock): HeldWorkspaceLock {
  validateWorkspaceIdentity(ws);
  const leaf = lockLeaf(kind);
  const slot = join(ws.indexDir, leaf);
  const authoriseParent: Authorise = requested => {
    validateWorkspaceIdentity(ws);
    if (resolve(requested) !== ws.indexDir || canonicalLoose(requested) !== ws.indexDir)
      fail('WORKSPACE_LOCK_SLOT_INVALID', 'workspace lock parent changed');
    return ws.indexDir;
  };
  const authoriseSlot: Authorise = requested => {
    validateWorkspaceIdentity(ws);
    if (resolve(requested) !== slot || canonicalLoose(requested) !== slot)
      fail('WORKSPACE_LOCK_SLOT_INVALID', 'workspace lock must use its fixed slot');
    return slot;
  };

  ensureParentSync(slot, authoriseSlot);
  const { fd: parentFd } = openHeldSync(ws.indexDir, authoriseParent, true);
  let lockFd: number | undefined;
  let published = false;
  try {
    revalidateHeld(parentFd, ws.indexDir, ws.indexDir, authoriseParent);
    try {
      lockFd = openSync(
        `/proc/self/fd/${parentFd}/${leaf}`,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        fail('WORKSPACE_LOCK_BUSY', `${leaf} already exists and requires reconciliation`);
      throw error;
    }
    published = true;
    const receipt = Buffer.from(`${JSON.stringify({
      schemaVersion: 1,
      workspaceId: ws.workspaceId,
      kind,
      ownerToken: randomUUID(),
    } satisfies LockReceipt)}\n`);
    writeAll(lockFd, receipt);
    fsyncSync(lockFd);
    const lock = new HeldWorkspaceLock(kind, ws, lockFd, parentFd, receipt, authoriseSlot, authoriseParent, writer);
    lock.assertOwned();
    fsyncSync(parentFd);
    return lock;
  } catch (error) {
    if (lockFd !== undefined) closeSync(lockFd);
    closeSync(parentFd);
    if (published && (error as { code?: string }).code !== 'WORKSPACE_LOCK_BUSY')
      fail('WORKSPACE_LOCK_UNCERTAIN', `${leaf} may exist and requires reconciliation`);
    throw error;
  }
}

export function acquireWorkspaceWriter(ws: Workspace): WorkspaceWriterLock {
  return acquire(ws, 'writer') as WorkspaceWriterLock;
}

export function assertWorkspaceWriter(ws: Workspace, writer: WorkspaceWriterLock): void {
  if (!(writer instanceof HeldWorkspaceLock) || !writer.matches(ws))
    fail('WORKSPACE_LOCK_ORDER', 'operation requires this workspace writer');
  writer.assertOwned();
}

/** Hold ownership until the operation settles, then release only our receipt. */
export async function withWorkspaceWriter<T>(
  ws: Workspace,
  operation: (writer: WorkspaceWriterLock) => T | Promise<T>,
): Promise<T> {
  const writer = acquireWorkspaceWriter(ws);
  try {
    let result: T;
    try {
      result = await operation(writer);
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'WORKSPACE_WRITE_UNCERTAIN') throw error;
      try {
        writer.release();
      } catch (releaseError) {
        throw new AggregateError([error, releaseError], 'Workspace operation and writer release failed', { cause: error });
      }
      throw error;
    }
    writer.release();
    return result;
  } finally {
    writer.abandon();
  }
}

export function acquireWorkspaceReservation(
  ws: Workspace,
  writer: WorkspaceWriterLock,
): WorkspaceReservationLock {
  if (!(writer instanceof HeldWorkspaceLock) || !writer.matches(ws))
    fail('WORKSPACE_LOCK_ORDER', 'reservation lock requires the matching owned writer lock');
  writer.attachReservation();
  try {
    return acquire(ws, 'reservation', writer) as WorkspaceReservationLock;
  } catch (error) {
    writer.detachReservation();
    if ((error as { code?: string }).code === 'WORKSPACE_LOCK_UNCERTAIN') writer.poison();
    throw error;
  }
}
