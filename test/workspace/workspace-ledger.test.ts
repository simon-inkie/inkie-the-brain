import './mutation-runtime-trap.js';
import {
  existsSync, fsyncSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceSpendTick, readWorkspaceLedger, readWorkspaceSpendCaps, WORKSPACE_LEDGER_LEAF,
  type WorkspaceSpendLedger,
} from '../../core/embedder/workspace-ledger.js';
import {
  withWorkspaceWriter, WORKSPACE_RESERVATION_LOCK, WORKSPACE_WRITER_LOCK,
} from '../../core/workspace-lock.js';
import { fixture, type Fixture } from './fixtures.js';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync) };
});

const target = { qdrantUrl: 'https://fixture.invalid', collections: ['fixture-notes'] };
const day = '2026-11-21';
const clock = () => new Date(day + 'T23:59:59.000Z');
const amount = { tokens: 7, costUsd: 0.25 };
const reserved = { ...amount, calls: 1 };
const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;

describe.skipIf(!supported)('workspace spend ledger', () => {
  let f: Fixture;
  beforeEach(() => { f = fixture(); });
  afterEach(() => {
    vi.mocked(fsyncSync).mockReset();
    f.clean();
  });

  function ledger(overrides: Partial<WorkspaceSpendLedger> = {}) {
    return JSON.stringify({
      schemaVersion: 1, workspaceId: f.manifest.workspaceId, storeTarget: target, days: {}, ...overrides,
    });
  }

  it.each([
    ['missing', 'WORKSPACE_LEDGER_MISSING'],
    ['malformed', 'WORKSPACE_LEDGER_INVALID'],
    ['foreign', 'WORKSPACE_LEDGER_BINDING_MISMATCH'],
    ['misbound', 'WORKSPACE_LEDGER_BINDING_MISMATCH'],
    ['nonregular', 'WORKSPACE_FILE_TYPE'],
    ['symlink', 'WORKSPACE_LEDGER_PATH_INVALID'],
  ])('refuses %s ledger state before constructing a paid unit', async (scenario, code) => {
    const ws = f.ws();
    const slot = join(ws.indexDir, WORKSPACE_LEDGER_LEAF);
    const sentinel = f.putPath(join(f.base, 'outside.json'), ledger());
    mkdirSync(ws.indexDir, { recursive: true });
    let original: string | undefined;
    if (scenario === 'malformed') original = '{';
    if (scenario === 'foreign') original = ledger({ workspaceId: '22222222-2222-2222-2222-222222222222' });
    if (scenario === 'misbound') original = ledger({ storeTarget: { ...target, collections: ['fixture-other'] } });
    if (original !== undefined) writeFileSync(slot, original);
    if (scenario === 'nonregular') mkdirSync(slot);
    if (scenario === 'symlink') symlinkSync(sentinel, slot);

    const construct = vi.fn();
    expect(() => readWorkspaceLedger(ws, target)).toThrow(code);
    await expect(withWorkspaceWriter(ws, writer =>
      createWorkspaceSpendTick(ws, target, writer, {}, clock).runUnit(amount, construct),
    )).rejects.toMatchObject({ code });
    expect(construct).not.toHaveBeenCalled();
    expect(existsSync(join(ws.indexDir, WORKSPACE_RESERVATION_LOCK))).toBe(false);
    expect(existsSync(join(ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(false);
    if (scenario === 'missing') expect(existsSync(slot)).toBe(false);
    if (scenario === 'nonregular') expect(lstatSync(slot).isDirectory()).toBe(true);
    if (scenario === 'symlink') expect(readlinkSync(slot)).toBe(sentinel);
    if (original !== undefined) expect(readFileSync(slot, 'utf8')).toBe(original);
    expect(readFileSync(sentinel, 'utf8')).toBe(ledger());
  });

  it('syncs the reservation before the paid unit starts and retains it after failed settlement', async () => {
    const ws = f.ws();
    const slot = f.putPath(join(ws.indexDir, WORKSPACE_LEDGER_LEAF), ledger());
    const pending = new Error('settlement outcome unknown');
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    const synced: string[] = [];
    vi.mocked(fsyncSync).mockImplementation(fd => {
      real.fsyncSync(fd);
      const path = readlinkSync('/proc/self/fd/' + fd);
      if (path.endsWith('.tmp')) synced.push('file');
      if (path === ws.indexDir && JSON.parse(readFileSync(slot, 'utf8')).days[day]) synced.push('directory');
    });
    const construct = vi.fn(async bucket => {
      expect(bucket).toEqual(reserved);
      expect(JSON.parse(readFileSync(slot, 'utf8')).days).toEqual({ [day]: reserved });
      expect(synced.slice(0, 2)).toEqual(['file', 'directory']);
      expect(existsSync(join(ws.indexDir, WORKSPACE_WRITER_LOCK))).toBe(true);
      throw pending;
    });
    await expect(withWorkspaceWriter(ws, writer =>
      createWorkspaceSpendTick(ws, target, writer, {}, clock).runUnit(amount, construct),
    )).rejects.toBe(pending);
    expect(construct).toHaveBeenCalledTimes(1);
    expect(readWorkspaceLedger(ws, target).days).toEqual({ [day]: reserved });
  });

  it('retains both locks and never starts the paid unit after an uncertain directory sync', async () => {
    const ws = f.ws();
    const slot = f.putPath(join(ws.indexDir, WORKSPACE_LEDGER_LEAF), ledger());
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(fsyncSync).mockImplementation(fd => {
      if (readlinkSync('/proc/self/fd/' + fd) === ws.indexDir && JSON.parse(readFileSync(slot, 'utf8')).days[day])
        throw new Error('injected directory sync failure');
      real.fsyncSync(fd);
    });
    const construct = vi.fn();
    await expect(withWorkspaceWriter(ws, writer =>
      createWorkspaceSpendTick(ws, target, writer, {}, clock).runUnit(amount, construct),
    )).rejects.toMatchObject({ code: 'WORKSPACE_WRITE_UNCERTAIN' });
    expect(construct).not.toHaveBeenCalled();
    expect(readWorkspaceLedger(ws, target).days).toEqual({ [day]: reserved });
    for (const lock of [WORKSPACE_WRITER_LOCK, WORKSPACE_RESERVATION_LOCK])
      expect(existsSync(join(ws.indexDir, lock))).toBe(true);
  });

  it('validates caps and enforces the hard cap and per-tick limit before a paid unit', async () => {
    const ws = f.ws();
    f.putPath(join(ws.indexDir, WORKSPACE_LEDGER_LEAF), ledger());
    for (const config of [
      { EMBED_DAILY_HARD_CAP_USD: 'Infinity' },
      { EMBED_DAILY_BUDGET_USD: '0' },
      { MAX_EMBEDS_PER_TICK: '1.5' },
    ]) expect(() => readWorkspaceSpendCaps(config)).toThrow('WORKSPACE_SPEND_CAP_INVALID');
    const construct = vi.fn();
    await withWorkspaceWriter(ws, async writer => {
      const env = { EMBED_DAILY_HARD_CAP_USD: '0.5', MAX_EMBEDS_PER_TICK: '1' };
      const tick = createWorkspaceSpendTick(ws, target, writer, env, clock);
      await expect(tick.runUnit({ ...amount, costUsd: 0.5 }, construct)).rejects.toThrow('WORKSPACE_SPEND_HARD_CAP');
      await tick.runUnit(amount, construct);
      await expect(tick.runUnit(amount, construct)).rejects.toThrow('WORKSPACE_SPEND_TICK_LIMIT');
      const retry = createWorkspaceSpendTick(ws, target, writer, env, clock);
      await expect(retry.runUnit(amount, construct)).rejects.toThrow('WORKSPACE_SPEND_HARD_CAP');
    });
    expect(construct).toHaveBeenCalledTimes(1);
    expect(readWorkspaceLedger(ws, target).days).toEqual({ [day]: reserved });
  });
});
