import '../workspace/mutation-runtime-trap.js';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  advanceWorkspaceCheckpoint, readWorkspaceCheckpoint, type WorkspaceAcceptedBoundary,
} from '../../core/indexer/workspace-state.js';
import { bindWorkspaceStoreTarget } from '../../core/workspace-collection.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { acquireWorkspaceWriter } from '../../core/workspace-lock.js';
import { loadWorkspace } from '../../core/workspace.js';

const itLinux = it.runIf(process.platform === 'linux');
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const workspaceId = '11111111-1111-1111-1111-111111111111';
const paths = {
  agents: 'agents', brain: 'brain', silos: 'brain/silos', inbox: 'inbox',
  projects: 'projects', attachments: 'attachments', plugins: 'plugins', local: '.local',
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'brain-checkpoint-'));
  roots.push(root);
  const manifest = { schemaVersion: 1, workspaceId, paths };
  writeFileSync(join(root, 'workspace.json'), JSON.stringify(manifest));
  mkdirSync(join(root, 'brain'));
  writeFileSync(join(root, 'runtime.json'), JSON.stringify({
    schemaVersion: 1,
    index: { collections: { brain: 'fixture-notes' }, sources: [{ id: 'notes', role: 'brain', path: 'brain' }] },
  }));
  const ws = loadWorkspace({ WORKSPACE_ROOT: root })!;
  const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json');
  const target = bindWorkspaceStoreTarget(registry, 'http://127.0.0.1:6333');
  const source = 'brain/example.md';
  const binding = { target, collection: 'fixture-notes', source, generation: hash('text generation') };
  const slot = join(ws.indexDir, `workspace-source-${hash(source)}.json`);
  return { root, manifest, ws, binding, slot };
}

const units = (acceptedUnits: number): WorkspaceAcceptedBoundary => ({ kind: 'units', acceptedUnits });

itLinux('distinguishes a missing source from corrupt state and preserves the existing bytes', () => {
  const { ws, binding, slot } = fixture();
  expect(readWorkspaceCheckpoint(ws, binding)).toBeNull();
  expect(existsSync(ws.indexDir)).toBe(false);
  const writer = acquireWorkspaceWriter(ws);
  try {
    for (const invalid of ['{', '{"schemaVersion":2}', JSON.stringify({ extra: true })]) {
      writeFileSync(slot, invalid);
      expect(() => readWorkspaceCheckpoint(ws, binding)).toThrow();
      expect(() => advanceWorkspaceCheckpoint(ws, binding, writer, units(1))).toThrow();
      expect(readFileSync(slot, 'utf8')).toBe(invalid);
    }
  } finally {
    writer.release();
  }
});

itLinux('atomically publishes a private checkpoint and keeps an already accepted boundary', () => {
  const { ws, binding, slot } = fixture();
  const writer = acquireWorkspaceWriter(ws);
  try {
    advanceWorkspaceCheckpoint(ws, binding, writer, units(1));
    expect(statSync(slot).mode & 0o777).toBe(0o600);
    const first = statSync(slot).ino;
    advanceWorkspaceCheckpoint(ws, binding, writer, units(1));
    expect(statSync(slot).ino).toBe(first);
    advanceWorkspaceCheckpoint(ws, binding, writer, units(3));
    expect(statSync(slot).ino).not.toBe(first);
    expect(readWorkspaceCheckpoint(ws, binding)).toEqual(units(3));
    expect(() => advanceWorkspaceCheckpoint(ws, binding, writer, units(2))).toThrow(/regressed/);
    expect(readWorkspaceCheckpoint(ws, binding)).toEqual(units(3));
  } finally {
    writer.release();
  }
  expect(readdirSync(ws.indexDir)).toEqual([slot.split('/').at(-1)]);
});

itLinux('keeps identity across a complete move but refuses another generation, target or workspace', () => {
  const { ws, binding, root, manifest } = fixture();
  const writer = acquireWorkspaceWriter(ws);
  advanceWorkspaceCheckpoint(ws, binding, writer, units(2));
  writer.release();
  const moved = mkdtempSync(join(tmpdir(), 'brain-checkpoint-relocated-'));
  roots.push(moved);
  cpSync(root, moved, { recursive: true });
  rmSync(root, { recursive: true });
  const copied = loadWorkspace({ WORKSPACE_ROOT: moved })!;
  expect(readWorkspaceCheckpoint(copied, binding)).toEqual(units(2));
  expect(() => readWorkspaceCheckpoint(copied, { ...binding, generation: hash('other') })).toThrow(/identity/);
  expect(() => readWorkspaceCheckpoint(copied, {
    ...binding, target: { ...binding.target, qdrantUrl: 'http://127.0.0.1:8333' },
  })).toThrow(/identity/);
  expect(() => readWorkspaceCheckpoint(copied, {
    ...binding, collection: 'fixture-other', target: { ...binding.target, collections: ['fixture-other'] },
  })).toThrow(/identity/);
  expect(() => readWorkspaceCheckpoint(copied, {
    ...binding, target: { ...binding.target, collections: ['fixture-notes', 'fixture-other'] },
  })).toThrow(/identity/);
  writeFileSync(join(moved, 'workspace.json'), JSON.stringify({ ...manifest, workspaceId: workspaceId.replace('11111111', '22222222') }));
  const foreign = loadWorkspace({ WORKSPACE_ROOT: moved })!;
  expect(() => readWorkspaceCheckpoint(foreign, binding)).toThrow(/identity/);
});

itLinux('refuses alias slots, traversal and nonregular state', () => {
  const { ws, binding, slot, root } = fixture();
  const writer = acquireWorkspaceWriter(ws);
  try {
    const sentinel = join(root, 'sentinel');
    writeFileSync(sentinel, 'untouched truth');
    symlinkSync(sentinel, slot);
    expect(() => readWorkspaceCheckpoint(ws, binding)).toThrow();
    expect(() => advanceWorkspaceCheckpoint(ws, binding, writer, units(1))).toThrow();
    expect(readFileSync(sentinel, 'utf8')).toBe('untouched truth');
    rmSync(slot);
    symlinkSync(join(root, 'absent'), slot);
    expect(() => readWorkspaceCheckpoint(ws, binding)).toThrow();
    rmSync(slot);
    mkdirSync(slot);
    expect(() => readWorkspaceCheckpoint(ws, binding)).toThrow();
    for (const source of ['/tmp/host', '../escaped', 'external://repo/../escape', 'brain//example.md']) {
      expect(() => readWorkspaceCheckpoint(ws, { ...binding, source })).toThrow(/source/);
    }
  } finally {
    writer.release();
  }
});

itLinux('binds a session boundary to its counted units, consumed prefix and stable external key', () => {
  const { ws, binding } = fixture();
  const source = { ...binding, source: 'external://claude-sessions/project/session.jsonl' };
  const first = {
    kind: 'session' as const, acceptedUnits: 2, consumedBytes: 41,
    prefixSha256: hash('prefix'), fingerprintSha256: hash('accepted pair'),
  };
  const writer = acquireWorkspaceWriter(ws);
  try {
    advanceWorkspaceCheckpoint(ws, source, writer, first);
    expect(readWorkspaceCheckpoint(ws, source)).toEqual(first);
    expect(() => advanceWorkspaceCheckpoint(ws, source, writer, { ...first, consumedBytes: 40 })).toThrow(/boundary/);
    expect(() => advanceWorkspaceCheckpoint(ws, source, writer, { ...first, prefixSha256: hash('changed prefix') })).toThrow(/boundary/);
    expect(() => advanceWorkspaceCheckpoint(ws, source, writer, { ...first, fingerprintSha256: hash('changed unit') })).toThrow(/boundary/);
    expect(() => advanceWorkspaceCheckpoint(ws, source, writer, units(2))).toThrow(/boundary/);
    const next = { ...first, acceptedUnits: 3, consumedBytes: 44, prefixSha256: hash('append'), fingerprintSha256: hash('new pair') };
    advanceWorkspaceCheckpoint(ws, source, writer, next);
    expect(readWorkspaceCheckpoint(ws, source)).toEqual(next);
  } finally {
    writer.release();
  }
});

itLinux('refuses publication after writer replacement and under another workspace writer', () => {
  const { ws, binding, slot } = fixture();
  const other = acquireWorkspaceWriter(fixture().ws);
  try {
    expect(() => advanceWorkspaceCheckpoint(ws, binding, other, units(1))).toThrow(/requires this workspace writer/);
  } finally {
    other.release();
  }
  const writer = acquireWorkspaceWriter(ws);
  try {
    renameSync(writer.path, writer.path + '.old');
    writeFileSync(writer.path, 'replacement', { mode: 0o600 });
    expect(() => advanceWorkspaceCheckpoint(ws, binding, writer, units(1))).toThrow();
    expect(readFileSync(writer.path, 'utf8')).toBe('replacement');
    expect(existsSync(slot)).toBe(false);
  } finally {
    writer.abandon();
  }
});
