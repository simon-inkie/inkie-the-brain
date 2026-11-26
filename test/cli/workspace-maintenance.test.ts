import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { endpoint, initialCollection, maintenanceFixture, otherCollection, transcript } from '../workspace/workspace-maintenance-fixture.js';
import { supported } from '../workspace/workspace-routes-fixture.js';
import { loadWorkspace } from '../../core/workspace.js';
import { resolveWorkspaceMemoryDir } from '../../core/workspace-memory.js';

const repair = ['agent', 'repair', 'finch'];
const digestFlag = (digest: string) => ['--apply', '--plan-digest', digest];

describe.skipIf(!supported)('workspace maintenance public CLI', () => {
  let f: ReturnType<typeof maintenanceFixture>;
  beforeEach(() => { f = maintenanceFixture(); });
  afterEach(() => f.clean());

  function replay(runtime: 'claude' | 'codex' = 'claude', source = f.sources[runtime], agent = 'finch') {
    return ['replay', '--runtime', runtime, '--source', source, '--agent', agent];
  }

  type Result = ReturnType<typeof f.run>;
  function output(result: Result) {
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  }
  function plan(args: string[], env?: NodeJS.ProcessEnv) {
    const result = f.run(args, { offline: true, env });
    const printed = output(result);
    expect(result.writes).toEqual([]);
    expect(result.calls).toEqual([]);
    expect(result.events).toEqual([]);
    expect(result.runtime).toEqual([]);
    expect(printed).toMatchObject({ status: 'plan', planVersion: 1, planDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(result.stdout).not.toContain(f.base);
    return printed;
  }
  function refused(result: Result, code: string, exit = 1, label = 'Error') {
    expect(result.stderr).toMatch(new RegExp('^' + label + ': \\[workspace\\] ' + code + ': [^\\n]+\\n$'));
    expect(result.status).toBe(exit);
    expect(result.stdout).toBe('');
  }
  function noOperation(result: Result, writer = false, createParents = false) {
    const index = 'device/brain/index';
    const lock = index + '/workspace-writer.lock';
    const expected = writer ? [
      ...(createParents ? ['device', 'device/brain', index].map(name => ({ operation: 'mkdirSync', name })) : []),
      { operation: 'openSync', name: lock }, { operation: 'writeSync', name: lock },
      { operation: 'fsyncSync', name: lock }, { operation: 'fsyncSync', name: index },
      { operation: 'unlinkSync', name: lock }, { operation: 'fsyncSync', name: index },
    ] : [];
    expect(result.writes).toEqual(expected);
    expect(result.calls).toEqual([]);
    expect(result.events.every(event => ['evaluate', 'construct', 'getCollections', 'getAliases'].includes(event.operation))).toBe(true);
    expect(result.runtime.filter(event => !event.latch)).toEqual([]);
  }

  it('initialises twice with public templates and preserves authored bytes and cursor generations', () => {
    const args = ['agent', 'init', 'finch', '--link', join(f.root, 'projects/codex')];
    const first = f.run(args, { realTemplates: true });
    expect(output(first)).toMatchObject({ status: 'complete', linked: 'projects/codex' });
    expect(first.writes[3]).toMatchObject({ operation: 'openSync', name: 'device/brain/index/workspace-writer.lock' });
    expect(readFileSync(join(f.memory, 'live-state.json'))).toEqual(readFileSync('templates/live-state.json'));
    f.put('OBSERVATION-PROMPT.md', '# authored prompt\n');
    f.put('observer-pointers/synthetic.json', '{"byteOffset":42,"generation":7}\n');
    const before = f.snapshot();
    const repeat = f.run(args, { realTemplates: true });
    expect(output(repeat)).toEqual({ status: 'complete', created: [] });
    noOperation(repeat, true);
    expect(f.snapshot()).toEqual(before);
    expect(existsSync(f.ledgerPath)).toBe(false);
    expect(existsSync(f.env.HOME!)).toBe(false);
  });

  it('opt-in-relink-only refuses before scaffolding and changes the pointer on explicit consent', () => {
    const dir = join(f.root, 'projects/codex');
    const pointer = join(dir, '.the-brain/memory_root');
    output(f.run(['agent', 'init', 'finch', '--link', dir]));
    const before = f.snapshot();
    const conflict = f.run(['agent', 'init', 'tern', '--link', dir]);
    refused(conflict, 'WORKSPACE_INIT_LINK_CONFLICT', 3);
    noOperation(conflict);
    expect(f.snapshot()).toEqual(before);
    const explicit = f.run(['agent', 'init', 'tern', '--link', dir, '--relink']);
    expect(output(explicit).linked).toBe('projects/codex');
    expect(readFileSync(pointer, 'utf8')).toBe('silos/tern/memory\n');
  });

  it('keeps a new pointer valid after relocation and explicitly repairs a legacy absolute pointer', () => {
    const dir = join(f.root, 'projects/codex');
    const pointer = join(dir, '.the-brain/memory_root');
    const args = ['agent', 'init', 'finch', '--link', dir];
    output(f.run(args));
    const moved = f.root + '-relocated';
    renameSync(f.root, moved);
    try {
      const relocated = loadWorkspace({ ...f.env, WORKSPACE_ROOT: moved });
      if (!relocated) throw new Error('relocated workspace did not load');
      expect(resolveWorkspaceMemoryDir(relocated, join(moved, 'projects/codex'), {}))
        .toBe(join(moved, 'silos/finch/memory'));
    } finally { renameSync(moved, f.root); }

    const legacy = join(moved, 'silos/finch/memory') + '\n';
    writeFileSync(pointer, legacy);
    const implicit = f.run(args);
    refused(implicit, 'WRITE_OUTSIDE_WORKSPACE', 2);
    noOperation(implicit);
    expect(readFileSync(pointer, 'utf8')).toBe(legacy);
    expect(output(f.run([...args, '--relink'])).linked).toBe('projects/codex');
    expect(readFileSync(pointer, 'utf8')).toBe('silos/finch/memory\n');
    expect(existsSync(moved)).toBe(false);
  });

  it('template-preflight refuses an incomplete template pack before any write and retries with the packaged template', () => {
    const template = join(f.templateDir, 'prompts/compress-era-cap.md');
    unlinkSync(template);
    const before = f.snapshot();
    const args = ['agent', 'init', 'finch'];
    const bad = f.run(args);
    refused(bad, 'WORKSPACE_TEMPLATE_INVALID', 2);
    noOperation(bad);
    expect(f.snapshot()).toEqual(before);
    output(f.run(args, { realTemplates: true }));
    expect(existsSync(join(f.memory, 'prompts/compress-era-cap.md'))).toBe(true);
  });

  it('confined-non-overwriting-scaffold refuses silo and pointer symlinks', () => {
    const donor = join(f.root, 'silos/donor');
    f.putPath(join(donor, 'memory/authored.md'), '# fixture\n');
    symlinkSync(donor, join(f.root, 'silos/finch'));
    const before = f.snapshot();
    const refusedSilo = f.run(['agent', 'init', 'finch']);
    refused(refusedSilo, 'WORKSPACE_SCAFFOLD_INVALID', 2);
    noOperation(refusedSilo);
    expect(f.snapshot()).toEqual(before);
    unlinkSync(join(f.root, 'silos/finch'));

    const project = join(f.root, 'projects/codex');
    symlinkSync(donor, join(project, '.the-brain'));
    const beforeLink = f.snapshot();
    const refusedLink = f.run(['agent', 'init', 'finch', '--link', project, '--relink']);
    refused(refusedLink, 'WORKSPACE_SCAFFOLD_INVALID', 2);
    noOperation(refusedLink);
    expect(f.snapshot()).toEqual(beforeLink);
    unlinkSync(join(project, '.the-brain'));
    output(f.run(['agent', 'init', 'finch', '--link', project]));
  });

  it('confined-non-overwriting-scaffold preserves the leaf arriving at exclusive publication', () => {
    const before = plan(repair);
    const path = join(f.memory, 'OBSERVATION-PROMPT.md');
    const incoming = '# fixture authored during publication\n';
    const raced = f.run([...repair, ...digestFlag(before.planDigest)], {
      env: { FIXTURE_LATCH: JSON.stringify({ boundary: 'publish', path, content: incoming }) },
    });
    expect(readFileSync(path, 'utf8')).toBe(incoming);
    const inode = lstatSync(path).ino;
    expect(raced.runtime).toEqual([{ latch: 'publish', inode }]);
    refused(raced, 'WORKSPACE_DESTINATION_EXISTS');
    output(f.run([...repair, ...digestFlag(plan(repair).planDigest)]));
    expect(lstatSync(path).ino).toBe(inode);
    expect(readFileSync(path, 'utf8')).toBe(incoming);
  });

  it.each(['directory', 'malformed state'] as const)('present-entry-type refuses a %s before any write', kind => {
    const path = kind === 'directory'
      ? join(f.memory, 'OBSERVATION-PROMPT.md')
      : f.put('live-state.json', '{"softBudgetChars":"invalid"}');
    if (kind === 'directory') f.putPath(join(path, 'preserve.md'), 'synthetic');
    const before = f.snapshot();
    const bad = f.run(repair, { offline: true });
    refused(bad, kind === 'directory' ? 'WORKSPACE_FILE_TYPE' : 'WORKSPACE_STATE_INVALID');
    noOperation(bad);
    expect(f.snapshot()).toEqual(before);
    renameSync(path, path + '.preserved');
    output(f.run([...repair, ...digestFlag(plan(repair).planDigest)]));
  });

  it('applies displayed missing scaffold and repeats byte-identically with a fresh plan', () => {
    output(f.run(['agent', 'init', 'finch', '--link', join(f.root, 'projects/codex')]));
    const seed = join(f.memory, 'prompts/compress-era-level-1.md');
    unlinkSync(seed);
    const authored = f.put('OBSERVATION-PROMPT.md', '# keep me\n');
    const cursor = f.put('observer-pointers/session.json', '{"generation":7}\n');
    const original = [authored, cursor].map(path => [lstatSync(path).ino, readFileSync(path)]);
    const first = plan(repair);
    expect(first).toEqual(plan(repair, { QDRANT_API_KEY: 'synthetic-excluded-credential' }));
    expect(first.missing).toEqual(['silos/finch/memory/prompts/compress-era-level-1.md']);
    expect(output(f.run([...repair, ...digestFlag(first.planDigest)]))).toMatchObject({ created: first.missing });
    const after = f.snapshot();
    const repeatedPlan = plan(repair);
    expect(repeatedPlan.missing).toEqual([]);
    expect(repeatedPlan.planDigest).not.toBe(first.planDigest);
    const repeated = f.run([...repair, ...digestFlag(repeatedPlan.planDigest)]);
    expect(output(repeated).created).toEqual([]);
    noOperation(repeated, true);
    expect(f.snapshot()).toEqual(after);
    expect([authored, cursor].map(path => [lstatSync(path).ino, readFileSync(path)])).toEqual(original);
    expect(existsSync(f.ledgerPath)).toBe(false);
  });

  it.each(['repair', 'replay'] as const)('validates missing, malformed and misplaced digest and rejects combined plan and apply for %s', route => {
    const args = route === 'repair' ? repair : replay();
    const valid = '0'.repeat(64);
    for (const [flags, code] of [
      [['--apply'], 'WORKSPACE_PLAN_DIGEST_REQUIRED'],
      [['--apply', '--plan-digest'], 'WORKSPACE_PLAN_DIGEST_INVALID'],
      [['--apply', '--plan-digest', 'xyz'], 'WORKSPACE_PLAN_DIGEST_INVALID'],
      [['--apply', '--plan-digest=' + valid], 'WORKSPACE_PLAN_DIGEST_INVALID'],
      [['--plan-digest', valid], 'WORKSPACE_PLAN_DIGEST_INVALID'],
      [['--plan', ...digestFlag(valid)], 'WORKSPACE_OPERATION_INVALID'],
      [['--spend'], 'WORKSPACE_OPERATION_INVALID'],
    ] as const) {
      const result = f.run([...args, ...flags], { offline: true });
      refused(result, code);
      noOperation(result);
    }
  });

  it.each(['claude', 'codex'] as const)('external-read-only and replay append and repeat for %s with durable fake charges', runtime => {
    f.provisionFixtureLedger();
    const args = replay(runtime);
    const originalSource = f.snapshot(runtime === 'claude' ? f.external : join(f.root, 'projects'));
    const first = plan(args);
    expect(first).toEqual(plan(args, { QDRANT_API_KEY: 'synthetic-excluded-credential' }));
    expect(first).toMatchObject({ storePresence: 'unobserved', units: 1, acceptedBoundary: null });
    const noSpend = f.run([...args, ...digestFlag(first.planDigest)]);
    expect(output(noSpend).sources[0].status).toBe('spend-required');
    expect(noSpend.events.filter(event => event.operation === 'scroll')).toHaveLength(1);
    expect(noSpend.runtime).toEqual([{ adapter: 'write' }]);
    noOperation({ ...noSpend, runtime: [], events: noSpend.events.filter(event => event.operation !== 'scroll') }, true);
    const start = f.run([...args, ...digestFlag(first.planDigest), '--spend']);
    expect(output(start).sources[0]).toMatchObject({ acceptedUnits: 1, status: 'complete' });
    expect(start.calls.map(call => call.operation)).toEqual(['evaluate-options', 'evaluate', 'construct', 'embed']);
    expect(start.calls.at(-1)).toMatchObject({ writer: true, calls: 1, task: 'RETRIEVAL_DOCUMENT' });
    expect(f.snapshot(runtime === 'claude' ? f.external : join(f.root, 'projects'))).toEqual(originalSource);
    const prior = structuredClone(f.points);
    appendFileSync(f.sources[runtime], transcript(runtime, 'Second synthetic entry'));
    const appended = plan(args);
    expect(appended.acceptedBoundary.acceptedUnits).toBe(1);
    const second = f.run([...args, ...digestFlag(appended.planDigest), '--spend']);
    expect(output(second).sources[0]).toMatchObject({ acceptedUnits: 2, status: 'complete' });
    expect(second.calls.at(-1)).toMatchObject({ writer: true, calls: 2, text: expect.stringContaining('Second synthetic entry') });
    expect(f.points.slice(0, 1)).toEqual(prior);
    const after = f.snapshot();
    const repeat = f.run([...args, ...digestFlag(plan(args).planDigest), '--spend']);
    expect(output(repeat).sources[0]).toMatchObject({ acceptedUnits: 2, status: 'complete' });
    expect(repeat.calls).toEqual([{ operation: 'evaluate-options' }]);
    expect(repeat.events.every(event => !['upsert', 'delete'].includes(event.operation))).toBe(true);
    expect(f.snapshot()).toEqual(after);
    expect(f.points).toHaveLength(2);
  });

  it.each(['outside declared root', 'disabled root', 'runtime mismatch', 'agent mismatch'] as const)('declared-root-and-agent-match refuses %s', kind => {
    let source = f.sources.claude;
    if (kind === 'outside declared root' || kind === 'disabled root') {
      source = f.putPath(join(f.root, 'projects/outside/session.jsonl'), transcript('claude', 'Valid transcript'));
      if (kind === 'disabled root') {
        const registry = structuredClone(f.registry);
        registry.sessionRoots.push({ id: 'disabled-claude', runtime: 'claude', path: 'projects/outside' });
        writeFileSync(f.config, JSON.stringify(registry));
      }
    } else if (kind === 'agent mismatch') {
      const records = transcript('claude', 'Valid transcript').trim().split('\n').map(line => {
        const record = JSON.parse(line);
        delete record.agentId;
        return { ...record, cwd: 'projects/codex' };
      });
      writeFileSync(source, records.map(record => JSON.stringify(record)).join('\n') + '\n');
      writeFileSync(f.config, JSON.stringify({ ...f.registry, sessionRules: [
        { runtime: 'claude', projectPath: 'projects/codex', agentId: 'finch' },
      ] }));
    }
    const selected = replay(kind === 'runtime mismatch' ? 'codex' : 'claude', source, kind === 'agent mismatch' ? 'tern' : 'finch');
    const denied = f.run(selected, { offline: true });
    refused(denied, 'WORKSPACE_SESSION_IDENTITY_INVALID');
    noOperation(denied);
    expect(plan(replay()).source).toBe('external://external-claude/session.jsonl');
  });

  it.each(['rewritten', 'shortened'] as const)('consumed-prefix distinguishes a stale old digest from a freshly displayed %s prefix', change => {
    f.provisionFixtureLedger();
    const args = replay('codex');
    const initial = plan(args);
    output(f.run([...args, ...digestFlag(initial.planDigest), '--spend']));
    const beforeRewrite = plan(args);
    const original = readFileSync(f.sources.codex);
    writeFileSync(f.sources.codex, change === 'rewritten' ? transcript('codex', 'Other synthetic entry', true)
      : original.toString('utf8').split('\n')[0] + '\n');
    const before = f.snapshot();
    const stale = f.run([...args, ...digestFlag(beforeRewrite.planDigest), '--spend']);
    refused(stale, 'WORKSPACE_PLAN_STALE');
    noOperation(stale);
    const rewritten = f.run([...args, ...digestFlag(plan(args).planDigest), '--spend']);
    refused(rewritten, 'WORKSPACE_SESSION_PREFIX_CHANGED');
    expect(rewritten.stderr).toContain(change === 'rewritten' ? 'consumed transcript bytes were rewritten'
      : 'transcript is shorter than the consumed prefix');
    noOperation(rewritten);
    expect(f.snapshot()).toEqual(before);
    writeFileSync(f.sources.codex, original);
    output(f.run([...args, ...digestFlag(plan(args).planDigest), '--spend']));
  });

  it('external-read-only refuses pointing workspace init at a declared external transcript directory', () => {
    const before = f.snapshot(f.external);
    const result = f.run(['agent', 'init', 'finch', '--link', f.external, '--relink']);
    refused(result, 'WORKSPACE_INIT_LINK_INVALID');
    noOperation(result);
    expect(f.snapshot(f.external)).toEqual(before);
  });

  it.each(['cli', 'watcher'] as const)('unsupported-platform-before-effects refuses actual %s dispatch', entry => {
    const before = f.snapshot();
    const result = f.run(entry === 'cli' ? ['agent', 'init', 'finch'] : ['--apply', '--spend'], {
      entry: entry === 'cli' ? 'cli/index.ts' : 'daemon/watcher.ts', offline: true, env: { FIXTURE_UNSUPPORTED: 'true' },
    });
    refused(result, 'WORKSPACE_PLATFORM_UNSUPPORTED', 1, entry === 'watcher' ? 'Fatal' : 'Error');
    noOperation(result);
    expect(f.snapshot()).toEqual(before);
  });

  it.each(['id', 'canonical path'] as const)('duplicate-root-identity rejects duplicate %s before reading a transcript', duplicate => {
    const registry = structuredClone(f.registry);
    const alias = join(f.root, 'projects/codex-alias');
    symlinkSync(join(f.root, 'projects/codex'), alias);
    registry.sessionRoots.push(duplicate === 'id'
      ? { id: 'external-claude', runtime: 'codex', path: 'projects/unindexed' }
      : { id: 'alternate-codex', runtime: 'codex', path: 'projects/codex-alias' });
    writeFileSync(f.config, JSON.stringify(registry));
    const result = f.run(replay(), { offline: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('Error: Invalid workspace runtime configuration: duplicate session root ' +
      (duplicate === 'id' ? 'id' : 'path') + '\n');
    noOperation(result);
    writeFileSync(f.config, JSON.stringify(f.registry));
    plan(replay());
  });

  const changes = [
    ['repair', 'template bytes'],
    ['repair', 'template identity'],
    ['repair', 'expected scaffold absence'],
    ['repair', 'target collection'],
    ['repair', 'target endpoint'],
    ['repair', 'workspace identity'],
    ['replay', 'source bytes'],
    ['replay', 'source identity'],
    ['replay', 'source root identity'],
    ['replay', 'target collection'],
    ['replay', 'target endpoint'],
    ['replay', 'registry selection'],
    ['replay', 'registry source route'],
    ['replay', 'workspace identity'],
    ['replay', 'dimensions'],
    ['replay', 'accepted boundary'],
  ] as const;

  for (const [route, component] of changes) {
    it.each(['before writer', 'under writer'] as const)(`displayed-plan-digest ${route} detects ${component} %s`, timing => {
      const race = timing === 'under writer';
      const args = route === 'repair' ? repair : replay();
      const registry = structuredClone(f.registry);
      let path = f.config;
      let content = '';
      let replace = false;
      let replaceRoot = false;
      let also: { path: string; content: string } | undefined;
      let before: ReturnType<typeof plan>;
      if (component === 'accepted boundary') {
        f.provisionFixtureLedger();
        const initial = plan(args);
        output(f.run([...args, ...digestFlag(initial.planDigest), '--spend']));
        path = join(f.workspace.indexDir, readdirSync(f.workspace.indexDir).find(name => name.startsWith('workspace-source-'))!);
        content = readFileSync(path, 'utf8');
        appendFileSync(f.sources.claude, transcript('claude', 'Appended to advance the local boundary'));
        output(f.run([...args, ...digestFlag(plan(args).planDigest), '--spend']));
      } else {
        if (route === 'replay') f.provisionFixtureLedger();
        if (component.startsWith('template')) {
          path = join(f.templateDir, 'OBSERVATION-PROMPT.md');
          content = readFileSync(path, 'utf8');
          replace = component === 'template identity';
          if (!replace) content += '\n# Valid alternate template\n';
        } else if (component === 'expected scaffold absence') {
          output(f.run(['agent', 'init', 'finch']));
          path = join(f.memory, 'OBSERVATION-PROMPT.md');
          unlinkSync(path);
          content = '# Authored before apply\n';
        } else if (component.startsWith('source')) {
          path = f.sources.claude;
          content = readFileSync(path, 'utf8');
          replace = component === 'source identity';
          replaceRoot = component === 'source root identity';
          if (!replace && !replaceRoot) content += transcript('claude', 'Valid alternate transcript');
        } else if (component === 'workspace identity') {
          path = join(f.root, 'workspace.json');
          const workspaceId = 'b1111111-2222-4333-8444-555555555555';
          content = JSON.stringify({ ...f.manifest, workspaceId });
          if (route === 'replay') {
            const ledger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
            also = { path: f.ledgerPath, content: JSON.stringify({ ...ledger, workspaceId }) };
          }
        } else if (component === 'target endpoint' || component === 'dimensions') {
          f.manifest.externalReadOnlyEnv.push('BRAIN_ENV_FILE');
          f.save();
          path = f.putPath(join(f.root, 'fixture.env'),
            component === 'target endpoint' ? 'QDRANT_URL=' + endpoint + '\n' : 'EMBED_DIMENSIONS=2\n');
          f.env.BRAIN_ENV_FILE = path;
          if (component === 'target endpoint') {
            delete f.env.QDRANT_URL;
            const alternate = 'https://another-store.fixture.invalid/base';
            content = 'QDRANT_URL=' + alternate + '\n';
            if (route === 'replay') {
              const ledger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
              ledger.storeTarget.qdrantUrl = alternate;
              also = { path: f.ledgerPath, content: JSON.stringify(ledger) };
            }
          } else {
            delete f.env.EMBED_DIMENSIONS;
            content = 'EMBED_DIMENSIONS=3\n';
          }
        } else {
          if (component === 'target collection') registry.index.collections.messages = otherCollection;
          if (component === 'target collection' && route === 'replay') {
            const ledger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
            ledger.storeTarget.collections = [otherCollection];
            also = { path: f.ledgerPath, content: JSON.stringify(ledger) };
          }
          if (component === 'registry selection') registry.agents[0].memoryPath = 'silos/finch/alternate-memory';
          if (component === 'registry source route') registry.index.sources[0].id = 'another-claude-route';
          content = JSON.stringify(registry);
        }
      }
      before = plan(args);
      const parentsAbsent = !existsSync(f.workspace.indexDir);
      if (!race) {
        if (replaceRoot) {
          const parent = dirname(path);
          const moved = parent + '.substitute';
          renameSync(parent, moved);
          mkdirSync(parent);
          renameSync(join(moved, basename(path)), path);
          rmdirSync(moved);
        } else if (replace) {
          writeFileSync(path + '.substitute', content);
          renameSync(path + '.substitute', path);
        } else writeFileSync(path, content);
        if (also) writeFileSync(also.path, also.content);
      }
      const env = race ? { FIXTURE_LATCH: JSON.stringify({ boundary: 'writer', path, content, replace, replaceRoot, also }) } : undefined;
      const stale = f.run([...args, ...digestFlag(before.planDigest), ...(route === 'replay' ? ['--spend'] : [])], { env });
      refused(stale, 'WORKSPACE_PLAN_STALE');
      noOperation(stale, race, race && parentsAbsent);
      expect(stale.runtime).toEqual(race ? [{ latch: 'writer' }] : []);
      expect(readFileSync(path, 'utf8')).toEqual(content);
      const fresh = plan(args);
      expect(fresh.planDigest).not.toBe(before.planDigest);
      output(f.run([...args, ...digestFlag(fresh.planDigest), ...(route === 'replay' ? ['--spend'] : [])]));
    });
  }

  it.each(['absent', 'alias', 'absent under writer', 'alias under writer'] as const)('displayed-plan-digest replay refuses a concrete target now %s', kind => {
    f.provisionFixtureLedger();
    const args = replay();
    const before = plan(args);
    const race = kind.endsWith('under writer');
    const env = kind === 'absent' ? { FIXTURE_COLLECTIONS: '[]' } :
      kind === 'alias' ? {
        FIXTURE_COLLECTIONS: JSON.stringify([otherCollection]),
        FIXTURE_ALIASES: JSON.stringify([{ alias_name: initialCollection, collection_name: otherCollection }]),
      } : kind === 'absent under writer' ? { FIXTURE_MISSING_AFTER: '2' } : { FIXTURE_ALIAS_AFTER: '2' };
    const result = f.run([...args, ...digestFlag(before.planDigest), '--spend'], { env });
    refused(result, 'WORKSPACE_PLAN_STALE');
    noOperation(result, race);
    expect(result.events.map(event => event.operation)).toEqual(race
      ? ['evaluate', 'construct', 'getCollections', 'getAliases', 'construct', 'getCollections', 'getAliases']
      : ['evaluate', 'construct', 'getCollections', 'getAliases']);
    const fresh = plan(args);
    output(f.run([...args, ...digestFlag(fresh.planDigest), '--spend']));
  });
});
