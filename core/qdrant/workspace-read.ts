import type { QdrantClient } from '@qdrant/js-client-rest';
import {
  matchesWorkspaceStoreTarget, verifyWorkspaceStoreTarget, type WorkspaceStoreTarget,
} from '../workspace-collection.js';
import { fail } from '../workspace-fs.js';

export type WorkspaceReadClient = Pick<QdrantClient, 'getAliases' | 'getCollections' | 'count'>;

// The workspace operator must exclude out-of-band alias changes between validation and a batch.
export function workspaceTargetValidator(client: WorkspaceReadClient, target: WorkspaceStoreTarget) {
  return async (binding: WorkspaceStoreTarget, collection: string) => {
    if (!matchesWorkspaceStoreTarget(binding, target) || !target.collections.includes(collection))
      fail('WORKSPACE_TARGET_INVALID', 'store adapter is bound to a different target');
    const [concrete, aliases] = await Promise.all([client.getCollections(), client.getAliases()]);
    await verifyWorkspaceStoreTarget(binding, {
      qdrantUrl: target.qdrantUrl,
      async lookupTarget(name) {
        return [
          ...concrete.collections.filter(item => item.name === name)
            .map(item => ({ kind: 'collection' as const, collection: item.name })),
          ...aliases.aliases.filter(item => item.alias_name === name)
            .map(item => ({ kind: 'alias' as const, collection: item.collection_name })),
        ];
      },
    });
  };
}

export async function openWorkspaceQdrant(target: WorkspaceStoreTarget, apiKey?: string) {
  const { QdrantClient } = await import('@qdrant/js-client-rest');
  const endpoint = new URL(target.qdrantUrl);
  return new QdrantClient({
    url: endpoint.origin,
    prefix: endpoint.pathname === '/' ? undefined : endpoint.pathname,
    port: endpoint.protocol === 'https:' ? 443 : 80,
    apiKey: apiKey || undefined,
    checkCompatibility: false,
  });
}

export async function compareWorkspaceStore(
  target: WorkspaceStoreTarget, apiKey?: string, open: (
    target: WorkspaceStoreTarget, apiKey?: string,
  ) => Promise<WorkspaceReadClient> = openWorkspaceQdrant,
) {
  const client = await open(target, apiKey);
  const validate = workspaceTargetValidator(client, target);
  const counts = [];
  for (const collection of target.collections) {
    await validate(target, collection);
    const { count } = await client.count(collection, { exact: true });
    counts.push({ collection, count });
  }
  return counts;
}
