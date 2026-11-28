import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let directory: string;
let ledger: string;

beforeEach(() => {
  vi.resetModules();
  directory = mkdtempSync(join(tmpdir(), 'brain-legacy-admission-'));
  ledger = join(directory, 'ledger.json');
  for (const [name, value] of Object.entries({
    EMBED_DRY_RUN: 'false',
    EMBED_DIMENSIONS: '3',
    EMBED_PROVIDER: 'openai',
    EMBED_MODEL: 'fixture',
    EMBED_BASE_URL: 'https://fixture.invalid/v1',
    EMBED_API_KEY: '',
    GEMINI_API_KEY: '',
    EMBED_DOCUMENT_PREFIX: '',
    EMBED_QUERY_PREFIX: '',
    EMBED_SPEND_LEDGER_PATH: ledger,
    EMBED_DAILY_HARD_CAP_USD: '100',
    EMBED_DAILY_BUDGET_USD: '100',
    OPENAI_EMBED_USD_PER_1K_TOKENS: '1000',
    OPENCLAW_MAX_EMBEDS_PER_DAY: '1',
    MAX_EMBEDS_PER_TICK: '1',
    EMBED_MAX_RETRIES: '1',
  })) vi.stubEnv(name, value);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.doUnmock('../../core/embedder/text.js');
  vi.doUnmock('../../core/indexer/cc-session-discovery.js');
  vi.doUnmock('../../core/qdrant/client.js');
  rmSync(directory, { recursive: true, force: true });
});

function provider(response = { data: [{ embedding: [0.1, 0.2, 0.3] }] }) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(response), { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function spend() {
  return Object.values(JSON.parse(readFileSync(ledger, 'utf8')))[0];
}

describe('legacy text admission', () => {
  it.each([
    { dailyLimit: '10', dollarLimit: '1.5', refusal: /Daily embed hard cap exceeded/ },
    { dailyLimit: '1', dollarLimit: '100', refusal: /daily request limit reached/ },
  ])('refuses the entire first-attempt batch when it exceeds a hosted limit', async ({ dailyLimit, dollarLimit, refusal }) => {
    vi.stubEnv('MAX_EMBEDS_PER_TICK', '2');
    vi.stubEnv('OPENCLAW_MAX_EMBEDS_PER_DAY', dailyLimit);
    vi.stubEnv('EMBED_DAILY_HARD_CAP_USD', dollarLimit);
    const fetch = provider();
    const { withOpenClawEmbeddingTick } = await import('../../core/embedder/gate.js');
    const { embedText, embedTexts } = await import('../../core/embedder/text.js');

    await expect(withOpenClawEmbeddingTick(() => embedTexts(['seed', 'next'], 'RETRIEVAL_DOCUMENT')))
      .rejects.toThrow(refusal);
    expect(fetch.mock.calls.length).toBe(0);
    expect(existsSync(ledger)).toBe(false);

    await expect(withOpenClawEmbeddingTick(() => embedText('seed', 'RETRIEVAL_DOCUMENT')))
      .resolves.toEqual([0.1, 0.2, 0.3]);
    expect(spend()).toMatchObject({ calls: 1, tokens: 1, costUsd: 1, openClawHostedCalls: 1 });
  });

  it('leaves hosted tick units available after a rejected ledger reservation', async () => {
    vi.stubEnv('MAX_EMBEDS_PER_TICK', '2');
    vi.stubEnv('EMBED_DAILY_HARD_CAP_USD', '1.5');
    const fetch = provider();
    const { embedText, embedTexts } = await import('../../core/embedder/text.js');

    await expect(embedTexts(['seed', 'next'], 'RETRIEVAL_DOCUMENT'))
      .rejects.toThrow(/Daily embed hard cap exceeded/);
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(ledger)).toBe(false);

    await expect(embedText('seed', 'RETRIEVAL_DOCUMENT')).resolves.toEqual([0.1, 0.2, 0.3]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spend()).toMatchObject({ calls: 1, costUsd: 1 });
  });

  it('reserves first attempts before transport and charges retries separately while pacing groups', async () => {
    vi.stubEnv('MAX_EMBEDS_PER_TICK', '2');
    vi.stubEnv('OPENCLAW_MAX_EMBEDS_PER_DAY', '3');
    vi.stubEnv('EMBED_DAILY_HARD_CAP_USD', '3.5');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
    const fetch = provider();
    fetch.mockImplementationOnce(async () => new Response('retry', { status: 429 }));
    const { withOpenClawEmbeddingTick } = await import('../../core/embedder/gate.js');
    const { embedTexts } = await import('../../core/embedder/text.js');

    const result = withOpenClawEmbeddingTick(() => embedTexts(['seed', 'next'], 'RETRIEVAL_DOCUMENT', {
      groupSize: 1,
      pauseBetweenGroupsMs: 100,
    }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spend()).toMatchObject({ calls: 2, tokens: 2, costUsd: 2, openClawHostedCalls: 2 });

    await vi.advanceTimersByTimeAsync(2137);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(spend()).toMatchObject({ calls: 3, tokens: 3, costUsd: 3, openClawHostedCalls: 3 });

    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toEqual([[0.1, 0.2, 0.3], [0.1, 0.2, 0.3]]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(spend()).toMatchObject({ calls: 3, tokens: 3, costUsd: 3, openClawHostedCalls: 3 });
  });

  it('stops pending hosted first attempts after a pacing pause crosses UTC midnight', async () => {
    vi.stubEnv('MAX_EMBEDS_PER_TICK', '2');
    vi.stubEnv('OPENCLAW_MAX_EMBEDS_PER_DAY', '2');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T23:59:59.950Z'));
    const fetch = provider();
    const { withOpenClawEmbeddingTick } = await import('../../core/embedder/gate.js');
    const { embedTexts } = await import('../../core/embedder/text.js');

    const result = expect(withOpenClawEmbeddingTick(() => embedTexts(['seed', 'next'], 'RETRIEVAL_DOCUMENT', {
      groupSize: 1,
      pauseBetweenGroupsMs: 100,
    }))).rejects.toThrow(/reservation for 2026-01-01 expired/);
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(ledger, 'utf8'))).toEqual({
      '2026-01-01': { calls: 2, tokens: 2, costUsd: 2, openClawHostedCalls: 2 },
    });
  });

  it('charges a retry on the new UTC day while blocking the next concurrency window', async () => {
    vi.stubEnv('MAX_EMBEDS_PER_TICK', '4');
    vi.stubEnv('OPENCLAW_MAX_EMBEDS_PER_DAY', '4');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T23:59:59.000Z'));
    const fetch = provider();
    fetch.mockImplementationOnce(async () => new Response('retry', { status: 429 }));
    const { withOpenClawEmbeddingTick } = await import('../../core/embedder/gate.js');
    const { embedTexts } = await import('../../core/embedder/text.js');

    const result = expect(withOpenClawEmbeddingTick(() => embedTexts(
      ['seed', 'also', 'more', 'next'], 'RETRIEVAL_DOCUMENT',
    ))).rejects.toThrow(/reservation for 2026-01-01 expired/);
    expect(fetch).toHaveBeenCalledTimes(3);
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(JSON.parse(readFileSync(ledger, 'utf8'))).toEqual({
      '2026-01-01': { calls: 4, tokens: 4, costUsd: 4, openClawHostedCalls: 4 },
      '2026-01-02': { calls: 1, tokens: 1, costUsd: 1, openClawHostedCalls: 1 },
    });
  });

  it.each(['', 'fixture-key\n', 'fixture-☃'])('refuses missing or malformed Gemini credentials before charging', async key => {
    vi.stubEnv('EMBED_PROVIDER', 'gemini');
    vi.stubEnv('GEMINI_API_KEY', key);
    const fetch = provider();
    const { embedText } = await import('../../core/embedder/text.js');
    await expect(embedText('seed', 'RETRIEVAL_DOCUMENT')).rejects.toThrow(/^GEMINI_API_KEY (not set|is not a valid HTTP credential)$/);
    expect(existsSync(ledger)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    // Correcting the configuration can still spend this tick's only unit.
    vi.stubEnv('EMBED_PROVIDER', 'openai');
    await expect(embedText('seed', 'RETRIEVAL_DOCUMENT')).resolves.toEqual([0.1, 0.2, 0.3]);
    expect(spend()).toMatchObject({ calls: 1, tokens: 1, costUsd: 1 });
  });

  it('embeds keyless loopback with an unusable ledger path and blocks redirects', async () => {
    const sentinel = join(directory, 'not-a-directory');
    writeFileSync(sentinel, 'untouched');
    vi.stubEnv('EMBED_SPEND_LEDGER_PATH', join(sentinel, 'ledger.json'));
    vi.stubEnv('EMBED_BASE_URL', '');
    const fetch = provider();
    const { embedText } = await import('../../core/embedder/text.js');
    await expect(embedText('seed', 'RETRIEVAL_QUERY')).resolves.toEqual([0.1, 0.2, 0.3]);
    expect(fetch).toHaveBeenCalledWith('http://localhost:11434/v1/embeddings', expect.objectContaining({ redirect: 'error' }));
    expect(readFileSync(sentinel, 'utf8')).toBe('untouched');
  });

  it('charges remote keyless requests and shares one durable attempt across concurrent message scopes', async () => {
    const fetch = provider();
    const { withOpenClawEmbeddingTick } = await import('../../core/embedder/gate.js');
    const { embedText } = await import('../../core/embedder/text.js');
    const promises = [1, 2, 3].map(() => withOpenClawEmbeddingTick(() => embedText('seed', 'RETRIEVAL_DOCUMENT')));
    const results = await Promise.allSettled(promises);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    for (const result of results.slice(1)) {
      expect(result).toMatchObject({ status: 'rejected', reason: { message: 'OpenClaw hosted embedding daily request limit reached (1)' } });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spend()).toMatchObject({ calls: 1, tokens: 1, costUsd: 1, openClawHostedCalls: 1 });
  });

  it.each([
    { dailyLimit: '1', dollarLimit: '100', refusal: /daily request limit reached/ },
    { dailyLimit: '10', dollarLimit: '1.5', refusal: /Daily embed hard cap exceeded/ },
  ])('rechecks the independently enforced hard limits before a hosted retry', async ({ dailyLimit, dollarLimit, refusal }) => {
    vi.stubEnv('OPENCLAW_MAX_EMBEDS_PER_DAY', dailyLimit);
    vi.stubEnv('EMBED_DAILY_HARD_CAP_USD', dollarLimit);
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response('retry', { status: 429 }));
    vi.stubGlobal('fetch', fetch);
    const { withOpenClawEmbeddingTick } = await import('../../core/embedder/gate.js');
    const { embedText } = await import('../../core/embedder/text.js');
    const result = expect(withOpenClawEmbeddingTick(() => embedText('seed', 'RETRIEVAL_DOCUMENT'))).rejects.toThrow(refusal);
    await vi.runAllTimersAsync();
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spend()).toMatchObject({ calls: 1, costUsd: 1, openClawHostedCalls: 1 });
  });
});

describe('legacy session admission', () => {
  it('leaves tick allowance for another loopback gateway session after an early group failure', async () => {
    const firstSession = join(directory, 'first.jsonl');
    const nextSession = join(directory, 'next.jsonl');
    for (const [filePath, count] of [[firstSession, 150], [nextSession, 25]] as const) {
      const messages = Array.from({ length: count }, (_, index) => JSON.stringify({
        type: 'message',
        id: `message-${index}`,
        message: { role: 'user', content: 'fixture message for embedding' },
      }));
      writeFileSync(filePath, messages.join('\n'));
    }
    vi.stubEnv('MAX_EMBEDS_PER_TICK', '150');
    vi.stubEnv('EMBED_BASE_URL', '');
    const fetch = provider();
    fetch.mockImplementationOnce(async () => new Response('bad request', { status: 400 }));
    const upsert = vi.fn();
    vi.doMock('../../core/qdrant/client.js', () => ({
      client: { upsert },
      ensureCollections: vi.fn(),
      getCollectionPointCount: vi.fn(),
    }));
    const { indexSessionFile } = await import('../../core/indexer/messages.js');
    const { remainingTickBudget } = await import('../../core/embedder/gate.js');
    const state = { sessions: {}, ccSessions: {}, lastRun: '', totalMessagesIndexed: 0 };

    await expect(indexSessionFile(firstSession, state)).rejects.toThrow(/400/);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(state.sessions).toEqual({});
    expect(upsert).not.toHaveBeenCalled();

    await expect(indexSessionFile(nextSession, state)).resolves.toEqual({ indexed: 25, skipped: 0 });
    expect(remainingTickBudget()).toBe(25);
    expect(fetch).toHaveBeenCalledTimes(28);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(state.sessions).toMatchObject({ next: { messagesIndexed: 25 } });
    expect(existsSync(ledger)).toBe(false);
  });

  it.each(['Claude', 'gateway'])('refuses a %s session before dispatch when it spans an unaffordable second group', async format => {
    const content = 'fixture message for embedding';
    const text = format === 'Claude' ? `[User] ${content}\n\n[Assistant] ${content}` : content;
    const filePath = join(directory, 'session.jsonl');
    const statePath = join(directory, 'state.json');
    const lines = Array.from({ length: 101 }, (_, i) => format === 'Claude'
      ? [
          { type: 'user', uuid: `user-${i}`, message: { role: 'user', content } },
          { type: 'assistant', uuid: `assistant-${i}`, message: { role: 'assistant', content } },
        ]
      : [{ type: 'message', id: `message-${i}`, message: { role: 'user', content } }]);
    writeFileSync(filePath, lines.flat().map(line => JSON.stringify(line)).join('\n'));
    vi.stubEnv('MAX_EMBEDS_PER_TICK', '101');
    vi.stubEnv('OPENAI_EMBED_USD_PER_1K_TOKENS', '4000');
    vi.stubEnv('EMBED_DAILY_HARD_CAP_USD', String(text.length * 100.5));
    vi.stubEnv('EMBED_DAILY_BUDGET_USD', String(text.length * 101));
    vi.stubEnv('BRAIN_MESSAGE_INDEX_STATE', statePath);

    const fetch = provider();
    const upsert = vi.fn();
    vi.doMock('../../core/qdrant/client.js', () => ({
      client: { upsert },
      ensureCollections: vi.fn(),
      getCollectionPointCount: vi.fn(),
    }));
    vi.doMock('../../core/indexer/cc-session-discovery.js', () => ({
      discoverCCSessions: async () => ({
        unmappedDirs: [],
        sessions: [{ filePath, projectDir: 'fixture', agentName: 'fixture', sessionId: 'session' }],
      }),
    }));
    vi.doMock('../../core/embedder/text.js', async (importOriginal) => ({
      ...await importOriginal<typeof import('../../core/embedder/text.js')>(),
      flushTelemetry: vi.fn(),
    }));
    const { indexAllMessages, indexSessionFile } = await import('../../core/indexer/messages.js');
    const state = { sessions: {}, ccSessions: {}, lastRun: '', totalMessagesIndexed: 0 };
    if (format === 'Claude') {
      await expect(indexAllMessages(undefined, 'fixture')).resolves.toMatchObject({ indexed: 0 });
      expect(JSON.parse(readFileSync(statePath, 'utf8')).ccSessions).toEqual({});
    } else {
      await expect(indexSessionFile(filePath, state)).rejects.toThrow(/Daily embed hard cap exceeded/);
      expect(state.sessions).toEqual({});
    }
    expect(fetch.mock.calls.length).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
    expect(existsSync(ledger)).toBe(false);
  });
});
