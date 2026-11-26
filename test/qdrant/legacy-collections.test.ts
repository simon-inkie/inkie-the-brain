import { beforeEach, expect, it, vi } from 'vitest';
import { config } from '../../core/config.js';
import { ensureCollections } from '../../core/qdrant/client.js';

const qdrant = vi.hoisted(() => ({
  getCollections: vi.fn(),
  getAliases: vi.fn(),
  createCollection: vi.fn(),
  createPayloadIndex: vi.fn(),
}));
vi.mock('@qdrant/js-client-rest', () => ({
  QdrantClient: class { constructor() { return qdrant; } },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('EMBED_DRY_RUN', 'false');
  qdrant.getCollections.mockResolvedValue({ collections: [{ name: 'messages-rebuilt' }] });
  qdrant.getAliases.mockResolvedValue({
    aliases: [{ alias_name: config.collections.messages, collection_name: 'messages-rebuilt' }],
  });
});

it('reuses the configured alias after a cutover and only creates genuinely absent collections', async () => {
  await ensureCollections([config.collections.messages, config.collections.brain]);

  expect(qdrant.getAliases).toHaveBeenCalledOnce();
  expect(qdrant.createCollection.mock.calls.map(([name]) => name)).toEqual([config.collections.brain]);
  expect(qdrant.createPayloadIndex).toHaveBeenCalledWith(config.collections.messages, expect.objectContaining({
    field_name: 'agentName',
  }));
});
