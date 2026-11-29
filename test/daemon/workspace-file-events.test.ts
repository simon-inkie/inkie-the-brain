import { expect, it, vi } from 'vitest';
import type { IndexSource, WorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { classifyWorkspaceFileEvent, type WorkspacePathKind } from '../../daemon/workspace-file-events.js';

const brain: IndexSource = { id: 'notes', role: 'brain', collection: 'fixture-brain', path: '/fixture/brain' };
const assets: IndexSource = { id: 'media', role: 'assets', collection: 'fixture-assets', path: '/fixture/media' };
const claude: IndexSource = {
  id: 'claude', role: 'messages', collection: 'fixture-messages', path: '/fixture/sessions',
  sessionRoot: { id: 'claude', runtime: 'claude', path: '/fixture/sessions' },
};
const codex: IndexSource = {
  id: 'codex', role: 'messages', collection: 'fixture-messages', path: '/external',
  sessionRoot: { id: 'codex', runtime: 'codex', path: '/external', externalEnv: 'FIXTURE_SESSIONS' },
};
const registry: WorkspaceIndexRegistry = {
  sources: [brain, assets, claude, codex], targets: ['fixture-brain', 'fixture-assets', 'fixture-messages'],
  agents: [], sessionRoots: [claude.sessionRoot!, codex.sessionRoot!], sessionRules: [],
};
const excluded = (path: string) => path.startsWith('/fixture/brain/inbox/');

it.each([
  ['scan or first watch observation', false, 'file', 'add'],
  ['changed watch path', true, 'file', 'change'],
  ['removed watch path', true, 'absent', 'unlink'],
  ['unseen absent path', false, 'absent', 'ignore'],
  ['unseen directory', false, 'directory', 'ignore'],
  ['known path replaced by a directory', true, 'directory', 'refuse'],
  ['unsafe observation', false, 'unsafe', 'refuse'],
] satisfies [string, boolean, WorkspacePathKind, string][])('classifies %s', (_label, known, observed, event) => {
  const path = '/fixture/brain/nested/test.md';
  const observe = vi.fn(() => observed);
  const result = classifyWorkspaceFileEvent(registry, path, known, excluded, observe);
  expect(result.kind).toBe(event);
  if ('entry' in result) expect(result.entry).toBe(brain);
  expect(observe).toHaveBeenCalledExactlyOnceWith(path);
});

it.each([
  ['asset MIME', '/fixture/media/UPPER.PDF', assets, 'pdf'],
  ['Claude project', '/fixture/sessions/project/session.jsonl', claude, undefined],
  ['external Codex date hierarchy', '/external/2026/11/22/rollout.jsonl', codex, undefined],
] as const)('routes %s through the declared entry', (_label, path, entry, assetType) => {
  expect(classifyWorkspaceFileEvent(registry, path, false, excluded, () => 'file'))
    .toEqual({ kind: 'add', entry, assetType });
});

it.each([
  ['undeclared sibling', '/fixture/brain-sibling/test.md'],
  ['excluded subtree', '/fixture/brain/inbox/test.md'],
  ['hidden component', '/fixture/brain/.hidden/test.md'],
  ['unsupported text extension', '/fixture/brain/test.txt'],
  ['asset sidecar', '/fixture/media/song.mp3.transcript.txt'],
  ['asset caption', '/fixture/media/song.mp3.md'],
  ['unsupported asset', '/fixture/media/song.bin'],
  ['Claude subagent', '/fixture/sessions/project/subagents/session.jsonl'],
  ['nested Claude project', '/fixture/sessions/project/nested/session.jsonl'],
  ['non-date Codex path', '/external/project/rollout.jsonl'],
])('ignores an unseen %s and refuses a known one without observing it', (_label, path) => {
  const observe = vi.fn(() => 'file' as const);
  expect(classifyWorkspaceFileEvent(registry, path, false, excluded, observe)).toEqual({ kind: 'ignore' });
  expect(classifyWorkspaceFileEvent(registry, path, true, excluded, observe)).toEqual({ kind: 'refuse' });
  expect(observe).not.toHaveBeenCalled();
});

it.each([
  ['relative path', 'fixture/brain/test.md'],
  ['non-canonical spelling', '/fixture/brain/project/../test.md'],
  ['backslash', '/fixture/brain/project\\test.md'],
  ['NUL byte', '/fixture/brain/test\0.md'],
  ['ambiguous declared entries', '/fixture/brain/nested/test.md', true],
] as const)('refuses %s before observing the path', (_label, path, duplicate?: true) => {
  const observe = vi.fn(() => 'file' as const);
  const active = duplicate ? { ...registry, sources: [...registry.sources, { ...brain, id: 'duplicate' }] } : registry;
  expect(classifyWorkspaceFileEvent(active, path, false, excluded, observe)).toEqual({ kind: 'refuse' });
  expect(observe).not.toHaveBeenCalled();
});
