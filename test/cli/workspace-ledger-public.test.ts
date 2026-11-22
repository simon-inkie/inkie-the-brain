import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fictionalKey, ledgerRouteFixture } from '../workspace/workspace-ledger-route-fixture.js';
import { supported, workspaceRouteChild } from '../workspace/workspace-routes-fixture.js';

const provision = ['cli/index.ts', 'ledger', 'provision'];
const workspaceMutations = new Set(['create', 'mkdir', 'write', 'sync', 'link', 'rename', 'unlink']);
const unsupported = 'Unsupported workspace indexing arguments';
const noRoot = 'Workspace indexing requires an externally set WORKSPACE_ROOT';

describe.skipIf(!supported)('public workspace ledger CLI', () => {
  let s: ReturnType<typeof ledgerRouteFixture>;
  beforeEach(() => { s = ledgerRouteFixture(); });
  afterEach(() => { s.f.clean(); });

  it('prints a fresh canonical offline provision plan with no store, provider or filesystem mutations', () => {
    const before = s.snapshot(s.f.root);
    const child = s.child();
    const first = child.run(provision, { mode: 'provision-plan' });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stderr).toBe('');
    expect(JSON.parse(first.stdout)).toEqual({
      status: 'plan',
      workspaceId: s.ws.workspaceId,
      storeTarget: s.binding,
      ledgerPath: relative(s.f.root, s.ledger),
    });
    expect(child.run(provision, { mode: 'provision-plan' })).toEqual(first);
    expect(first.stdout).not.toContain(fictionalKey);
    for (const name of ['store', 'provider', 'runtime'] as const) expect(child.journal(name)).toEqual([]);
    expect(child.journal('effects').filter(({ operation }) => workspaceMutations.has(operation))).toEqual([]);
    expect(s.snapshot(s.f.root)).toEqual(before);
    expect(s.snapshot()).toBeNull();
  });

  it('allocates only the ledger on explicit provision apply using the read-only store fence', () => {
    const child = s.child();
    const result = child.run([...provision, '--apply'], { mode: 'provision' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ status: 'provisioned', ...s.empty });
    expect(s.ledgerBytes()).toBe(s.raw(s.empty));
    expect(lstatSync(s.ledger).mode & 0o777).toBe(0o600);
    expect(readdirSync(s.ws.indexDir)).toEqual([basename(s.ledger)]);
    expect(child.journal('store').map(({ operation }) => operation)).toEqual([
      'evaluate', 'construct', 'getCollections', 'getAliases',
    ]);
    expect(child.journal('provider')).toEqual([]);
    expect(child.journal('runtime')).toEqual([]);
    expect(readFileSync(s.points, 'utf8')).toBe('[]');
  });

  it.each([
    ['missing subcommand', ['ledger'], unsupported],
    ['unknown subcommand', ['ledger', 'other'], unsupported],
    ['unknown flag', ['ledger', 'provision', '--unknown'], unsupported],
    ['duplicate apply', ['ledger', 'provision', '--apply', '--apply'], unsupported],
    ['contradictory flags', ['ledger', 'provision', '--apply', '--plan'], unsupported],
    ['implicit apply', ['ledger', 'provision', 'apply'], unsupported],
    ['bare apply', ['--apply'], unsupported],
    ['provision spend', ['ledger', 'provision', '--spend'], unsupported],
    ['provision apply with spend', ['ledger', 'provision', '--apply', '--spend'], unsupported],
    ['standalone spend', ['--spend'], unsupported],
    ['standalone spend without caller root', ['--spend'], noRoot],
    ['plan without caller root', ['ledger', 'provision'], noRoot],
    ['apply without caller root', ['ledger', 'provision', '--apply'], noRoot],
  ] as const)('provision-route-refuses-before-import: %s', (_name, args, message) => {
    if (message === noRoot) s.f.putPath(s.envFile, `WORKSPACE_ROOT=${s.f.root}\n`);
    const before = s.snapshot(s.f.root);
    // The default loader mode traps any attempt to import the operator or legacy entrypoint.
    const child = workspaceRouteChild(s.f.base, {
      ...s.f.env,
      BRAIN_ENV_FILE: s.envFile,
      BRAIN_RUNTIME_CONFIG: 'runtime.json',
      WORKSPACE_ROOT: message === noRoot ? undefined : s.f.root,
    }, []);
    const result = child.run(['cli/index.ts', ...args]);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('Error: ' + message);
    for (const name of ['store', 'provider', 'runtime'] as const) expect(child.journal(name)).toEqual([]);
    expect(s.snapshot(s.f.root)).toEqual(before);
    expect(s.snapshot()).toBeNull();
  });
});
