import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { routeFixture, supported, workspaceRouteChild } from '../workspace/workspace-routes-fixture.js';

import {
  endpoint as recordingEndpoint, recordingWorkspace, snapshot, dataEffects,
} from '../workspace/workspace-recording-subprocess.js';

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

  const child = workspaceRouteChild(dir, {
    HOME: home, WORKSPACE_ROOT: ws, BRAIN_RUNTIME_CONFIG: 'runtime.json', FIXTURE_SESSIONS: sessions,
  }, ['portable_notes', 'portable_messages']);
  return { dir, ws, home, sessions, configFile, ...child };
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

describe.skipIf(!supported)('offline workspace indexing entrypoints', () => {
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
      env: { WORKSPACE_ROOT: relocated, HOME: newHome, FIXTURE_SESSIONS: newSessions },
    });
    expect(moved.status, moved.stderr).toBe(0);
    expect(moved.stdout).toBe(cli.stdout);
    expect(fingerprint(f.dir)).toBe(movedBefore);
  });

  it('reject-invalid-mode-and-flags-before-import rejects workspace commands before dispatch', () => {
    const f = fixture();
    const before = fingerprint(f.dir);
    const unsupported = 'Unsupported workspace indexing arguments';
    const noRoot = 'externally set WORKSPACE_ROOT';
    const cases: [string[], string, NodeJS.ProcessEnv?][] = [
      [['cli/index.ts', 'index'], unsupported],
      [['cli/index.ts', 'reindex', '--spend'], unsupported],
      [['cli/index.ts', '--spend'], unsupported],
      [['cli/index.ts', 'reindex', '--apply', '--unsupported'], unsupported],
      [['cli/index.ts', 'reindex', '--compare-store', '--apply'], unsupported],
      [['daemon/watcher.ts', '--unknown'], unsupported],
      [['daemon/watcher.ts', '--spend'], unsupported],
      [['daemon/watcher.ts', '--apply', '--spend', '--plan'], unsupported],
      [['daemon/watcher.ts', '--apply'], 'watcher apply requires explicit --spend'],
      [['cli/index.ts', 'reindex', '--apply', '--spend'], noRoot, { WORKSPACE_ROOT: '' }],
      [['cli/index.ts', '--spend'], noRoot, { WORKSPACE_ROOT: '' }],
      [['daemon/watcher.ts', '--spend'], noRoot, { WORKSPACE_ROOT: '' }],
      [['daemon/watcher.ts', '--apply', '--spend'], noRoot, { WORKSPACE_ROOT: '' }],
    ];
    for (const [args, message, env] of cases) {
      const result = f.run(args, { env });
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr, args.join(' ')).toContain(message);
      expect(result.stderr).not.toMatch(/FORBIDDEN_/);
      expect(result.stdout).toBe('');
    }
    expect(fingerprint(f.dir)).toBe(before);

    const cli = f.run(['cli/index.ts', 'reindex']);
    const watcher = f.run(['daemon/watcher.ts']);
    expect(cli.status, cli.stderr).toBe(0);
    expect(watcher.status, watcher.stderr).toBe(0);
    expect(watcher.stdout).toBe(cli.stdout);
    expect(fingerprint(f.dir)).toBe(before);
  });

  it('preserves lazy legacy CLI and watcher dispatch after env bootstrap', () => {
    const f = fixture();
    const endpoint = 'https://legacy.fixture.invalid';
    const envFile = join(f.home, 'legacy.env');
    writeFileSync(envFile, `QDRANT_URL=${endpoint}\n`);
    const before = fingerprint(f.dir);
    for (const [legacy, args] of [
      ['cli', ['cli/index.ts', 'index']],
      ['watcher', ['daemon/watcher.ts']],
    ] as const) {
      const result = f.run([...args], { mode: 'legacy', env: { WORKSPACE_ROOT: '', BRAIN_ENV_FILE: envFile } });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ legacy, endpoint });
    }
    expect(fingerprint(f.dir)).toBe(before);
  });

  it('dispatches explicit comparison through only the read adapter', () => {
    const f = fixture();
    const before = fingerprint(f.ws);
    const comparison = f.run(['cli/index.ts', 'reindex', '--compare-store'], {
      mode: 'compare', env: { QDRANT_URL: 'https://store.fixture.invalid/base' },
    });
    expect(comparison.status, comparison.stderr).toBe(0);
    expect(JSON.parse(comparison.stdout).storeCounts).toEqual([
      { collection: 'portable_messages', count: 2 }, { collection: 'portable_notes', count: 4 },
    ]);
    expect(f.journal('store')).toEqual([
      { operation: 'evaluate' },
      { operation: 'construct', url: 'https://store.fixture.invalid', prefix: '/base' },
      { operation: 'getCollections' }, { operation: 'getAliases' }, { operation: 'count', name: 'portable_messages' },
      { operation: 'getCollections' }, { operation: 'getAliases' }, { operation: 'count', name: 'portable_notes' },
    ]);
    expect(f.journal('runtime')).toEqual([]);
    expect(f.journal('provider')).toEqual([]);
    expect(fingerprint(f.ws)).toBe(before);
  });

  it.each([
    ['cli', ['cli/index.ts', 'reindex', '--apply', '--spend']],
    ['watcher', ['daemon/watcher.ts', '--apply', '--spend']],
  ] as const)('bootstrap-before-runtime loads the env-file sentinels in actual %s apply', (route, args) => {
    const { f, ws, target, ledger, ledgerPath, note, registry } = routeFixture();
    directories.push(f.base);
    rmSync(note);
    f.manifest.externalReadOnlyEnv.push('BRAIN_ENV_FILE');
    f.save();
    ledger();
    const before = fingerprint(ws.root);
    const envFile = join(f.base, 'workspace.env');
    writeFileSync(envFile, `QDRANT_URL=${target.qdrantUrl}\nEMBED_DRY_RUN=false\nEMBED_DIMENSIONS=2\n`);
    const child = workspaceRouteChild(f.base, {
      HOME: f.env.HOME, WORKSPACE_ROOT: ws.root, BRAIN_RUNTIME_CONFIG: 'runtime.json', BRAIN_ENV_FILE: envFile,
    }, registry.targets);

    const applied = child.run([...args], { mode: 'apply' });
    expect(applied.status, applied.stderr).toBe(0);
    expect(child.journal('runtime')).toEqual([{ endpoint: target.qdrantUrl, dryRun: 'false' }]);
    expect(JSON.parse(applied.stdout)).toMatchObject({ status: 'complete', sources: [] });
    const storeReads = child.journal('store');
    expect(storeReads.slice(0, 4)).toEqual([
      { operation: 'evaluate' },
      { operation: 'construct', url: 'https://store.fixture.invalid', prefix: '/base' },
      { operation: 'getCollections' }, { operation: 'getAliases' },
    ]);
    expect(storeReads.slice(4).every(entry => ['getCollections', 'getAliases'].includes(entry.operation))).toBe(true);
    expect(child.journal('provider')).toEqual([]);
    expect(JSON.parse(readFileSync(ledgerPath, 'utf8')).days).toEqual({});
    expect(fingerprint(ws.root)).toBe(before);

    writeFileSync(envFile, `QDRANT_URL=${target.qdrantUrl}\nEMBED_DRY_RUN=true\nEMBED_DIMENSIONS=2\n`);
    const dryArgs = route === 'cli' ? args.slice(0, -1) : [...args];
    const dryRun = child.run(dryArgs, { mode: 'dry-run' });
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(JSON.parse(dryRun.stdout).status).toBe('dry-run');
    expect(child.journal('runtime')).toEqual([
      { endpoint: target.qdrantUrl, dryRun: 'false' },
      ...(route === 'watcher' ? [{ endpoint: target.qdrantUrl, dryRun: 'true' }] : []),
    ]);
    expect(child.journal('store')).toEqual(storeReads);
    expect(child.journal('provider')).toEqual([]);
    expect(fingerprint(ws.root)).toBe(before);
  });

  const planRoutes = {
    cli: ['cli/index.ts', 'reindex'],
    watcher: ['daemon/watcher.ts'],
  };
  it.each([
    ['operator', 'cli', 'FORBIDDEN_RUNTIME_IMPORT:'],
    ['runtime', 'cli', 'FORBIDDEN_RUNTIME_IMPORT:'],
    ['store', 'watcher', 'FORBIDDEN_RUNTIME_IMPORT:'],
    ['store-sdk', 'cli', 'FORBIDDEN_RUNTIME_IMPORT: @qdrant/js-client-rest'],
    ['provider-sdk', 'watcher', 'FORBIDDEN_RUNTIME_IMPORT: @google/genai'],
    ['network-import', 'cli', 'FORBIDDEN_RUNTIME_IMPORT: node:https'],
    ['network-connect', 'watcher', 'FORBIDDEN_NETWORK: net.Socket.connect'],
    ['fetch', 'watcher', 'FORBIDDEN_FETCH: global fetch'],
    ['mkdir', 'cli', 'FORBIDDEN_FS_MUTATION: mkdirSync'],
    ['lock', 'watcher', 'FORBIDDEN_FS_MUTATION: openSync'],
    ['transient-write', 'cli', 'FORBIDDEN_FS_MUTATION: writeFileSync'],
    ['unlink', 'watcher', 'FORBIDDEN_FS_MUTATION: unlinkSync'],
    ['promise-open', 'watcher', 'FORBIDDEN_FS_MUTATION: promises.open'],
    ['handle-write', 'cli', 'FORBIDDEN_FS_MUTATION: FileHandle.writeFile'],
  ] as const)('plan-no-effects trips %s in a valid %s plan and restores the positive', (probe, route, diagnostic) => {
    const f = fixture();
    writeFileSync(join(f.dir, 'victim'), 'preserved bytes');
    const before = fingerprint(f.dir);
    const args = planRoutes[route];
    const injected = f.run(args, { probe });
    expect(injected.status, injected.stderr).toBe(1);
    expect(injected.stderr).toContain(diagnostic);
    expect(fingerprint(f.dir)).toBe(before);
    expect(f.journal('runtime')).toEqual([]);
    expect(f.journal('store')).toEqual([]);
    expect(f.journal('provider')).toEqual([]);

    const restored = f.run(args);
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toBe(injected.stdout);
    expect(JSON.parse(restored.stdout).targets).toEqual(['portable_notes', 'portable_messages']);
    expect(fingerprint(f.dir)).toBe(before);
    expect(f.journal('runtime')).toEqual([]);
    expect(f.journal('store')).toEqual([]);
    expect(f.journal('provider')).toEqual([]);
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
      import { join, relative } from 'node:path';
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
    const first = f.run(args, { mode: 'session' });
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
      mode: 'session', env: {
        FIXTURE_POINTS: JSON.stringify(initial.points), WORKSPACE_ROOT: relocated, FIXTURE_SESSIONS: relocatedSessions,
      },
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

  it('process-only-selectors requires the root and registry selector from the caller', () => {
    const f = fixture();
    const envFile = join(f.ws, 'workspace.env');
    writeFileSync(envFile, `WORKSPACE_ROOT=${f.ws}\nWORKSPACE_MODE=workspace\nBRAIN_RUNTIME_CONFIG=runtime.json\n`);
    const before = fingerprint(f.dir);
    const plan = f.run(['cli/index.ts', 'reindex'], { env: { BRAIN_ENV_FILE: envFile } });
    expect(plan.status, plan.stderr).toBe(0);
    expect(JSON.parse(plan.stdout).targets).toEqual(['portable_notes', 'portable_messages']);
    const noConfig = f.run(['cli/index.ts', 'reindex'], {
      env: { BRAIN_RUNTIME_CONFIG: undefined, BRAIN_ENV_FILE: envFile },
    });
    expect(noConfig.status, noConfig.stderr).toBe(0);
    expect(JSON.parse(noConfig.stdout)).toMatchObject({ sources: [], targets: [] });
    const noRoot = f.run(['daemon/watcher.ts', '--plan'], { env: { WORKSPACE_ROOT: '', BRAIN_ENV_FILE: envFile } });
    expect(noRoot.status).toBe(1);
    expect(noRoot.stderr).toContain('externally set WORKSPACE_ROOT');
    expect(noRoot.stderr).not.toMatch(/FORBIDDEN_/);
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
    expect(f.run(args, { env: { BRAIN_RUNTIME_CONFIG: externalConfig } }).stderr).toContain('not authorised by BRAIN_RUNTIME_CONFIG');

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

describe.skipIf(!supported)('recorded workspace subprocess admission', () => {
  const fixtures: ReturnType<typeof recordingWorkspace>[] = [];
  function setup(options?: Parameters<typeof recordingWorkspace>[0]) {
    const f = recordingWorkspace(options);
    fixtures.push(f);
    return f;
  }
  afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.clean())); });

  it('workspace-home-relocation retains session IDs, store binding and the accepted prefix across actual apply routes', async () => {
    const f = setup({ withSessions: true });
    const source = 'projects/sessions/synthetic/session.jsonl';
    const turn = (tag: string, question: string, answer: string) => ['user', 'assistant'].map((role, i) =>
      JSON.stringify({ type: role, sessionId: 'session', agentId: 'finch', uuid: tag + i,
        message: { role, content: i ? answer : question } }) + '\n').join('');
    const firstTurn = turn('initial', 'Fixture question.', 'Fixture response.');
    const append = turn('later', 'Another fixture question.', 'Another fixture response.');
    f.putPath(join(f.root, source), JSON.stringify({ agentId: 'finch' }) + '\n' + firstTurn);
    const home = f.env.HOME!;
    const envLeaf = 'recording.env';
    f.manifest.externalReadOnlyEnv.push('BRAIN_ENV_FILE');
    f.save();
    f.putPath(join(home, envLeaf), 'QDRANT_URL=' + recordingEndpoint + '\n');
    const seed = f.start('cli', { env: { BRAIN_ENV_FILE: join(home, envLeaf), QDRANT_URL: undefined } });
    const first = await seed.result();
    expect(first.status, first.stderr).toBe(0);
    const original = f.points();
    expect(original).toHaveLength(1);
    const originalSpend = readFileSync(f.ledger, 'utf8');
    const oldCheckpoint = f.checkpoint(source);
    const checkpoint = readFileSync(oldCheckpoint, 'utf8');
    expect(JSON.parse(checkpoint)).toMatchObject({
      workspaceId: f.manifest.workspaceId, storeTarget: f.target, source,
      boundary: { kind: 'session', acceptedUnits: 1 },
    });

    const movedRoot = join(f.base, 'moved-workspace');
    const movedHome = join(f.base, 'moved-home');
    renameSync(f.root, movedRoot);
    renameSync(home, movedHome);
    const options = {
      env: { WORKSPACE_ROOT: movedRoot, HOME: movedHome, BRAIN_ENV_FILE: join(movedHome, envLeaf),
        QDRANT_URL: undefined, FIXTURE_OLD_WORKSPACE: f.root, FIXTURE_OLD_HOME: home },
      probe: { old: [f.root, home] },
    };
    const moved = f.start('cli', options);
    const repeated = await moved.result();
    expect(moved.journal('io')).toEqual([]);
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(JSON.parse(repeated.stdout)).toMatchObject({ status: 'complete', sources: [{ source, acceptedUnits: 1 }] });
    expect(f.points()).toEqual(original);
    expect(moved.journal('provider')).toEqual([]);
    expect(moved.journal('store').filter(entry => entry.operation === 'upsert')).toEqual([]);
    expect(dataEffects(moved.journal('effects'))).toEqual([]);

    const movedPath = (path: string) => join(movedRoot, relative(f.root, path));
    expect(readFileSync(movedPath(oldCheckpoint), 'utf8')).toBe(checkpoint);
    expect(readFileSync(movedPath(f.ledger), 'utf8')).toBe(originalSpend);
    const watch = f.start('watcher', options);
    await watch.ready();
    expect(watch.reports()).toEqual([expect.objectContaining({ status: 'complete',
      sources: [expect.objectContaining({ source, acceptedUnits: 1 })] })]);
    expect(watch.journal('provider')).toEqual([]);
    expect(watch.journal('store').filter(entry => entry.operation === 'upsert')).toEqual([]);
    expect(dataEffects(watch.journal('effects'))).toEqual([]);
    appendFileSync(join(movedRoot, source), append);
    await watch.flush(['change', join(movedRoot, source)]);
    expect(watch.reports().at(-1)).toMatchObject({ status: 'complete', sources: [{ source, acceptedUnits: 2 }] });
    expect(f.points()).toHaveLength(2);
    expect(f.points()[0]).toEqual(original[0]);
    expect(f.points()[1].id).not.toBe(original[0].id);
    expect(watch.journal('provider').filter(entry => entry.operation === 'embed')).toEqual([
      { operation: 'embed', input: '[User] Another fixture question.\n\n[Assistant] Another fixture response.', calls: 2, writer: true },
    ]);
    expect(JSON.parse(readFileSync(movedPath(oldCheckpoint), 'utf8'))).toMatchObject({
      workspaceId: f.manifest.workspaceId, storeTarget: f.target, source, generation: JSON.parse(checkpoint).generation,
      boundary: { kind: 'session', acceptedUnits: 2, consumedBytes: Buffer.byteLength(JSON.stringify({ agentId: 'finch' }) + '\n' + firstTurn + append) },
    });
    expect(watch.journal('io')).toEqual([]);
    expect(existsSync(f.root)).toBe(false);
    expect(existsSync(home)).toBe(false);
  }, 45_000);

  it.each([
    ['cli', 'conflicting path alias', 'LEGACY_ENV_CONFLICT', [], {}, {}],
    ['watcher', 'conflicting endpoint', 'WORKSPACE_LEDGER_BINDING_MISMATCH', [], { QDRANT_URL: 'https://other.fixture.invalid' }, {}],
    ['cli', 'missing concrete target', 'ambiguous or missing collection', ['evaluate', 'construct', 'getCollections', 'getAliases'],
      {}, { names: ['brain-vault'] }],
    ['watcher', 'target alias', 'is an alias', ['evaluate', 'construct', 'getCollections', 'getAliases'],
      {}, { names: ['brain-vault'], aliases: [{ alias_name: 'fixture-notes', collection_name: 'brain-vault' }] }],
  ] as const)('refuses %s %s with only preflight reads', async (route, label, diagnostic, reads, env, inventory) => {
    const f = setup();
    f.putPath(join(f.root, 'brain/notes/note.md'), 'Fixture note');
    const before = snapshot(f.root);
    const overrides = label === 'conflicting path alias' ? { BRAIN_VAULT_DIR: join(f.base, 'other-vault') } : env;
    const refused = f.start(route, { env: overrides, inventory });
    const result = await refused.result();
    expect(result.stderr).toContain(diagnostic);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(refused.journal('store').map(({ operation }) => operation)).toEqual(reads);
    expect(refused.journal('provider')).toEqual([]);
    expect(refused.journal('effects')).toEqual(label !== 'conflicting path alias'
      ? [{ operation: 'probeWritable', name: 'device/brain/index/embed-spend-ledger.json' }] : []);
    expect(snapshot(f.root)).toEqual(before);
    expect(f.points()).toEqual([]);
    const valid = f.start(route);
    if (route === 'watcher') {
      await valid.ready();
      expect(valid.reports().at(-1)).toMatchObject({ status: 'complete' });
    } else {
      const success = await valid.result();
      expect(success.status, success.stderr).toBe(0);
      expect(JSON.parse(success.stdout).status).toBe('complete');
    }
    expect(f.points()).toHaveLength(1);
  }, 45_000);

  it('checkpoint-binding rejects a foreign checkpoint on actual paid apply before provider or source-store activity', async () => {
    const f = setup();
    const source = 'brain/notes/note.md';
    f.putPath(join(f.root, source), 'Fixture note');
    const seed = await f.start('cli').result();
    expect(seed.status, seed.stderr).toBe(0);
    const path = f.checkpoint(source);
    const validBytes = readFileSync(path, 'utf8');
    const foreign = { ...JSON.parse(validBytes), workspaceId: 'b2222222-2222-4333-8444-555555555555' };
    writeFileSync(path, JSON.stringify(foreign));
    const before = snapshot(f.root);
    const points = f.points();
    const child = f.start('cli');
    const result = await child.result();
    expect(result.stderr).toContain('WORKSPACE_CHECKPOINT_INVALID');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(child.journal('store').map(({ operation }) => operation)).toEqual([
      'evaluate', 'construct', 'getCollections', 'getAliases', 'getCollections', 'getAliases', 'getCollections', 'getAliases',
    ]);
    expect(child.journal('provider')).toEqual([]);
    expect(dataEffects(child.journal('effects'))).toEqual([]);
    expect(snapshot(f.root)).toEqual(before);
    expect(f.points()).toEqual(points);
    writeFileSync(path, validBytes);
    const retry = f.start('cli');
    expect((await retry.result()).status).toBe(0);
    expect(retry.journal('provider')).toEqual([]);
    expect(f.points()).toEqual(points);

    const watch = f.start('watcher');
    await watch.ready();
    expect(watch.reports().at(-1)).toMatchObject({ status: 'complete' });
    const storeEvents = watch.journal('store');
    const effects = watch.journal('effects');
    writeFileSync(path, JSON.stringify(foreign));
    rmSync(join(f.root, source));
    const beforeUnlink = snapshot(f.root);
    await watch.flush(['unlink', join(f.root, source)]);
    expect(watch.reports().at(-1)).toEqual({ status: 'refused', error: expect.stringContaining('WORKSPACE_CHECKPOINT_INVALID') });
    expect(watch.journal('store')).toEqual(storeEvents);
    expect(watch.journal('effects')).toEqual(effects);
    expect(watch.journal('provider')).toEqual([]);
    expect(snapshot(f.root)).toEqual(beforeUnlink);
    expect(f.points()).toEqual(points);
  }, 45_000);

  it('held-root-no-follow refuses a source-root symlink substituted between authorisation and held open', async () => {
    const f = setup({ withSessions: true });
    const path = join(f.root, 'projects/sessions');
    const replacement = join(f.base, 'replacement');
    f.putPath(join(replacement, 'bait/session.jsonl'), JSON.stringify({ agentId: 'finch' }));
    const before = snapshot(replacement);
    const child = f.start('plan', { probe: { swap: path } });
    await child.until(() => child.journal('io').some(event => event.operation === 'swap-requested'), 'held open was not reached');
    renameSync(path, path + '-held');
    symlinkSync(replacement, path);
    child.release('swap');
    const result = await child.result();
    expect(child.journal('io'), JSON.stringify(result)).toEqual([{ operation: 'swap-requested', name: path }]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/ENOTDIR|ELOOP/);
    expect(result.stdout).toBe('');
    expect(child.journal('store')).toEqual([]);
    expect(child.journal('provider')).toEqual([]);
    expect(child.journal('effects')).toEqual([]);
    expect(snapshot(replacement)).toEqual(before);
    rmSync(path);
    renameSync(path + '-held', path);
    const retry = await f.start('plan').result();
    expect(retry.status, retry.stderr).toBe(0);
    expect(JSON.parse(retry.stdout).sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'sessions', sessions: [] }),
    ]));
  }, 45_000);

  it.each(['plan', 'watcher'] as const)('exclude-undeclared-enumeration traps disabled inbox and unknown roots in %s', async route => {
    const f = setup({ withSessions: true });
    const inbox = 'projects/sessions/disabled-inbox';
    f.manifest.paths.inbox = inbox;
    f.save();
    const unknown = join(f.root, 'projects/unknown-sessions');
    f.config.sessionRoots.push({ id: 'unselected', runtime: 'claude', path: 'projects/unknown-sessions' });
    writeFileSync(f.configPath, JSON.stringify(f.config));
    const bait = JSON.stringify({ agentId: 'finch' }) + '\n' + claudeTurn('bait', 'Must stay unseen.', 'Also excluded.');
    f.putPath(join(f.root, inbox, 'mail.jsonl'), bait);
    f.putPath(join(unknown, 'synthetic/bait.jsonl'), bait);
    const before = snapshot(f.root);
    const child = f.start(route, { probe: { excluded: [join(f.root, inbox), unknown] } });
    if (route === 'watcher') {
      await child.ready();
      expect(child.reports()).toEqual([expect.objectContaining({ status: 'complete', sources: [] })]);
      expect(child.journal('watch')[0]).toEqual({
        operation: 'subscribed', paths: [join(f.root, 'brain/notes'), join(f.root, 'projects/sessions')], followSymlinks: false,
      });
      expect(child.journal('watch')).toContainEqual({ operation: 'exclusion', path: join(f.root, inbox), ignored: true });
      expect(child.journal('watch')).toContainEqual({ operation: 'exclusion', path: unknown, ignored: 'outside subscription' });
    } else {
      const result = await child.result();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).sources).toEqual([
        expect.objectContaining({ id: 'notes' }),
        expect.objectContaining({ id: 'sessions', sessions: [], unmapped: [] }),
      ]);
      expect(child.journal('store')).toEqual([]);
    }
    expect(child.journal('io')).toEqual([]);
    expect(child.journal('provider')).toEqual([]);
    expect(child.journal('store').filter(({ operation }) => !['evaluate', 'construct', 'getCollections', 'getAliases']
      .includes(operation))).toEqual([]);
    expect(dataEffects(child.journal('effects'))).toEqual([]);
    expect(snapshot(f.root)).toEqual(before);
    expect(f.points()).toEqual([]);
  }, 45_000);
});
