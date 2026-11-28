import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  openSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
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
  const watcherEffects = (entry: string) => readFileSync(journal, 'utf8').split('\n').filter(line =>
    line && line !== JSON.stringify(['spawn', process.execPath, [entry], 'inherit']) &&
    line !== JSON.stringify(['spawn', process.execPath, [entry, '--plan'], 'inherit']),
  ).join('\n');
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
if (process.env.FIXTURE_WATCH_ENV && process.argv[1]?.endsWith('/daemon/watcher.js'))
  process.on('exit', () => record(['watch-env', process.env]));
if (process.argv[2] === 'index-messages') process.on('exit', code => record(['index-exit', code]));
const eraProbe = process.env.FIXTURE_ERA_FAULT;
const eraHelper = process.argv[1]?.endsWith('/_era-state.mjs');
const authoredMemory = process.env.FIXTURE_AUTHORED_MEMORY;
if (eraProbe && eraHelper && process.argv[3] === 'publish') {
  const memory = fs.realpathSync(process.argv[2]);
  const inject = (name) => {
    if (process.env.FIXTURE_ERA_FAULT === name) fail('ERA_FAULT', name);
  };
  const destination = fd => fs.readlinkSync('/proc/self/fd/' + fd);
  const fsync = fs.fsyncSync;
  let rootSyncs = 0;
  fs.fsyncSync = (fd) => {
    const path = destination(fd);
    if (path === memory) inject('root-sync-' + ++rootSyncs);
    else if (path.includes('/.era-pointer.')) inject('pointer-sync');
    else if (path.includes('/.era-stage.')) {
      inject(path === memory + '/' + require('node:path').basename(path)
        ? 'stage-sync' : 'sync-' + require('node:path').basename(path));
    }
    return fsync(fd);
  };
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    inject(target.endsWith('/.era-current') ? 'pointer-rename' : 'generation-rename');
    return rename(source, target);
  };
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (path) => {
    inject('pointer-scratch');
    return mkdtemp(path);
  };
  const open = fs.openSync;
  fs.openSync = (path, ...args) => {
    if (typeof path === 'string' && path.endsWith('/manifest')) inject('pointer-open');
    return open(path, ...args);
  };
  const write = fs.writeFileSync;
  fs.writeFileSync = (fd, ...args) => {
    if (typeof fd === 'number') {
      const path = destination(fd);
      if (path.includes('/.era-pointer.')) inject('pointer-write');
      if (path.endsWith('/.era-history')) inject('history-write');
    }
    return write(fd, ...args);
  };
}
if (eraProbe && eraHelper && process.argv[3] === 'render') {
  const isStagedBlock = path => typeof path === 'string' && path.includes('/.era-block.');
  const open = fs.openSync;
  fs.openSync = (path, ...args) => {
    if (isStagedBlock(path)) {
      if (eraProbe === 'render-block-open') fail('ERA_FAULT', eraProbe);
      if (eraProbe === 'render-missing-markers') {
        const corrupt = open(path, 'w');
        try { fs.writeFileSync(corrupt, 'generated block with missing markers\n'); }
        finally { fs.closeSync(corrupt); }
        record(['ERA_FAULT', eraProbe]);
      }
    }
    return open(path, ...args);
  };
  const read = fs.readFileSync;
  fs.readFileSync = (fd, ...args) => {
    if (eraProbe === 'render-block-read' && typeof fd === 'number' &&
          isStagedBlock(fs.readlinkSync('/proc/self/fd/' + fd)))
      fail('ERA_FAULT', eraProbe);
    return read(fd, ...args);
  };
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (isStagedBlock(source) && target.endsWith('/.brain-live.md')) {
      if (eraProbe === 'render-rename') fail('ERA_FAULT', eraProbe);
      if (eraProbe === 'authored-save-at-render-rename') {
        const pending = authoredMemory + '.editor-save';
        fs.writeFileSync(pending, read(authoredMemory, 'utf8') + '\nIndependent authored save\n');
        rename(pending, authoredMemory);
        record(['authored-save-at-render-rename']);
      }
    }
    return rename(source, target);
  };
}
const writeFile = fs.writeFileSync;
fs.writeFileSync = (file, ...args) => {
  if (typeof file === 'string' && /(?:^|\/)(?:tb-(?:precompact|obs)-|obs-(?:input|migration)-)/.test(file))
    record(['unexpected-transcript-file', file]);
  return writeFile(file, ...args);
};
const openFile = fs.openSync;
fs.openSync = (file, ...args) => {
  const result = openFile(file, ...args);
  if (process.env.FIXTURE_OBSERVE_AT_READ && file === process.env.FIXTURE_TRANSCRIPT) {
    const destination = process.env.FIXTURE_OBSERVE_AT_READ;
    if (!fs.lstatSync(destination).isSymbolicLink()) {
      fs.renameSync(destination, destination + '.saved');
      fs.symlinkSync(process.env.FIXTURE_OBSERVE_SUBSTITUTE, destination);
    }
  }
  if (process.env.FIXTURE_CLI_AT_LOG && typeof file === 'string' && file.endsWith('/precompact-index-messages.log')) {
    const destination = process.env.FIXTURE_CLI_AT_LOG;
    fs.renameSync(destination, destination + '.saved');
    fs.symlinkSync(process.env.FIXTURE_CLI_SUBSTITUTE, destination);
  }
  return result;
};
const realSpawn = cp.spawn;
cp.spawn = (command, args, options) => {
  record(['spawn', command, args, options?.stdio]);
  if (process.env.FIXTURE_OBSERVE_EPIPE && command === 'bash' && args[0].endsWith('/observe.sh')) {
    const child = new (require('node:events').EventEmitter)();
    child.stdin = new (require('node:stream').Writable)({
      write(_data, _encoding, callback) {
        record(['closed-observer-stdin']);
        callback(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
      },
    });
    child.unref = () => {};
    process.nextTick(() => child.emit('spawn'));
    return child;
  }

  if (process.env.FIXTURE_OBSERVER_DIAGNOSTICS && command === 'bash' && args[0].endsWith('/observe.sh')) {
    const base = process.env.FIXTURE_OBSERVER_DIAGNOSTICS;
    const stderr = fs.openSync(base + '.stderr', 'wx', 0o600);
    try {
      return realSpawn(command, [
        '-c', 'bash "$@"; status=$?; printf "%s\\n" "$status" > "$FIXTURE_OBSERVER_DIAGNOSTICS.status"; exit "$status"',
        'observer-diagnostic', ...args,
      ], { ...options, stdio: [options.stdio[0], options.stdio[1], stderr] });
    } finally {
      fs.closeSync(stderr);
    }
  }
  return realSpawn(command, args, options);
};
net.Socket.prototype.connect = () => fail('FORBIDDEN_NETWORK', 'connect');
globalThis.fetch = async (url, options) => {
  if (url === 'https://fixture.invalid/v1/embeddings' && process.env.FIXTURE_MESSAGE_EMBEDDING === '1') {
    record(['embed', options.method]);
    return new Response(JSON.stringify({data: [{embedding: Array(768).fill(0.01)}]}));
  }
  return fail('FORBIDDEN_NETWORK', 'fetch');
};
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
    f.putPath(join(f.base, 'provider.mjs'), `
import { appendFileSync } from 'node:fs';
const journal = (...entry) => appendFileSync(process.env.PACKAGE_JOURNAL, JSON.stringify(entry) + '\\n');
export class GoogleGenAI {
  constructor() {
    if (process.env.FIXTURE_LEGACY_SPEND !== '1') throw Error('Unexpected Gemini construction');
    this.models = {
      generateContent: async () => ({ text: 'Synthetic fixture image.' }),
      embedContent: async () => {
        journal('gemini-embed');
        return { embeddings: [{ values: Array(768).fill(0.01) }] };
      },
    };
  }
}
`);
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
const messages = 'io-messages-alt';
const missingMessages = process.env.FIXTURE_MESSAGE_COLLECTION_ABSENT === '1';
const collections = missingMessages ? [] : ['brain-vault', 'io-observations', 'io-reflections', messages, 'io-assets'];
export class QdrantClient {
  async getCollections() { journal('inventory'); return { collections: collections.map(name => ({name})) }; }
  async getAliases() { return { aliases: [] }; }
  async createCollection(name) {
    journal('create', name);
    if (missingMessages && name !== messages) throw new Error('unrelated collection creation denied');
    collections.push(name);
  }
  async createPayloadIndex(name) {
    journal('payload-index', name);
    if (name === messages && process.env.FIXTURE_FAIL_MESSAGE_SETUP === '1') {
      throw new Error('message payload index denied');
    }
  }
  async upsert(name, batch) {
    if (missingMessages && !collections.includes(name)) throw new Error('collection missing');
    journal('upsert', name, batch.points.length);
  }
  async delete(name) { journal('delete', name); }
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

  // Resolve the fixture prefix without following a substituted package entry.
  const canonicalPackagePath = (path: string) => join(realpathSync(prefix), relative(prefix, path));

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
    const command = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m);
    expect(command?.[4]).toBe(join(realpathSync(pack), 'daemon/watcher.js'));
    expect(JSON.parse(ok(child(command![1], ['-c', command![2], 'watcher', command![3], command![4], '--plan'])))).toEqual(plan);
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
    expect(watcherEffects(command![4])).toBe('');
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
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `'${canonicalPackagePath(join(pack, 'claude-code/bin/user-prompt-submit.sh'))}'` }] }],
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
    const overrides = {
      ...legacy, BRAIN_STATE_DIR: state, BRAIN_MESSAGE_INDEX_STATE: messages, EMBED_DRY_RUN: 'false',
      EMBED_BASE_URL: 'https://fixture.invalid/v1', FIXTURE_MESSAGE_EMBEDDING: '1',
    };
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

  it.each(['cli', 'daemon'] as const)('refuses a linked %s directory in the installed app', (directory) => {
    const pack = extract();
    const entry = join(pack, directory);
    const displaced = join(f.base, directory);
    renameSync(entry, displaced);
    symlinkSync(displaced, entry, 'dir');
    const units = join(f.base, 'units');
    const result = directory === 'cli'
      ? shell(join(pack, 'bin/the-brain'), ['reindex'])
      : shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(directory === 'cli' ? 'built CLI missing or invalid' : 'built watcher missing or invalid');
    expect(existsSync(units)).toBe(false);
  });

  it.runIf(process.platform === 'linux')('refuses a linked bin directory with a runnable checkout launcher', () => {
    const pack = extract();
    const cli = install(pack);
    const bin = join(pack, 'bin');
    const decoy = join(f.base, 'checkout', 'bin');
    mkdirSync(dirname(decoy), { recursive: true });
    renameSync(bin, decoy);
    f.putPath(join(dirname(decoy), 'cli/index.js'), 'console.log("decoy CLI ran")');
    symlinkSync(decoy, bin);
    const result = child(cli, ['reindex']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('unexpected package bin path');
    expect(result.stdout).toBe('');
  });

  it.runIf(process.platform === 'linux')('keeps inherited watcher dry-run with both installed env files present', () => {
    const pack = extract(undefined, true);
    const units = join(f.base, 'units');
    ok(shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units]));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const command = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m)!;
    const legacyFile = f.putPath(join(f.env.HOME!, 'io-data/.env'), 'EMBED_DRY_RUN=false\n');
    f.putPath(join(f.env.HOME!, '.the-brain/.env'), 'EMBED_DRY_RUN=false\n');
    // Model systemd's ordering for the single unquoted assignment in this fixture.
    const managerEnv = { ...legacy, EMBED_DRY_RUN: 'true' };
    for (const [, path] of unit.matchAll(/^EnvironmentFile=-%h\/(.+)$/gm)) {
      const contents = readFileSync(join(f.env.HOME!, path), 'utf8');
      managerEnv.EMBED_DRY_RUN = contents.trim().split('=')[1];
    }
    const args = ['-c', command[2], 'watcher', command[3], command[4]];
    expect(ok(child(command[1], args, { env: managerEnv }))).toContain('skipping legacy watcher');
    expect(watcherEffects(command[4])).toBe('');
    expect(unit).not.toMatch(/^EnvironmentFile=/m);

    // With no inherited setting the current file still wins over the legacy one.
    writeFileSync(legacyFile, 'EMBED_DRY_RUN=false\n');
    writeFileSync(join(f.env.HOME!, '.the-brain/.env'), 'EMBED_DRY_RUN="true"\n');
    expect(ok(child(command[1], args, { env: { ...legacy, EMBED_DRY_RUN: undefined } })))
      .toContain('skipping legacy watcher');
    expect(watcherEffects(command[4])).toBe('');
  });

  it.runIf(process.platform === 'linux')('uses a global launcher from an external symlinked bin directory', () => {
    const pack = extract();
    const tools = join(f.base, 'global-tools');
    mkdirSync(tools);
    symlinkSync(tools, join(prefix, 'bin'), 'dir');
    const launcher = install(pack);
    expect(JSON.parse(ok(shell(launcher, ['reindex'])))).toMatchObject({ targets: [], sources: [] });
  });

  it.runIf(process.platform === 'linux')('keeps dry-run enabled for installed env file spellings and file precedence', () => {
    const pack = extract(undefined, true);
    const units = join(f.base, 'units');
    ok(shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units]));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const [, executable, script, node, watcher] = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m)!;
    const path = f.putPath(join(f.env.HOME!, '.the-brain/.env'), '');
    const cases = [
      ['\\true', undefined], ["'true'", undefined], ['TRUE', undefined], ['true  \t', undefined],
      ['true', 'false'], ['yes', 'off'], ['on', '0'], ['1', 'no'], ['maybe', 'false'],
      ['false # trailing data', 'false'], ['"false', 'false'], ['false', 'TRUE'],
    ];
    for (const [value, inherited] of cases) {
      writeFileSync(path, `EMBED_DRY_RUN=${value}\n`);
      const run = child(executable, ['-c', script, 'watcher', node, watcher], { env: { ...legacy, EMBED_DRY_RUN: inherited } });
      expect.soft(run.status, `${value} with inherited ${inherited}: ${run.stderr}`).toBe(0);
      expect.soft(run.stdout, `${value} with inherited ${inherited}`).toContain('skipping legacy watcher');
      expect.soft(watcherEffects(watcher), `${value} with inherited ${inherited}`).toBe('');
    }
    const cli = shell(join(pack, 'bin/the-brain'), ['index'], { env: { ...legacy, EMBED_DRY_RUN: 'ON' } });
    ok(cli);
    expect(cli.stderr).toContain('EMBED_DRY_RUN: skipping index');
    expect(watcherEffects(watcher)).toBe('');
  }, 20_000);

  it.runIf(process.platform === 'linux')('keeps installed watcher dry-run on ambiguous env files', () => {
    const pack = extract(undefined, true);
    const units = join(f.base, 'units');
    ok(shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units]));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const [, executable, script, node, watcher] = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m)!;
    const legacyFile = f.putPath(join(f.env.HOME!, 'io-data/.env'), '');
    const currentFile = f.putPath(join(f.env.HOME!, '.the-brain/.env'), '');
    const cases = [
      { file: 'EMBED_DRY_RUN=true\nNOTE=continued\\\nEMBED_DRY_RUN=false\n', later: '' },
      { file: 'EMBED_DRY_RUN=true\nexport EMBED_DRY_RUN=false\n', later: '' },
      { file: 'EMBED_DRY_RUN=true\nEMBED_DRY_RUN=false\n', later: '' },
      { file: 'NOTE=continued\\\r\nVALUE=rest\r\n', later: 'EMBED_DRY_RUN=false\n' },
    ];
    for (const { file, later } of cases) {
      writeFileSync(legacyFile, file);
      writeFileSync(currentFile, later);
      writeFileSync(journal, '');
      const run = child(executable, ['-c', script, 'watcher', node, watcher], {
        env: { ...legacy, EMBED_DRY_RUN: 'false' },
      });
      expect.soft(run.status, file + run.stderr).toBe(0);
      expect.soft(run.stdout, file).toContain('skipping legacy watcher');
      expect.soft(watcherEffects(watcher), file).toBe('');
    }
  }, 20_000);

  it.runIf(process.platform === 'linux')('keeps watcher dry-run set by the selected env file', () => {
    const pack = extract(undefined, true);
    const units = join(f.base, 'units');
    ok(shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units]));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const [, executable, script, node, watcher] = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m)!;
    const selected = f.putPath(join(f.root, 'selected.env'), 'EMBED_DRY_RUN=true\n');
    const current = f.putPath(join(f.env.HOME!, '.the-brain/.env'), 'EMBED_DRY_RUN=false\n');
    const older = f.putPath(join(f.env.HOME!, 'io-data/.env'), '');
    const args = ['-c', script, 'watcher', node, watcher];
    f.manifest.externalReadOnlyEnv = ['BRAIN_ENV_FILE'];
    f.save();
    for (const inherited of [undefined, 'false']) {
      const outcome = child(executable, args, { env: { ...legacy, EMBED_DRY_RUN: inherited, BRAIN_ENV_FILE: selected } });
      expect.soft(ok(outcome)).toContain('skipping legacy watcher');
    }
    unlinkSync(current);
    const explicitOnly = child(executable, args, { env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_ENV_FILE: selected } });
    expect.soft(ok(explicitOnly)).toContain('skipping legacy watcher');
    writeFileSync(selected, 'EMBED_DRY_RUN=false\n');
    writeFileSync(older, 'EMBED_DRY_RUN=true\n');
    const inheritedFromLegacy = child(executable, args, { env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_ENV_FILE: selected } });
    expect.soft(ok(inheritedFromLegacy)).toContain('skipping legacy watcher');
    writeFileSync(older, '');
    writeFileSync(selected, 'NOTE=synthetic-sensitive-value\0rest\nEMBED_DRY_RUN=false\n');
    const malformed = child(executable, args, { env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_ENV_FILE: selected } });
    expect(ok(malformed)).toContain('skipping legacy watcher');
    expect(malformed.stderr).not.toContain('synthetic-sensitive-value');
    expect(watcherEffects(watcher)).toBe('');

    writeFileSync(selected, 'EMBED_DRY_RUN=true\n');
    const workspaceEnv = { EMBED_DRY_RUN: 'false', BRAIN_ENV_FILE: selected };
    const apply = ['--apply', '--spend'];
    expect(JSON.parse(ok(child(executable, [...args, ...apply], { env: workspaceEnv })))).toEqual({ status: 'dry-run' });
    expect(JSON.parse(ok(child(process.execPath, [watcher, ...apply], { env: workspaceEnv })))).toEqual({ status: 'dry-run' });
    f.manifest.externalReadOnlyEnv = [];
    f.save();
    const refused = child(executable, [...args, ...apply], { env: workspaceEnv });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('BRAIN_ENV_FILE must be declared');
  }, 20_000);

  it.runIf(process.platform === 'linux')('keeps a missing or dangling explicit watcher env file read-only', () => {
    const pack = extract(undefined, true);
    const watcher = join(pack, 'daemon/watcher.js');
    const launcher = join(pack, 'scripts/watcher-env.js');
    const absent = join(f.base, 'missing.env');
    const dangling = join(f.base, 'dangling.env');
    symlinkSync(absent, dangling);
    for (const file of [absent, dangling]) {
      for (const args of [[watcher], [launcher, watcher]]) {
        const run = child(process.execPath, args, { env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_ENV_FILE: file } });
        expect.soft(ok(run), file).toContain('skipping legacy watcher');
      }
    }
    expect(watcherEffects(watcher)).toBe('');
  });

  it.runIf(process.platform === 'linux')('preserves the same caller-only runtime selector for both watcher routes', () => {
    const pack = extract();
    const watcher = join(pack, 'daemon/watcher.js');
    const launcher = join(pack, 'scripts/watcher-env.js');
    f.manifest.externalReadOnlyEnv = ['BRAIN_ENV_FILE'];
    f.save();
    const file = f.putPath(join(f.root, 'watcher.env'), 'BRAIN_RUNTIME_CONFIG=dotenv.json\n');
    for (const id of ['caller', 'dotenv']) {
      f.putPath(join(f.root, id + '.json'), JSON.stringify({
        schemaVersion: 1,
        index: { collections: { brain: id + '_brain' }, sources: [{ id, role: 'brain', path: 'brain' }] },
      }));
    }
    for (const inherited of ['caller.json', undefined]) {
      for (const args of [[watcher], [launcher, watcher]]) {
        const run = child(process.execPath, [...args, '--plan'], { env: { BRAIN_ENV_FILE: file, BRAIN_RUNTIME_CONFIG: inherited } });
        expect.soft(JSON.parse(ok(run)).sources.map((source: { id: string }) => source.id))
          .toEqual(inherited ? ['caller'] : []);
      }
    }
  });

  for (const mode of ['legacy', 'workspace'] as const) {
    it.runIf(mode === 'legacy' || process.platform === 'linux')(
      `matches the full ${mode} watcher environment across installed entrypoints`, () => {
        const pack = realpathSync(extract(undefined, true));
        const launcher = join(pack, 'scripts/watcher-env.js');
        const watcher = join(pack, 'daemon/watcher.js');
        const file = f.putPath(join(f.root, 'watcher.env'), [
          'QDRANT_URL=https://file.invalid', 'BRAIN_MESSAGES_COLLECTION=file_messages',
          'EMBED_PROVIDER=gemini', 'EMBED_DRY_RUN=true', 'BRAIN_WATCH_EXTRAS=none',
          'FIXTURE_GENERIC=file', 'FIXTURE_EMPTY=file', 'FIXTURE_FILE_ONLY="value with spaces"',
        ].join('\n') + '\n');
        f.manifest.externalReadOnlyEnv = ['BRAIN_ENV_FILE'];
        f.save();
        const inputs = {
          ...(mode === 'legacy' ? legacy : {}), FIXTURE_WATCH_ENV: '1',
          BRAIN_ENV_FILE: file, EMBED_DRY_RUN: 'false', BRAIN_WATCH_EXTRAS_DEFAULT: 'media-filer',
          FIXTURE_GENERIC: 'caller', FIXTURE_EMPTY: '',
        };
        const flags = mode === 'legacy' ? [] : ['--apply', '--spend'];
        const capture = (route: string[]) => {
          writeFileSync(journal, '');
          ok(child(process.execPath, [...route, ...flags], { env: inputs }));
          const lines = readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
          return lines.find(([event]) => event === 'watch-env')?.[1];
        };
        const direct = capture([watcher]);
        const launched = capture([launcher, watcher]);
        expect.soft(launched).toEqual(direct);
        expect(direct).toMatchObject({
          QDRANT_URL: env.QDRANT_URL, BRAIN_MESSAGES_COLLECTION: env.BRAIN_MESSAGES_COLLECTION,
          EMBED_PROVIDER: env.EMBED_PROVIDER, EMBED_DRY_RUN: 'true', BRAIN_WATCH_EXTRAS: 'none',
          FIXTURE_GENERIC: 'caller', FIXTURE_EMPTY: '', FIXTURE_FILE_ONLY: 'value with spaces',
        });
      },
    );
  }

  it('limits the direct watcher launcher to its installed entry', () => {
    const pack = extract();
    const other = f.putPath(join(f.base, 'another-entry.js'), 'console.log("unrelated fixture entry");\n');
    const run = child(process.execPath, [join(pack, 'scripts/watcher-env.js'), other], { env: legacy });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('built watcher missing or invalid');
    expect(run.stdout).toBe('');
  });

  it.runIf(process.platform === 'linux')('starts the literal installed watcher and applies env-file startup options', () => {
    prefix = join(f.base, 'standalone #? prefix');
    const pack = extract();
    const units = join(f.base, 'units');
    ok(shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units]));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const [, executable, script, node, watcher] = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m)!;
    const args = ['-c', script, 'watcher', node, watcher];
    expect(JSON.parse(ok(child(executable, [...args, '--plan'])))).toMatchObject({ workspaceId: f.manifest.workspaceId });
    writeFileSync(watcher, 'process.emitWarning("fixture startup warning"); console.log("fixture watcher started");\n');
    const options = { env: { ...legacy, NODE_OPTIONS: undefined } };
    const control = child(executable, args, options);
    expect(ok(control)).toContain('fixture watcher started');
    expect(control.stderr).toContain('fixture startup warning');
    f.putPath(join(f.env.HOME!, '.the-brain/.env'), 'NODE_OPTIONS=--no-warnings\n');
    const configured = child(executable, args, options);
    expect(ok(configured)).toContain('fixture watcher started');
    expect(configured.stderr).toBe('');
    const workspaceControl = child(executable, args, { env: { NODE_OPTIONS: undefined } });
    expect(ok(workspaceControl)).toContain('fixture watcher started');
    expect(workspaceControl.stderr).toContain('fixture startup warning');
    const workspaceConfig = f.putPath(join(f.root, 'watcher.env'), 'NODE_OPTIONS=--no-warnings\n');
    f.manifest.externalReadOnlyEnv = ['BRAIN_ENV_FILE'];
    f.save();
    const workspaceConfigured = child(executable, args, {
      env: { NODE_OPTIONS: undefined, BRAIN_ENV_FILE: workspaceConfig },
    });
    expect(ok(workspaceConfigured)).toContain('fixture watcher started');
    expect(workspaceConfigured.stderr).toBe('');
  });

  it.runIf(process.platform === 'linux')('keeps watcher env-file extras ahead of installer defaults', () => {
    const pack = extract(undefined, true);
    const units = join(f.base, 'units');
    ok(shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units, '--extras', 'media-filer']));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const [, executable, script, node, watcher] = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m)!;
    const extras = unit.match(/^Environment=BRAIN_WATCH_EXTRAS_DEFAULT=(.+)$/m)?.[1];
    expect(extras).toBe('media-filer');
    f.putPath(join(f.env.HOME!, 'io-data/.env'), 'EMBED_DRY_RUN=false\nBRAIN_WATCH_EXTRAS=all\n');
    f.putPath(join(f.env.HOME!, '.the-brain/.env'), 'EMBED_DRY_RUN=false\nBRAIN_WATCH_EXTRAS=none\n');
    const run = child(executable, ['-c', script, 'watcher', node, watcher], {
      env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_WATCH_EXTRAS_DEFAULT: extras },
    });
    expect(ok(run)).toContain('Extra watchers: none');
    expect(readFileSync(journal, 'utf8')).toContain('["watch",');
  });

  it.runIf(process.platform === 'linux')('refuses a watcher entry substituted after unit installation', () => {
    const pack = extract();
    const units = join(f.base, 'units');
    const script = join(pack, 'scripts/install-watcher.sh');
    ok(shell(script, ['--no-enable', '--unit-dir', units]));
    const unit = readFileSync(join(units, 'the-brain-watcher.service'), 'utf8');
    const command = unit.match(/^ExecStart=:(\S+) -c '([^']+)' watcher "([^"]+)" "([^"]+)"$/m)!;
    const entry = join(pack, 'daemon/watcher.js');
    const decoy = f.putPath(join(f.base, 'decoy-watcher.mjs'), 'console.log("decoy watcher ran")');
    unlinkSync(entry);
    symlinkSync(decoy, entry);
    const result = child(command[1], ['-c', command[2], 'watcher', command[3], command[4]]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('built watcher missing or invalid');
    expect(result.stdout).toBe('');
    expect(ok(shell(script, ['--help']))).toContain('--uninstall');
    expect(ok(shell(script, ['--no-enable', '--unit-dir', units, '--uninstall']))).toContain('removed');
    expect(existsSync(join(units, 'the-brain-watcher.service'))).toBe(false);
  });

  it.each([
    'claude-code',
    'claude-code/bin',
    'claude-code/bin/on-stop.sh',
  ])('refuses linked adapter component %s without touching installed settings', (component) => {
    const pack = extract();
    const target = join(pack, component);
    const displaced = join(f.base, 'displaced');
    renameSync(target, displaced);
    symlinkSync(displaced, target);
    const settings = f.putPath(join(f.env.HOME!, 'settings.json'), '{"theme":"synthetic"}\n');
    const result = child(process.execPath, [join(pack, 'scripts/install-hooks.mjs'), '--settings', settings]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('not found or invalid');
    expect(readFileSync(settings, 'utf8')).toBe('{"theme":"synthetic"}\n');
    expect(existsSync(settings + '.the-brain.bak')).toBe(false);
  });

  it('keeps the standalone installer help text ahead of the package guard', () => {
    const pack = extract();
    for (const [script, usage] of [['install.sh', '--settings FILE'], ['install-watcher.sh', '--root DIR']]) {
      const help = ok(shell(join(pack, 'scripts', script), ['--help']));
      expect(help).toContain(usage);
      expect(help).not.toContain('brain_check_package');
    }
  });

  it.each([
    ['scripts/lib/render-unit.sh', 'watcher'],
    ['scripts/lib/merge-hooks.mjs', 'settings'],
    ['scripts/lib', 'watcher'],
    ['scripts/lib', 'settings'],
    ['chunks', 'cli'],
    ['chunks', 'watcher-js'],
  ])('refuses a checkout link at %s before loading %s', (path, command) => {
    const pack = extract();
    const linked = join(pack, path);
    const target = join(f.base, 'synthetic-checkout', path);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(linked, target);
    symlinkSync(target, linked);
    const settings = join(f.base, 'refused-settings.json');
    const units = join(f.base, 'refused-units');
    const result = command === 'watcher'
      ? shell(join(pack, 'scripts/install-watcher.sh'), ['--no-enable', '--unit-dir', units])
      : command === 'settings'
        ? child(process.execPath, [join(pack, 'scripts/install-hooks.mjs'), '--settings', settings])
        : child(process.execPath, command === 'cli'
          ? [join(pack, 'cli/index.js'), 'reindex']
          : [join(pack, 'daemon/watcher.js'), '--plan']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unexpected package path|not found or invalid/);
    expect(result.stderr).toContain(path);
    expect(existsSync(settings)).toBe(false);
    expect(existsSync(units)).toBe(false);
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it.each(['bin', 'memory-tools', 'chunks'])('refuses linked Claude %s with normal hook output', (path) => {
    const pack = extract('claude-code');
    const linked = join(pack, path);
    const target = join(f.base, 'synthetic-checkout', path);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(linked, target);
    symlinkSync(target, linked);
    if (path === 'bin') {
      f.putPath(join(dirname(target), 'on-stop.js'), `
require('node:fs').appendFileSync(process.env.PACKAGE_JOURNAL, 'checkout handler\\n');
console.log('{"suppressOutput":true}');
`);
    }
    const result = shell(join(pack, 'bin/on-stop.sh'), [], { input: '{}' });
    expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
    expect(result.stderr).toContain('unexpected package path');
    expect(result.stderr).toContain(path);
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it('uses the embedded Claude adapter by default in the installed settings installer', () => {
    const pack = extract();
    const settings = join(f.env.HOME!, 'direct-settings.json');
    ok(child(process.execPath, [join(pack, 'scripts/install-hooks.mjs'), '--settings', settings]));
    expect(readFileSync(settings, 'utf8')).toContain(join(pack, 'claude-code/bin/on-pre-compact.sh'));
  });

  it('refuses symlinked foundation bundles in the installed package', () => {
    const pack = extract('claude-code');
    const decoy = f.putPath(join(f.base, 'hidden-foundation.mjs'), 'throw new Error("unconfined target ran");');
    const foundation = join(pack, 'workspace-foundation.js');
    unlinkSync(foundation);
    symlinkSync(decoy, foundation);
    for (const name of ['memory-tools/workspace-render.sh', 'hooks/workspace-paths.sh']) {
      const result = shell(join(pack, name), []);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('WORKSPACE_HELPER_MISSING');
    }
  });

  it('does not spawn a symlinked PreCompact CLI in the installed package', () => {
    const pack = extract('claude-code', true);
    const decoy = f.putPath(join(f.base, 'hidden-cli.mjs'), 'throw new Error("unconfined target ran");');
    const cli = join(pack, 'cli/index.js');
    unlinkSync(cli);
    symlinkSync(decoy, cli);
    const compact = shell(join(pack, 'bin/on-pre-compact.sh'), [], {
      input: '{}', env: { ...legacy, EMBED_DRY_RUN: 'false', AGENT_NAME: 'finch' },
    });
    expect(JSON.parse(ok(compact))).toEqual({ suppressOutput: true });
    expect(readFileSync(journal, 'utf8')).not.toContain('["spawn",');
  });

  it('refuses a PreCompact CLI substituted during diagnostic log setup', () => {
    const pack = extract('claude-code', true);
    const cli = join(pack, 'cli/index.js');
    const decoy = f.putPath(join(f.base, 'outside-cli.mjs'), 'throw new Error("unconfined target ran");');
    const compact = shell(join(pack, 'bin/on-pre-compact.sh'), [], {
      input: '{}', env: { ...legacy, EMBED_DRY_RUN: 'false', AGENT_NAME: 'finch', FIXTURE_CLI_AT_LOG: cli, FIXTURE_CLI_SUBSTITUTE: decoy },
    });
    expect(JSON.parse(ok(compact))).toEqual({ suppressOutput: true });
    expect(lstatSync(cli).isSymbolicLink()).toBe(true);
    expect(readFileSync(journal, 'utf8')).not.toContain('["spawn",');
  });

  it('emits valid Claude hook JSON when the implementation bundle is missing', () => {
    const pack = extract('claude-code');
    unlinkSync(join(pack, 'on-stop.js.bundle.js'));
    const result = shell(join(pack, 'bin/on-stop.sh'), [], { input: '{}' });
    expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
    expect(result.stderr).toContain('missing or invalid');
  });

  it('runs all packaged Claude manifest commands from a plugin path containing spaces', () => {
    const pack = extract('claude-code', true);
    expect(pack).toContain(' ');
    const read = (name: string) => JSON.parse(readFileSync(join(pack, name), 'utf8'));
    const { hooks } = read('hooks/hooks.json') as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    const commands = Object.entries(hooks).flatMap(([event, groups]) =>
      groups.flatMap(group => group.hooks.map(hook => ({ event, command: hook.command }))));
    expect(commands.map(({ event }) => event)).toEqual(['UserPromptSubmit', 'Stop', 'PreCompact', 'PreCompact']);
    for (const { event, command } of commands) {
      const output = ok(child(bash, ['-c', command], { input: '{}', env: { CLAUDE_PLUGIN_ROOT: pack } }));
      if (event === 'UserPromptSubmit') expect(JSON.parse(output).hookSpecificOutput).toBeDefined();
      else expect(JSON.parse(output)).toEqual({ suppressOutput: true });
    }
    expect(read('.claude-plugin/plugin.json').version).toBe(read('package.json').version);
  });

  it('executes installed OpenClaw registration and each hook with an injected host', () => {
    const plugin = extract('plugin');
    const hooks = extract('hooks', true);
    const entries = JSON.parse(readFileSync(join(hooks, 'package.json'), 'utf8')).openclaw.hooks as string[];
    expect(entries).toEqual(['./hooks/io-observer', './hooks/io-message-indexer', './hooks/io-media-filer']);
    const script = f.putPath(join(f.base, 'host-probe.mjs'), `
import { createRequire } from 'node:module';
const { default: plugin } = createRequire(import.meta.url)(${JSON.stringify(join(plugin, 'src/index.js'))});
plugin.register({ registerContextEngine(id, factory) {
  if (id !== 'the-brain' || !factory()) throw Error('registration');
  console.log(id);
}});
for (const entry of ${JSON.stringify(entries)}) {
  const url = ${JSON.stringify(hooks + '/')} + entry + '/handler.js';
  const { default: handler } = await import(url + '?v=1');
  if ((await import(url + '?v=1')).default !== handler || (await import(url + '?v=2')).default === handler)
    throw Error('hook cache invalidation not forwarded');
  handler({ type: 'fixture-unhandled-event' });
  console.log(entry);
}`);
    expect(ok(child(process.execPath, [script], { env: legacy })).trim().split('\n')).toEqual(['the-brain', ...entries]);
    expect(readFileSync(journal, 'utf8')).toBe('');
    expect(JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8')).engines.node).toBe('>=22.19.0');
    expect(compare(plugin, 'plugin')).toEqual([]);
    expect(compare(hooks, 'hooks')).toEqual([]);
  });

  it('only provisions the missing packaged messages collection', () => {
    const hooks = extract('hooks', true);
    const script = f.putPath(join(f.base, 'message-probe.mjs'), `
import handler from ${JSON.stringify(join(hooks, 'hooks/io-message-indexer/handler.js'))};
handler({ type: 'message', action: 'preprocessed', context: {
  body: 'A synthetic message long enough to enter the packaged indexing route.',
  messageId: 'fixture-message',
}});
`);
    const run = child(process.execPath, [script], { env: { ...legacy, FIXTURE_MESSAGE_COLLECTION_ABSENT: '1', FIXTURE_MESSAGE_EMBEDDING: '1',
      EMBED_BASE_URL: 'https://fixture.invalid/v1', EMBED_DRY_RUN: 'false' } });
    ok(run);
    const calls = readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls.filter(([operation]) => operation === 'create')).toEqual([['create', 'io-messages-alt']]);
    const indexes = calls.filter(([operation]) => operation === 'payload-index');
    expect(indexes.length).toBeGreaterThan(0);
    expect(indexes.every(([, name]) => name === 'io-messages-alt')).toBe(true);
    expect(calls).toContainEqual(['upsert', 'io-messages-alt', 1]);

    writeFileSync(journal, '');
    const deniedIndex = child(process.execPath, [script], {
      env: { ...legacy, FIXTURE_FAIL_MESSAGE_SETUP: '1', FIXTURE_MESSAGE_EMBEDDING: '1',
        EMBED_BASE_URL: 'https://fixture.invalid/v1', EMBED_DRY_RUN: 'false' },
    });
    ok(deniedIndex);
    expect(deniedIndex.stderr).toContain('Failed to ensure collections');
    expect(readFileSync(journal, 'utf8')).toContain('["upsert","io-messages-alt",1]');
  });

  it('gives each message a tick budget and durably bounds hosted attempts across hook processes', () => {
    const hooks = extract('hooks', true);
    const script = f.putPath(join(f.base, 'message-budget.mjs'), `
import handler from ${JSON.stringify(join(hooks, 'hooks/io-message-indexer/handler.js'))};
for (const messageId of ['first', 'second', 'third']) {
  handler({ type: 'message', action: 'preprocessed', context: {
    body: 'A synthetic message long enough to enter the packaged indexing route.',
    messageId,
  }});
}
`);
    const ledger = join(f.base, 'openclaw-budget.json');
    const env = {
      ...legacy, FIXTURE_MESSAGE_EMBEDDING: '1', EMBED_BASE_URL: 'https://fixture.invalid/v1',
      EMBED_DRY_RUN: 'false', MAX_EMBEDS_PER_TICK: '1', EMBED_SPEND_LEDGER_PATH: ledger,
      OPENCLAW_MAX_EMBEDS_PER_DAY: undefined,
    };
    const calls = () => readFileSync(journal, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    ok(child(process.execPath, [script], { env }));
    expect(calls().filter(([operation]) => operation === 'embed')).toEqual([['embed', 'POST']]);
    expect(calls().filter(([operation]) => operation === 'upsert')).toEqual([['upsert', 'io-messages-alt', 1]]);
    const reserved = readFileSync(ledger, 'utf8');
    const [day] = Object.values(JSON.parse(reserved)) as { calls: number; costUsd: number; openClawHostedCalls: number }[];
    expect(day).toMatchObject({ calls: 1, openClawHostedCalls: 1 });
    expect(day.costUsd).toBeGreaterThan(0);
    ok(child(process.execPath, [script], { env }));
    expect(calls().filter(([operation]) => operation === 'embed')).toHaveLength(1);
    expect(calls().filter(([operation]) => operation === 'upsert')).toHaveLength(1);
    expect(readFileSync(ledger, 'utf8')).toBe(reserved);

    writeFileSync(journal, '');
    ok(child(process.execPath, [script], { env: { ...env,
      OPENCLAW_MAX_EMBEDS_PER_DAY: '3', EMBED_SPEND_LEDGER_PATH: join(f.base, 'openclaw-budget-three.json'),
    } }));
    expect(calls().filter(([operation]) => operation === 'upsert')).toEqual([
      ['upsert', 'io-messages-alt', 1], ['upsert', 'io-messages-alt', 1], ['upsert', 'io-messages-alt', 1],
    ]);
  });

  it('carries legacy file and asset spend across fresh CLI processes', () => {
    const app = extract(undefined, true);
    const note = f.putPath(join(f.base, 'note.md'), '# Budget fixture\n' + 'Synthetic text. '.repeat(20));
    const image = f.putPath(join(f.base, 'image.png'), 'synthetic image bytes');
    const ledger = join(f.base, 'legacy-spend.json');
    const billingEnv = { ...legacy, EMBED_PROVIDER: 'gemini', EMBED_DRY_RUN: 'false',
      GEMINI_API_KEY: 'fixture-embedding-key', FIXTURE_LEGACY_SPEND: '1',
      EMBED_SPEND_LEDGER_PATH: ledger };
    const run = (command: string, path: string) => child(process.execPath,
      [join(app, 'cli/index.js'), command, '--file', path], { env: billingEnv });
    const spend = () => Object.values(JSON.parse(readFileSync(ledger, 'utf8')) as Record<string, {
      calls: number; costUsd: number;
    }>)[0];

    ok(run('index', note));
    const file = spend();
    expect(file.calls).toBe(1);
    expect(file.costUsd).toBeGreaterThan(0);
    ok(run('index-assets', image));
    const withAsset = spend();
    expect(withAsset.calls).toBe(2);
    expect(withAsset.costUsd).toBeGreaterThan(file.costUsd);
    const calls = readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls.filter(([operation]) => operation === 'gemini-embed')).toHaveLength(2);
  });

  it('revalidates the installed message hook before its lazy store import', () => {
    const hooks = extract('hooks', true);
    const entry = join(hooks, 'hooks/io-message-indexer/handler.js');
    const implementation = readFileSync(`${entry}.bundle.js`, 'utf8');
    const storeImport = implementation.match(/brainPinImport\("([^"]*\/client-[^"]+)"\)/) ??
      implementation.match(/async function getMessageStore\(\) \{[\s\S]*?await import\("([^"]+)"\)/);
    expect(storeImport).not.toBeNull();
    const chunk = join(dirname(entry), storeImport![1]);
    const substitute = f.putPath(join(f.base, 'substitute-store.mjs'), 'console.log("fixture store opened");');
    const script = f.putPath(join(f.base, 'late-store.mjs'), `
import { renameSync, symlinkSync } from 'node:fs';
import handler from ${JSON.stringify(entry)};
renameSync(${JSON.stringify(chunk)}, ${JSON.stringify(chunk + '.saved')});
symlinkSync(${JSON.stringify(substitute)}, ${JSON.stringify(chunk)});
handler({ type: 'message', action: 'preprocessed', context: {
  body: 'A synthetic message long enough to enter the packaged indexing route.', messageId: 'fixture-message',
}});`);
    const run = child(process.execPath, [script], { env: { ...legacy, EMBED_DRY_RUN: 'false' } });
    expect(ok(run)).not.toContain('fixture store opened');
    expect(run.stderr).toContain(`unexpected package path ${canonicalPackagePath(chunk)}`);
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it.each(['observe', 'reflect'] as const)('revalidates the installed observer before the late %s shell launch', (tool) => {
    const hooks = extract('hooks', true);
    const workspace = join(f.base, 'observer-workspace');
    const content = 'A synthetic conversation line providing enough context for the observer fixture.';
    const transcript = f.putPath(join(f.base, 'observer-transcript.jsonl'), JSON.stringify({
      type: 'message', message: { role: 'user', content }, timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const pointer = f.putPath(join(workspace, 'memory/observer-pointers/agent-main-main.json'), JSON.stringify({
      sessionKey: 'agent:main:main', sessionId: 'fixture', transcriptPath: transcript,
      lastObservedOffset: 0, lastObservedTimestamp: '2026-05-01T10:00:00Z',
      messagesSinceLastObservation: 99, charsSinceLastObservation: 30_000,
    }));
    f.putPath(join(workspace, 'memory/observer-state.json'), JSON.stringify({ unprocessedObservationCount: 99 }));
    const entry = join(hooks, 'hooks/io-observer/handler.js');
    const target = join(hooks, `memory-tools/${tool}.sh`);
    const substitute = f.putPath(join(f.base, 'substitute-observer.sh'), '#!/bin/bash\necho "fixture shell opened" >> "$PACKAGE_JOURNAL"\n');
    if (tool === 'reflect') {
      // Substitute the reflection helper only after the observation has started.
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      writeFileSync(join(hooks, 'memory-tools/observe.sh'),
        `#!/bin/bash\ncat > "$FIXTURE_OBSERVE_RECEIPT"\nmv -- ${quote(target)} ${quote(target + '.saved')}\nln -s -- ${quote(substitute)} ${quote(target)}\n`);
    }
    const script = f.putPath(join(f.base, 'late-observer.mjs'), `
import { renameSync, symlinkSync } from 'node:fs';
import handler from ${JSON.stringify(entry)};
if (${JSON.stringify(tool)} === 'observe') {
  renameSync(${JSON.stringify(target)}, ${JSON.stringify(target + '.saved')});
  symlinkSync(${JSON.stringify(substitute)}, ${JSON.stringify(target)});
}
handler({ type: 'message', action: 'preprocessed', context: { body: ${JSON.stringify(content)} } });`);
    const receipt = join(f.base, 'observer-receipt');
    const run = child(process.execPath, [script], {
      env: { ...legacy, EMBED_DRY_RUN: 'false', WORKSPACE_DIR: workspace, FIXTURE_OBSERVE_RECEIPT: receipt },
    });
    ok(run);
    expect(run.stderr).toContain(`${tool}.sh error: the-brain: unexpected package path ${canonicalPackagePath(target)}`);
    expect(readFileSync(journal, 'utf8')).not.toMatch(/fixture shell opened|unexpected-transcript-file/);
    if (tool === 'reflect') expect(readFileSync(receipt, 'utf8')).toContain(content);
    expect(JSON.parse(readFileSync(pointer, 'utf8')).lastObservedOffset).toBe(tool === 'observe' ? 0 : statSync(transcript).size);
  });

  it('keeps the installed message hook dry-run free of store and provider calls', () => {
    const hooks = extract('hooks', true);
    const script = f.putPath(join(f.base, 'dry-run-message.mjs'), `
import handler from ${JSON.stringify(join(hooks, 'hooks/io-message-indexer/handler.js'))};
handler({ type: 'message', action: 'preprocessed', context: {
  body: 'A synthetic message long enough to enter the packaged indexing route.',
  messageId: 'fixture-message',
}});
`);
    ok(child(process.execPath, [script], { env: { ...legacy, EMBED_DRY_RUN: '\\true' } }));
    expect(readFileSync(journal, 'utf8')).toBe('');
  });

  it.each(['observe', 'reflect', 'auto-reflect'] as const)('revalidates the late packaged %s shell child', (route) => {
    const pack = extract('hooks');
    const tools = join(pack, 'memory-tools');
    const memory = join(f.base, 'silo', 'memory');
    for (const name of ['OBSERVATION-PROMPT.md', 'REFLECTION-PROMPT.md']) {
      f.putPath(join(memory, name), 'Fixture prompt\n');
    }
    f.putPath(join(memory, 'observer-state.json'),
      JSON.stringify({ unprocessedObservationCount: 1, reflectionTriggerThreshold: 1 }));
    f.putPath(join(memory, 'observations/fixture.md'), 'Fictional observation\n');
    const target = join(tools, route === 'auto-reflect' ? 'reflect.sh' : 'build-context.sh');
    const outside = f.putPath(join(f.base, 'outside-helper.sh'),
      '#!/bin/bash\necho "outside shell helper opened" >> "$PACKAGE_JOURNAL"\n');
    const replace = 'mv "$FIXTURE_TARGET" "$FIXTURE_TARGET.saved"\nln -s "$FIXTURE_OUTSIDE" "$FIXTURE_TARGET"\n';
    if (route === 'auto-reflect') {
      writeFileSync(join(tools, 'build-context.sh'), '#!/bin/bash\n' + replace);
    }
    const model = f.putPath(join(f.base, 'tool-bin/fixture-model'),
      '#!/bin/bash\ncat >/dev/null\n' + (route === 'auto-reflect' ? '' : replace) +
      'printf "%s\\n" "<observations>Packaged observation</observations>"\n');
    chmodSync(model, 0o755);
    const result = shell(join(tools, route === 'reflect' ? 'reflect.sh' : 'observe.sh'), [], {
      input: 'A fictional observation.',
      env: { ...legacy, EMBED_DRY_RUN: 'false', MEMORY_DIR: memory, BRAIN_MODEL_CLI: 'fixture-model',
        AUTO_REFLECT: route === 'auto-reflect' ? '1' : '0', FIXTURE_TARGET: target, FIXTURE_OUTSIDE: outside },
    });
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.stderr).toContain('unexpected package path ' + canonicalPackagePath(target));
    expect(readFileSync(journal, 'utf8')).not.toContain('outside shell helper opened');
  });

  it('refuses a compressor substituted while preparing elder reflections', () => {
    const pack = extract('hooks');
    const memory = join(f.base, 'silo/memory');
    const compressor = join(pack, 'memory-tools/compress-era.sh');
    const decoy = f.putPath(join(f.base, 'outside-compressor.sh'),
      '#!/bin/bash\necho "outside compressor ran" >> "$PACKAGE_JOURNAL"\n');
    chmodSync(decoy, 0o755);
    f.putPath(join(memory, 'reflections/2026-01-01-01-01-01.md'), '# Synthetic reflection');
    cpSync(join(pack, 'templates/MEMORY.md'), join(memory, '../MEMORY.md'));
    f.putPath(join(memory, 'live-state.json'), JSON.stringify({
      hotReflectionCount: 0, eraCompressionLevel: 0, softBudgetChars: 10000,
      hardBudgetChars: 12000, minHotReflectionCount: 0, maxEraCompressionLevel: 3,
    }));
    const mktemp = f.putPath(join(f.base, 'tool-bin/mktemp'), [
      '#!/bin/bash',
      'if [ "$1" = -d ] && [ ! -L "$FIXTURE_COMPRESSOR" ]; then',
      '  mv "$FIXTURE_COMPRESSOR" "$FIXTURE_COMPRESSOR.saved"',
      '  ln -s "$FIXTURE_COMPRESSOR_DECOY" "$FIXTURE_COMPRESSOR"',
      'fi',
      'exec /usr/bin/mktemp "$@"',
    ].join('\n') + '\n');
    chmodSync(mktemp, 0o755);
    const run = shell(join(pack, 'memory-tools/build-context.sh'), [], {
      env: { ...legacy, MEMORY_DIR: memory, FIXTURE_COMPRESSOR: compressor, FIXTURE_COMPRESSOR_DECOY: decoy },
    });
    expect(run.status, run.stderr).not.toBeNull();
    expect(run.status, run.stderr).not.toBe(0);
    expect(lstatSync(compressor).isSymbolicLink()).toBe(true);
    expect(run.stderr).toContain('unexpected package path ' + canonicalPackagePath(compressor));
    expect(readFileSync(journal, 'utf8')).not.toContain('outside compressor ran');
  });

  it.each(['exact', 'legacy date-only'])('absorbs the omitted elder once after direct compression with %s state', (mode) => {
    const pack = extract('hooks');
    const memory = join(f.base, 'silo/memory');
    const pointer = f.putPath(join(memory, '.era-current'), '.era-gen.00000001\n');
    const prior = join(memory, '.era-gen.00000001');
    const earlierName = '2026-01-01-00-00-00.md';
    const omittedName = '2026-01-02-00-00-00.md';
    const suppliedName = '2026-01-04-00-00-00.md';
    const priorState = {
      hotReflectionCount: 0, eraCompressionLevel: 0, softBudgetChars: 10_000,
      hardBudgetChars: 12_000, minHotReflectionCount: 0, maxEraCompressionLevel: 3,
      eraCoverageThroughReflectionDate: '2026-01-01',
      ...(mode === 'exact' ? { eraCoveredReflections: [earlierName] } : {}),
    };
    const stateName = 'live-state.json';
    f.putPath(join(prior, 'era-summary.md'), 'Previously absorbed January 1.\n');
    f.putPath(join(prior, 'era-summary.meta.json'), '{"level":0,"coverageLatestReflectionDate":"2026-01-01"}\n');
    f.putPath(join(prior, stateName), JSON.stringify(priorState));
    const earlier = 'Synthetic previously absorbed first reflection';
    const omitted = 'Synthetic omitted second reflection';
    const supplied = 'Synthetic supplied fourth reflection';
    f.putPath(join(memory, 'reflections', earlierName), earlier + '\n');
    f.putPath(join(memory, 'reflections', omittedName), omitted + '\n');
    const fourth = f.putPath(join(memory, 'reflections', suppliedName), supplied + '\n');
    cpSync(join(pack, 'templates/prompts'), join(memory, 'prompts'), { recursive: true });
    const capture = join(f.base, 'model-input');
    const model = f.putPath(join(f.base, 'tool-bin/fixture-era-input'), [
      '#!/bin/bash',
      'cat > "$FIXTURE_MODEL_INPUT" || exit',
      'printf "Rebuilt synthetic era.\\n"',
    ].join('\n') + '\n');
    chmodSync(model, 0o755);
    const settings = { env: {
      ...legacy, MEMORY_DIR: memory, BRAIN_MODEL_CLI: 'fixture-era-input', FIXTURE_MODEL_INPUT: capture,
    } };
    const selected = () => join(memory, readFileSync(pointer, 'utf8').trim());
    ok(shell(join(pack, 'memory-tools/compress-era.sh'), ['0', fourth], settings));
    const directEra = selected();
    expect(directEra).not.toBe(prior);
    const directState = JSON.parse(readFileSync(join(directEra, stateName), 'utf8'));
    const directInput = readFileSync(capture, 'utf8');
    expect(directInput).toContain(supplied);
    expect(directInput).not.toContain(omitted);

    ok(shell(join(pack, 'memory-tools/build-context.sh'), [], settings));
    expect(selected()).not.toBe(directEra);
    const rebuiltInput = readFileSync(capture, 'utf8');
    expect(rebuiltInput).toContain(omitted);
    expect(rebuiltInput).not.toContain(supplied);
    if (mode === 'exact') expect(rebuiltInput).not.toContain(earlier);
    else expect(rebuiltInput).toContain(earlier);
    expect(directState).toEqual({
      ...priorState, eraCoveredReflections: mode === 'exact' ? [earlierName, suppliedName] : [suppliedName],
    });
    expect(JSON.parse(readFileSync(join(selected(), stateName), 'utf8'))).toMatchObject({
      eraCoverageThroughReflectionDate: '2026-01-04',
      eraCoveredReflections: [earlierName, omittedName, suppliedName],
    });
    expect(readFileSync(join(memory, '.brain-live.md'), 'utf8')).toContain('Rebuilt synthetic era.');
    expect(existsSync(join(memory, '../MEMORY.md'))).toBe(false);
  });

  it('rebuilds date-only coverage and folds same-day and backfilled elders exactly once', () => {
    const pack = extract('hooks');
    const memory = join(f.base, 'silo/memory');
    const reflections = join(memory, 'reflections');
    const selectedState = () => {
      const generation = readFileSync(join(memory, '.era-current'), 'utf8').trim();
      return JSON.parse(readFileSync(join(memory, generation, 'live-state.json'), 'utf8'));
    };
    const first = '2026-01-02-01-00-00.md';
    const fourth = '2026-01-04-00-00-00.md';
    const laterSameDay = '2026-01-02-23-00-00.md';
    const backfill = '2026-01-01-00-00-00.md';
    f.putPath(join(memory, 'live-state.json'), JSON.stringify({
      hotReflectionCount: 1, eraCompressionLevel: 0, softBudgetChars: 10_000, hardBudgetChars: 12_000,
      minHotReflectionCount: 0, maxEraCompressionLevel: 3, eraCoverageThroughReflectionDate: '2026-01-04',
    }));
    f.putPath(join(memory, 'era-summary.md'), 'Unverified legacy summary.\n');
    f.putPath(join(reflections, first), 'Previously dated same-day elder.\n');
    f.putPath(join(reflections, fourth), 'Latest dated elder.\n');
    f.putPath(join(reflections, '2026-01-05-00-00-00.md'), 'Always hot.\n');
    cpSync(join(pack, 'templates/prompts'), join(memory, 'prompts'), { recursive: true });
    const capture = join(f.base, 'era-coverage-calls');
    const model = f.putPath(join(f.base, 'tool-bin/fixture-coverage-model'), [
      '#!/bin/bash',
      'cat >> "$FIXTURE_MODEL_CAPTURE" || exit',
      'printf "A verified synthetic era.\\n"',
    ].join('\n') + '\n');
    chmodSync(model, 0o755);
    const run = () => ok(shell(join(pack, 'memory-tools/build-context.sh'), [], {
      env: { ...legacy, MEMORY_DIR: memory, BRAIN_MODEL_CLI: 'fixture-coverage-model', FIXTURE_MODEL_CAPTURE: capture },
    }));

    run();
    expect(selectedState().eraCoveredReflections).toEqual([first, fourth]);
    const firstInput = readFileSync(capture, 'utf8');
    expect(firstInput).toContain('Previously dated same-day elder.');
    expect(firstInput).toContain('Latest dated elder.');
    expect(firstInput).not.toContain('Unverified legacy summary.');
    expect(firstInput).not.toContain('Always hot.');

    f.putPath(join(reflections, laterSameDay), 'Later same-day elder.\n');
    f.putPath(join(reflections, backfill), 'Backfilled older elder.\n');
    run();
    expect(selectedState()).toMatchObject({
      eraCoveredReflections: [backfill, first, laterSameDay, fourth],
      eraCoverageThroughReflectionDate: '2026-01-04',
    });
    const allInput = readFileSync(capture, 'utf8');
    const addedInput = allInput.slice(firstInput.length);
    expect(addedInput).toContain('Later same-day elder.');
    expect(addedInput).toContain('Backfilled older elder.');
    expect(addedInput).not.toContain('Previously dated same-day elder.');
    expect(addedInput).not.toContain('Latest dated elder.');
    run();
    expect(readFileSync(capture, 'utf8')).toBe(allInput);
  });

  const renderFaults = [
    'render-block-open', 'render-block-read', 'render-missing-markers', 'render-rename',
  ];
  const authoredSave = 'authored-save-at-render-rename';
  const eraFaults = [
    'stage-create', 'seed-live-state.json', 'seed-era-summary.md', 'seed-era-summary.meta.json',
    'inputs-create', 'input-link', 'fusion-write', 'summary-write', 'best-create', 'cap-copy', 'cap-open', 'cap-stream-write',
    'cap-rename', 'best-rename', 'summary-rename', 'metadata-write', 'state-write', 'state-rename',
    'render-block-write', ...renderFaults, 'sync-era-summary.md', 'sync-era-summary.meta.json',
    'sync-live-state.json', 'history-write', 'sync-.era-history', 'stage-sync', 'generation-rename', 'root-sync-1', 'pointer-scratch',
    'pointer-open', 'pointer-write', 'pointer-sync', 'pointer-rename', 'root-sync-2',
  ];
  const budgetCases = ['escalation', 'hot decrement'].flatMap(branch =>
    ['', ...eraFaults].map(fault => ({ branch, fault })));
  const otherEraCases = ['first', 'incremental', 'direct'].flatMap(branch =>
    ['', 'metadata-write', 'pointer-rename'].map(fault => ({ branch, fault })));
  const authoredSaveCase = { branch: 'escalation', fault: authoredSave };

  it.runIf(process.platform === 'linux').each([...budgetCases, ...otherEraCases, authoredSaveCase])(
    'keeps an intact selected era for $branch ($fault)', ({ branch, fault }) => {
      const pack = extract('hooks');
      const memory = join(f.base, 'silo/memory');
      const prior = join(memory, '.era-gen.00000001');
      const authored = join(memory, '../MEMORY.md');
      const generated = join(memory, '.brain-live.md');
      const pointer = join(memory, '.era-current');
      const files = ['era-summary.md', 'era-summary.meta.json', 'live-state.json'];
      const level = branch === 'escalation' ? 2 : 3;
      const original = [
        branch === 'first' ? '' : 'old synthetic era\n',
        '{"level":' + level + ',"coverageLatestReflectionDate":"2026-01-01"}\n',
        JSON.stringify({
          hotReflectionCount: 1, eraCompressionLevel: level, softBudgetChars: ['escalation', 'hot decrement'].includes(branch) ? 1000 : 10_000,
          hardBudgetChars: branch === 'hot decrement' ? 1000 : 10_000, minHotReflectionCount: 0, maxEraCompressionLevel: 3,
          eraCoverageThroughReflectionDate: branch === 'incremental' ? '2025-12-01' : '2026-01-01',
          eraCoveredReflections: ['first', 'incremental'].includes(branch) ? [] : ['2026-01-01-01-01-01.md'],
        }),
      ];
      if (branch !== 'first') f.putPath(pointer, '.era-gen.00000001\n');
      files.forEach((name, index) => f.putPath(join(branch === 'first' ? memory : prior, name), original[index]));
      const elder = f.putPath(join(memory, 'reflections/2026-01-01-01-01-01.md'), 'elder fixture');
      f.putPath(join(memory, 'reflections/2026-01-02-01-01-01.md'), 'hot fixture '.repeat(300));
      const oldAuthored = '# Synthetic authored notes, without live markers\n';
      const oldBlock = '<!-- IO_LIVE_START -->\nOld generated context\n<!-- IO_LIVE_END -->\n';
      f.putPath(authored, oldAuthored);
      f.putPath(generated, oldBlock);
      cpSync(join(pack, 'templates/prompts'), join(memory, 'prompts'), { recursive: true });
      const model = f.putPath(join(f.base, 'tool-bin/fixture-era-model'), [
        '#!/bin/bash',
        'cat >/dev/null',
        'if [[ "$*" = *re-distill* || "$*" = *12\\ bytes* ]]; then printf "short era\\n"; else printf "fresh synthetic era\\n"; fi',
      ].join('\n') + '\n');
      chmodSync(model, 0o755);
      const jq = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, 'jq')).find(existsSync);
      if (!jq) throw Error('jq required for installed era tests');
      const shim = String.raw`#!/bin/bash
cmd="${'${0##*/}'}"
fault="$FIXTURE_ERA_FAULT"
step=
case "$cmd" in
  cp)
    case "$2" in */.era-stage.*/*)
      case "${'${2##*/}'}" in best.*) step=cap-copy;; *) step=seed-${'${2##*/}'};; esac;;
    esac
    ;;
  mktemp)
    case "${'${!#}'}" in
      */.era-stage.XXXXXXXX) step=stage-create;;
      */inputs.XXXXXXXX) step=inputs-create;;
      */fusion.XXXXXXXX) step=fusion-write;;
      */era-summary.md.XXXXXX) step=summary-write;;
      */best.XXXXXXXX) step=best-create;;
      */cap.XXXXXXXX) step=cap-open;;
      */.era-block.XXXXXXXX) step=render-block-write;;
    esac
    ;;
  ln) step=input-link;;
  mv)
    case "$1:$2" in
      */cap.*:*/best.*) step=cap-rename;;
      */best.*:*/era-summary.md.*) step=best-rename;;
      *:*/era-summary.md) step=summary-rename;;
      *:*/live-state.json) step=state-rename;;
    esac
    ;;
  jq) if [ "$1" = -n ]; then step=metadata-write; elif [ "$1" = --argjson ]; then step=state-write; fi;;
  tee)
    if [ "$fault" = cap-stream-write ]; then
      (trap '' XFSZ; /usr/bin/prlimit --fsize=5:5 /usr/bin/tee "$@")
      rc=$?
      printf 'fault %s: wrote %s bytes\n' "$fault" "$(wc -c < "$1")" >> "$PACKAGE_JOURNAL"
      exit "$rc"
    fi;;
esac
if [ -n "$step" ] && [ "$step" = "$fault" ]; then
  printf 'fault %s\n' "$step" >> "$PACKAGE_JOURNAL"
  case "$step" in
    fusion-write|summary-write|cap-open|render-block-write)
      printf '%s\n' "$(dirname "${'${!#}'}")"
      exit 0;;
    seed-*|cap-copy) printf 'partial\n' > "$2";;
    metadata-write|state-write) printf 'partial\n';;
  esac
  exit 71
fi
if [ "$cmd" = jq ]; then exec "$FIXTURE_REAL_JQ" "$@"; fi
exec "/usr/bin/$cmd" "$@"
`;
      for (const tool of ['cp', 'jq', 'ln', 'mktemp', 'mv', 'tee']) {
        const path = join(f.base, 'tool-bin', tool);
        if (existsSync(path)) unlinkSync(path);
        chmodSync(f.putPath(path, shim), 0o755);
      }
      const direct = branch === 'direct';
      const run = shell(join(pack, 'memory-tools', direct ? 'compress-era.sh' : 'build-context.sh'),
        direct ? ['3', elder] : [], {
          env: { ...legacy, MEMORY_DIR: memory, BRAIN_MODEL_CLI: 'fixture-era-model',
            ERA_SUMMARY_MAX_BYTES: '12', ERA_SUMMARY_CAP_PASSES: '1', FIXTURE_ERA_FAULT: fault,
            FIXTURE_AUTHORED_MEMORY: authored, FIXTURE_REAL_JQ: jq },
        });
      const edited = fault === authoredSave;
      const failed = Boolean(fault) && !edited;
      const committed = !failed || fault === 'root-sync-2' || renderFaults.includes(fault);
      if (failed) {
        expect(run.status, run.stderr).not.toBeNull();
        expect(run.status, run.stderr).not.toBe(0);
      } else {
        ok(run);
      }
      const events = readFileSync(journal, 'utf8');
      if (failed) expect(events, run.stderr).toContain(fault);
      if (fault === 'cap-stream-write') expect(events).toContain('cap-stream-write: wrote 5 bytes');
      const selected = existsSync(pointer) ? join(memory, readFileSync(pointer, 'utf8').trim()) : memory;
      if (committed) {
        expect(selected).not.toBe(prior);
        const summary = readFileSync(join(selected, files[0]), 'utf8');
        expect(summary).not.toBe(original[0]);
        const coverage = branch === 'hot decrement' ? '2026-01-02' : '2026-01-01';
        expect(JSON.parse(readFileSync(join(selected, files[1]), 'utf8'))).toMatchObject({
          level: 3, coverageLatestReflectionDate: coverage, charCount: Buffer.byteLength(summary),
        });
        expect(JSON.parse(readFileSync(join(selected, files[2]), 'utf8'))).toMatchObject({
          hotReflectionCount: branch === 'hot decrement' ? 0 : 1,
          eraCompressionLevel: 3, eraCoverageThroughReflectionDate: coverage,
          eraCoveredReflections: branch === 'hot decrement'
            ? ['2026-01-01-01-01-01.md', '2026-01-02-01-01-01.md'] : ['2026-01-01-01-01-01.md'],
        });
      } else {
        expect(selected).toBe(branch === 'first' ? memory : prior);
        expect(files.map(name => readFileSync(join(selected, name), 'utf8'))).toEqual(original);
      }
      expect(files.map(name => readFileSync(join(branch === 'first' ? memory : prior, name), 'utf8'))).toEqual(original);
      expect(readdirSync(memory).filter(name => /^\.era-(?:stage|pointer|block)\./.test(name))).toEqual([]);
      expect(readdirSync(memory).filter(name => name.startsWith('.era-gen.'))).toHaveLength(
        Number(branch !== 'first') + Number(committed),
      );
      const finalBlock = readFileSync(generated, 'utf8');
      if (failed || direct) expect(finalBlock).toBe(oldBlock);
      else expect(finalBlock).toContain('short era');
      if (edited) expect(events).toContain(JSON.stringify([authoredSave]));
      expect(readFileSync(authored, 'utf8')).toBe(oldAuthored + (edited ? '\nIndependent authored save\n' : ''));
    }, 20_000);

  it('refuses a SessionStart helper directory substituted after shell startup', () => {
    const pack = extract('claude-code');
    mkdirSync(join(f.env.HOME!, '.claude'));
    mkdirSync(join(f.env.HOME!, '.the-brain/agents/finch/memory'), { recursive: true });
    const outside = join(f.base, 'outside-tools');
    f.putPath(join(outside, 'build-context.sh'),
      '#!/bin/bash\necho "outside cached context ran" >> "$PACKAGE_JOURNAL"\necho "outside cached context"\n');
    chmodSync(join(outside, 'build-context.sh'), 0o755);
    const date = f.putPath(join(f.base, 'tool-bin/date'), [
      '#!/bin/bash',
      'if [ ! -L "$FIXTURE_TOOLS" ]; then',
      '  mv "$FIXTURE_TOOLS" "$FIXTURE_TOOLS.saved"',
      '  ln -s "$FIXTURE_OUTSIDE" "$FIXTURE_TOOLS"',
      'fi',
      'exec /bin/date "$@"',
    ].join('\n') + '\n');
    chmodSync(date, 0o755);
    const tools = join(pack, 'memory-tools');
    const run = shell(join(pack, 'hooks/obs-inject.sh'), [], {
      env: { ...legacy, AGENT_NAME: 'finch', BRAIN_OBS_VIA_SESSIONSTART: '1', FIXTURE_TOOLS: tools, FIXTURE_OUTSIDE: outside },
    });
    expect(lstatSync(tools).isSymbolicLink()).toBe(true);
    expect(JSON.parse(ok(run)).hookSpecificOutput.additionalContext).toBe('');
    expect(run.stderr).toContain('unexpected package path ' + canonicalPackagePath(tools));
    expect(readFileSync(journal, 'utf8')).not.toContain('outside cached context ran');
  });

  it('streams installed persona content to the encoder without exporting its buffers', () => {
    const pack = extract('claude-code');
    const persona = 'Synthetic persona content used only in the installed fixture.';
    mkdirSync(join(f.env.HOME!, '.claude'));
    f.putPath(join(f.env.HOME!, 'agents/finch/CORE.md'), persona + '\n');
    const python = f.putPath(join(f.base, 'tool-bin/python3'), [
      '#!/bin/bash',
      'if env | grep -F "Synthetic persona content" >/dev/null; then echo "persona reached encoder env" >> "$PACKAGE_JOURNAL"; fi',
      'exec /usr/bin/python3 "$@"',
    ].join('\n') + '\n');
    chmodSync(python, 0o755);
    const run = shell(join(pack, 'hooks/persona-inject.sh'), [], {
      env: { ...legacy, AGENT_NAME: 'finch', CORE: 'inherited', WRAPPER: 'inherited', ASSEMBLED: 'inherited', OUT: 'inherited' },
    });
    expect(JSON.parse(ok(run)).hookSpecificOutput.additionalContext).toContain(persona);
    expect(readFileSync(journal, 'utf8')).not.toContain('persona reached encoder env');
  });

  it('installed observer refuses a linked observations directory before invoking the model', () => {
    const pack = extract('hooks');
    const memory = join(f.base, 'silo', 'memory');
    const outside = join(f.base, 'outside observation fixture');
    mkdirSync(memory, { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, join(memory, 'observations'));
    const model = f.putPath(join(f.base, 'tool-bin', 'fixture-refused-model'),
      '#!/bin/bash\ncat >/dev/null\nprintf "model reached\\n" >> "$PACKAGE_JOURNAL"\nprintf "<observations>Synthetic result</observations>\\n"\n');
    chmodSync(model, 0o755);

    const result = shell(join(pack, 'memory-tools/observe.sh'), [], {
      input: 'Synthetic conversation',
      env: { ...legacy, MEMORY_DIR: memory, EMBED_DRY_RUN: 'false', BRAIN_MODEL_CLI: 'fixture-refused-model' },
    });
    expect(readFileSync(journal, 'utf8')).not.toContain('model reached');
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(memory, 'observer-state.json'))).toBe(false);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('observations must be a real directory');
  });

  it.each([['observe', 'observations'], ['reflect', 'reflections']] as const)(
    'installed %s dry-run preserves memory and its normal output is private', (name, output) => {
      const pack = extract('hooks');
      const memory = join(f.base, 'silo', 'memory');
      f.putPath(join(memory, 'observations/fixture.md'), 'Synthetic previous observation.');
      f.putPath(join(memory, 'observer-state.json'), JSON.stringify({ unprocessedObservationCount: 1 }));
      f.putPath(join(memory, 'OBSERVATION-PROMPT.md'), 'Synthetic prompt');
      f.putPath(join(memory, '../MEMORY.md'), '# Synthetic authored notes');
      cpSync(join(pack, 'templates/live-state.json'), join(memory, 'live-state.json'));
      const model = f.putPath(join(f.base, 'tool-bin/fixture-model'),
        '#!/bin/bash\ncat >/dev/null\necho "model reached" >> "$PACKAGE_JOURNAL"\necho "Synthetic result"\n');
      chmodSync(model, 0o755);
      const selected = f.putPath(join(f.base, 'observation.env'), 'export EMBED_DRY_RUN=YES\n');
      f.putPath(join(f.env.HOME!, '.the-brain/.env'), 'EMBED_DRY_RUN=false\n');
      const before = inventory(memory);
      const call = (flags: NodeJS.ProcessEnv) => child(bash, ['-c', 'umask 022; exec "$@"', 'fixture',
        join(pack, 'memory-tools', name + '.sh')], {
        input: 'Synthetic conversation',
        env: { ...legacy, MEMORY_DIR: memory, BRAIN_MODEL_CLI: 'fixture-model', ...flags },
      });
      for (const flags of [
        { EMBED_DRY_RUN: 'false', BRAIN_ENV_FILE: selected },
        { EMBED_DRY_RUN: 'true' },
      ]) {
        const result = call(flags);
        ok(result);
        expect(readFileSync(journal, 'utf8')).not.toContain('model reached');
        expect(inventory(memory)).toEqual(before);
        expect(result.stderr).toContain('skipping memory updates');
      }
      f.putPath(join(f.env.HOME!, '.the-brain/.env'), 'EMBED_DRY_RUN=false # normal operation  \n');
      ok(call({ EMBED_DRY_RUN: undefined }));
      expect(readFileSync(journal, 'utf8')).toContain('model reached');
      const files = readdirSync(join(memory, output)).filter(file => file !== 'fixture.md');
      expect(files).toHaveLength(1);
      const product = join(memory, output, files[0]);
      expect(readFileSync(product, 'utf8')).toContain('Synthetic result');
      expect(statSync(product).mode & 0o777).toBe(0o600);
    },
  );

  it.runIf(process.platform === 'linux')('installed Claude hooks use the scaffolded memory link after workspace relocation', async () => {
    const app = extract(undefined, true);
    const claude = extract('claude-code');
    const project = join(f.root, 'projects', 'org', 'nested repo');
    mkdirSync(project, { recursive: true });
    ok(child(process.execPath, [join(app, 'cli/index.js'), 'agent', 'init', 'finch', '--link', project]));
    const pointer = join(project, '.the-brain', 'memory_root');
    expect(readFileSync(pointer, 'utf8')).toBe('silos/finch/memory\n');

    const relocated = join(f.base, 'relocated workspace');
    renameSync(f.root, relocated);
    const cwd = join(relocated, 'projects', 'org', 'nested repo');
    const memory = join(relocated, 'silos', 'finch', 'memory');
    const decoy = join(f.base, 'silos', 'finch', 'memory');
    mkdirSync(decoy, { recursive: true });
    const transcript = f.putPath(join(f.base, 'linked-transcript.jsonl'), JSON.stringify({
      type: 'user', message: { role: 'user', content: 'A synthetic linked workspace memory turn.' },
      timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const model = f.putPath(join(f.base, 'tool-bin', 'fixture-model'),
      '#!/bin/bash\ncat >/dev/null\necho "<observations>Synthetic workspace observation</observations>"\n');
    chmodSync(model, 0o755);
    for (const [i, name] of ['on-stop', 'on-pre-compact'].entries()) {
      const result = shell(join(claude, 'bin', name + '.sh'), [], {
        input: JSON.stringify({ session_id: name, transcript_path: transcript, cwd }),
        env: { WORKSPACE_ROOT: relocated, EMBED_DRY_RUN: 'false', BRAIN_MODEL_CLI: 'fixture-model' },
      });
      expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
      expect(readdirSync(join(memory, 'observer-pointers'))).toHaveLength(i + 1);
      expect(existsSync(join(decoy, 'observer-pointers'))).toBe(false);
      const activity = join(f.env.HOME!, '.the-brain', 'logs', 'hook-activity.jsonl');
      await expect.poll(() => (existsSync(activity) ? readFileSync(activity, 'utf8') : '')
        .split('\n').filter(line => /"component":"observe.sh","event":"exit".*"status":"ok"/.test(line)).length, { timeout: 6000 })
        .toBe(i + 1);
    }
  }, 20_000);

  it('installed PreCompact dry-run leaves the transcript cursor untouched', () => {
    const pack = extract('claude-code');
    const memory = join(f.base, 'silo', 'memory');
    f.putPath(join(memory, 'OBSERVATION-PROMPT.md'), 'Synthetic prompt');
    const transcript = f.putPath(join(f.base, 'transcript.jsonl'), JSON.stringify({
      type: 'user', message: { role: 'user', content: 'A fictional note before dry-run compaction.' },
      timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const selected = f.putPath(join(f.base, 'observer.env'), 'EMBED_DRY_RUN=true\n');
    const before = inventory(memory);
    const result = shell(join(pack, 'bin/on-pre-compact.sh'), [], {
      input: JSON.stringify({ session_id: 'dry-compact', transcript_path: transcript, cwd: f.base }),
      env: { ...legacy, BRAIN_MEMORY_DIR: memory, BRAIN_ENV_FILE: selected, EMBED_DRY_RUN: 'false' },
    });
    expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
    expect(readFileSync(journal, 'utf8')).not.toContain('memory-tools/observe.sh');
    expect(inventory(memory)).toEqual(before);
    expect(existsSync(join(f.env.HOME!, '.the-brain/logs'))).toBe(false);
  });

  it.each([null, 'false # normal operation  ', '"false" # normal operation'])(
    'installed Claude Stop delivers a first observation in an unseeded silo (dotenv value %j)', async (setting) => {
      const pack = extract('claude-code');
      const memory = join(f.base, 'unseeded', 'memory');
      const model = f.putPath(join(f.base, 'tool-bin/fixture-model'),
        '#!/bin/bash\ncat > "$FIXTURE_MODEL_INPUT"\necho "<observations>Synthetic first observation</observations>"\n');
      chmodSync(model, 0o755);
      const payload = (role: string, content: string) => JSON.stringify({
        type: role, message: { role, content: role === 'assistant' ? [{ type: 'text', text: content }] : content },
        timestamp: '2026-05-01T10:00:00Z',
      });
      const transcript = f.putPath(join(f.base, 'fresh-transcript.jsonl'), [
        payload('user', 'Synthetic first prompt.'),
        payload('assistant', 'Synthetic first reply.'),
      ].join('\n') + '\n');
      const receipt = join(f.base, 'model-input');
      if (setting !== null) f.putPath(join(f.env.HOME!, '.the-brain/.env'), `EMBED_DRY_RUN=${setting}\n`);
      const diagnostics = join(f.base, 'observer-diagnostics');
      const result = shell(join(pack, 'bin/on-stop.sh'), [], {
        input: JSON.stringify({ session_id: 'fresh-stop', transcript_path: transcript, cwd: f.base }),
        env: { ...legacy, BRAIN_MEMORY_DIR: memory, EMBED_DRY_RUN: setting === null ? 'false' : undefined,
          BRAIN_MODEL_CLI: 'fixture-model', FIXTURE_MODEL_INPUT: receipt, FIXTURE_OBSERVER_DIAGNOSTICS: diagnostics },
      });
      expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
      expect(readFileSync(journal, 'utf8')).toContain('memory-tools/observe.sh');
      const generated = join(memory, '.brain-live.md');
      const statusFile = diagnostics + '.status';
      const stderrFile = diagnostics + '.stderr';
      try {
        await expect.poll(() => existsSync(statusFile), { timeout: 15000 }).toBe(true);
        await expect.poll(() => existsSync(generated) ? readFileSync(generated, 'utf8') : '').toContain('Synthetic first observation');
      } finally {
        console.error('Stop observer receipt', JSON.stringify({
          setting,
          status: existsSync(statusFile) ? readFileSync(statusFile, 'utf8').trim() : null,
          stderr: existsSync(stderrFile) ? readFileSync(stderrFile, 'utf8') : null,
        }));
      }
      expect(readFileSync(statusFile, 'utf8').trim()).toBe('0');
      expect(readFileSync(receipt, 'utf8')).toContain('Synthetic first reply.');
      expect(readdirSync(join(memory, 'observations'))).toHaveLength(1);
      expect(existsSync(join(memory, '../MEMORY.md'))).toBe(false);
      const activity = join(f.env.HOME!, ".the-brain/logs/hook-activity.jsonl");
      await expect.poll(() => readFileSync(activity, "utf8"))
        .toMatch(/"component":"observe.sh","event":"exit".*"status":"ok"/);
    }, 25000,
  );

  it('suppresses installed Claude prompt and Stop hooks re-entered by the observer model', async () => {
    const pack = extract('claude-code');
    const memory = join(f.base, 'headless-silo/memory');
    const transcript = (name: string) => f.putPath(join(f.base, name), JSON.stringify({
      type: 'user', message: { role: 'user', content: 'Synthetic substantive turn.' },
      timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const hookInput = (session_id: string, name: string) => JSON.stringify({
      session_id, transcript_path: transcript(name), cwd: f.base,
    });
    const stop = join(pack, 'bin/on-stop.sh');
    const prompt = join(pack, 'bin/user-prompt-submit.sh');
    const nestedInput = f.putPath(join(f.base, 'nested-input.json'), hookInput('observer-model', 'nested.jsonl'));
    const model = f.putPath(join(f.base, 'tool-bin/fixture-model'), [
      '#!/bin/bash',
      'set -e',
      'cat >/dev/null',
      'if [ "${FIXTURE_NESTED:-}" != 1 ]; then',
      '  printf "%s\\n" "${BRAIN_ONE_SHOT_SESSION:-}" > "$FIXTURE_MODEL_MARKER"',
      '  export FIXTURE_NESTED=1',
      '  "$FIXTURE_PROMPT" < "$FIXTURE_NESTED_INPUT" > "$FIXTURE_NESTED_PROMPT"',
      '  "$FIXTURE_STOP" < "$FIXTURE_NESTED_INPUT" > "$FIXTURE_NESTED_STOP"',
      'fi',
      'echo "<observations>Synthetic outer observation</observations>"',
    ].join('\n') + '\n');
    chmodSync(model, 0o755);
    const nestedPrompt = join(f.base, 'nested-prompt.json');
    const nestedStop = join(f.base, 'nested-stop.json');
    const marker = join(f.base, 'model-marker');
    ok(shell(stop, [], {
      input: hookInput('normal-claude', 'normal.jsonl'),
      env: { ...legacy, BRAIN_MEMORY_DIR: memory, BRAIN_OBS_VIA_SESSIONSTART: '1', EMBED_DRY_RUN: 'false',
        BRAIN_MODEL_CLI: 'fixture-model', FIXTURE_PROMPT: prompt, FIXTURE_STOP: stop,
        FIXTURE_NESTED_INPUT: nestedInput, FIXTURE_NESTED_PROMPT: nestedPrompt,
        FIXTURE_NESTED_STOP: nestedStop, FIXTURE_MODEL_MARKER: marker },
    }));
    const activity = join(f.env.HOME!, '.the-brain/logs/hook-activity.jsonl');
    // Stop returns after handing off to the detached observer.
    await expect.poll(() => existsSync(activity) ? readFileSync(activity, 'utf8') : '', {
      timeout: 20_000,
      message: 'Waiting for the detached observer to finish. Received activity is shown below.',
    }).toMatch(/"traceId":"normal-claude:[^"]+","component":"observe.sh","event":"exit".*"status":"ok"/);
    expect(readFileSync(join(memory, '.brain-live.md'), 'utf8')).toContain('Synthetic outer observation');
    expect(readFileSync(marker, 'utf8').trim()).toBe('1');
    expect(JSON.parse(readFileSync(nestedStop, 'utf8'))).toEqual({ suppressOutput: true });
    expect.soft(JSON.parse(readFileSync(nestedPrompt, 'utf8')).hookSpecificOutput.additionalContext).toBe('');
    const spawns = readFileSync(journal, 'utf8').split('\n').filter(line => line.startsWith('["spawn",'));
    expect.soft(spawns.filter(line => line.includes('memory-tools/observe.sh'))).toHaveLength(1);
    expect(readdirSync(join(memory, 'observer-pointers'))).toHaveLength(1);
  });

  it('does not export inherited observation payload variables to the model or SessionStart encoder', () => {
    const pack = extract('claude-code');
    const memory = join(f.env.HOME!, '.the-brain/agents/finch/memory');
    mkdirSync(memory, { recursive: true });
    const content = 'synthetic private payload';
    for (const name of ['OBSERVATION-PROMPT.md', 'live-state.json'])
      cpSync(join(pack, 'templates', name), join(memory, name));
    cpSync(join(pack, 'templates/MEMORY.md'), join(memory, '../MEMORY.md'));
    f.putPath(join(memory, 'observations/fixture.md'), content);
    const model = f.putPath(join(f.base, 'tool-bin/fixture-model'), [
      '#!/bin/bash',
      'if env | grep -F "synthetic private payload" >/dev/null; then echo "payload leaked" >> "$PACKAGE_JOURNAL"; fi',
      'cat >/dev/null',
      'printf "%s\\n" "<observations>fixture result</observations>"',
    ].join('\n') + '\n');
    const python = f.putPath(join(f.base, 'tool-bin/python3'), [
      '#!/bin/bash',
      'if env | grep -F "synthetic private payload" >/dev/null; then echo "payload leaked" >> "$PACKAGE_JOURNAL"; fi',
      'exec /usr/bin/python3 "$@"',
    ].join('\n') + '\n');
    chmodSync(model, 0o755);
    chmodSync(python, 0o755);
    const observation = shell(join(pack, 'memory-tools/observe.sh'), [], {
      input: content, env: { ...legacy, MEMORY_DIR: memory, EMBED_DRY_RUN: 'false',
        CONVERSATION: 'inherited', FULL_PROMPT: 'inherited', BRAIN_MODEL_CLI: 'fixture-model' },
    });
    ok(observation);
    const session = shell(join(pack, 'hooks/obs-inject.sh'), [], {
      env: { ...legacy, AGENT_NAME: 'finch', BRAIN_OBS_VIA_SESSIONSTART: '1', OBS: 'inherited', OBS_TRUNC: 'inherited' },
    });
    expect(JSON.parse(ok(session)).hookSpecificOutput.additionalContext).toContain(content);
    expect(readFileSync(journal, 'utf8')).not.toContain('payload leaked');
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
    const authored = readFileSync(join(memory, '../MEMORY.md'), 'utf8');
    const decoy = f.putPath(join(f.base, 'hidden-private/observe.sh'), '#!/bin/bash\necho "private helper" >> "$PACKAGE_JOURNAL"\n');
    chmodSync(decoy, 0o755);
    const model = f.putPath(join(f.base, 'tool-bin/fixture-model'), '#!/bin/bash\ncat > "$FIXTURE_OBSERVE_RECEIPT"\nprintf "%s\\n" "<observations>Packaged observation</observations>"\n');
    chmodSync(model, 0o755);
    const transcript = f.putPath(join(f.base, 'transcript.jsonl'), JSON.stringify({
      type: 'user', message: { role: 'user', content: 'A fictional note to observe before compaction.' },
      timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const receipt = join(f.base, 'observer-receipt');
    const result = shell(join(pack, 'bin/on-pre-compact.sh'), [], {
      input: JSON.stringify({ session_id: 'fixture-session', transcript_path: transcript, cwd: f.base }),
      env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_MEMORY_DIR: memory, BRAIN_TOOLS_DIR: dirname(decoy), BRAIN_MODEL_CLI: 'fixture-model', FIXTURE_OBSERVE_RECEIPT: receipt },
    });
    const spawns = readFileSync(journal, 'utf8').split('\n')
      .filter(line => line.startsWith('["spawn",')).map(line => JSON.parse(line));
    expect.soft(compare(pack, 'claude-code')).toEqual([]);
    expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
    expect(spawns).toContainEqual(['spawn', 'bash', [canonicalPackagePath(join(pack, 'memory-tools/observe.sh'))], ['pipe', 'ignore', 'ignore']]);
    const generated = join(memory, '.brain-live.md');
    await expect.poll(() => existsSync(generated) ? readFileSync(generated, 'utf8') : '').toContain('Packaged observation');
    expect(readFileSync(join(memory, '../MEMORY.md'), 'utf8')).toBe(authored);
    expect(JSON.parse(readFileSync(join(memory, 'observer-state.json'), 'utf8')).unprocessedObservationCount).toBe(1);
    expect(readFileSync(journal, 'utf8')).not.toMatch(/private helper|unexpected-transcript-file/);
    expect(readFileSync(receipt, 'utf8')).toContain('A fictional note to observe before compaction.');
    const activity = join(f.env.HOME!, '.the-brain/logs/hook-activity.jsonl');
    await expect.poll(() => readFileSync(activity, 'utf8')).toMatch(/"component":"observe.sh","event":"exit".*"status":"ok"/);
  });

  it('retains the observation offset when Claude cannot deliver stdin', () => {
    const pack = extract('claude-code');
    const memory = join(f.base, 'silo/memory');
    const transcript = f.putPath(join(f.base, 'transcript.jsonl'), JSON.stringify({
      type: 'user', message: { role: 'user', content: 'A fictional note whose pipe will fail.' },
      timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const run = shell(join(pack, 'bin/on-pre-compact.sh'), [], {
      input: JSON.stringify({ session_id: 'fixture-epipe', transcript_path: transcript, cwd: f.base }),
      env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_MEMORY_DIR: memory, FIXTURE_OBSERVE_EPIPE: '1' },
    });
    expect(JSON.parse(ok(run))).toEqual({ suppressOutput: true });
    expect(readFileSync(journal, 'utf8')).toContain('closed-observer-stdin');
    expect(existsSync(join(memory, 'observer-pointers'))).toBe(false);
  });

  it('refuses a Claude observer substituted during the transcript read', () => {
    const pack = extract('claude-code');
    const entry = join(pack, 'memory-tools/observe.sh');
    const decoy = f.putPath(join(f.base, 'outside-observer.sh'),
      '#!/bin/bash\necho "outside Claude observer opened" >> "$PACKAGE_JOURNAL"\n');
    const transcript = f.putPath(join(f.base, 'transcript.jsonl'), JSON.stringify({
      type: 'user', message: { role: 'user', content: 'A fictional note to observe before compaction.' },
      timestamp: '2026-05-01T10:00:00Z',
    }) + '\n');
    const result = shell(join(pack, 'bin/on-pre-compact.sh'), [], {
      input: JSON.stringify({ session_id: 'fixture-refusal', transcript_path: transcript, cwd: f.base }),
      env: { ...legacy, EMBED_DRY_RUN: 'false', BRAIN_MEMORY_DIR: join(f.base, 'silo/memory'), FIXTURE_TRANSCRIPT: transcript,
        FIXTURE_OBSERVE_AT_READ: entry, FIXTURE_OBSERVE_SUBSTITUTE: decoy },
    });
    expect(JSON.parse(ok(result))).toEqual({ suppressOutput: true });
    expect(lstatSync(entry).isSymbolicLink()).toBe(true);
    const effects = readFileSync(journal, 'utf8');
    expect(effects).not.toMatch(/outside Claude observer opened|unexpected-transcript-file|\["spawn","bash"/);
  });

  it('streams OpenClaw migration input without a shared transcript file', () => {
    const hooks = extract('hooks', true);
    const workspace = join(f.base, 'migration-workspace');
    const content = 'A fictional legacy conversation to migrate.';
    f.putPath(join(workspace, 'memory/observer-buffer.json'),
      JSON.stringify([{ role: 'user', timestamp: Date.UTC(2026, 4, 1), content }]));
    const receipt = join(f.base, 'migration-receipt');
    writeFileSync(join(hooks, 'memory-tools/observe.sh'), '#!/bin/bash\nif [ "$1" = --file ]; then cat "$2"; else cat; fi > "$FIXTURE_OBSERVE_RECEIPT"\n');
    const script = f.putPath(join(f.base, 'migrate.mjs'),
      `import ${JSON.stringify(join(hooks, 'hooks/io-observer/handler.js'))};\n`);
    ok(child(process.execPath, [script], { env: {
      ...legacy, EMBED_DRY_RUN: 'false', WORKSPACE_DIR: workspace, FIXTURE_OBSERVE_RECEIPT: receipt,
    } }));
    expect(readFileSync(receipt, 'utf8')).toContain(content);
    expect(readFileSync(journal, 'utf8')).not.toContain('unexpected-transcript-file');
  });

  it('keeps packaged late dispatches anchored after shell env loading', () => {
    const pack = extract('hooks');
    const tools = join(pack, 'memory-tools');
    const memory = join(f.base, 'silo', 'memory');
    f.putPath(join(memory, 'OBSERVATION-PROMPT.md'), 'Fixture prompt\n');
    f.putPath(join(memory, 'observer-state.json'), JSON.stringify({ reflectionTriggerThreshold: 1 }));
    const other = join(f.base, 'outside-tools');
    const marker = 'echo "outside late helper opened" >> "$PACKAGE_JOURNAL"';
    f.putPath(join(other, 'reflect.sh'), '#!/bin/bash\n' + marker + '\n');
    f.putPath(join(f.base, 'cli/index.js'), 'process.exitCode = 83;\n');
    writeFileSync(join(tools, 'build-context.sh'), '#!/bin/bash\ntrue\n');
    writeFileSync(join(tools, 'reflect.sh'),
      '#!/bin/bash\necho "packaged reflection opened" >> "$PACKAGE_JOURNAL"\n');
    const model = f.putPath(join(f.base, 'tool-bin/fixture-model'),
      '#!/bin/bash\ncat >/dev/null\nprintf "%s\\n" "<observations>Packaged observation</observations>"\n');
    chmodSync(model, 0o755);
    const envFile = f.putPath(join(f.base, 'observer.env'), 'SCRIPT_DIR="$FIXTURE_OTHER_TOOLS"\n');
    ok(shell(join(tools, 'observe.sh'), [], {
      input: 'A fictional observation.',
      env: { ...legacy, EMBED_DRY_RUN: 'false', MEMORY_DIR: memory, BRAIN_MODEL_CLI: 'fixture-model',
        AUTO_REFLECT: '1', BRAIN_ENV_FILE: envFile, FIXTURE_OTHER_TOOLS: other },
    }));
    const effects = readFileSync(journal, 'utf8');
    expect(effects).toContain('packaged reflection opened');
    expect(effects).not.toContain('outside late helper opened');
  });

  it('runs installed Claude hook entrypoints, PreCompact spawn and statusline', async () => {
    const pack = extract('claude-code', true);
    expect(ok(shell(join(pack, 'bin/user-prompt-submit.sh'), [], { input: '{}' }))).toContain('additionalContext');
    expect(JSON.parse(ok(shell(join(pack, 'bin/on-stop.sh'), [], { input: '{}' })))).toEqual({ suppressOutput: true });
    const compact = shell(join(pack, 'bin/on-pre-compact.sh'), [], { input: '{}', env: { ...legacy, EMBED_DRY_RUN: 'false', AGENT_NAME: 'finch' } });
    expect(JSON.parse(ok(compact))).toEqual({ suppressOutput: true });
    const args = [canonicalPackagePath(join(pack, 'cli/index.js')), 'index-messages', '--agent', 'finch'];
    expect(readFileSync(journal, 'utf8')).toContain(JSON.stringify(args));
    const completed = () => readFileSync(journal, 'utf8').split('\n').filter(line => line === '["index-exit",0]').length;
    await expect.poll(completed).toBe(1);
    const blockedLog = join(f.env.HOME!, '.the-brain/logs');
    rmSync(blockedLog, { recursive: true, force: true });
    f.putPath(blockedLog, 'occupied slot');
    const withoutLog = shell(join(pack, 'bin/on-pre-compact.sh'), [], { input: '{}', env: { ...legacy, EMBED_DRY_RUN: 'false', AGENT_NAME: 'finch' } });
    expect(JSON.parse(ok(withoutLog))).toEqual({ suppressOutput: true });
    expect(readFileSync(journal, 'utf8').split('\n').filter(line => line.startsWith('["spawn",')).map(line => JSON.parse(line).slice(2))).toContainEqual([args, 'ignore']);
    await expect.poll(completed).toBe(2);
    const bridge = join(env.TMPDIR!, 'claude-ctx-fixture-status.json');
    const untouched = f.putPath(join(f.base, 'bridge-decoy'), 'do not overwrite');
    symlinkSync(untouched, bridge);
    const statusline = child(join(pack, 'hooks/context-statusline.cjs'), [], {
      input: JSON.stringify({ session_id: 'fixture-status', model: { display_name: 'Fictional model' }, workspace: { current_dir: f.env.HOME }, context_window: { remaining_percentage: 60 } }),
      env: { AGENT_NAME: 'finch' },
    });
    expect(ok(statusline)).toMatch(/finch.*Fictional model.*~.*48%/);
    expect(readFileSync(untouched, 'utf8')).toBe('do not overwrite');
    expect(lstatSync(bridge).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(bridge, 'utf8')).session_id).toBe('fixture-status');
    expect(compare(pack, 'claude-code')).toEqual([]);
  });
});
