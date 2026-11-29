import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/blue-green-swap.sh', import.meta.url));

function swap(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-swap-'));
  const calls = join(dir, 'calls');
  try {
    writeFileSync(join(dir, 'curl'), `#!/bin/bash
printf '%s\\n' "$*" >> "$FIXTURE_CALLS"
printf '%s\\n' '{"status":"ok","result":{"count":5}}'
`, { mode: 0o700 });
    const result = spawnSync('/bin/bash', [script, ...args], {
      encoding: 'utf8',
      env: { PATH: dir + ':' + process.env.PATH, QDRANT_API_KEY: 'fixture-key',
        QDRANT_URL: 'https://store.fixture.invalid', FIXTURE_CALLS: calls },
    });
    return { ...result, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

it.each([false, true])('refuses a same-name cutover before contacting the store (confirm=%s)', confirm => {
  const { status, stderr, calls } = swap(['--new', 'io-messages', ...(confirm ? ['--confirm'] : [])]);
  expect(status).toBe(2);
  expect(stderr).toContain('must name different collections');
  expect(calls).toBe('');
});

it('retains the verified cutover path for distinct names', () => {
  const { status, calls } = swap(['--new', 'io-messages-v2', '--confirm']);
  expect(status).toBe(0);
  expect(calls.match(/-X DELETE/g)).toHaveLength(1);
  expect(calls.match(/-X POST/g)).toHaveLength(1);
});
