import './mutation-runtime-trap.js';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireWorkspaceReservation,
  acquireWorkspaceWriter,
  withWorkspaceWriter,
  WORKSPACE_RESERVATION_LOCK,
  WORKSPACE_WRITER_LOCK,
  type WorkspaceLock,
} from '../../core/workspace-lock.js';
import { loadWorkspace } from '../../core/workspace.js';
import { fixture, type Fixture } from './fixtures.js';

const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;

describe.skipIf(!supported)('workspace mutation locks', () => {
  let f: Fixture;
  const held: WorkspaceLock[] = [];

  beforeEach(() => { f = fixture(); });
  afterEach(() => {
    for (const lock of held.splice(0).reverse()) lock.abandon();
    f.clean();
  });

  function keep<T extends WorkspaceLock>(lock: T): T {
    held.push(lock);
    return lock;
  }

  it('converges workspace aliases on one private writer slot and admits a new owner after release', () => {
    const ws = f.ws();
    const alias = join(f.base, 'alias');
    symlinkSync(f.root, alias, 'dir');
    const aliased = loadWorkspace({ ...f.env, WORKSPACE_ROOT: alias })!;
    const writer = keep(acquireWorkspaceWriter(ws));
    const slot = join(ws.indexDir, WORKSPACE_WRITER_LOCK);
    const first = readFileSync(slot, 'utf8');
    expect(lstatSync(slot).mode & 0o777).toBe(0o600);
    expect(JSON.parse(first)).toMatchObject({ schemaVersion: 1, workspaceId: ws.workspaceId, kind: 'writer' });
    expect(() => acquireWorkspaceWriter(aliased)).toThrow('WORKSPACE_LOCK_BUSY');
    expect(readFileSync(slot, 'utf8')).toBe(first);
    writer.release();
    expect(existsSync(slot)).toBe(false);
    const next = keep(acquireWorkspaceWriter(aliased));
    expect(next.path).toBe(slot);
    expect(JSON.parse(readFileSync(slot, 'utf8')).ownerToken).not.toBe(JSON.parse(first).ownerToken);
    next.release();
  });

  it('enforces writer then reservation ordering and leaves a pre-existing reservation untouched', () => {
    const ws = f.ws();
    const writer = keep(acquireWorkspaceWriter(ws));
    const slot = join(ws.indexDir, WORKSPACE_RESERVATION_LOCK);
    writeFileSync(slot, 'interrupted allocation\n', { mode: 0o600 });
    expect(() => acquireWorkspaceReservation(ws, writer)).toThrow('WORKSPACE_LOCK_BUSY');
    expect(readFileSync(slot, 'utf8')).toBe('interrupted allocation\n');
    writer.release();
    expect(readFileSync(slot, 'utf8')).toBe('interrupted allocation\n');
  });

  it('shares both slots across aliases and holds the writer through asynchronous settlement', async () => {
    const ws = f.ws();
    const alias = join(f.base, 'alias');
    symlinkSync(f.root, alias, 'dir');
    const aliased = loadWorkspace({ ...f.env, WORKSPACE_ROOT: alias })!;
    let settle!: (value: string) => void;
    const settled = new Promise<string>(resolve => { settle = resolve; });
    const competitor = vi.fn();
    const run = withWorkspaceWriter(ws, async writer => {
      const reservation = keep(acquireWorkspaceReservation(aliased, writer));
      expect(reservation.path).toBe(join(ws.indexDir, WORKSPACE_RESERVATION_LOCK));
      expect(() => acquireWorkspaceReservation(ws, writer)).toThrow('WORKSPACE_LOCK_ORDER');
      reservation.release();
      return settled;
    });
    try {
      await expect(withWorkspaceWriter(aliased, competitor)).rejects.toThrow('WORKSPACE_LOCK_BUSY');
      expect(competitor).not.toHaveBeenCalled();
    } finally {
      settle('settled');
      await expect(run).resolves.toBe('settled');
    }
    await expect(withWorkspaceWriter(aliased, writer => writer.path))
      .resolves.toBe(join(ws.indexDir, WORKSPACE_WRITER_LOCK));
  });

  it('allows exactly one reservation under the writer and releases in reverse order', () => {
    const ws = f.ws();
    const writer = keep(acquireWorkspaceWriter(ws));
    const reservation = keep(acquireWorkspaceReservation(ws, writer));
    expect(reservation.path).toBe(join(ws.indexDir, WORKSPACE_RESERVATION_LOCK));
    expect(() => acquireWorkspaceReservation(ws, writer)).toThrow('WORKSPACE_LOCK_ORDER');
    expect(() => writer.release()).toThrow('WORKSPACE_LOCK_ORDER');
    expect(() => reservation.assertOwned()).not.toThrow();
    reservation.release();
    expect(existsSync(reservation.path)).toBe(false);
    writer.release();
    expect(existsSync(writer.path)).toBe(false);
  });

  it('preserves a replacement lock and the original displaced entry after failed release', () => {
    const writer = keep(acquireWorkspaceWriter(f.ws()));
    const original = readFileSync(writer.path, 'utf8');
    const displaced = `${writer.path}.displaced`;
    renameSync(writer.path, displaced);
    writeFileSync(writer.path, 'replacement\n', { mode: 0o600 });
    expect(() => writer.release()).toThrow('WORKSPACE_IDENTITY_CHANGED');
    expect(readFileSync(writer.path, 'utf8')).toBe('replacement\n');
    expect(readFileSync(displaced, 'utf8')).toBe(original);
  });

  it('does not remove a same-inode lock with a changed owner receipt', () => {
    const writer = keep(acquireWorkspaceWriter(f.ws()));
    const inode = lstatSync(writer.path).ino;
    const changed = { ...JSON.parse(readFileSync(writer.path, 'utf8')), ownerToken: 'different-owner' };
    writeFileSync(writer.path, JSON.stringify(changed));
    expect(lstatSync(writer.path).ino).toBe(inode);
    expect(() => writer.release()).toThrow('WORKSPACE_LOCK_OWNERSHIP_LOST');
    expect(JSON.parse(readFileSync(writer.path, 'utf8'))).toEqual(changed);
  });

  it('preserves both trees after index parent replacement', () => {
    const ws = f.ws();
    const writer = keep(acquireWorkspaceWriter(ws));
    const original = readFileSync(writer.path, 'utf8');
    const displaced = `${ws.indexDir}.displaced`;
    renameSync(ws.indexDir, displaced);
    mkdirSync(ws.indexDir);
    writeFileSync(writer.path, 'replacement\n', { mode: 0o600 });
    expect(() => writer.release()).toThrow('WORKSPACE_IDENTITY_CHANGED');
    expect(readFileSync(writer.path, 'utf8')).toBe('replacement\n');
    expect(readFileSync(join(displaced, WORKSPACE_WRITER_LOCK), 'utf8')).toBe(original);
  });

  it('retains both guards if an active reservation loses its named slot', () => {
    const ws = f.ws();
    const writer = keep(acquireWorkspaceWriter(ws));
    const reservation = keep(acquireWorkspaceReservation(ws, writer));
    const original = readFileSync(writer.path, 'utf8');
    renameSync(reservation.path, `${reservation.path}.displaced`);
    writeFileSync(reservation.path, 'replacement\n', { mode: 0o600 });
    expect(() => reservation.release()).toThrow('WORKSPACE_IDENTITY_CHANGED');
    expect(() => writer.release()).toThrow('WORKSPACE_LOCK_UNCERTAIN');
    expect(readFileSync(writer.path, 'utf8')).toBe(original);
    expect(readFileSync(reservation.path, 'utf8')).toBe('replacement\n');
  });

  it('retains the reservation when its writer has been replaced', () => {
    const ws = f.ws();
    const writer = keep(acquireWorkspaceWriter(ws));
    const reservation = keep(acquireWorkspaceReservation(ws, writer));
    const original = readFileSync(reservation.path, 'utf8');
    renameSync(writer.path, `${writer.path}.displaced`);
    writeFileSync(writer.path, 'replacement\n', { mode: 0o600 });
    expect(() => reservation.release()).toThrow('WORKSPACE_IDENTITY_CHANGED');
    expect(readFileSync(writer.path, 'utf8')).toBe('replacement\n');
    expect(readFileSync(reservation.path, 'utf8')).toBe(original);
  });

  it('refuses a symlink in the writer slot without touching its target', () => {
    const ws = f.ws();
    mkdirSync(ws.indexDir, { recursive: true });
    const outside = join(f.base, 'another-file');
    const slot = join(ws.indexDir, WORKSPACE_WRITER_LOCK);
    writeFileSync(outside, 'outside\n');
    symlinkSync(outside, slot);
    expect(() => acquireWorkspaceWriter(ws)).toThrow('WORKSPACE_LOCK_SLOT_INVALID');
    expect(lstatSync(slot).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  it('refuses takeover after a fresh process is killed with both locks held', () => {
    const ws = f.ws();
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { registerHooks } from 'node:module';
      const forbidden = specifier => /qdrant|genai|embedder|^(?:node:)?(?:net|tls|http|https|http2)$/.test(specifier);
      registerHooks({ resolve(specifier, context, nextResolve) {
        if (forbidden(specifier)) throw new Error('Forbidden runtime import: ' + specifier);
        return nextResolve(specifier, context);
      } });
      globalThis.fetch = () => { throw new Error('Forbidden network call'); };
      const { loadWorkspace } = await import('./core/workspace.ts');
      const { acquireWorkspaceWriter, acquireWorkspaceReservation } = await import('./core/workspace-lock.ts');
      const ws = loadWorkspace();
      const writer = acquireWorkspaceWriter(ws);
      acquireWorkspaceReservation(ws, writer).assertOwned();
      process.kill(process.pid, 'SIGKILL');
    `], { cwd: resolve('.'), env: { ...f.env, TSX_DISABLE_CACHE: '1' }, encoding: 'utf8', timeout: 8_000 });
    expect(child.stderr).toBe('');
    expect(child.signal).toBe('SIGKILL');
    const paths = [WORKSPACE_WRITER_LOCK, WORKSPACE_RESERVATION_LOCK].map(leaf => join(ws.indexDir, leaf));
    const receipts = paths.map(path => readFileSync(path, 'utf8'));
    expect(receipts.map(raw => JSON.parse(raw).kind)).toEqual(['writer', 'reservation']);
    expect(() => acquireWorkspaceWriter(ws)).toThrow('WORKSPACE_LOCK_BUSY');
    expect(paths.map(path => readFileSync(path, 'utf8'))).toEqual(receipts);
  });
});
