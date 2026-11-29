import { afterAll, vi } from 'vitest';

function forbidden(): never {
  throw new Error('The workspace mutation kernel must run without provider, store or network modules');
}

vi.mock('../../core/embedder/provider.js', () => forbidden());
vi.mock('../../core/embedder/gate.js', () => forbidden());
vi.mock('../../core/qdrant/client.js', () => forbidden());
vi.mock('@google/genai', () => forbidden());
vi.mock('@qdrant/js-client-rest', () => forbidden());
vi.mock('node:net', () => forbidden());
vi.mock('node:tls', () => forbidden());
vi.mock('node:http', () => forbidden());
vi.mock('node:https', () => forbidden());
vi.mock('node:http2', () => forbidden());

vi.stubGlobal('fetch', forbidden);
afterAll(() => vi.unstubAllGlobals());
