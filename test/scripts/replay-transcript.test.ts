import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { fixture } from '../workspace/fixtures.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));

it.runIf(process.platform === 'linux')('replays the first observation into a fresh workspace silo', () => {
  const f = fixture();
  try {
    const bin = join(f.base, 'bin');
    const transcript = f.putPath(join(f.base, 'transcript.jsonl'), JSON.stringify({
      type: 'user', timestamp: '2026-01-01T12:00:00Z',
      message: { role: 'user', content: 'Synthetic conversation for a first replay.' },
    }) + '\n');
    const modelInput = join(f.base, 'model-input');
    chmodSync(f.putPath(join(bin, 'fixture-replay-model'), [
      '#!/bin/bash',
      'cat > "$FIXTURE_MODEL_INPUT"',
      'echo "<observations>Synthetic observation</observations>"',
      '',
    ].join('\n')), 0o700);
    // The real observer schedules indexing and cross-linking through npx.
    chmodSync(f.putPath(join(bin, 'npx'), '#!/bin/bash\nexit 0\n'), 0o700);

    const replay = (...args: string[]) => spawnSync(process.execPath, [
      '--import', 'tsx', 'scripts/replay-transcript.ts', '--transcript', transcript,
      '--memory', f.memory, ...args,
    ], {
      cwd: repo, encoding: 'utf8', timeout: 10_000,
      env: {
        ...f.env, PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter),
        BRAIN_MODEL_CLI: 'fixture-replay-model', FIXTURE_MODEL_INPUT: modelInput,
      },
    });

    const dry = replay('--dry-run');
    expect(dry.status, dry.stderr).toBe(0);
    expect(existsSync(join(f.root, 'silos'))).toBe(false);
    expect(existsSync(modelInput)).toBe(false);

    const run = replay();
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout, run.stderr).toContain('1 ok / 0 failed / 1 total');
    expect(readFileSync(modelInput, 'utf8')).toContain('Synthetic conversation for a first replay.');
    const observations = join(f.memory, 'observations');
    const notes = readdirSync(observations);
    expect(notes).toHaveLength(1);
    expect(readFileSync(join(observations, notes[0]), 'utf8')).toContain('Synthetic observation');
  } finally {
    f.clean();
  }
}, 15_000);

it.runIf(process.platform === 'linux')('refuses a workspace replay through an in-silo alias without writing', () => {
  const f = fixture();
  try {
    const transcript = f.putPath(join(f.base, 'transcript.jsonl'), JSON.stringify({
      type: 'user', timestamp: '2026-01-01T12:00:00Z',
      message: { role: 'user', content: 'Synthetic conversation for replay.' },
    }) + '\n');
    mkdirSync(f.memory, { recursive: true });
    const alias = join(dirname(f.memory), 'memory-alias');
    symlinkSync(f.memory, alias, 'dir');
    const before = readdirSync(f.base, { recursive: true }).sort();

    const result = spawnSync(process.execPath, [
      '--import', 'tsx', 'scripts/replay-transcript.ts', '--transcript', transcript,
      '--memory', alias,
    ], {
      cwd: repo, encoding: 'utf8', timeout: 10_000,
      env: { ...f.env, PATH: process.env.PATH, BRAIN_MODEL_CLI: '/bin/false' },
    });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('WorkspaceError: [workspace] WORKSPACE_IDENTITY_CHANGED: replay memory path is an alias');
    expect(readdirSync(f.base, { recursive: true }).sort()).toEqual(before);
  } finally {
    f.clean();
  }
}, 15_000);
