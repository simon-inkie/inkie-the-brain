import {
  accessSync, chmodSync, constants, existsSync, lstatSync, readFileSync, readdirSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  apply, collections, fictionalKey, ledgerRouteFixture, providerOrder, qdrantUrl, reindex,
} from '../workspace/workspace-ledger-route-fixture.js';
import { supported } from '../workspace/workspace-routes-fixture.js';

type Fixture = ReturnType<typeof ledgerRouteFixture>;
type Child = ReturnType<Fixture['child']>;
type Result = ReturnType<Child['run']>;
const fixtures: Fixture[] = [];
const paid = [...reindex, '--spend'];
const publicApply = ['cli/index.ts', 'ledger', 'provision', '--apply'];
const workspaceMutations = new Set(['create', 'mkdir', 'write', 'sync', 'link', 'rename', 'unlink']);
const allocationBytes = (s: Fixture) => s.raw(s.empty);

function setup() {
  const s = ledgerRouteFixture();
  fixtures.push(s);
  return s;
}
afterEach(() => { for (const s of fixtures.splice(0)) s.f.clean(); });

function output(result: Result) {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout);
}
function refusal(result: Result, diagnostic: string) {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(diagnostic);
}
function quiet(child: Child) {
  expect(child.journal('provider')).toEqual([]);
  expect(child.journal('store').filter(({ operation }) => ![
    'evaluate', 'construct', 'getCollections', 'getAliases', 'scroll',
  ].includes(operation))).toEqual([]);
}
function expectAlloc(s: Fixture) {
  expect(s.ledgerBytes()).toBe(allocationBytes(s));
  expect(lstatSync(s.ledger).mode & 0o777).toBe(0o600);
  expect(readdirSync(s.ws.indexDir)).toEqual([basename(s.ledger)]);
}
function totals(days: Fixture['empty']['days']) {
  return Object.values(days).reduce((sum, item) => ({
    calls: sum.calls + item.calls, tokens: sum.tokens + item.tokens, costUsd: sum.costUsd + item.costUsd,
  }), { calls: 0, tokens: 0, costUsd: 0 });
}
function expectSpend(s: Fixture, calls: number, tokens: number) {
  const ledger = s.readLedger();
  expect({ ...ledger, days: {} }).toEqual(s.empty);
  expect(totals(ledger.days)).toEqual({ calls, tokens, costUsd: tokens * 0.125 });
  expect(s.ledgerBytes()).not.toContain(fictionalKey);
}
function allocated(s: Fixture) {
  const child = s.child();
  expect(output(child.run(publicApply, { mode: 'provision' }))).toEqual({ status: 'provisioned', ...s.empty });
  expectAlloc(s);
  quiet(child);
  return child;
}
async function waitForRead(child: Child, running: ReturnType<Child['start']>) {
  const deadline = performance.now() + 4000;
  while (!child.journal('effects').some(({ operation }) => operation === 'target-read')) {
    if (performance.now() >= deadline || running.child.exitCode !== null)
      throw new Error('Provision child did not reach the target-read latch');
    await delay(10);
  }
}

describe.skipIf(!supported)('workspace ledger operator and reindex CLI', () => {
  it('writer-before-reservation and stage-and-directory-sync journal the durable create-only protocol', () => {
    const s = setup();
    const child = allocated(s);
    expect(child.journal('store')).toEqual([
      { operation: 'evaluate' },
      { operation: 'construct', url: 'https://store.fixture.invalid', prefix: '/base', port: 443, apiKey: fictionalKey },
      { operation: 'getCollections', writer: true, reservation: false },
      { operation: 'getAliases' },
    ]);
    const events = child.journal('effects');
    const stage = events.find(({ operation, name }) => operation === 'create' && name?.startsWith('.workspace-'));
    expect(stage).toMatchObject({ inode: lstatSync(s.ledger).ino, mode: 0o600 });
    expect(stage.flags & (constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW)).toBe(
      constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    );
    expect(events.filter(({ operation, name, published }) =>
      operation === 'target-read' || operation === 'create' ||
      ['write', 'sync', 'unlink'].includes(operation) && name === stage.name ||
      operation === 'link' || operation === 'sync' && name === 'index' && published ||
      operation === 'unlink' && [basename(s.writer), basename(s.reservation)].includes(name),
    ).map(({ operation, name }) => [operation, name])).toEqual([
      ['create', basename(s.writer)], ['target-read', undefined], ['create', basename(s.reservation)],
      ['create', stage.name], ['write', stage.name], ['sync', stage.name], ['link', basename(s.ledger)],
      ['unlink', stage.name], ['sync', 'index'], ['unlink', basename(s.reservation)],
      ['sync', 'index'], ['unlink', basename(s.writer)], ['sync', 'index'],
    ]);
    expect(events.find(({ operation }) => operation === 'link').source).toBe(join(s.ws.indexDir, stage.name));
    const registryReads = events.flatMap(({ operation, name }, index) =>
      operation === 'open' && name === 'runtime.json' ? [index] : []);
    const position = (operation: string, name?: string) => events.findIndex(entry =>
      entry.operation === operation && (name === undefined || entry.name === name));
    expect(registryReads.some(read => read > position('create', basename(s.writer)) && read < position('target-read'))).toBe(true);
    expect(registryReads.some(read => read > position('target-read') && read < position('create', basename(s.reservation)))).toBe(true);
  });

  it('credential-excluded-from-binding and caps-and-reserve-before-provider preserve exact accumulated paid reservations', () => {
    const s = setup();
    allocated(s);
    expect(s.ledgerBytes()).not.toContain(fictionalKey);
    const first = s.child();
    expect(output(first.run(paid, { mode: 'apply' }))).toMatchObject({ status: 'complete' });
    expect(first.journal('store').filter(({ operation }) => operation === 'construct')).toEqual([
      { operation: 'construct', url: 'https://store.fixture.invalid', prefix: '/base', port: 443, apiKey: fictionalKey },
    ]);
    expect(first.journal('store').filter(({ operation }) => operation === 'upsert')).toHaveLength(1);
    const events = first.journal('effects');
    const replacement = events.findIndex(({ operation, name }) => operation === 'rename' && name === basename(s.ledger));
    const evaluate = events.findIndex(({ operation }) => operation === 'provider-evaluate');
    expect(replacement).toBeGreaterThan(-1);
    expect(events.slice(replacement + 1, evaluate)).toContainEqual({ operation: 'sync', name: 'index', published: false });
    const journal = first.journal('provider');
    expect(journal.map(({ operation }) => operation)).toEqual(providerOrder);
    for (const entry of journal)
      expect({ ...totals(entry.days), writer: entry.writer, reservation: entry.reservation })
        .toEqual({ calls: 1, tokens: 1, costUsd: 0.125, writer: true, reservation: false });
    expect(journal[2]).toMatchObject({ input: 'Seed', task: 'RETRIEVAL_DOCUMENT' });
    expectSpend(s, 1, 1);

    s.note('b', 'Bad unit');
    const beforeFailure = s.snapshot()!;
    const storeBefore = readFileSync(s.points, 'utf8');
    const failure = s.child();
    refusal(failure.run(paid, { mode: 'apply', env: { FIXTURE_PROVIDER: 'settled-invalid' } }), 'WORKSPACE_VECTOR_INVALID');
    expect(failure.journal('provider').map(({ operation }) => operation)).toEqual(providerOrder);
    expect(totals(failure.journal('provider')[2].days)).toEqual({ calls: 2, tokens: 3, costUsd: 0.375 });
    expect(failure.journal('store').filter(({ operation }) => operation === 'upsert')).toEqual([]);
    expect(readFileSync(s.points, 'utf8')).toBe(storeBefore);
    expect({ ...s.snapshot(), [basename(s.ledger)]: beforeFailure[basename(s.ledger)] }).toEqual(beforeFailure);
    expectSpend(s, 2, 3);

    const retry = s.child();
    expect(output(retry.run(paid, { mode: 'apply' }))).toMatchObject({ status: 'complete' });
    expect(retry.journal('provider').filter(({ operation }) => operation === 'embed')).toMatchObject([{ input: 'Bad unit' }]);
    expectSpend(s, 3, 5);
    const complete = s.snapshot();
    const repeat = s.child();
    expect(output(repeat.run(paid, { mode: 'apply' }))).toMatchObject({ status: 'complete' });
    quiet(repeat);
    expect(s.snapshot()).toEqual(complete);
  }, 15000);

  it.each(['valid', 'corrupt', 'foreign', 'nonregular', 'symlink'])(
    'create-only-destination preserves an existing %s destination inode and contents', kind => {
      const s = setup();
      const sentinel = s.f.putPath(join(s.f.base, 'sentinel'), 'preserve this file');
      if (kind === 'nonregular' || kind === 'symlink') {
        s.f.putPath(join(s.ws.indexDir, 'sentinel'), 'preserve this neighbour');
        if (kind === 'nonregular') s.f.putPath(join(s.ledger, 'entry'), 'preserve this directory');
        else symlinkSync(sentinel, s.ledger);
      } else if (kind === 'corrupt') s.f.putPath(s.ledger, '{');
      else if (kind === 'foreign') s.seed({ ...s.empty, workspaceId: '22222222-2222-2222-2222-222222222222' });
      else s.seed();
      const before = s.snapshot();
      const child = s.child();
      refusal(child.run(apply, { mode: 'provision' }), 'WORKSPACE_DESTINATION_EXISTS');
      expect(s.snapshot()).toEqual(before);
      expect(readFileSync(sentinel, 'utf8')).toBe('preserve this file');
      expect(child.journal('effects').some(({ operation, name }) =>
        operation === 'link' || operation === 'create' && name.startsWith('.workspace-'))).toBe(false);
      quiet(child);
    },
  );

  it('create-only-destination preserves a ledger arriving at the link syscall', () => {
    const s = setup();
    const child = s.child();
    refusal(child.run(apply, { mode: 'provision', env: { FIXTURE_FAULT: 'appearing-destination' } }),
      'WORKSPACE_DESTINATION_EXISTS');
    const arrival = child.journal('effects').find(({ operation }) => operation === 'destination-arrived');
    expect(lstatSync(s.ledger).ino).toBe(arrival.inode);
    expect(s.ledgerBytes()).toBe('arriving ledger bytes');
    expect(readdirSync(s.ws.indexDir)).toEqual([basename(s.ledger)]);
    quiet(child);
  });

  it.each(['stage-sync', 'link'])('refuses unsupported %s with no allocation and cleans up its owned stage', fault => {
    const s = setup();
    const child = s.child();
    refusal(child.run(apply, { mode: 'provision', env: { FIXTURE_FAULT: fault } }), 'EOPNOTSUPP');
    expect(s.snapshot()).toEqual({});
    const events = child.journal('effects');
    expect(events.find(({ operation, name }) => operation === 'unlink' && name.startsWith('.workspace-'))).toBeDefined();
    expect(events.some(({ operation }) => operation === 'link')).toBe(fault === 'link');
    quiet(child);
    allocated(s);
  });

  it.each([
    ['stage-before-link', 'staging name no longer identifies the owned file', false],
    ['stage-after-link', 'WORKSPACE_WRITE_UNCERTAIN', true],
  ] as const)('owned-stage-cleanup preserves the substituted inode at %s', (fault, diagnostic, published) => {
    const s = setup();
    const child = s.child();
    refusal(child.run(apply, { mode: 'provision', env: { FIXTURE_FAULT: fault } }), diagnostic);
    const change = child.journal('effects').find(({ operation }) => operation === 'replace-stage');
    const stage = join(s.ws.indexDir, change.name);
    expect(lstatSync(stage).ino).toBe(change.inode);
    expect(readFileSync(stage, 'utf8')).toBe('foreign stage bytes');
    expect(readFileSync(join(s.ws.indexDir, 'displaced-stage'), 'utf8')).toBe(allocationBytes(s));
    expect(existsSync(s.ledger)).toBe(published);
    expect(existsSync(s.writer)).toBe(published);
    expect(existsSync(s.reservation)).toBe(published);
    if (published) expect(s.ledgerBytes()).toBe(allocationBytes(s));
    quiet(child);
  });

  it('uncertain-publication-refuses-retry and keeps the original inode, bytes and lock receipts', () => {
    const s = setup();
    const child = s.child();
    refusal(child.run(apply, { mode: 'provision', env: { FIXTURE_FAULT: 'directory-sync' } }), 'WORKSPACE_WRITE_UNCERTAIN');
    expect(s.ledgerBytes()).toBe(allocationBytes(s));
    const before = s.snapshot();
    expect(Object.keys(before!).sort()).toEqual([s.ledger, s.writer, s.reservation].map(path => basename(path)).sort());
    const retry = s.child();
    refusal(retry.run(apply, { mode: 'provision' }), 'WORKSPACE_LOCK_BUSY');
    expect(retry.journal('store')).toEqual([]);
    expect(s.snapshot()).toEqual(before);
    quiet(child);
    quiet(retry);
  });

  it('writer-before-reservation makes a contending provision refuse before target reads', async () => {
    const s = setup();
    const winner = s.child();
    const running = winner.start(apply, { mode: 'provision', env: { FIXTURE_PAUSE: 'true' } });
    try {
      await waitForRead(winner, running);
      const before = s.snapshot();
      expect(Object.keys(before!)).toEqual([basename(s.writer)]);
      const contender = s.child();
      refusal(contender.run(apply, { mode: 'provision' }), 'WORKSPACE_LOCK_BUSY');
      expect(contender.journal('store')).toEqual([]);
      expect(s.snapshot()).toEqual(before);
      quiet(contender);
      winner.release();
      expect(output(await running.done)).toEqual({ status: 'provisioned', ...s.empty });
      expectAlloc(s);
      quiet(winner);
    } finally {
      winner.release();
      await running.done;
    }
  }, 12000);

  it.each(['registry', 'endpoint'] as const)('revalidates changed %s after the read-only fence', async kind => {
    const s = setup();
    const child = s.child();
    const running = child.start(publicApply, { mode: 'provision', env: { FIXTURE_PAUSE: 'true' } });
    try {
      await waitForRead(child, running);
      if (kind === 'registry') s.setRegistry('fixture-other');
      else writeFileSync(s.envFile, 'QDRANT_URL=https://another.fixture.invalid/base\nQDRANT_API_KEY=' + fictionalKey + '\n');
      child.release();
      refusal(await running.done, 'Workspace store inputs changed during ledger provision');
      expect(s.snapshot()).toEqual({});
      quiet(child);
    } finally {
      child.release();
      await running.done;
    }
  }, 12000);

  it.each([
    ['missing', [collections[0]], [], 'ambiguous or missing collection fixture-zulu'],
    ['aliased', [collections[0]], [{ alias_name: collections[1], collection_name: collections[0] }], 'collection fixture-zulu is an alias'],
    ['ambiguous', collections, [{ alias_name: collections[1], collection_name: collections[0] }], 'ambiguous or missing collection fixture-zulu'],
  ] as const)('all-targets-concrete refuses the %s later target before taking the reservation lock',
    (_kind, concrete, aliases, diagnostic) => {
      const s = setup();
      const child = s.child();
      refusal(child.run(apply, { mode: 'provision', env: {
        FIXTURE_COLLECTIONS: JSON.stringify(concrete), FIXTURE_ALIASES: JSON.stringify(aliases),
      } }), diagnostic);
      expect(child.journal('store').map(({ operation }) => operation)).toEqual([
        'evaluate', 'construct', 'getCollections', 'getAliases',
      ]);
      expect(child.journal('effects').filter(({ operation }) => operation === 'create').map(({ name }) => name))
        .toEqual([basename(s.writer)]);
      expect(s.snapshot()).toEqual({});
      quiet(child);
    },
  );

  it.each(['legacy', 'empty'] as const)('all-targets-concrete rejects the %s registry before store import', kind => {
    const s = setup();
    if (kind === 'legacy') s.setRegistry('brain-vault');
    else writeFileSync(s.runtime, '{"schemaVersion":1}');
    const child = s.child();
    refusal(child.run(apply, { mode: 'provision' }), kind === 'legacy' ? 'Invalid workspace runtime configuration' : 'no enabled collections');
    expect(child.journal('store')).toEqual([]);
    expect(existsSync(s.ledger)).toBe(false);
    quiet(child);
  });

  it('only-explicit-provision-allocates leaves ledger absent in actual reindex and watcher routes', () => {
    const s = setup();
    const child = s.child();
    expect(output(child.run(['cli/index.ts', 'reindex']))).toMatchObject({ workspaceId: s.ws.workspaceId });
    expect(output(child.run(reindex, { mode: 'apply' }))).toMatchObject({
      status: 'partial', sources: [{ status: 'spend-required' }],
    });
    refusal(child.run(paid, { mode: 'apply' }), 'WORKSPACE_LEDGER_MISSING');
    refusal(child.run(['daemon/watcher.ts', '--apply', '--spend'], { mode: 'apply' }), 'WORKSPACE_LEDGER_MISSING');
    expect(s.snapshot()).toBeNull();
    quiet(child);
  });

  it('refuses an all-reuse spend request with a bad ledger before store or paid imports', () => {
    const s = setup();
    s.seed();
    expect(output(s.child().run(paid, { mode: 'apply' }))).toMatchObject({ status: 'complete' });
    s.f.putPath(s.ledger, '{');
    const before = s.snapshot();
    const stored = readFileSync(s.points, 'utf8');
    const child = s.child();
    refusal(child.run(paid, { mode: 'apply' }), 'WORKSPACE_LEDGER_INVALID');
    expect(child.journal('store')).toEqual([]);
    quiet(child);
    expect(s.snapshot()).toEqual(before);
    expect(readFileSync(s.points, 'utf8')).toBe(stored);
  });

  it('dry-run and denied spend leave provider, store and durable state untouched', () => {
    const s = setup();
    s.seed();
    const before = s.snapshot();
    const child = s.child();
    expect(output(child.run(paid, { mode: 'dry-run', env: { EMBED_DRY_RUN: 'true' } }))).toEqual({ status: 'dry-run', sources: [] });
    expect(child.journal('store')).toEqual([]);
    expect(child.journal('effects').filter(({ operation }) => workspaceMutations.has(operation))).toEqual([]);
    expect(output(child.run(reindex, { mode: 'apply' }))).toMatchObject({
      status: 'partial', sources: [{ status: 'spend-required' }],
    });
    quiet(child);
    expect(s.snapshot()).toEqual(before);
    expect(readFileSync(s.points, 'utf8')).toBe('[]');
  });

  it.each(['0.125', '0.0625'])('caps-and-reserve-before-provider refuses a reservation at or above hard cap %s', cap => {
    const s = setup();
    s.seed();
    const before = s.snapshot();
    const child = s.child();
    expect(output(child.run(paid, { mode: 'apply', env: { EMBED_DAILY_HARD_CAP_USD: cap } }))).toMatchObject({
      status: 'partial', sources: [{ status: 'hard-cap' }],
    });
    quiet(child);
    expect(s.snapshot()).toEqual(before);
    expect(readFileSync(s.points, 'utf8')).toBe('[]');
  });

  it.each([
    ['EMBED_DAILY_HARD_CAP_USD', '0x20'],
    ['EMBED_DAILY_HARD_CAP_USD', '1e999'],
    ['EMBED_DAILY_BUDGET_USD', '0'],
    ['MAX_EMBEDS_PER_TICK', '9007199254740992'],
  ])('caps-and-reserve-before-provider rejects invalid %s=%s before store import', (key, value) => {
    const s = setup();
    s.seed();
    const before = s.snapshot();
    const child = s.child();
    refusal(child.run(paid, { mode: 'apply', env: { [key]: value } }), 'WORKSPACE_SPEND_CAP_INVALID');
    expect(child.journal('store')).toEqual([]);
    quiet(child);
    expect(s.snapshot()).toEqual(before);
  });

  it.each([
    { GEMINI_API_KEY: '' },
    { GEMINI_API_KEY: 'fixture-key\n' },
    { GEMINI_API_KEY: 'fixture-☃' },
    { EMBED_PROVIDER: 'openai', EMBED_MODEL: 'fixture', EMBED_API_KEY: 'fixture\r\nkey' },
    { EMBED_PROVIDER: 'not-a-provider' },
    { EMBED_PROVIDER: 'openai', EMBED_MODEL: '' },
    { EMBED_PROVIDER: 'openai', EMBED_MODEL: 'fixture', EMBED_BASE_URL: 'invalid' },
  ])('refuses invalid local provider configuration before reserving and releases the writer (%j)', env => {
    const s = setup();
    allocated(s);
    const child = s.child();
    refusal(child.run(paid, { mode: 'apply', env }), 'WORKSPACE_PROVIDER_INVALID');
    quiet(child);
    expectAlloc(s);
    expect(output(s.child().run(paid, { mode: 'apply' })).status).toBe('complete');
  });

  it.each([
    { EMBED_MODEL: '' },
    { EMBED_PROVIDER: 'openai', EMBED_MODEL: 'fixture', EMBED_BASE_URL: '' },
  ])('accepts an explicitly blank provider default before reserving (%j)', env => {
    const s = setup();
    allocated(s);
    const child = s.child();
    expect(output(child.run(paid, { mode: 'apply', env })).status).toBe('complete');
    expect(child.journal('provider').map(({ operation }) => operation)).toEqual(providerOrder);
    expectSpend(s, 1, 1);
  });

  it('retains the writer and incurred reservation across unknown provider settlement and a busy retry', () => {
    const s = setup();
    s.seed();
    const child = s.child();
    refusal(child.run(paid, { mode: 'apply', env: { FIXTURE_PROVIDER: 'unknown' } }), 'WORKSPACE_WRITE_UNCERTAIN');
    expect(child.journal('provider').map(({ operation }) => operation)).toEqual(providerOrder);
    expect(child.journal('store').filter(({ operation }) => operation === 'upsert')).toEqual([]);
    expect(existsSync(s.writer)).toBe(true);
    expect(existsSync(s.reservation)).toBe(false);
    expectSpend(s, 1, 1);
    const before = s.snapshot();
    const retry = s.child();
    refusal(retry.run(paid, { mode: 'apply' }), 'WORKSPACE_LOCK_BUSY');
    quiet(retry);
    expect(s.snapshot()).toEqual(before);
    expect(readFileSync(s.points, 'utf8')).toBe('[]');
  });
});

const validBucket = { tokens: 2, calls: 1, costUsd: 0.25 };
const validDay = '2024-02-29';
type ValidLedger = Fixture['empty'];
const invalid: ReadonlyArray<readonly [string, (item: ValidLedger) => unknown, string?]> = [
  ['unsupported version', (item: ValidLedger) => ({ ...item, schemaVersion: 2 })],
  ['extra top-level key', (item: ValidLedger) => ({ ...item, extra: true })],
  ['days array', (item: ValidLedger) => ({ ...item, days: [] })],
  ['date syntax', (item: ValidLedger) => ({ ...item, days: { '2024-2-29': validBucket } })],
  ['impossible UTC date', (item: ValidLedger) => ({ ...item, days: { '2025-02-29': validBucket } })],
  ['extra bucket key', (item: ValidLedger) => ({ ...item, days: { [validDay]: { ...validBucket, excess: true } } })],
  ['fractional tokens', (item: ValidLedger) => ({ ...item, days: { [validDay]: { ...validBucket, tokens: 0.5 } } })],
  ['negative calls', (item: ValidLedger) => ({ ...item, days: { [validDay]: { ...validBucket, calls: -1 } } })],
  ['unsafe integer calls', (item: ValidLedger) => ({ ...item, days: { [validDay]: { ...validBucket, calls: 2 ** 53 } } })],
  ['negative cost', (item: ValidLedger) => ({ ...item, days: { [validDay]: { ...validBucket, costUsd: -0.25 } } })],
  ['nonfinite cost', (item: ValidLedger) => JSON.stringify({ ...item, days: { [validDay]: validBucket } }).replace('0.25', '1e309')],
  ['foreign workspace', (item: ValidLedger) => ({ ...item, workspaceId: '22222222-2222-2222-2222-222222222222' }), 'WORKSPACE_LEDGER_BINDING_MISMATCH'],
  ['misbound collection', (item: ValidLedger) => ({ ...item, storeTarget: { qdrantUrl, collections: [collections[0]] } }), 'WORKSPACE_LEDGER_BINDING_MISMATCH'],
];

describe.skipIf(!supported)('workspace ledger validation at the paid CLI boundary', () => {
  it.each(invalid.map(([kind, revise, code]) => [kind, revise, code ?? 'WORKSPACE_LEDGER_INVALID'] as const))(
    'ledger-shape-date-permission rejects %s without paid evaluation or mutation',
    (_kind, revise, code) => {
      const s = setup();
      const value = revise(s.empty);
      if (typeof value === 'string') s.f.putPath(s.ledger, value);
      else s.seed(value);
      const before = s.snapshot();
      const child = s.child();
      refusal(child.run(paid, { mode: 'apply' }), code);
      expect(child.journal('store')).toEqual([]);
      quiet(child);
      expect(s.snapshot()).toEqual(before);
    },
  );

  it.each([
    ['nonregular', 'WORKSPACE_FILE_TYPE'],
    ['symlink', 'WORKSPACE_LEDGER_PATH_INVALID'],
  ] as const)('ledger-shape-date-permission rejects a %s destination for paid work', (kind, code) => {
    const s = setup();
    const sentinel = s.f.putPath(join(s.ws.indexDir, 'sentinel'), allocationBytes(s));
    if (kind === 'symlink') symlinkSync(sentinel, s.ledger);
    else s.f.putPath(join(s.ledger, 'entry'), 'preserve this directory');
    const before = s.snapshot();
    const child = s.child();
    refusal(child.run(paid, { mode: 'apply' }), code);
    expect(child.journal('store')).toEqual([]);
    quiet(child);
    expect(s.snapshot()).toEqual(before);
  });

  it.skipIf(process.geteuid?.() === 0).each([
    ['cannot read', 0o200, 'EACCES', ['open-failed']],
    ['can read but cannot write (0444)', 0o444, 'WORKSPACE_LEDGER_READ_ONLY', ['open', 'open']],
    ['can read but cannot open writable', 0o422, 'WORKSPACE_LEDGER_READ_ONLY', ['open', 'open', 'open-failed']],
  ] as const)('ledger-shape-date-permission distinguishes %s under a non-root identity', (kind, mode, code, operations) => {
    const s = setup();
    s.seed();
    chmodSync(s.ledger, mode);
    const before = s.snapshot();
    if (kind === 'cannot read') {
      expect(() => accessSync(s.ledger, constants.R_OK)).toThrow('EACCES');
      accessSync(s.ledger, constants.W_OK);
    } else {
      accessSync(s.ledger, constants.R_OK);
      expect(() => accessSync(s.ledger, constants.W_OK)).toThrow('EACCES');
    }
    const child = s.child();
    refusal(child.run(paid, { mode: 'apply', env: { FIXTURE_UID: 'true' } }), code);
    expect(child.journal('effects')[0]).toEqual({ operation: 'identity', uid: process.geteuid!() });
    const ledgerEvents = child.journal('effects').filter(({ name }) => name === basename(s.ledger));
    expect(ledgerEvents.map(({ operation }) => operation)).toEqual(operations);
    expect(child.journal('store')).toEqual([]);
    quiet(child);
    expect(s.snapshot()).toEqual(before);
    chmodSync(s.ledger, 0o600);
    expect(s.ledgerBytes()).toBe(allocationBytes(s));
  });
});
