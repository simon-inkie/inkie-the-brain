import type { QdrantClient } from '@qdrant/js-client-rest';
import { guardQdrantClient } from './write-gate.js';
import type { SearchFilter, SearchResult } from './client.js';
import {
  matchesWorkspaceStoreTarget, verifyWorkspaceStoreTarget, type WorkspaceStoreTarget,
} from '../workspace-collection.js';
import { fail } from '../workspace-fs.js';

export type WorkspaceReadClient = Pick<QdrantClient, 'getAliases' | 'getCollections' | 'count'>;
type WorkspaceInventoryClient = WorkspaceReadClient & Pick<QdrantClient, 'scroll'>;
type WorkspaceQueryClient = WorkspaceReadClient & Pick<QdrantClient, 'search'>;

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
  return guardQdrantClient(new QdrantClient({
    url: endpoint.origin,
    prefix: endpoint.pathname === '/' ? undefined : endpoint.pathname,
    port: endpoint.protocol === 'https:' ? 443 : 80,
    apiKey: apiKey || undefined,
    checkCompatibility: false,
  }));
}

export async function compareWorkspaceStore(
  target: WorkspaceStoreTarget, apiKey?: string, open: (
    target: WorkspaceStoreTarget, apiKey?: string,
  ) => Promise<WorkspaceReadClient> = openWorkspaceQdrant,
) {
  if (!target.collections.length) return [];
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

/** Observe each named target independently so an unavailable target cannot hide an empty one. */
export async function inspectWorkspaceStore(target: WorkspaceStoreTarget, apiKey: string | undefined, inventory: boolean) {
  if (!target.collections.length) return [];
  let client: WorkspaceInventoryClient | undefined;
  try { client = await openWorkspaceQdrant(target, apiKey); }
  catch { /* Each concrete target is reported as unavailable. */ }
  const observations = [];
  for (const collection of target.collections) {
    const points: { id: string | number; payload?: Record<string, unknown> | null }[] = [];
    let count: number | undefined;
    try {
      if (!client) throw new Error('Store unavailable');
      const single = { qdrantUrl: target.qdrantUrl, collections: [collection] };
      const validate = workspaceTargetValidator(client, single);
      await validate(single, collection);
      const response = await client.count(collection, { exact: true });
      if (!Number.isSafeInteger(response.count) || response.count < 0) throw new Error('Store count invalid');
      count = response.count;
      let exhausted = count === 0;
      if (inventory && count > 0) {
        let offset: string | number | undefined;
        const seen = new Set<string | number>();
        const ids = new Set<string | number>();
        for (let page = 0; page < 8; page++) {
          await validate(single, collection);
          const result = await client.scroll(collection, {
            offset, limit: 64, with_vector: false,
            with_payload: ['workspaceId', 'storeTarget', 'collection', 'source', 'generation'],
          });
          if (result.points.length > 64) throw new Error('Store page exceeds limit');
          for (const point of result.points) {
            if (ids.has(point.id)) throw new Error('Store inventory point repeated');
            ids.add(point.id);
            points.push(point);
          }
          const next = result.next_page_offset;
          if (next == null) { exhausted = true; break; }
          if (typeof next !== 'string' && typeof next !== 'number') throw new Error('Store inventory cursor invalid');
          if (seen.has(next)) throw new Error('Store inventory cursor repeated');
          seen.add(next);
          offset = next;
        }
      }
      observations.push({
        collection, status: count ? 'observed' : 'empty', count, points,
        inventory: inventory && exhausted && points.length === count ? 'complete' : inventory ? 'partial' : 'unobserved',
      });
    } catch {
      observations.push({ collection, status: 'unavailable', count, points, inventory: 'unavailable' });
    }
  }
  return observations;
}

export async function queryWorkspaceStore(
  client: WorkspaceQueryClient, target: WorkspaceStoreTarget, collections: readonly string[], vector: number[],
  options: {
    limit: number; scoreThreshold: number; messageCollection?: string; messageWeight: number; filter: SearchFilter;
  },
): Promise<SearchResult[]> {
  const { limit, scoreThreshold, messageCollection, messageWeight, filter } = options;
  const validate = workspaceTargetValidator(client, target);
  const results: SearchResult[] = [];
  for (const collection of collections) {
    const messages = collection === messageCollection;
    const must: Record<string, unknown>[] = [];
    if (filter.agentNames?.length) must.push({ key: 'agentName', match: { any: filter.agentNames } });
    if (filter.from || filter.to) {
      must.push(messages ? { key: 'timestamp', range: {
        ...(filter.from && { gte: new Date(filter.from).toISOString() }),
        ...(filter.to && { lte: new Date(filter.to).toISOString() }),
      } } : { key: 'date', range: {
        ...(filter.from && { gte: `${filter.from.slice(0, 10)}T00:00:00Z` }),
        ...(filter.to && { lte: `${filter.to.slice(0, 10)}T23:59:59.999Z` }),
      } });
    }
    await validate(target, collection);
    const points = await client.search(collection, {
      vector, limit, with_payload: true, score_threshold: scoreThreshold,
      ...(must.length && { filter: { must } }),
    });
    for (const point of points) {
      const p = point.payload ?? {};
      results.push({
        score: point.score * (messages ? messageWeight : 1),
        rawScore: point.score,
        source: (p.source as string) ?? '',
        collection,
        title: (p.title as string) ?? (p.role ? `${p.role} message` : ''),
        content: (p.content as string) ?? '',
        tags: (p.tags as string[]) ?? [],
        date: (p.date as string | null) ?? (p.timestamp as string | null) ?? null,
        ...(p.assetType && typeof p.assetType === 'string' ? { assetType: p.assetType } : {}),
        ...(p.mimeType && typeof p.mimeType === 'string' ? { mimeType: p.mimeType } : {}),
        ...(p.description && typeof p.description === 'string' ? { description: p.description } : {}),
        ...(p.transcript && typeof p.transcript === 'string' ? { transcript: p.transcript } : {}),
      });
    }
  }
  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}
