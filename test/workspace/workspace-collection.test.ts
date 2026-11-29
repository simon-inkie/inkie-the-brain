import { describe, expect, it, vi } from 'vitest';
import type { IndexSource, WorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';
import {
  bindWorkspaceStoreTarget, canonicalQdrantUrl, verifyWorkspaceStoreTarget,
  type WorkspaceTargetMatch,
} from '../../core/workspace-collection.js';
function registry(
  targets: readonly string[] = ['portable_messages', 'portable_notes'],
  sources: readonly IndexSource[] = targets.map((collection, index) => ({
    id: `source-${index}`, role: 'brain', collection, path: `/fixture/source-${index}`,
  })),
): WorkspaceIndexRegistry {
  return {
    agents: [], sessionRoots: [], sessionRules: [], targets,
    sources,
  };
}

describe('workspace store target binding', () => {
  it('canonicalises the endpoint and binds the sorted enabled collection set', () => {
    const target = bindWorkspaceStoreTarget(registry(['zeta', 'alpha']), 'HTTPS://Example.COM:443/qdrant/');
    expect(target).toEqual({ qdrantUrl: 'https://example.com/qdrant', collections: ['alpha', 'zeta'] });
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(target.collections)).toBe(true);
  });

  it.each([
    'ftp://example.com',
    'https://user@example.com',
    'https://@example.com',
    'https://example.com/?token=secret',
    'https://example.com/?',
    'https://example.com/#fragment',
    'https://example.com/#',
    'https:example.com',
    'https://example.com\\wrong-base',
    'https://examp\nle.com',
    ' https://example.com ',
    '',
  ])('rejects an invalid endpoint %j', value => {
    expect(() => canonicalQdrantUrl(value)).toThrow('Invalid workspace store target');
  });

  it('rejects empty, duplicate, legacy and mismatched registry targets', () => {
    expect(() => bindWorkspaceStoreTarget(registry([]), 'http://localhost:6333')).toThrow('no enabled collections');
    expect(() => bindWorkspaceStoreTarget(registry(['same', 'same']), 'http://localhost:6333')).toThrow('duplicate collections');
    expect(() => bindWorkspaceStoreTarget(registry(['io-messages']), 'http://localhost:6333')).toThrow('collection name');
    const mismatched = registry(['alpha'], registry(['other']).sources);
    expect(() => bindWorkspaceStoreTarget(mismatched, 'http://localhost:6333')).toThrow('registry target mismatch');
  });

  it('verifies every configured name as one exact concrete collection', async () => {
    const target = bindWorkspaceStoreTarget(registry(['zeta', 'alpha']), 'http://localhost:6333');
    const lookupTarget = vi.fn(async (name: string): Promise<readonly WorkspaceTargetMatch[]> => [
      { kind: 'collection', collection: name },
    ]);
    await verifyWorkspaceStoreTarget(target, { qdrantUrl: 'HTTP://LOCALHOST:6333/', lookupTarget });
    expect(lookupTarget.mock.calls).toEqual([['alpha'], ['zeta']]);
  });

  it.each(['http://localhost:6334/qdrant', 'http://localhost:6333/other'])('refuses a conflicting lookup endpoint %s before querying', async qdrantUrl => {
    const target = bindWorkspaceStoreTarget(registry(['alpha']), 'http://localhost:6333/qdrant');
    const lookupTarget = vi.fn();
    await expect(verifyWorkspaceStoreTarget(target, { qdrantUrl, lookupTarget })).rejects.toThrow('endpoint mismatch');
    expect(lookupTarget).not.toHaveBeenCalled();
  });

  it.each<{ scenario: string; matches: readonly WorkspaceTargetMatch[]; error: string }>([
    { scenario: 'missing', matches: [], error: 'ambiguous or missing collection alpha' },
    { scenario: 'aliased', matches: [{ kind: 'alias', collection: 'physical' }], error: 'collection alpha is an alias' },
    {
      scenario: 'mismatched', matches: [{ kind: 'collection', collection: 'other' }],
      error: 'collection alpha did not match the concrete target',
    },
    {
      scenario: 'ambiguous',
      matches: [{ kind: 'collection', collection: 'alpha' }, { kind: 'alias', collection: 'other' }],
      error: 'ambiguous or missing collection alpha',
    },
  ])('refuses a $scenario lookup result', async ({ matches, error }) => {
    const target = bindWorkspaceStoreTarget(registry(['alpha']), 'http://localhost:6333');
    await expect(verifyWorkspaceStoreTarget(target, { qdrantUrl: target.qdrantUrl, lookupTarget: async () => matches }))
      .rejects.toThrow(error);
  });
});
