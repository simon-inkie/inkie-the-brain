import './mutation-runtime-trap.js';
import { createHash } from 'node:crypto';
import { existsSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { advanceWorkspaceCheckpoint, readWorkspaceCheckpoint } from '../../core/indexer/workspace-state.js';
import {
  bindWorkspaceStoreTarget, verifyWorkspaceStoreTarget, type WorkspaceTargetMatch,
} from '../../core/workspace-collection.js';
import {
  loadWorkspaceIndexRegistry, sessionSourceKey, workspaceSourceKey,
} from '../../core/workspace-index-registry.js';
import { createWorkspaceLink, resolveWorkspaceLink } from '../../core/workspace-links.js';
import { withWorkspaceWriter } from '../../core/workspace-lock.js';
import { loadWorkspace } from '../../core/workspace.js';
import { fixture, type Fixture } from './fixtures.js';

const endpoint = 'https://fixture.invalid/qdrant';
const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;
const notes = 'brain/notes/draft (1) #é.md';

describe.skipIf(!supported)('workspace mutation kernel', () => {
  let f: Fixture;

  beforeEach(() => { f = fixture(); });
  afterEach(() => f.clean());

  function runtime(collection = 'fixture-notes') {
    f.putPath(join(f.root, notes), 'fixture');
    f.putPath(join(f.root, 'projects/sessions/local.jsonl'), '{}\n');
    const external = join(f.base, 'external');
    f.putPath(join(external, 'project/external.jsonl'), '{}\n');
    f.manifest.externalReadOnlyEnv = ['FIXTURE_SESSIONS'];
    f.env.FIXTURE_SESSIONS = external;
    f.save();
    f.putPath(join(f.root, 'runtime.json'), JSON.stringify({
      schemaVersion: 1,
      sessionRoots: [
        { id: 'local-sessions', runtime: 'claude', path: 'projects/sessions' },
        { id: 'external-sessions', runtime: 'codex', externalEnv: 'FIXTURE_SESSIONS' },
      ],
      index: {
        collections: { brain: collection, messages: 'fixture-sessions' },
        sources: [{ id: 'notes', role: 'brain', path: 'brain/notes' }],
      },
    }));
    return f.ws();
  }

  it.each<{ name: string; lookupUrl?: string; matches?: WorkspaceTargetMatch[]; collection?: string; error: string }>([
    { name: 'alias', matches: [{ kind: 'alias', collection: 'physical' }], error: 'is an alias' },
    { name: 'absent collection', matches: [], error: 'missing collection' },
    { name: 'legacy collection', collection: 'brain-vault', error: 'index collection target' },
    { name: 'legacy collection override', collection: 'legacy-override', error: 'index collection target' },
    { name: 'endpoint conflict', lookupUrl: 'https://other.invalid/qdrant', error: 'endpoint mismatch' },
  ])('refuses $name before opening the writer slot', async ({ lookupUrl, matches, collection, error }) => {
    const ws = runtime(collection);
    const lookupTarget = vi.fn(async () => matches ?? []);
    const mutate = vi.fn();
    await expect((async () => {
      const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json', 'legacy-override');
      const target = bindWorkspaceStoreTarget(registry, endpoint);
      await verifyWorkspaceStoreTarget(target, { qdrantUrl: lookupUrl ?? endpoint, lookupTarget });
      await withWorkspaceWriter(ws, mutate);
    })()).rejects.toThrow(error);
    expect(mutate).not.toHaveBeenCalled();
    expect(existsSync(ws.indexDir)).toBe(false);
    if (!matches) expect(lookupTarget).not.toHaveBeenCalled();
  });

  it('round-trips links with encoded filename characters and refuses unsafe destinations', () => {
    const ws = runtime();
    const link = createWorkspaceLink(ws, notes);
    expect(link).toBe('ws:brain/notes/draft%20%281%29%20%23%C3%A9.md');
    expect(resolveWorkspaceLink(ws, link)).toBe(join(f.root, notes));
    const literal = f.putPath(join(f.root, 'brain/%2F.md'), 'literal percent');
    expect(resolveWorkspaceLink(ws, createWorkspaceLink(ws, literal))).toBe(literal);

    f.putPath(join(ws.paths.local, 'derived'), 'local state');
    symlinkSync(ws.paths.local, join(f.root, 'brain/local-alias'));
    symlinkSync(f.env.FIXTURE_SESSIONS!, join(f.root, 'brain/external-alias'));
    symlinkSync(join(f.root, 'absent'), join(f.root, 'brain/dangling'));
    for (const path of ['brain/local-alias/derived', 'brain/external-alias', 'brain/dangling']) {
      expect(() => createWorkspaceLink(ws, path)).toThrow();
      expect(() => resolveWorkspaceLink(ws, 'ws:' + path)).toThrow();
    }
    for (const badLink of [
      'ws://fixture.invalid/brain', 'ws:/brain', 'ws:brain/../projects',
      'ws:brain/%2e%2e/projects', 'ws:brain%2Fnotes', 'ws:brain/%5Cnotes',
      'ws:brain/%00', 'ws:brain/%ZZ', 'ws:brain?query', 'ws:brain#fragment',
    ]) {
      expect(() => resolveWorkspaceLink(ws, badLink)).toThrow('WORKSPACE_LINK_INVALID');
    }
  });

  it('keeps link, source keys, target and checkpoint identities after moving the full workspace', async () => {
    const ws = runtime();
    const local = 'projects/sessions/local.jsonl';
    const external = 'project/external.jsonl';
    const capture = (workspace: typeof ws, url: string) => {
      const registry = loadWorkspaceIndexRegistry(workspace, 'runtime.json');
      const [localRoot, externalRoot] = registry.sessionRoots;
      return {
        target: bindWorkspaceStoreTarget(registry, url),
        link: createWorkspaceLink(workspace, notes),
        source: workspaceSourceKey(workspace, notes),
        localSession: sessionSourceKey(workspace, localRoot, join(localRoot.path, 'local.jsonl')),
        externalSession: sessionSourceKey(workspace, externalRoot, join(externalRoot.path, external)),
      };
    };
    const before = capture(ws, 'HTTPS://FIXTURE.INVALID:443/qdrant/');
    expect(before).toMatchObject({
      target: { qdrantUrl: endpoint, collections: ['fixture-notes'] },
      source: notes, localSession: local, externalSession: 'external://external-sessions/' + external,
    });
    const lookupTarget = vi.fn(async (name: string) => [{ kind: 'collection' as const, collection: name }]);
    await verifyWorkspaceStoreTarget(before.target, { qdrantUrl: endpoint, lookupTarget });
    expect(lookupTarget.mock.calls).toEqual([['fixture-notes']]);
    const generation = createHash('sha256').update('fixture-generation').digest('hex');
    const boundary = { kind: 'units', acceptedUnits: 1 } as const;
    const binding = { target: before.target, source: before.source, collection: 'fixture-notes', generation };
    await withWorkspaceWriter(ws, writer => advanceWorkspaceCheckpoint(ws, binding, writer, boundary));

    const movedRoot = join(f.base, 'relocated');
    renameSync(f.root, movedRoot);
    const moved = loadWorkspace({ ...f.env, WORKSPACE_ROOT: movedRoot })!;
    const after = capture(moved, endpoint);
    expect(after).toEqual(before);
    expect(resolveWorkspaceLink(moved, after.link)).toBe(join(movedRoot, notes));
    expect(readWorkspaceCheckpoint(moved, { ...binding, target: after.target, source: after.source })).toEqual(boundary);
    expect(existsSync(f.root)).toBe(false);
  });
});
