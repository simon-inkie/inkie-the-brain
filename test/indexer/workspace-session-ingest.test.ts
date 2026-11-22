import '../workspace/mutation-runtime-trap.js';
import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, readFileSync, readdirSync, renameSync, symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceLedger, WORKSPACE_LEDGER_LEAF } from '../../core/embedder/workspace-ledger.js';
import {
  WorkspaceUpsertNotAppliedError, type StoredPoint, type WorkspaceIngestOptions, type WorkspaceStore,
} from '../../core/indexer/workspace-ingest.js';
import { ingestWorkspaceSessions } from '../../core/indexer/workspace-session-ingest.js';
import * as discovery from '../../core/indexer/workspace-sessions.js';
import { bindWorkspaceStoreTarget } from '../../core/workspace-collection.js';
import * as workspaceFs from '../../core/workspace-fs.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import { WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { fixture, type Fixture } from '../workspace/fixtures.js';

const collection = 'fixture-messages';
const source = 'sessions/project/example.jsonl';
const day = '2026-11-21';
const supported = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const line = (record: unknown) => JSON.stringify(record) + '\r\n';
const header = line({ agentId: 'alpha', note: 'unchanged', cwd: 'projects/alpha' });
const message = (type: 'user' | 'assistant', uuid: string, content: string) =>
  line({ type, sessionId: 'example', uuid, message: { role: type, content } });
const user = message('user', 'u1', 'A question with a multibyte café.');
const answer = message('assistant', 'a1', 'A complete answer.');
const pair = user + answer;
const suffix = message('user', 'u2', 'A follow-up.') + message('assistant', 'a2', 'A second answer.');

describe.skipIf(!supported)('workspace session ingest', () => {
  let f: Fixture;
  beforeEach(() => {
    f = fixture();
    f.manifest.paths.sessions = 'sessions';
    f.save();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    f.clean();
  });

  function setup(input = header + pair, {
    codex = false, codexFile = 'example.jsonl', tickLimit = '10', earlierRoot = false,
  } = {}) {
    f.env.MAX_EMBEDS_PER_TICK = tickLimit;
    const key = codex ? 'sessions/' + codexFile : source;
    const file = f.putPath(join(f.root, key), input);
    if (earlierRoot) f.putPath(join(f.root, 'brain/sessions/.fixture'), '');
    f.putPath(join(f.root, 'runtime.json'), JSON.stringify({
      schemaVersion: 1,
      agents: [
        { id: 'alpha', memoryPath: 'silos/alpha/memory' },
        { id: 'beta', memoryPath: 'silos/beta/memory' },
      ],
      sessionRoots: [
        ...(earlierRoot ? [{ id: 'earlier', runtime: 'claude', path: 'brain/sessions' }] : []),
        { id: 'sessions', runtime: codex ? 'codex' : 'claude', path: 'sessions' },
      ],
      index: {
        collections: { messages: collection },
        sources: [
          ...(earlierRoot ? [{ id: 'earlier', role: 'messages', sessionRoot: 'earlier' }] : []),
          { id: 'sessions', role: 'messages', sessionRoot: 'sessions' },
        ],
      },
    }));
    return prepare(file, key);
  }

  function prepare(file: string, key: string) {
    const ws = f.ws();
    const registry = loadWorkspaceIndexRegistry(ws, 'runtime.json');
    const target = bindWorkspaceStoreTarget(registry, 'https://fixture.invalid');
    const ledger = f.putPath(join(ws.indexDir, WORKSPACE_LEDGER_LEAF), JSON.stringify({
      schemaVersion: 1, workspaceId: ws.workspaceId, storeTarget: target, days: {},
    }));
    const lock = join(ws.indexDir, WORKSPACE_WRITER_LOCK);
    const checkpointPath = join(ws.indexDir, `workspace-source-${hash(key)}.json`);
    const readCheckpoint = () => existsSync(checkpointPath) ? JSON.parse(readFileSync(checkpointPath, 'utf8')) : null;
    const snapshot = () => readdirSync(ws.indexDir).sort().map(name => [name, readFileSync(join(ws.indexDir, name), 'utf8')]);
    const spent = () => readWorkspaceLedger(ws, target).days[day];
    const points = new Map<string, StoredPoint>();
    const store = {
      validateTarget: vi.fn<WorkspaceStore['validateTarget']>(async (binding, name) => {
        expect([binding, name]).toEqual([target, collection]);
      }),
      findOwnedSource: vi.fn<WorkspaceStore['findOwnedSource']>(async (name, requested) => {
        expect([name, requested]).toEqual([collection, key]);
        return [...points.values()];
      }),
      upsert: vi.fn<WorkspaceStore['upsert']>(async (name, batch) => {
        expect(name).toEqual(collection);
        for (const point of batch) points.set(point.id, point);
      }),
      deleteOwned: vi.fn<WorkspaceStore['deleteOwned']>(),
    };
    const embedText = vi.fn(async (_input: string) => [0.2, 0.4]);
    const createProvider = vi.fn(() => ({ dimensions: 2, embedText }));
    const estimate = vi.fn(() => ({ tokens: 7, costUsd: 0.25 }));
    const spend = { createProvider, estimate, clock: () => new Date(day + 'T12:00:00Z') };
    const apply = (options: Partial<WorkspaceIngestOptions> = {}) =>
      ingestWorkspaceSessions(ws, registry, target, { store, dimensions: 2, spend, ...options });
    const clearCalls = () => {
      for (const mock of [embedText, estimate, createProvider, ...Object.values(store)]) mock.mockClear();
    };
    const expectNoEffects = (before: ReturnType<typeof snapshot>, beforePoints: StoredPoint[]) => {
      for (const mock of [createProvider, estimate, embedText, store.upsert, store.deleteOwned])
        expect(mock).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
      expect([...points.values()]).toEqual(beforePoints);
    };
    return {
      apply, checkpointPath, clearCalls, createProvider, embedText, expectNoEffects, file, lock, points, readCheckpoint,
      registry, snapshot, spent, store, target, ws,
    };
  }

  it('dry-run fences a session before provider calls or writes', async () => {
    f.env.EMBED_DRY_RUN = 'true';
    const s = setup();
    const before = s.snapshot();
    using writeState = vi.spyOn(workspaceFs, 'atomicDerivedSync');

    const result = await s.apply();

    expect(s.embedText).not.toHaveBeenCalled();
    s.expectNoEffects(before, []);
    expect(writeState).not.toHaveBeenCalled();
    expect(s.store.validateTarget).not.toHaveBeenCalled();
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'dry-run', sources: [], unmapped: [] });
  });

  it('reserves before embedding and publishes a byte-exact Claude boundary after acknowledgement', async () => {
    const s = setup();
    s.embedText.mockImplementationOnce(async () => {
      expect(s.spent()).toEqual({ calls: 1, tokens: 7, costUsd: 0.25 });
      return [0.2, 0.4];
    });
    const persist = s.store.upsert.getMockImplementation()!;
    s.store.upsert.mockImplementationOnce(async (...args) => {
      await persist(...args);
      expect(s.readCheckpoint()).toBeNull();
      expect(existsSync(s.lock)).toBe(true);
    });
    expect(await s.apply()).toEqual({
      status: 'complete', sources: [{ status: 'complete', source, acceptedUnits: 1 }], unmapped: [],
    });
    expect(s.embedText).toHaveBeenCalledExactlyOnceWith('[User] A question with a multibyte café.\n\n[Assistant] A complete answer.');
    expect(s.readCheckpoint()).toMatchObject({
      workspaceId: s.ws.workspaceId, storeTarget: s.target, source,
      boundary: {
        kind: 'session', acceptedUnits: 1, consumedBytes: Buffer.byteLength(header + pair),
        prefixSha256: hash(header + pair), fingerprintSha256: hash(answer),
      },
    });
    expect([...s.points.values()][0].payload).toMatchObject({ sessionId: 'example', agentName: 'alpha', pairIndex: 0 });
  });

  it('drops a leading harness system-reminder before pairing and embedding', async () => {
    const reminder = message('user', 'reminder', '  <system-reminder>Harness-only content.</system-reminder>');
    const s = setup(header + reminder + pair);
    const result = await s.apply();
    const content = '[User] A question with a multibyte café.\n\n[Assistant] A complete answer.';
    expect(s.embedText).toHaveBeenCalledExactlyOnceWith(content);
    expect(result.sources).toEqual([{ status: 'complete', source, acceptedUnits: 1 }]);
    expect([...s.points.values()].map(point => point.payload)).toEqual([
      expect.objectContaining({ content, userMessageId: 'u1', pairIndex: 0 }),
    ]);
  });

  it('indexes a mid-message mention of the harness system-reminder marker', async () => {
    const question = 'What does the\n<system-reminder> marker mean?';
    const s = setup(header + message('user', 'u1', question) + answer);
    const content = `[User] ${question}\n\n[Assistant] A complete answer.`;
    expect((await s.apply()).status).toBe('complete');
    expect(s.embedText).toHaveBeenCalledExactlyOnceWith(content);
    expect([...s.points.values()][0].payload.content).toBe(content);
  });

  it('indexes only the verified append and repeats with zero embedding and write calls', async () => {
    const s = setup();
    await s.apply();
    const [first] = s.points.values();
    const generation = s.readCheckpoint().generation;
    appendFileSync(s.file, suffix);
    s.clearCalls();
    expect((await s.apply()).sources[0]).toMatchObject({ status: 'complete', acceptedUnits: 2 });
    expect(s.embedText).toHaveBeenCalledExactlyOnceWith('[User] A follow-up.\n\n[Assistant] A second answer.');
    expect(s.points.get(first.id)).toEqual(first);
    expect(s.readCheckpoint()).toMatchObject({
      generation, boundary: { acceptedUnits: 2, prefixSha256: hash(header + pair + suffix) },
    });
    const before = s.snapshot();
    const points = [...s.points.values()];
    s.clearCalls();
    expect((await s.apply()).status).toBe('complete');
    s.expectNoEffects(before, points);
  });

  it.each([
    ['rewritten prefix', 'WORKSPACE_SESSION_PREFIX_CHANGED', 'consumed transcript bytes were rewritten'],
    ['truncated prefix', 'WORKSPACE_SESSION_PREFIX_CHANGED', 'transcript is shorter than the consumed prefix'],
    ['mismatched fingerprint', 'WORKSPACE_CHECKPOINT_INVALID', 'session checkpoint line fingerprint does not match'],
    ['mismatched unit boundary', 'WORKSPACE_CHECKPOINT_INVALID', 'accepted session units do not end at the checkpoint byte boundary'],
  ])('refuses a %s before store lookup, reservation or checkpoint effects', async (mode, code, reason) => {
    const s = setup();
    await s.apply();
    if (mode === 'rewritten prefix') writeFileSync(s.file, (header + pair + suffix).replace('unchanged', 'rewritten'));
    else if (mode === 'truncated prefix') writeFileSync(s.file, header + user);
    else {
      appendFileSync(s.file, suffix);
      const checkpoint = s.readCheckpoint();
      if (mode === 'mismatched fingerprint') checkpoint.boundary.fingerprintSha256 = hash('different fingerprint');
      else checkpoint.boundary.acceptedUnits = 2;
      writeFileSync(s.checkpointPath, JSON.stringify(checkpoint));
    }
    const before = s.snapshot();
    const points = [...s.points.values()];
    s.clearCalls();
    await expect(s.apply()).rejects.toMatchObject({ code, message: expect.stringContaining(reason) });
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    s.expectNoEffects(before, points);
  });

  it('rejects a text checkpoint in a session slot before classifying its different generation', async () => {
    const s = setup();
    await s.apply();
    const checkpoint = s.readCheckpoint();
    checkpoint.generation = hash('different generation');
    checkpoint.boundary = { kind: 'units', acceptedUnits: 1 };
    writeFileSync(s.checkpointPath, JSON.stringify(checkpoint));
    const before = s.snapshot();
    const points = [...s.points.values()];
    s.clearCalls();
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_CHECKPOINT_INVALID' });
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    s.expectNoEffects(before, points);
  });

  it('refuses a different discovered agent at the same source key', async () => {
    const s = setup();
    await s.apply();
    writeFileSync(s.file, (header + pair + suffix).replace('"agentId":"alpha"', '"agentId":"beta"'));
    const before = s.snapshot();
    const points = [...s.points.values()];
    s.clearCalls();
    await expect(s.apply()).resolves.toMatchObject({ sources: [{ status: 'replacement-required' }] });
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    s.expectNoEffects(before, points);
  });

  it('stops at the tick limit mid-pair and resumes without embedding accepted chunks again', async () => {
    const longUser = message('user', 'u1', 'x'.repeat(7992) + '🦉' + 'y'.repeat(80));
    const s = setup(header + longUser + answer, { tickLimit: '1' });
    expect((await s.apply()).sources[0]).toMatchObject({ status: 'tick-limit', acceptedUnits: 1 });
    expect(s.spent()?.calls).toBe(1);
    const boundary = s.readCheckpoint().boundary;
    expect(boundary).toMatchObject({ acceptedUnits: 1, consumedBytes: Buffer.byteLength(header + longUser + answer) });
    expect(s.embedText).toHaveBeenCalledExactlyOnceWith('[User] ' + 'x'.repeat(7992));
    expect((await s.apply()).sources[0]).toMatchObject({ status: 'complete', acceptedUnits: 2 });
    expect(s.readCheckpoint().boundary).toEqual({ ...boundary, acceptedUnits: 2 });
    expect(s.embedText).toHaveBeenCalledTimes(2);
    expect(s.embedText).toHaveBeenLastCalledWith('🦉' + 'y'.repeat(80) + '\n\n[Assistant] A complete answer.');
  });

  it('waits for a complete transcript line and a final Claude pair before checkpointing', async () => {
    const s = setup(header + user + answer.slice(0, -1));
    expect((await s.apply()).sources[0]).toMatchObject({ status: 'pending-input', acceptedUnits: 0 });
    expect(s.embedText).not.toHaveBeenCalled();
    expect(s.readCheckpoint()).toBeNull();
    appendFileSync(s.file, '\n');
    expect((await s.apply()).sources[0]).toMatchObject({ status: 'complete', acceptedUnits: 1 });
    expect(s.embedText).toHaveBeenCalledExactlyOnceWith('[User] A question with a multibyte café.\n\n[Assistant] A complete answer.');
  });

  it('includes the next user line when it closes an unanswered Claude turn', async () => {
    const nextUser = message('user', 'u2', 'A new user turn.');
    const s = setup(header + user + nextUser);
    expect((await s.apply()).sources[0]).toMatchObject({ status: 'pending-input', acceptedUnits: 1 });
    expect(s.readCheckpoint().boundary).toMatchObject({
      consumedBytes: Buffer.byteLength(header + user + nextUser), fingerprintSha256: hash(nextUser),
    });
    expect(s.embedText).toHaveBeenCalledExactlyOnceWith('[User] A question with a multibyte café.');
  });

  it('retains the reservation and writer lock on a timed-out upsert and blocks later writes', async () => {
    const s = setup();
    await s.apply();
    const checkpoint = s.readCheckpoint();
    appendFileSync(s.file, suffix);
    const timeout = new Error('upsert timed out');
    const persist = s.store.upsert.getMockImplementation()!;
    let settleLate!: () => Promise<void>;
    s.store.upsert.mockImplementationOnce(async (...args) => {
      settleLate = () => persist(...args);
      throw timeout;
    });

    const failure = await s.apply().catch((error: unknown) => error);
    const retry = await s.apply().catch((error: unknown) => error);
    appendFileSync(s.file, message('assistant', 'a3', 'Later content.'));
    const newer = await s.apply().catch((error: unknown) => error);
    await settleLate();
    expect(newer).toMatchObject({ code: 'WORKSPACE_LOCK_BUSY' });
    expect(retry).toMatchObject({ code: 'WORKSPACE_LOCK_BUSY' });
    expect(failure).toMatchObject({ code: 'WORKSPACE_WRITE_UNCERTAIN', cause: timeout });
    expect(existsSync(s.lock)).toBe(true);
    expect(s.readCheckpoint()).toEqual(checkpoint);
    expect(s.spent()?.calls).toBe(2);
    expect(s.store.upsert).toHaveBeenCalledTimes(2);

    // Simulate operator reconciliation after the fake store settles.
    unlinkSync(s.lock);
    expect((await s.apply({ spend: undefined })).sources[0]).toMatchObject({ status: 'spend-required', acceptedUnits: 2 });
    expect(s.store.upsert).toHaveBeenCalledTimes(2);
    expect(s.readCheckpoint().boundary.acceptedUnits).toBe(2);
  });

  it('releases writer exclusion after a confirmed non-write and admits a retry', async () => {
    const s = setup();
    s.store.upsert.mockRejectedValueOnce(new WorkspaceUpsertNotAppliedError('confirmed non-write'));
    await expect(s.apply()).rejects.toBeInstanceOf(WorkspaceUpsertNotAppliedError);
    expect(existsSync(s.lock)).toBe(false);
    expect(s.readCheckpoint()).toBeNull();
    expect((await s.apply()).status).toBe('complete');
    expect(s.spent()?.calls).toBe(2);
  });

  it('refuses a rewritten prefix even when only a store acknowledgement survives', async () => {
    const s = setup();
    await s.apply();
    unlinkSync(s.checkpointPath);
    writeFileSync(s.file, (header + pair + suffix).replace('unchanged', 'rewritten'));
    const before = s.snapshot();
    const points = [...s.points.values()];
    s.clearCalls();
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_POINT_CONFLICT' });
    s.expectNoEffects(before, points);
  });

  it('reports an unmapped session and leaves it unindexed', async () => {
    const s = setup(line({ cwd: 'projects/unknown' }) + pair);
    const before = s.snapshot();
    expect(await s.apply()).toEqual({ status: 'complete', sources: [], unmapped: [source] });
    expect(s.store.validateTarget).toHaveBeenCalledExactlyOnceWith(s.target, collection);
    expect(s.store.findOwnedSource).toHaveBeenCalledExactlyOnceWith(collection, source);
    expect(s.store.validateTarget.mock.invocationCallOrder[0]).toBeLessThan(s.store.findOwnedSource.mock.invocationCallOrder[0]);
    s.expectNoEffects(before, []);
  });

  it('refuses an already-indexed session whose rewritten agent attribution is now unmapped', async () => {
    const s = setup();
    expect((await s.apply()).status).toBe('complete');
    expect(s.readCheckpoint()).toMatchObject({ source, boundary: { acceptedUnits: 1 } });
    const before = s.snapshot();
    const points = [...s.points.values()];
    writeFileSync(s.file, header.replace('"agentId":"alpha"', '"agentId":"undeclared"') + pair);
    s.clearCalls();
    await expect(s.apply()).rejects.toMatchObject({
      code: 'WORKSPACE_SESSION_IDENTITY_INVALID', message: expect.stringContaining(source),
    });
    s.expectNoEffects(before, points);
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    expect(s.store.validateTarget).not.toHaveBeenCalled();
  });

  it('refuses an unmapped session when only a store acknowledgement survives', async () => {
    const s = setup();
    expect((await s.apply()).status).toBe('complete');
    const points = [...s.points.values()];
    expect(points).toHaveLength(1);
    unlinkSync(s.checkpointPath);
    expect(s.readCheckpoint()).toBeNull();
    writeFileSync(s.file, header.replace('"agentId":"alpha"', '"agentId":"undeclared"') + pair);
    const before = s.snapshot();
    s.clearCalls();

    await expect(s.apply()).rejects.toMatchObject({
      code: 'WORKSPACE_SESSION_IDENTITY_INVALID', message: expect.stringContaining(source),
    });
    expect(s.store.validateTarget).toHaveBeenCalledExactlyOnceWith(s.target, collection);
    expect(s.store.findOwnedSource).toHaveBeenCalledExactlyOnceWith(collection, source);
    s.expectNoEffects(before, points);
  });

  it('does not look up an unmapped session when store target validation fails', async () => {
    const s = setup(line({ cwd: 'projects/unknown' }) + pair);
    const before = s.snapshot();
    const error = new Error('store target mismatch');
    s.store.validateTarget.mockRejectedValueOnce(error);

    await expect(s.apply()).rejects.toBe(error);
    expect(s.store.findOwnedSource).not.toHaveBeenCalled();
    s.expectNoEffects(before, []);
  });

  it.each([true, false])('checks a later unmapped root before applying an earlier mapped root (checkpoint present: %s)', async (checkpointPresent) => {
    const s = setup(undefined, { earlierRoot: true });
    expect((await s.apply()).status).toBe('complete');
    if (!checkpointPresent) unlinkSync(s.checkpointPath);
    f.putPath(join(f.root, 'brain/sessions/project/example.jsonl'), header + pair);
    writeFileSync(s.file, header.replace('"agentId":"alpha"', '"agentId":"undeclared"') + pair);
    const before = s.snapshot();
    const points = [...s.points.values()];
    s.clearCalls();

    await expect(s.apply()).rejects.toMatchObject({
      code: 'WORKSPACE_SESSION_IDENTITY_INVALID', message: expect.stringContaining(source),
    });
    expect(s.store.validateTarget).toHaveBeenCalledTimes(checkpointPresent ? 0 : 1);
    expect(s.store.findOwnedSource.mock.calls).toEqual(checkpointPresent ? [] : [[collection, source]]);
    s.expectNoEffects(before, points);
  });

  it('refuses invalid UTF-8 in a complete record before applying any units', async () => {
    const s = setup();
    appendFileSync(s.file, Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
    const before = s.snapshot();
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_INVALID' });
    s.expectNoEffects(before, []);
  });

  it.each([
    ['native session ID', line({ type: 'summary', sessionId: 'foreign' }), 'WORKSPACE_SESSION_IDENTITY_INVALID'],
    ['agent identity', line({ type: 'summary', agentId: null }), 'WORKSPACE_SESSION_IDENTITY_INVALID'],
    ['complete JSON line', 'not JSON\n', 'WORKSPACE_SESSION_INVALID'],
  ])('refuses malformed or conflicting %s before applying any units', async (_label, tail, code) => {
    // Put the conflict beyond the bounded session attribution window.
    const s = setup(header + pair + '\n'.repeat(128) + tail);
    const before = s.snapshot();
    await expect(s.apply()).rejects.toMatchObject({ code });
    s.expectNoEffects(before, []);
  });

  it('refuses malformed Codex session metadata', async () => {
    const s = setup(line({ type: 'session_meta', payload: { agentId: 'alpha' } }) +
      line({ type: 'session_meta', payload: null }), { codex: true });
    const before = s.snapshot();
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_IDENTITY_INVALID' });
    s.expectNoEffects(before, []);
  });

  it('refuses a Codex metadata ID that matches only a fragment of the rollout ID', async () => {
    const id = 'aabbccdd-0000-1111-2222-0123456789ab';
    const s = setup(line({ type: 'session_meta', payload: { id, agentId: 'alpha' } }) +
      line({ type: 'session_meta', payload: { id: '0123456789ab', agentId: 'alpha' } }), {
      codex: true, codexFile: `rollout-2026-11-21T10-15-00-${id}.jsonl`,
    });
    const before = s.snapshot();
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_IDENTITY_INVALID' });
    s.expectNoEffects(before, []);
  });

  it('refuses a different source path introduced after discovery', async () => {
    const s = setup();
    const discover = discovery.discoverWorkspaceSessions;
    vi.spyOn(discovery, 'discoverWorkspaceSessions').mockImplementationOnce(async (...args) => {
      const result = await discover(...args);
      const replacement = s.file + '.replacement';
      renameSync(s.file, replacement);
      symlinkSync(replacement, s.file);
      return result;
    });
    const before = s.snapshot();
    await expect(s.apply()).rejects.toMatchObject({
      code: 'WORKSPACE_SESSION_IDENTITY_INVALID', message: expect.stringContaining('source changed after discovery'),
    });
    s.expectNoEffects(before, []);
  });

  it('refuses different attribution introduced after discovery', async () => {
    const initial = line({ cwd: 'projects/alpha' }) + pair;
    const s = setup(initial);
    const discover = discovery.discoverWorkspaceSessions;
    vi.spyOn(discovery, 'discoverWorkspaceSessions').mockImplementationOnce(async (...args) => {
      const result = await discover(...args);
      writeFileSync(s.file, initial.replace('projects/alpha', 'projects/beta'));
      return result;
    });
    const before = s.snapshot();
    await expect(s.apply()).rejects.toMatchObject({
      code: 'WORKSPACE_SESSION_IDENTITY_INVALID', message: expect.stringContaining('attribution changed after discovery'),
    });
    s.expectNoEffects(before, []);
  });

  it('refuses a target whose enabled collections differ from the registry', async () => {
    const s = setup();
    const before = s.snapshot();
    await expect(ingestWorkspaceSessions(s.ws, s.registry, {
      ...s.target, collections: [...s.target.collections, 'unexpected-collection'],
    }, { store: s.store, dimensions: 2 })).rejects.toMatchObject({ code: 'WORKSPACE_TARGET_INVALID' });
    s.expectNoEffects(before, []);
  });

  it('bounds the held transcript read before embedding', async () => {
    const s = setup();
    truncateSync(s.file, 16 * 1024 * 1024 + 1);
    const before = s.snapshot();
    await expect(s.apply()).rejects.toMatchObject({ code: 'WORKSPACE_INPUT_LIMIT' });
    s.expectNoEffects(before, []);
  });
});
