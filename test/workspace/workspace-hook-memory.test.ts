import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixture, type Fixture } from './fixtures.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const loader = import.meta.resolve('tsx/esm');
const stopHook = 'adapters/claude-code/bin/on-stop.sh';
const compactHook = 'adapters/claude-code/bin/on-pre-compact.sh';
const agyHook = 'adapters/antigravity/bin/on-stop.sh';
const agyInject = 'adapters/antigravity/bin/pre-invocation.sh';
const agyTranscript = readFileSync(join(repo, 'test/fixtures/agy-workspace/transcript.jsonl'), 'utf8');

describe.runIf(process.platform === 'linux')('workspace CLI and runtime memory link', () => {
  let f: Fixture;
  let caller: string;
  let env: NodeJS.ProcessEnv;
  let transcript: string;
  let agyInput: string;

  beforeEach(() => {
    f = fixture();
    caller = join(f.base, 'separate process cwd');
    mkdirSync(caller);
    const tools = join(f.base, 'fixture tools');
    const bin = join(f.base, 'fixture bin');
    // The real shell entry scripts use npx for source hooks. Resolve their
    // pinned local loader from any cwd without asking npx to install anything.
    chmodSync(f.putPath(join(bin, 'npx'), [
      '#!/bin/bash',
      '[[ "$1" == --yes && "$2" == tsx && "$#" == 3 ]] || exit 97',
      'exec "$FIXTURE_NODE" --import "$FIXTURE_LOADER" "$3"',
      '',
    ].join('\n')), 0o755);
    f.putPath(join(tools, 'observe.sh'), '#!/bin/bash\ncat >/dev/null\n');
    f.putPath(join(tools, 'build-context.sh'), '#!/bin/bash\nprintf "%s\\n" "$MEMORY_DIR"\n');
    env = {
      ...f.env, PATH: bin + ':/usr/bin:/bin', FIXTURE_NODE: process.execPath,
      FIXTURE_LOADER: loader, BRAIN_TOOLS_DIR: tools, BRAIN_DEBUG: '1',
      EMBED_DRY_RUN: 'false',
    };
    transcript = f.putPath(join(f.base, 'claude.jsonl'), JSON.stringify({
      type: 'user', timestamp: '2026-06-01T13:30:00Z',
      message: { role: 'user', content: 'Synthetic evidence for the relocated hook.' },
    }) + '\n');
    agyInput = f.putPath(join(f.base, 'agy.jsonl'), agyTranscript);
  });

  afterEach(() => f?.clean());

  function cli(file: string, args: string[], cwd = caller) {
    return spawnSync(process.execPath, ['--import', loader, join(repo, file), ...args], {
      cwd, env, encoding: 'utf8', timeout: 10_000,
    });
  }

  function invoke(route: string, project: string, id: string) {
    const input = route === agyHook || route === agyInject
      ? { conversationId: id, workspacePaths: [project], transcriptPath: agyInput,
          terminationReason: 'USER_COMPLETED', fullyIdle: true }
      : { cwd: project, session_id: id, transcript_path: transcript };
    const result = spawnSync('/bin/bash', [join(repo, route)], {
      cwd: caller, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result;
  }

  function cursors(memory: string) {
    const path = join(memory, 'observer-pointers');
    return existsSync(path) ? readdirSync(path).sort() : [];
  }

  it('injects the generated workspace observation on an ordinary prompt within the configured cap', () => {
    const project = join(f.root, 'projects', 'default-prompt');
    f.putPath(join(project, '.the-brain', 'memory_root'), 'silos/finch/memory\n');
    f.putPath(join(f.memory, '..', 'MEMORY.md'), '<!-- IO_LIVE_START -->\n<!-- IO_LIVE_END -->\n');
    f.put('.brain-live.md', '<!-- IO_LIVE_START -->\n' + 'old '.repeat(100) +
      '\nNew observation for this workspace\n<!-- IO_LIVE_END -->\n');
    env.BRAIN_MAX_INJECTED_CHARS = '60';
    const result = invoke('adapters/claude-code/bin/user-prompt-submit.sh', project, 'prompt');
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain('New observation for this workspace');
    expect(context.split('\n').slice(2, -1).join('\n').length).toBeLessThanOrEqual(60);
  });

  it('routes Claude Stop to the agent selected by a declared workspace environment file', () => {
    const project = join(f.root, 'projects', 'unlinked');
    mkdirSync(project, { recursive: true });
    f.manifest.externalReadOnlyEnv.push('BRAIN_ENV_FILE');
    f.save();
    env.BRAIN_ENV_FILE = f.putPath(join(f.root, 'hook.env'), 'AGENT_NAME=finch\n');

    const result = invoke(stopHook, project, 'declared-agent');
    expect(result.stderr).toContain('fired=true');
    expect(cursors(f.memory)).toHaveLength(1);
    expect(cursors(join(f.root, 'silos', 'unlinked', 'memory'))).toEqual([]);
  });

  it('uses the scaffolded link in CLI, Claude Stop and PreCompact, and Antigravity Stop after moving the workspace', () => {
    const project = join(f.root, 'projects', 'org', 'nested repo');
    mkdirSync(project, { recursive: true });
    const init = cli('cli/index.ts', ['agent', 'init', 'finch', '--link', project]);
    expect(init.status, init.stderr).toBe(0);
    f.put('reflections/example.md', 'Unique linked memory context');
    expect(readFileSync(join(project, '.the-brain', 'memory_root'), 'utf8')).toBe('silos/finch/memory\n');

    const relocated = join(f.base, 'relocated workspace');
    renameSync(f.root, relocated);
    env.WORKSPACE_ROOT = relocated;
    const movedProject = join(relocated, 'projects', 'org', 'nested repo');
    const render = cli('cli/workspace-foundation.ts', ['render'], movedProject);
    expect(render.status, render.stderr).toBe(0);
    expect(render.stdout).toContain('Unique linked memory context');

    const decoy = join(caller, 'silos', 'finch', 'memory');
    mkdirSync(decoy, { recursive: true });
    const memory = join(relocated, 'silos', 'finch', 'memory');
    for (const [index, route] of [stopHook, compactHook, agyHook].entries()) {
      const result = invoke(route, movedProject, 'relocated-' + index);
      expect(result.stderr, route).toContain('fired=true');
      expect(cursors(memory), route).toHaveLength(index + 1);
      expect(cursors(decoy), route).toEqual([]);
    }
    const injection = JSON.parse(invoke(agyInject, movedProject, 'relocated-inject').stdout);
    expect(injection.injectSteps[0].ephemeralMessage).toContain(memory);
    expect(existsSync(join(decoy, 'inject-cache'))).toBe(false);
  }, 20_000);

  it('refuses an aliased external destination in every route without falling through to a valid memory override', () => {
    const outside = join(f.base, 'external', 'memory');
    const project = join(f.root, 'projects', 'org', 'nested repo');
    const pointer = f.putPath(join(project, '.the-brain', 'memory_root'), 'silos/escaped/memory\n');
    mkdirSync(outside, { recursive: true });
    f.put('reflections/example.md', 'Unselected lower-tier context');
    symlinkSync(join(f.base, 'external'), join(f.root, 'silos', 'escaped'));
    env.BRAIN_MEMORY_DIR = 'silos/finch/memory';
    const render = cli('cli/workspace-foundation.ts', ['render'], project);
    expect(render.status).toBe(2);
    expect(render.stdout).toBe('');
    expect(render.stderr).toContain('WRITE_OUTSIDE_WORKSPACE');

    for (const route of [stopHook, compactHook, agyHook]) {
      const refused = invoke(route, project, 'refuse');
      expect(refused.stderr, route).toContain('WRITE_OUTSIDE_WORKSPACE');
    }
    expect(JSON.parse(invoke(agyInject, project, 'refuse').stdout)).toEqual({ injectSteps: [] });
    expect(readFileSync(pointer, 'utf8')).toBe('silos/escaped/memory\n');
    expect(cursors(f.memory)).toEqual([]);
    expect(cursors(outside)).toEqual([]);
  }, 20_000);

  it('keeps legacy pointers relative to the hook process cwd without explicit workspace selection', () => {
    delete env.WORKSPACE_ROOT;
    const project = join(f.base, 'legacy-project');
    f.putPath(join(project, '.the-brain', 'memory_root'), 'legacy-memory\n');
    env.BRAIN_ENV_FILE = f.putPath(join(f.base, 'legacy.env'), 'WORKSPACE_ROOT=' + f.root + '\n');
    const legacyMemory = join(caller, 'legacy-memory');
    mkdirSync(legacyMemory);
    const result = invoke(stopHook, project, 'legacy');
    expect(result.stderr).toContain('fired=true');
    expect(cursors(legacyMemory)).toHaveLength(1);
  });

  it('keeps the legacy cursor and skips the observer when observations is a symlink', () => {
    delete env.WORKSPACE_ROOT;
    const project = join(f.base, 'legacy-project');
    f.putPath(join(project, '.the-brain', 'memory_root'), 'legacy-memory\n');
    const legacyMemory = join(caller, 'legacy-memory');
    const alreadyObserved = readFileSync(transcript, 'utf8');
    f.putPath(transcript, alreadyObserved + alreadyObserved);
    const cursor = JSON.stringify({
      sessionKey: 'cc:legacy-refused',
      sessionId: 'legacy-refused',
      transcriptPath: transcript,
      lastObservedOffset: Buffer.byteLength(alreadyObserved),
      lastObservedTimestamp: '2026-06-01T13:30:00Z',
      messagesSinceLastObservation: 0,
      charsSinceLastObservation: 0,
    });
    const cursorPath = f.putPath(join(legacyMemory, 'observer-pointers', 'cc-legacy-refused.json'), cursor);
    const observationTarget = join(f.base, 'observation-target');
    mkdirSync(observationTarget);
    symlinkSync(observationTarget, join(legacyMemory, 'observations'));
    const marker = join(f.base, 'observer-started');
    env.FIXTURE_OBSERVER_MARKER = marker;
    f.putPath(join(env.BRAIN_TOOLS_DIR!, 'observe.sh'), '#!/bin/bash\ntouch "$FIXTURE_OBSERVER_MARKER"\ncat >/dev/null\n');

    const result = invoke(compactHook, project, 'legacy-refused');

    expect(result.stderr).toContain('fired=false reason=observations must be a real directory');
    expect(readFileSync(cursorPath, 'utf8')).toBe(cursor);
    expect(existsSync(marker)).toBe(false);
  });
});
