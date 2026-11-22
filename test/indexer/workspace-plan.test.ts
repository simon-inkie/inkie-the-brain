import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const pathNames = {
  agents: 'agents', brain: 'brain', silos: 'brain/silos', inbox: 'inbox', projects: 'projects',
  attachments: 'attachments', plugins: 'plugins', local: '.local', sessions: 'sessions',
};
const runtimeConfig = {
  schemaVersion: 1,
  agents: [
    { id: 'alpha', memoryPath: 'brain/silos/alpha/memory' },
    { id: 'beta', memoryPath: 'brain/silos/beta/memory' },
  ],
  sessionRoots: [
    { id: 'local-sessions', runtime: 'claude', path: 'sessions' },
    { id: 'remote-sessions', runtime: 'codex', externalEnv: 'FIXTURE_SESSIONS' },
  ],
  sessionRules: [{ runtime: 'claude', projectPath: 'projects/explicit', agentId: 'alpha' }],
  index: {
    collections: { brain: 'portable_notes', messages: 'portable_messages' },
    sources: [
      { id: 'notes', role: 'brain', path: 'brain/notes' },
      { id: 'claude', role: 'messages', sessionRoot: 'local-sessions' },
      { id: 'codex', role: 'messages', sessionRoot: 'remote-sessions' },
    ],
  },
};

const jsonLine = (record: unknown) => JSON.stringify(record) + '\n';
const claudeTurn = (id: string, question: string, answer: string) =>
  jsonLine({ type: 'user', uuid: id + '-user', sessionId: 'one', message: { role: 'user', content: question } }) +
  jsonLine({ type: 'assistant', uuid: id + '-assistant', sessionId: 'one', message: {
    role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: answer }],
  } });
const codexMessage = (role: 'user' | 'assistant', text: string) => jsonLine({
  type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
const nativeId = 'aabbccdd-0000-1111-2222-0123456789ab';
const rolloutName = `rollout-2026-11-21T10-15-00-${nativeId}.jsonl`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'brain-index-plan-'));
  directories.push(dir);
  const ws = join(dir, 'workspace');
  const home = join(dir, 'home');
  const sessions = join(dir, 'external');
  const sessionDir = join(ws, 'sessions/project');
  for (const path of [home, sessions, sessionDir, join(ws, 'brain/notes')]) mkdirSync(path, { recursive: true });
  const manifest = {
    schemaVersion: 1, workspaceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', paths: pathNames,
    externalReadOnlyEnv: ['FIXTURE_SESSIONS', 'BRAIN_ENV_FILE'],
  };
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify(manifest));
  const configFile = join(ws, 'runtime.json');
  writeFileSync(configFile, JSON.stringify(runtimeConfig));

  const projectPath = join(ws, 'projects/shared');
  const explicitPath = 'projects/explicit';
  writeFileSync(join(sessionDir, 'one.jsonl'), jsonLine({ cwd: projectPath, agentId: 'alpha' }) +
    claudeTurn('first', 'Claude question.', 'Claude reply.'));
  writeFileSync(join(sessionDir, 'two.jsonl'), JSON.stringify({ cwd: projectPath, agentId: 'beta' }) + '\n');
  writeFileSync(join(sessionDir, 'three.jsonl'), JSON.stringify({ cwd: explicitPath, agentId: 'beta' }) + '\n');
  writeFileSync(join(sessionDir, 'four.jsonl'), JSON.stringify({ cwd: 'projects/beta' }) + '\n');
  writeFileSync(join(sessionDir, 'five.jsonl'), JSON.stringify({ cwd: explicitPath, agentId: {} }) + '\n');
  writeFileSync(join(sessionDir, 'six.jsonl'), JSON.stringify({ cwd: 'projects/unknown' }) + '\n');
  writeFileSync(join(sessionDir, 'seven.jsonl'), JSON.stringify({ cwd: explicitPath }) + '\n');
  writeFileSync(join(sessions, 'session.jsonl'), JSON.stringify({ type: 'session_meta', payload: { agentId: 'beta' } }) + '\n');

  writeFileSync(join(dir, 'fake-store.mjs'), `
    export class QdrantClient {
      getCollections() { return { collections: [{ name: 'portable_notes' }, { name: 'portable_messages' }] }; }
      getAliases() { return { aliases: [] }; }
      count(name, options) {
        if (options?.exact !== true) throw new Error('comparison must request exact counts');
        return { count: name === 'portable_notes' ? 4 : 2 };
      }
    }
  `);
  const trap = join(dir, 'forbid.mjs');
  writeFileSync(trap, `
export function resolve(specifier, context, nextResolve) {
  const comparison = process.env.FIXTURE_STORE_COMPARE;
  if (comparison && specifier === '@qdrant/js-client-rest')
    return { url: new URL('./fake-store.mjs', import.meta.url).href, shortCircuit: true };
  const allowCompare = comparison && /(?:workspace-index|workspace-read)\\.[jt]s$/.test(specifier);
  const allowDryRun = process.env.EMBED_DRY_RUN === 'true' &&
    /(?:workspace-index|workspace-watcher|workspace-ledger|workspace-provider|workspace-media)\\.[jt]s$/.test(specifier);
  const allowLedger = process.env.FIXTURE_FAKE_APPLY && /[/]embedder[/]workspace-ledger\\.[jt]s$/.test(specifier);
  const isTsxBootstrap = specifier === 'node:net' && context.parentURL?.includes('/node_modules/tsx/');
  if (!allowCompare && !allowDryRun && !allowLedger && !isTsxBootstrap && /legacy-(index|watcher)|workspace-(watcher|index)\\.[jt]s|qdrant|genai|[/]embedder[/]|[/]core[/]config\\.|^(node:)?(http2?|https|net|tls|dns|dgram)$/.test(specifier)) {
    throw new Error('FORBIDDEN_RUNTIME_IMPORT: ' + specifier);
  }
  return nextResolve(specifier, context);
}
`);

  function run(args: string[], extra: Record<string, string> = {}) {
    // Capture through files so the subprocess needs no stdio socket pair.
    const stdout = join(dir, 'stdout');
    const stderr = join(dir, 'stderr');
    const out = openSync(stdout, 'w');
    const err = openSync(stderr, 'w');
    try {
      const child = spawnSync(process.execPath, ['--experimental-loader', trap, '--import', 'tsx', ...args], {
        cwd: resolve('.'), stdio: ['ignore', out, err], timeout: 8000,
        env: {
          PATH: process.env.PATH, HOME: home, WORKSPACE_ROOT: ws, TSX_DISABLE_CACHE: '1',
          BRAIN_RUNTIME_CONFIG: 'runtime.json', FIXTURE_SESSIONS: sessions, ...extra,
        },
      });
      if (child.error) throw child.error;
      return { status: child.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
    } finally {
      closeSync(out);
      closeSync(err);
      rmSync(stdout);
      rmSync(stderr);
    }
  }
  return { dir, ws, home, sessions, configFile, run };
}

function fingerprint(root: string): string {
  const hash = createHash('sha256');
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }).sort((a, b) =>
    join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)),
  )) {
    hash.update(`${entry.parentPath}/${entry.name}:${entry.isDirectory()}\n`);
    if (entry.isFile()) hash.update(readFileSync(join(entry.parentPath, entry.name)));
  }
  return hash.digest('hex');
}

describe.skipIf(process.platform !== 'linux')('offline workspace indexing entrypoints', () => {
  it('reuses one registry for both plans and retains per-session identity after relocation', () => {
    const f = fixture();
    const before = fingerprint(f.dir);
    const cli = f.run(['cli/index.ts', 'reindex']);
    const watch = f.run(['daemon/watcher.ts', '--plan']);
    expect(cli.status, cli.stderr).toBe(0);
    expect(watch.status, watch.stderr).toBe(0);
    expect(watch.stdout).toBe(cli.stdout);
    expect(fingerprint(f.dir)).toBe(before);
    expect(JSON.parse(cli.stdout)).toMatchObject({
      targets: ['portable_notes', 'portable_messages'],
      sources: [
        { sourceRoot: 'brain/notes' },
        {
          sessions: [
            { sessionId: 'four', agentName: 'beta', sourceKey: 'sessions/project/four.jsonl' },
            { sessionId: 'one', agentName: 'alpha', sourceKey: 'sessions/project/one.jsonl' },
            { sessionId: 'seven', agentName: 'alpha', sourceKey: 'sessions/project/seven.jsonl' },
            { sessionId: 'two', agentName: 'beta', sourceKey: 'sessions/project/two.jsonl' },
          ],
          unmapped: ['sessions/project/five.jsonl', 'sessions/project/six.jsonl', 'sessions/project/three.jsonl'],
        },
        { sessions: [{ agentName: 'beta', sourceKey: 'external://remote-sessions/session.jsonl' }] },
      ],
    });
    expect(cli.stdout).not.toContain(f.dir);

    const relocated = join(f.dir, 'relocated');
    const newHome = join(f.dir, 'relocated-home');
    const newSessions = join(f.dir, 'relocated-sessions');
    renameSync(f.ws, relocated);
    renameSync(f.home, newHome);
    renameSync(f.sessions, newSessions);
    const movedBefore = fingerprint(f.dir);
    const moved = f.run(['cli/index.ts', 'reindex', '--plan'], {
      WORKSPACE_ROOT: relocated, HOME: newHome, FIXTURE_SESSIONS: newSessions,
    });
    expect(moved.status, moved.stderr).toBe(0);
    expect(moved.stdout).toBe(cli.stdout);
    expect(fingerprint(f.dir)).toBe(movedBefore);
  });

  it('keeps default watcher local and rejects invalid CLI and watcher arguments before apply imports', () => {
    const f = fixture();
    const before = fingerprint(f.dir);
    const implicit = f.run(['daemon/watcher.ts']);
    expect(implicit.status, implicit.stderr).toBe(0);
    expect(implicit.stdout).toBe(f.run(['daemon/watcher.ts', '--plan']).stdout);
    for (const args of [
      ['cli/index.ts', 'reindex', '--spend'],
      ['daemon/watcher.ts', '--unknown'],
      ['daemon/watcher.ts', '--apply', '--spend', '--unknown'],
    ]) {
      const result = f.run(args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Unsupported workspace indexing arguments');
      expect(result.stderr).not.toContain('FORBIDDEN_RUNTIME_IMPORT');
    }
    const noSpend = f.run(['daemon/watcher.ts', '--apply']);
    expect(noSpend.status).toBe(1);
    expect(noSpend.stderr).toContain('watcher apply requires explicit --spend');
    expect(fingerprint(f.dir)).toBe(before);
  });

  it('dispatches explicit comparison through only the read adapter and fences apply in both entrypoints', () => {
    const f = fixture();
    const before = fingerprint(f.dir);
    const comparison = f.run(['cli/index.ts', 'reindex', '--compare-store'], {
      QDRANT_URL: 'https://store.fixture.invalid/base', FIXTURE_STORE_COMPARE: '1',
    });
    expect(comparison.status, comparison.stderr).toBe(0);
    expect(JSON.parse(comparison.stdout).storeCounts).toEqual([
      { collection: 'portable_messages', count: 2 }, { collection: 'portable_notes', count: 4 },
    ]);
    for (const args of [
      ['cli/index.ts', 'reindex', '--apply'],
      ['cli/index.ts', 'reindex', '--apply', '--spend'],
      ['daemon/watcher.ts', '--apply', '--spend'],
    ]) {
      const result = f.run(args, { EMBED_DRY_RUN: 'true' });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).status).toBe('dry-run');
    }
    expect(fingerprint(f.dir)).toBe(before);
  });

  it('retries a native Claude and Codex append in a fresh process after relocating both session roots', () => {
    const f = fixture();
    const claudePath = 'sessions/project/one.jsonl';
    const codexPath = join('2026', '11', '21', rolloutName);
    mkdirSync(join(f.sessions, '2026', '11', '21'), { recursive: true });
    rmSync(join(f.sessions, 'session.jsonl'));
    writeFileSync(join(f.sessions, codexPath), jsonLine({ type: 'session_meta', payload: { agentId: 'beta', id: nativeId } }) +
      codexMessage('user', 'Codex question.') +
      jsonLine({ type: 'event_msg', payload: { type: 'user_message', message: 'Codex question.' } }));
    const runner = `
      import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      globalThis.fetch = () => { throw new Error('network is forbidden'); };
      const { loadWorkspace } = await import('./core/workspace.ts');
      const { bindWorkspaceStoreTarget } = await import('./core/workspace-collection.ts');
      const { loadWorkspaceIndexRegistry } = await import('./core/workspace-index-registry.ts');
      const { ingestWorkspaceSessions } = await import('./core/indexer/workspace-session-ingest.ts');
      const ws = loadWorkspace();
      const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json');
      const target = bindWorkspaceStoreTarget(registry, 'https://fixture.invalid');
      const ledger = join(ws.indexDir, 'embed-spend-ledger.json');
      if (!existsSync(ledger)) {
        mkdirSync(ws.indexDir, { recursive: true });
        writeFileSync(ledger, JSON.stringify({ schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: {} }));
      }
      const points = JSON.parse(process.env.FIXTURE_POINTS || '[]');
      const texts = [];
      const result = await ingestWorkspaceSessions(ws, registry, target, {
        dimensions: 2,
        store: {
          async validateTarget() {},
          async findOwnedSource(collection, source) {
            return points.filter(point => point.payload.collection === collection && point.payload.source === source);
          },
          async upsert(_collection, batch) { points.push(...batch); },
          async deleteOwned() { throw new Error('transcript removal is forbidden'); },
        },
        spend: {
          estimate: () => ({ tokens: 1, costUsd: 0.01 }),
          createProvider: () => ({ dimensions: 2, async embedText(text) { texts.push(text); return [1, 0]; } }),
        },
      });
      console.log(JSON.stringify({ result, texts, points }));
    `;
    const args = ['--input-type=module', '--eval', runner];
    const first = f.run(args, { FIXTURE_FAKE_APPLY: '1' });
    expect(first.status, first.stderr).toBe(0);
    const initial = JSON.parse(first.stdout);
    expect(initial.texts).toEqual(['[User] Claude question.\n\n[Assistant] Claude reply.', 'Codex question.']);
    expect(initial.points.map((point: { payload: { source: string } }) => point.payload.source)).toEqual([
      claudePath, `external://remote-sessions/${codexPath}`,
    ]);

    const relocated = join(f.dir, 'moved-workspace');
    const relocatedSessions = join(f.dir, 'moved-external');
    renameSync(f.ws, relocated);
    renameSync(f.sessions, relocatedSessions);
    appendFileSync(join(relocated, claudePath), claudeTurn('second', 'Another question.', 'Another reply.'));
    appendFileSync(join(relocatedSessions, codexPath), codexMessage('assistant', 'Codex reply.'));
    const moved = f.run(args, {
      FIXTURE_FAKE_APPLY: '1', FIXTURE_POINTS: JSON.stringify(initial.points),
      WORKSPACE_ROOT: relocated, FIXTURE_SESSIONS: relocatedSessions,
    });
    expect(moved.status, moved.stderr).toBe(0);
    const retried = JSON.parse(moved.stdout);
    expect(retried.texts).toEqual(['[User] Another question.\n\n[Assistant] Another reply.', 'Codex reply.']);
    expect(retried.points).toHaveLength(4);
    expect(retried.points.slice(0, 2)).toEqual(initial.points);
    expect(new Set(retried.points.map((point: { id: string }) => point.id)).size).toBe(4);
    expect(retried.result.sources).toEqual(expect.arrayContaining([
      { source: claudePath, status: 'complete', acceptedUnits: 2 },
      { source: `external://remote-sessions/${codexPath}`, status: 'complete', acceptedUnits: 2 },
    ]));
    expect(existsSync(f.ws)).toBe(false);
    expect(existsSync(f.sessions)).toBe(false);
  });

  it('keeps selectors process-only and refuses unsupported arguments before loading the runtime', () => {
    const f = fixture();
    const envFile = join(f.ws, 'workspace.env');
    writeFileSync(envFile, `WORKSPACE_ROOT=${f.ws}\nBRAIN_RUNTIME_CONFIG=runtime.json\n`);
    const before = fingerprint(f.dir);
    const noConfig = f.run(['cli/index.ts', 'reindex'], { BRAIN_RUNTIME_CONFIG: '', BRAIN_ENV_FILE: envFile });
    expect(noConfig.status, noConfig.stderr).toBe(0);
    expect(JSON.parse(noConfig.stdout)).toMatchObject({ sources: [], targets: [] });
    const noRoot = f.run(['daemon/watcher.ts', '--plan'], { WORKSPACE_ROOT: '', BRAIN_ENV_FILE: envFile });
    expect(noRoot.status).toBe(1);
    expect(noRoot.stderr).toContain('externally set WORKSPACE_ROOT');
    const apply = f.run(['cli/index.ts', 'reindex', '--apply', '--unsupported']);
    expect(apply.status).toBe(1);
    expect(apply.stderr).toContain('Unsupported workspace indexing arguments');
    const trap = f.run(['cli/index.ts', 'index'], { WORKSPACE_ROOT: '' });
    expect(trap.status).toBe(1);
    expect(trap.stderr).toContain('FORBIDDEN_RUNTIME_IMPORT');
    expect(fingerprint(f.dir)).toBe(before);
  });

  it('skips nested inbox and local state and accepts an ordinary extensionless file', () => {
    const f = fixture();
    const manifestPath = join(f.ws, 'workspace.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.paths.inbox = 'sessions/mail';
    manifest.paths.local = 'sessions/scratch';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const metadata = JSON.stringify({ agentId: 'alpha' }) + '\n';
    for (const dir of ['mail', 'scratch']) {
      mkdirSync(join(f.ws, 'sessions', dir));
      writeFileSync(join(f.ws, 'sessions', dir, 'must-not-appear.jsonl'), metadata);
    }
    writeFileSync(join(f.ws, 'sessions/README'), 'A regular file, not a project directory.');

    const args = ['cli/index.ts', 'reindex'];
    const result = f.run(args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('sessions/project/one.jsonl');
    expect(result.stdout).not.toContain('must-not-appear');

    const directoryAlias = join(f.ws, 'sessions/mail-alias');
    symlinkSync(join(f.ws, 'sessions/mail'), directoryAlias);
    const directoryEscape = f.run(args);
    expect(directoryEscape.status).toBe(1);
    expect(directoryEscape.stderr).toContain('session path selects inbox or derived local state');
    rmSync(directoryAlias);

    symlinkSync(join(f.ws, 'sessions/scratch/must-not-appear.jsonl'), join(f.ws, 'sessions/project/alias.jsonl'));
    const fileEscape = f.run(args);
    expect(fileEscape.status).toBe(1);
    expect(fileEscape.stderr).toContain('session path selects inbox or derived local state');
  });

  it('rejects root escapes, an unowned config file, duplicate rules and legacy targets', () => {
    const f = fixture();
    const args = ['cli/index.ts', 'reindex'];
    const externalConfig = join(f.sessions, 'runtime.json');
    writeFileSync(externalConfig, JSON.stringify(runtimeConfig));
    expect(f.run(args, { BRAIN_RUNTIME_CONFIG: externalConfig }).stderr).toContain('not authorised by BRAIN_RUNTIME_CONFIG');

    writeFileSync(f.configFile, JSON.stringify({ ...runtimeConfig, sessionRules: [...runtimeConfig.sessionRules, ...runtimeConfig.sessionRules] }));
    expect(f.run(args).stderr).toContain('duplicate session rule');

    const config = { ...runtimeConfig, index: { ...runtimeConfig.index, collections: { brain: 'brain-vault' } } };
    writeFileSync(f.configFile, JSON.stringify(config));
    expect(f.run(args).stderr).toContain('index collection target');

    writeFileSync(f.configFile, JSON.stringify(runtimeConfig));
    symlinkSync(join(f.sessions, 'session.jsonl'), join(f.ws, 'sessions/project/escape.jsonl'));
    const escaped = f.run(args);
    expect(escaped.status).toBe(1);
    expect(escaped.stderr).toContain('escapes its declared root');
  });
});
