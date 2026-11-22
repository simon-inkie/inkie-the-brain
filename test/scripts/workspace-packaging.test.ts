import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  openSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { fixture, type Fixture } from '../workspace/fixtures.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(repo, 'dist');
const reference = process.env.BRAIN_PACKAGE_REFERENCE ?? dist;
const bash = '/bin/bash';
const sdkFakes = ['@qdrant/js-client-rest', '@google/genai', 'chokidar', 'openclaw'];
let dependencies: string;

// Copy the already provisioned pnpm closure of the non-injected dependencies.
// Preserve internal pnpm links, including optional native dependencies.
function stageDependencies() {
  const modules = realpathSync(join(repo, 'node_modules'));
  const names = Object.keys(JSON.parse(readFileSync(join(dist, 'package.json'), 'utf8')).dependencies);
  const copied = new Set<string>();
  const stage = (path: string) => {
    const rel = relative(modules, path);
    if (rel.startsWith('..') || copied.has(rel)) return;
    copied.add(rel);
    const dest = join(dependencies, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (lstatSync(path).isSymbolicLink()) {
      symlinkSync(readlinkSync(path), dest);
      stage(realpathSync(path));
    } else {
      cpSync(path, dest, { recursive: true, verbatimSymlinks: true });
      const parts = rel.split(sep);
      if (parts[0] !== '.pnpm') return;
      const scope = join(modules, ...parts.slice(0, 3));
      for (const entry of readdirSync(scope)) {
        const full = join(scope, entry);
        if (lstatSync(full).isSymbolicLink()) stage(full);
        else if (entry.startsWith('@')) {
          for (const child of readdirSync(full)) {
            const file = join(full, child);
            if (lstatSync(file).isSymbolicLink()) stage(file);
          }
        }
      }
    }
  };
  for (const name of names.filter((name) => !sdkFakes.includes(name))) stage(join(modules, name));
}

function inventory(root: string, skip: readonly string[] = []) {
  const entries: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (dir === root && skip.includes(name)) continue;
      const path = join(dir, name);
      const rel = relative(root, path);
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path);
      else if (info.isSymbolicLink()) entries[rel] = 'unexpected symlink';
      else if (!info.isFile()) entries[rel] = 'unexpected file type';
      else entries[rel] = `${(info.mode & 0o777).toString(8)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
    }
  };
  walk(root);
  return entries;
}

function differences(expected: Record<string, string>, actual: Record<string, string>) {
  return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
    .filter((path) => expected[path] !== actual[path])
    .map((path) => ({ path, expected: expected[path], actual: actual[path] }));
}

describe('standalone installed packages', () => {
  let f: Fixture;
  let prefix: string;
  let journal: string;
  let env: NodeJS.ProcessEnv;
  const child = (command: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) => {
    // Regular files keep the subprocess usable in sandboxes that disallow socketpair.
    const stdin = f.putPath(join(f.base, 'stdin'), options.input ?? '');
    const stdout = join(f.base, 'stdout');
    const stderr = join(f.base, 'stderr');
    const fds = [openSync(stdin, 'r'), openSync(stdout, 'w'), openSync(stderr, 'w')];
    try {
      const result = spawnSync(command, args, {
        cwd: f.base, timeout: 12_000, stdio: fds, env: { ...env, ...options.env },
      });
      return { ...result, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
    } finally {
      for (const fd of fds) closeSync(fd);
    }
  };
  const ok = (result: ReturnType<typeof child>) => {
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };
  const shell = (path: string, args: string[] = [], options?: Parameters<typeof child>[2]) =>
    child(bash, [path, ...args], options);
  const legacy = { WORKSPACE_ROOT: undefined, ALLOW_LEGACY_FIXTURE: '1' };

  beforeAll(() => {
    expect(existsSync(join(dist, 'cli/index.js')), 'pnpm build is required before package tests').toBe(true);
    dependencies = mkdtempSync(join(tmpdir(), 'brain-package-deps-'));
    stageDependencies();
  });
  afterAll(() => { if (dependencies) rmSync(dependencies, { recursive: true, force: true }); });
  beforeEach(() => {
    f = fixture();
    prefix = join(f.base, 'standalone prefix');
    mkdirSync(f.env.HOME!, { recursive: true });
    mkdirSync(join(f.base, 'tmp'));
    journal = f.putPath(join(f.base, 'journal'), '');
    const tools = join(f.base, 'tool-bin');
    mkdirSync(tools);
    symlinkSync(process.execPath, join(tools, 'node'));
    for (const name of ['npx', 'npm', 'pnpm', 'corepack', 'curl', 'docker', 'systemctl', 'claude']) {
      f.putPath(join(tools, name), '#!/bin/bash\nprintf "%s\\n" "${0##*/}" >> "$PACKAGE_JOURNAL"\nexit 96\n');
      chmodSync(join(tools, name), 0o755);
    }
    const jq = (process.env.PATH ?? '').split(delimiter)
      .map((dir) => join(dir, 'jq')).find((path) => existsSync(path));
    if (jq) symlinkSync(jq, join(tools, 'jq'));
    const preload = f.putPath(join(f.base, 'preload.cjs'), String.raw`
const fs = require('node:fs');
const cp = require('node:child_process');
const net = require('node:net');
const { registerHooks, syncBuiltinESMExports } = require('node:module');
const { pathToFileURL } = require('node:url');
const cwd = pathToFileURL(fs.realpathSync(process.env.PACKAGE_BASE) + '/').href;
const record = (entry) => fs.appendFileSync(process.env.PACKAGE_JOURNAL, JSON.stringify(entry) + '\n');
const fail = (code, message) => { record([code, message]); throw new Error(code + ': ' + message); };
if (process.argv[2] === 'index-messages') process.on('exit', code => record(['index-exit', code]));
const realSpawn = cp.spawn;
cp.spawn = (command, args, options) => {
  record(['spawn', command, args, options?.stdio]);
  return realSpawn(command, args, options);
};
net.Socket.prototype.connect = () => fail('FORBIDDEN_NETWORK', 'connect');
globalThis.fetch = () => fail('FORBIDDEN_NETWORK', 'fetch');
syncBuiltinESMExports();
registerHooks({ resolve(specifier, context, next) {
  const fake = {
    '@qdrant/js-client-rest': 'store.mjs', '@google/genai': 'provider.mjs',
    'chokidar': 'watch.mjs', 'openclaw/plugin-sdk/plugin-entry': 'host.mjs',
  }[specifier];
  if (fake) {
    if (fake !== 'host.mjs' && !process.env.ALLOW_LEGACY_FIXTURE) return fail('FORBIDDEN_RUNTIME', specifier);
    return { url: new URL(fake, cwd).href, shortCircuit: true };
  }
  const result = next(specifier, context);
  if (result.url.startsWith('file:') && (!result.url.startsWith(cwd) || result.url.includes('/hidden-')))
    return fail('FORBIDDEN_SOURCE', result.url);
  return result;
}});`);
    f.putPath(join(f.base, 'provider.mjs'), 'export class GoogleGenAI { constructor() { throw Error("Unexpected Gemini construction"); } }');
    f.putPath(join(f.base, 'host.mjs'), 'export const definePluginEntry = entry => entry;');
    f.putPath(join(f.base, 'watch.mjs'), `
import { appendFileSync } from 'node:fs';
export function watch(paths) {
  appendFileSync(process.env.PACKAGE_JOURNAL, JSON.stringify(['watch', paths]) + '\\n');
  return { on() { return this; }, async close() {} };
}`);
    f.putPath(join(f.base, 'store.mjs'), `
import { appendFileSync } from 'node:fs';
const journal = (...entry) => appendFileSync(process.env.PACKAGE_JOURNAL, JSON.stringify(entry) + '\\n');
const collections = ['brain-vault', 'io-observations', 'io-reflections', 'io-messages-alt', 'io-assets'];
export class QdrantClient {
  async getCollections() { journal('inventory'); return { collections: collections.map(name => ({name})) }; }
  async createPayloadIndex(name) { journal('payload-index', name); }
  async upsert(name, batch) { journal('upsert', name, batch.points.length); }
  async getCollection(name) { journal('count', name); return {points_count: 5}; }
  async search(name) {
    journal('search', name);
    if (name === 'io-messages-alt') return [{score: 0.90, payload: {title:'message result'}}];
    if (name === 'brain-vault') return [{score: 0.85, payload: {title:'vault result'}}];
    return [];
  }
}`);
    env = {
      ...f.env, PATH: `${tools}:/usr/bin:/bin`, TMPDIR: join(f.base, 'tmp'),
      COREPACK_ENABLE_NETWORK: '0', QDRANT_URL: 'https://fixture.invalid',
      NODE_OPTIONS: `--require=${preload}`, PACKAGE_JOURNAL: journal, PACKAGE_BASE: f.base,
      BRAIN_MESSAGES_COLLECTION: 'io-messages-alt', EMBED_PROVIDER: 'openai',
      EMBED_MODEL: 'fixture-model', EMBED_DRY_RUN: 'true',
    };
  });
  afterEach(() => f.clean());

  const excludes = ['plugin', 'hooks', 'node_modules'];
  function extract(name?: string, withDependencies = false) {
    const source = name ? join(dist, name) : dist;
    const pack = join(prefix, name ?? 'app');
    mkdirSync(pack, { recursive: true });
    for (const entry of readdirSync(source)) {
      if (!name && excludes.includes(entry)) continue;
      cpSync(join(source, entry), join(pack, entry), { recursive: true, verbatimSymlinks: true });
    }
    if (withDependencies) {
      cpSync(dependencies, join(pack, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    }
    return pack;
  }

  const compare = (pack: string, name?: string) => differences(
    inventory(name ? join(reference, name) : reference, name ? [] : excludes),
    inventory(pack, ['node_modules']),
  );

  const install = (pack: string) => {
    const script = join(pack, 'scripts/install-global.sh');
    const first = shell(script, ['--prefix', prefix]);
    expect(ok(first)).toContain('Then source the rc file or open a new shell.');
    expect(first.stderr).toBe('');
    expect(ok(shell(script, ['--prefix', prefix]))).toContain('already current');
    const cli = join(prefix, 'bin/the-brain');
    expect(readlinkSync(cli)).toBe(join(realpathSync(pack), 'bin/the-brain'));
    return cli;
  };

  it.runIf(process.platform === 'linux')('installs standalone CLI, watcher and health and invokes offline operator routes', () => {
    const pack = extract();
    expect(compare(pack)).toEqual([]);
    const cli = install(pack);
    const plan = JSON.parse(ok(child(cli, ['reindex'])));
    expect(plan).toMatchObject({ workspaceId: f.manifest.workspaceId, sources: [], targets: [] });
    expect(JSON.parse(ok(shell(join(pack, 'scripts/index-all.sh'))))).toEqual(plan);
    const units = join(prefix, 'units');
    ok(shell(join(pack, 'scripts/install-watcher.sh'), ['--unit-dir', units, '--no-enable']));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const command = unit.match(/^ExecStart="([^"]+)" "([^"]+)"$/m);
    expect(command?.[2]).toBe(join(realpathSync(pack), 'daemon/watcher.js'));
    expect(JSON.parse(ok(child(command![1], [command![2], '--plan'])))).toEqual(plan);
    for (const report of ['doctor', 'health', 'prune-orphans']) {
      expect(JSON.parse(ok(child(cli, [report]))).workspaceId).toBe(f.manifest.workspaceId);
    }
    expect(JSON.parse(ok(shell(join(pack, 'scripts/health-check.sh')))).workspaceId).toBe(f.manifest.workspaceId);
    mkdirSync(join(f.root, 'brain/notes'), { recursive: true });
    f.putPath(join(f.root, 'runtime.json'), JSON.stringify({
      schemaVersion: 1,
      index: { collections: { brain: 'portable_brain' }, sources: [{ id: 'notes', role: 'brain', path: 'brain/notes' }] },
    }));
    const provision = child(cli, ['ledger', 'provision'], { env: { BRAIN_RUNTIME_CONFIG: 'runtime.json' } });
    expect(JSON.parse(ok(provision))).toMatchObject({ status: 'plan', storeTarget: { collections: ['portable_brain'] } });
    expect(ok(child(cli, ['agent', 'init', 'finch']))).toBeTruthy();
    expect(readFileSync(join(f.memory, 'OBSERVATION-PROMPT.md'))).toEqual(readFileSync(join(pack, 'templates/OBSERVATION-PROMPT.md')));
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it.runIf(process.platform === 'linux')('runs the checkout launcher with local build output and no source loader', () => {
    const checkout = join(f.base, 'checkout layout');
    const source = ['bin/the-brain', 'scripts/install-global.sh', 'scripts/index-all.sh'];
    for (const path of source) {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      cpSync(join(repo, path), join(checkout, path));
    }
    cpSync(dist, join(checkout, 'dist'), { recursive: true, verbatimSymlinks: true });
    ok(shell(join(checkout, 'scripts/install-global.sh')));
    const link = join(f.env.HOME!, '.local/bin/the-brain');
    expect(readlinkSync(link)).toBe(join(realpathSync(checkout), 'dist/bin/the-brain'));
    const plan = JSON.parse(ok(child(link, ['reindex'])));
    expect(JSON.parse(ok(child(join(checkout, 'bin/the-brain'), ['reindex'])))).toEqual(plan);
    expect(JSON.parse(ok(shell(join(checkout, 'scripts/index-all.sh'))))).toEqual(plan);
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it('artifact-hash-and-mode binds installed launcher bytes and executable mode', () => {
    const pack = extract();
    const result = child(join(pack, 'bin/the-brain'), ['reindex']);
    expect.soft(compare(pack), result.stderr).toEqual([]);
    expect(lstatSync(join(pack, 'bin/the-brain')).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(pack, 'claude-code/hooks/context-statusline.cjs')).mode & 0o777).toBe(0o755);
    if (process.platform === 'linux') expect(JSON.parse(ok(result)).workspaceId).toBe(f.manifest.workspaceId);
  });

  it.runIf(process.platform === 'linux')('no-unexpected-symlink accepts a regular CLI and refuses a substituted entry', () => {
    const pack = extract();
    const cli = install(pack);
    const result = child(cli, ['reindex']);
    expect.soft(compare(pack), result.stderr).toEqual([]);
    expect(JSON.parse(ok(result)).workspaceId).toBe(f.manifest.workspaceId);
    const entry = join(pack, 'cli/index.js');
    const decoy = f.putPath(join(f.base, 'decoy.mjs'), 'console.log("unexpected target");');
    unlinkSync(entry);
    symlinkSync(decoy, entry);
    const refused = child(cli, ['reindex']);
    expect.soft(refused.status, refused.stdout + refused.stderr).toBe(2);
    expect.soft(refused.stderr).toContain('built CLI missing or invalid');
    const mismatches = compare(pack).filter(({ path }) => path === 'cli/index.js');
    expect(mismatches).toEqual([{ path: 'cli/index.js', expected: expect.stringMatching(/^644 /), actual: 'unexpected symlink' }]);
  });

  for (const name of ['plugin', 'hooks', 'claude-code']) {
    it.runIf(process.platform === 'linux')(`pack-helper-required executes the packaged ${name} helper and refuses its absence`, () => {
      const pack = extract(name);
      f.put('reflections/2026-05-01.md', 'packaged fictional note');
      f.putPath(join(f.root, 'agents/finch/CORE.md'), 'Packaged Finch');
      const run = () => shell(join(pack, 'memory-tools/workspace-render.sh'), [f.memory, '--cached']);
      const render = run();
      expect.soft(compare(pack, name)).toEqual([]);
      expect(ok(render)).toContain('packaged fictional note');
      expect(ok(child(process.execPath, [join(pack, 'workspace-foundation.js'), 'persona', 'finch']))).toContain('Packaged Finch');
      expect(existsSync(join(f.root, 'device'))).toBe(false);
      unlinkSync(join(pack, 'workspace-foundation.js'));
      const missing = run();
      expect(missing.status).toBe(2);
      expect(missing.stdout).toBe('');
      expect(missing.stderr).toContain('WORKSPACE_HELPER_MISSING');
      expect(compare(pack, name)).toEqual([{ path: 'workspace-foundation.js', expected: expect.any(String), actual: undefined }]);
    });
  }

  it.runIf(process.platform === 'linux')('actual paths shell output is safe to eval and agrees with TypeScript path identity', () => {
    const helper = join(extract('claude-code'), 'hooks/workspace-paths.sh');
    const parsed = child(bash, ['-c', 'assignments="$(/bin/bash "$1")" || exit $?; eval "$assignments"; printf "%s\\n%s\\n%s\\n" "$WORKSPACE_ID" "$WORKSPACE_ROOT_REAL" "$WORKSPACE_BRAIN_INDEX"', 'fixture', helper]);
    expect(ok(parsed).split('\n').slice(0, 3)).toEqual([f.manifest.workspaceId, f.ws().root, f.ws().indexDir]);
    for (const [overrides, code] of [[{ WORKSPACE_ROOT: ' ' }, 'WORKSPACE_REQUIRED'], [{ BRAIN_STATE_DIR: f.base }, 'LEGACY_ENV_CONFLICT']] as const) {
      const bad = shell(helper, [], { env: overrides });
      expect(bad.status).toBe(2);
      expect(bad.stdout).toBe('');
      expect(bad.stderr).toContain(code);
    }
  });

  it('no-checkout-or-sibling-fallback refuses absent installed code even with decoy sources', () => {
    const pack = extract();
    const cli = install(pack);
    const checkout = join(f.base, 'hidden-checkout');
    f.putPath(join(checkout, 'cli/index.ts'), 'throw Error("source decoy");');
    const sibling = f.putPath(join(prefix, 'hidden-sibling/cli/index.js'), 'throw Error("sibling decoy");');
    if (process.platform === 'linux') expect(JSON.parse(ok(child(cli, ['reindex']))).workspaceId).toBe(f.manifest.workspaceId);
    const original = join(pack, 'cli/index.js');
    unlinkSync(original);
    const refused = child(cli, ['reindex'], { env: { BRAIN_ROOT: checkout, BRAIN_TOOLS_DIR: dirname(sibling) } });
    expect.soft(refused.status, refused.stdout + refused.stderr).toBe(2);
    expect.soft(refused.stderr).toContain('built CLI missing or invalid');
    expect(compare(pack)).toEqual([{ path: 'cli/index.js', expected: expect.any(String), actual: undefined }]);
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it('no-hook-time-download retains fail-open output when a packaged Claude handler is absent', () => {
    const pack = extract('claude-code');
    const wrapper = join(pack, 'bin/on-pre-compact.sh');
    expect(JSON.parse(ok(shell(wrapper, [], { input: '{}' })))).toEqual({ suppressOutput: true });
    const handler = join(pack, 'on-pre-compact.js');
    unlinkSync(handler);
    const source = 'src/on-pre-compact.ts';
    f.putPath(join(pack, source), 'throw Error("source decoy");');
    const journalBefore = readFileSync(journal, 'utf8');
    const missing = shell(wrapper, [], { input: '{}' });
    expect.soft(readFileSync(journal, 'utf8')).toBe(journalBefore);
    expect.soft(compare(pack, 'claude-code').map(({ path }) => path).sort()).toEqual(['on-pre-compact.js', source]);
    expect(JSON.parse(ok(missing))).toEqual({ suppressOutput: true });
    expect(missing.stderr).toContain('missing or invalid');
  });

  it('no-private-overlay uses the packaged cached context and Python helper', () => {
    const pack = extract('claude-code');
    const decoy = f.putPath(join(f.base, 'hidden-private/build-context.sh'), '#!/bin/bash\necho "private overlay"\n');
    chmodSync(decoy, 0o755);
    const home = f.env.HOME!;
    const legacyMemory = join(home, '.the-brain/agents/finch/memory');
    f.putPath(join(home, 'agents/finch/CORE.md'), 'Packaged persona');
    f.putPath(join(legacyMemory, 'reflections/2026-05-01.md'), 'Public context');
    cpSync(join(pack, 'templates/live-state.json'), join(legacyMemory, 'live-state.json'));
    mkdirSync(join(home, '.claude'));
    const overrides = { ...legacy, AGENT_NAME: 'finch', BRAIN_OBS_VIA_SESSIONSTART: '1', BRAIN_BUILD_CONTEXT: decoy, CLAUDE_PLUGIN_ROOT: dirname(decoy) };
    const result = shell(join(pack, 'hooks/obs-inject.sh'), [], { env: overrides, input: '{}' });
    const output = JSON.parse(ok(result)).hookSpecificOutput.additionalContext;
    expect.soft(output).toContain('Public context');
    expect.soft(output).not.toContain('private overlay');
    const persona = shell(join(pack, 'hooks/persona-inject.sh'), [], { env: overrides, input: '{}' });
    expect(JSON.parse(ok(persona)).hookSpecificOutput.additionalContext).toContain('Packaged persona');
    expect(compare(pack, 'claude-code')).toEqual([]);
  });

  it('settings-merge-idempotence runs the real installer twice and retains original settings and backup bytes', () => {
    const pack = extract();
    const initial = JSON.stringify({ theme: 'fictional', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/fixture/unrelated.sh' }] }] } });
    const settings = f.putPath(join(f.env.HOME!, '.claude/settings.json'), initial);
    chmodSync(settings, 0o600);
    const script = join(pack, 'scripts/install.sh');
    const args = ['--settings', relative(f.base, settings)];
    expect(ok(shell(script, [...args, '--dry-run']))).toContain('dry run');
    expect(readFileSync(settings, 'utf8')).toBe(initial);
    expect(existsSync(`${settings}.the-brain.bak`)).toBe(false);
    ok(shell(script, [...args, '--skip-build']));
    const first = readFileSync(settings, 'utf8');
    expect(JSON.parse(first)).toMatchObject({
      theme: 'fictional',
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: '/fixture/unrelated.sh' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `'${join(pack, 'claude-code/bin/user-prompt-submit.sh')}'` }] }],
        PreCompact: [{ matcher: 'auto' }, { matcher: 'manual' }],
      },
    });
    expect(ok(shell(script, args))).toContain('already current');
    expect.soft(readFileSync(settings, 'utf8')).toBe(first);
    expect(readFileSync(`${settings}.the-brain.bak`, 'utf8')).toBe(initial);
    expect(lstatSync(settings).mode & 0o777).toBe(0o600);
    expect(compare(pack)).toEqual([]);
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it.runIf(process.platform === 'linux')('legacy-install-and-mode-selection preserves the installer and defaults the index wrapper to plan only in workspace mode', () => {
    const pack = extract(undefined, true);
    const cli = install(pack);
    const index = join(pack, 'scripts/index-all.sh');
    const plan = shell(index);
    expect.soft(compare(pack)).toEqual([]);
    expect(JSON.parse(ok(plan)).workspaceId).toBe(f.manifest.workspaceId);
    expect(readFileSync(journal, 'utf8')).toBe('');
    const home = f.env.HOME!;
    const state = join(home, 'alternate-state');
    const messages = join(home, 'other/message-slot.json');
    mkdirSync(state);
    mkdirSync(join(f.base, 'consumer'));
    const overrides = { ...legacy, BRAIN_STATE_DIR: state, BRAIN_MESSAGE_INDEX_STATE: messages };
    const installed = shell(join(pack, 'scripts/install.sh'),
      ['--skip-build', '--settings', 'legacy-settings.json', '--agent', 'finch', '--link', 'consumer'], { env: overrides });
    expect(ok(installed)).toContain('install: done');
    expect(readFileSync(join(f.base, 'consumer/.the-brain/memory_root'), 'utf8').trim()).toBe(join(home, '.the-brain/agents/finch/memory'));
    expect(readFileSync(join(home, '.the-brain/agents/finch/memory/OBSERVATION-PROMPT.md'))).toEqual(readFileSync(join(pack, 'templates/OBSERVATION-PROMPT.md')));

    const runIndex = shell(index, [], { env: overrides });
    ok(runIndex);
    expect(runIndex.stderr).toContain('Done:');
    expect(JSON.parse(readFileSync(join(state, 'io-memory-index-state.json'), 'utf8')).lastFullIndex).toBeTruthy();
    expect(existsSync(join(home, 'brain'))).toBe(false);
    expect(existsSync(join(home, '.openclaw/workspace/brain'))).toBe(false);
    expect(existsSync(join(home, '.the-brain/state'))).toBe(false);

    f.putPath(messages, JSON.stringify({ sessions: { fixture: { messagesIndexed: 5 } } }));
    const watched = child(process.execPath, [join(pack, 'daemon/watcher.js')], { env: overrides });
    expect(ok(watched)).toContain('messages (io-messages-alt): 5 points (state expects 5)');
    expect(watched.stdout).toContain('Extra watchers: none');
    expect(readFileSync(journal, 'utf8')).toContain('["watch",');
    const query = () => child(cli, ['search', 'fixture query'], { env: overrides });
    const weighted = ok(query());
    expect(weighted).toMatch(/\[0\.850\] vault result[\s\S]*\[0\.837\] message result/);
    const unweighted = child(cli, ['search', 'fixture query'], { env: { ...overrides, BRAIN_MESSAGES_SCORE_WEIGHT: '1' } });
    expect(ok(unweighted)).toMatch(/\[0\.900\] message result[\s\S]*\[0\.850\] vault result/);
    expect(compare(pack)).toEqual([]);
  });

  it('executes installed OpenClaw registration and each hook with an injected host', () => {
    const plugin = extract('plugin');
    const hooks = extract('hooks', true);
    const entries = JSON.parse(readFileSync(join(hooks, 'package.json'), 'utf8')).openclaw.hooks as string[];
    expect(entries).toEqual(['./hooks/io-observer', './hooks/io-message-indexer', './hooks/io-media-filer']);
    const script = f.putPath(join(f.base, 'host-probe.mjs'), `
import plugin from ${JSON.stringify(join(plugin, 'src/index.js'))};
plugin.register({ registerContextEngine(id, factory) {
  if (id !== 'the-brain' || !factory()) throw Error('registration');
  console.log(id);
}});
for (const entry of ${JSON.stringify(entries)}) {
  const { default: handler } = await import(${JSON.stringify(hooks + '/')} + entry + '/handler.js');
  handler({ type: 'fixture-unhandled-event' });
  console.log(entry);
}`);
    expect(ok(child(process.execPath, [script], { env: legacy })).trim().split('\n')).toEqual(['the-brain', ...entries]);
    expect(compare(plugin, 'plugin')).toEqual([]);
    expect(compare(hooks, 'hooks')).toEqual([]);
  });

  it('runs the packaged PreCompact observation through the real shell helpers and an injected model', async () => {
    const pack = extract('claude-code');
    const memory = join(f.base, 'legacy-silo', 'memory');
    for (const [template, target] of [
      ['MEMORY.md', '../MEMORY.md'], ['OBSERVATION-PROMPT.md', 'OBSERVATION-PROMPT.md'], ['live-state.json', 'live-state.json'],
    ]) {
      mkdirSync(memory, { recursive: true });
      cpSync(join(pack, 'templates', template), join(memory, target));
    }
    const decoy = f.putPath(join(f.base, 'hidden-private/observe.sh'), '#!/bin/bash\necho "private helper" >> "$PACKAGE_JOURNAL"\n');
    chmodSync(decoy, 0o755);
    const model = f.putPath(join(f.base, 'tool-bin/fixture-model'), '#!/bin/bash\ncat >/dev/null\nprintf "%s\\n" "<observations>Packaged observation</observations>"\n');
    chmodSync(model, 0o755);
    const transcript = f.putPath(join(f.base, 'transcript.jsonl'), JSON.stringify({
      type: 'user', message: { role: 'user', content: 'A fictional note to observe before compaction.' },
      timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const result = shell(join(pack, 'bin/on-pre-compact.sh'), [], {
      input: JSON.stringify({ session_id: 'fixture-session', transcript_path: transcript, cwd: f.base }),
      env: { ...legacy, BRAIN_MEMORY_DIR: memory, BRAIN_TOOLS_DIR: dirname(decoy), BRAIN_MODEL_CLI: 'fixture-model' },
    });
    const spawns = readFileSync(journal, 'utf8').split('\n')
      .filter(line => line.startsWith('["spawn",')).map(line => JSON.parse(line));
    try {
      expect.soft(compare(pack, 'claude-code')).toEqual([]);
      expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
      expect(spawns).toContainEqual(['spawn', 'bash', [join(pack, 'memory-tools/observe.sh'), '--file', expect.any(String)], 'ignore']);
      await expect.poll(() => readFileSync(join(memory, '../MEMORY.md'), 'utf8')).toContain('Packaged observation');
      expect(JSON.parse(readFileSync(join(memory, 'observer-state.json'), 'utf8')).unprocessedObservationCount).toBe(1);
      expect(readFileSync(journal, 'utf8')).not.toContain('private helper');
      const activity = join(f.env.HOME!, '.the-brain/logs/hook-activity.jsonl');
      await expect.poll(() => readFileSync(activity, 'utf8')).toMatch(/"component":"observe.sh","event":"exit".*"status":"ok"/);
    } finally {
      for (const [, , args] of spawns) {
        if (args[2]?.startsWith('/tmp/tb-precompact-')) rmSync(args[2], { force: true });
      }
    }
  });

  it('runs installed Claude hook entrypoints, PreCompact spawn and statusline', async () => {
    const pack = extract('claude-code', true);
    expect(ok(shell(join(pack, 'bin/user-prompt-submit.sh'), [], { input: '{}' }))).toContain('additionalContext');
    expect(JSON.parse(ok(shell(join(pack, 'bin/on-stop.sh'), [], { input: '{}' })))).toEqual({ suppressOutput: true });
    const compact = shell(join(pack, 'bin/on-pre-compact.sh'), [], { input: '{}', env: { ...legacy, AGENT_NAME: 'finch' } });
    expect(JSON.parse(ok(compact))).toEqual({ suppressOutput: true });
    const args = [join(pack, 'cli/index.js'), 'index-messages', '--agent', 'finch'];
    expect(readFileSync(journal, 'utf8')).toContain(JSON.stringify(args));
    const completed = () => readFileSync(journal, 'utf8').split('\n').filter(line => line === '["index-exit",0]').length;
    await expect.poll(completed).toBe(1);
    const blockedLog = join(f.env.HOME!, '.the-brain/logs');
    rmSync(blockedLog, { recursive: true, force: true });
    f.putPath(blockedLog, 'occupied slot');
    const withoutLog = shell(join(pack, 'bin/on-pre-compact.sh'), [], { input: '{}', env: { ...legacy, AGENT_NAME: 'finch' } });
    expect(JSON.parse(ok(withoutLog))).toEqual({ suppressOutput: true });
    expect(readFileSync(journal, 'utf8').split('\n').filter(line => line.startsWith('["spawn",')).map(line => JSON.parse(line).slice(2))).toContainEqual([args, 'ignore']);
    await expect.poll(completed).toBe(2);
    const statusline = child(join(pack, 'hooks/context-statusline.cjs'), [], {
      input: JSON.stringify({ model: { display_name: 'Fictional model' }, workspace: { current_dir: f.env.HOME }, context_window: { remaining_percentage: 60 } }),
      env: { AGENT_NAME: 'finch' },
    });
    expect(ok(statusline)).toMatch(/finch.*Fictional model.*~.*48%/);
    expect(compare(pack, 'claude-code')).toEqual([]);
  });
});
