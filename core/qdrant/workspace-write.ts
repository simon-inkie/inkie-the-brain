import type { QdrantClient, Schemas } from '@qdrant/js-client-rest';
import type { WorkspaceAssetStore } from '../indexer/workspace-assets.js';
import type { StoredPoint } from '../indexer/workspace-ingest.js';
import type { WorkspaceStoreTarget } from '../workspace-collection.js';
import { matchesWorkspaceStoreTarget } from '../workspace-collection.js';
import { fail } from '../workspace-fs.js';
import { openWorkspaceQdrant, workspaceTargetValidator, type WorkspaceReadClient } from './workspace-read.js';

type WorkspaceWriteClient = WorkspaceReadClient & Pick<QdrantClient, 'scroll' | 'retrieve' | 'upsert' | 'delete'>;
const SOURCE_POINT_LIMIT = 8192;

const match = (key: string, value: string) => ({ key, match: { value } });

export function workspaceWriteAdapter(client: WorkspaceWriteClient, target: WorkspaceStoreTarget): WorkspaceAssetStore {
  const validateTarget = workspaceTargetValidator(client, target);
  function assertCollection(collection: string) {
    if (!target.collections.includes(collection)) fail('WORKSPACE_TARGET_INVALID', 'collection is outside this adapter');
  }

  async function read(collection: string, filter: Schemas['Filter'], limit: number): Promise<StoredPoint[]> {
    assertCollection(collection);
    const result: StoredPoint[] = [];
    let offset: string | number | undefined;
    do {
      const page = await client.scroll(collection, {
        filter, limit: Math.min(256, limit + 1 - result.length), offset, with_payload: true, with_vector: true,
        consistency: 'all',
      });
      for (const point of page.points) {
        const vector: unknown = point.vector;
        if (typeof point.id !== 'string' || !point.payload || !Array.isArray(vector) || vector.some(value => typeof value !== 'number'))
          fail('WORKSPACE_POINT_CONFLICT', 'store returned a point outside the workspace format');
        result.push({ id: point.id, payload: point.payload, vector });
      }
      if (result.length > limit) fail('WORKSPACE_POINT_LIMIT', 'store returned too many source candidates');
      const next = page.next_page_offset;
      if (next != null && typeof next !== 'string' && typeof next !== 'number')
        fail('WORKSPACE_POINT_CONFLICT', 'store returned an unsupported cursor');
      if (next != null && (next === offset || !page.points.length))
        fail('WORKSPACE_POINT_CONFLICT', 'store returned a non-advancing cursor');
      offset = next ?? undefined;
    } while (offset !== undefined);
    return result;
  }

  return {
    validateTarget,
    findOwnedSource: (collection, source) => read(collection, { must: [match('source', source)] }, SOURCE_POINT_LIMIT),
    findAssetCandidates: (collection, source, hash, limit) =>
      read(collection, { should: [match('source', source), match('fileHash', hash)] }, limit),
    async hasAssetPointId(collection, id) {
      assertCollection(collection);
      return (await client.retrieve(collection, { ids: [id], with_payload: false, with_vector: false, consistency: 'all' })).length > 0;
    },
    async upsert(collection, points) {
      assertCollection(collection);
      const receipt = await client.upsert(collection, {
        wait: true, ordering: 'strong', points: points.map(point => ({
          id: point.id, payload: { ...point.payload }, vector: [...point.vector],
        })),
      });
      if (receipt.status !== 'completed') throw new Error('Workspace upsert has no completion acknowledgement');
    },
    async deleteOwned(collection, ids, fence) {
      assertCollection(collection);
      if (!ids.length || collection !== fence.collection || !matchesWorkspaceStoreTarget(fence.storeTarget, target))
        fail('WORKSPACE_REMOVAL_SCOPE', 'delete does not match this adapter binding');
      const receipt = await client.delete(collection, {
        wait: true, ordering: 'strong',
        filter: {
          must: [
            { has_id: [...ids] },
            match('workspaceId', fence.workspaceId),
            match('collection', fence.collection),
            match('source', fence.source),
            match('generation', fence.generation),
            match('storeTarget.qdrantUrl', target.qdrantUrl),
            { key: 'storeTarget.collections', values_count: { gte: target.collections.length, lte: target.collections.length } },
            ...target.collections.map(name => match('storeTarget.collections', name)),
            { is_empty: { key: 'transcript' } },
          ],
          must_not: [{ is_null: { key: 'transcript' } }],
        },
      });
      if (receipt.status !== 'completed') throw new Error('Workspace delete has no completion acknowledgement');
    },
  };
}

export async function openWorkspaceWriteStore(target: WorkspaceStoreTarget, apiKey?: string) {
  return workspaceWriteAdapter(await openWorkspaceQdrant(target, apiKey), target);
}
