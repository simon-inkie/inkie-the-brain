import type { WorkspaceIndexRegistry } from './workspace-index-registry.js';

const COLLECTION = /^[A-Za-z0-9_-]{1,255}$/;
const LEGACY_TARGETS = new Set([
  'brain-vault', 'io-observations', 'io-reflections', 'io-messages', 'io-assets',
]);

export interface WorkspaceStoreTarget {
  readonly qdrantUrl: string;
  readonly collections: readonly string[];
}

export interface WorkspaceTargetMatch {
  readonly kind: 'collection' | 'alias';
  readonly collection: string;
}

export interface WorkspaceTargetLookup {
  readonly qdrantUrl: string;
  lookupTarget(name: string): Promise<readonly WorkspaceTargetMatch[]>;
}

function invalid(reason: string): never {
  throw new Error(`Invalid workspace store target: ${reason}`);
}

export function isWorkspaceCollectionName(name: unknown): name is string {
  return typeof name === 'string' && COLLECTION.test(name) && !LEGACY_TARGETS.has(name);
}

export function canonicalQdrantUrl(raw: string): string {
  if (typeof raw !== 'string' || !/^https?:\/\/[^/]+(?:\/|$)/i.test(raw) || /[\x00-\x20\x7f\\?#]/.test(raw)) {
    invalid('qdrantUrl');
  }
  if (raw.split('/', 3)[2].includes('@')) invalid('qdrantUrl credentials');
  let parsed: URL;
  try { parsed = new URL(raw); }
  catch { invalid('qdrantUrl'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') invalid('qdrantUrl protocol');
  if (parsed.username || parsed.password || parsed.search || parsed.hash) invalid('qdrantUrl credentials or suffix');
  if (!parsed.hostname) invalid('qdrantUrl host');
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}`;
}

export function bindWorkspaceStoreTarget(
  registry: WorkspaceIndexRegistry,
  qdrantUrl: string,
): WorkspaceStoreTarget {
  const configured = registry.targets;
  if (!Array.isArray(configured) || configured.length === 0) invalid('no enabled collections');
  const collections = [...new Set(configured)].sort();
  if (collections.length !== configured.length) invalid('duplicate collections');
  if (!collections.every(isWorkspaceCollectionName)) invalid('collection name');
  const sourceTargets = [...new Set(registry.sources.map(source => source.collection))].sort();
  if (sourceTargets.length !== collections.length || sourceTargets.some((target, index) => target !== collections[index])) {
    invalid('registry target mismatch');
  }
  return Object.freeze({
    qdrantUrl: canonicalQdrantUrl(qdrantUrl),
    collections: Object.freeze(collections),
  });
}

export function assertWorkspaceStoreTarget(target: WorkspaceStoreTarget): void {
  if (!target || canonicalQdrantUrl(target.qdrantUrl) !== target.qdrantUrl ||
      !Array.isArray(target.collections) || !target.collections.length)
    invalid('expected a canonical endpoint and enabled collections');
  let previous = '';
  for (const name of target.collections) {
    if (!isWorkspaceCollectionName(name) || name <= previous) invalid('expected sorted, distinct collection names');
    previous = name;
  }
}

export function matchesWorkspaceStoreTarget(value: unknown, target: WorkspaceStoreTarget): boolean {
  if (value === null || typeof value !== 'object' || Object.keys(value).length !== 2 ||
      !('qdrantUrl' in value) || value.qdrantUrl !== target.qdrantUrl ||
      !('collections' in value) || !Array.isArray(value.collections)) return false;
  const collections = value.collections;
  return collections.length === target.collections.length &&
    target.collections.every((name, index) => collections[index] === name);
}

export async function verifyWorkspaceStoreTarget(
  target: WorkspaceStoreTarget,
  lookup: WorkspaceTargetLookup,
): Promise<void> {
  assertWorkspaceStoreTarget(target);
  if (canonicalQdrantUrl(lookup.qdrantUrl) !== target.qdrantUrl) invalid('endpoint mismatch');
  for (const name of [...target.collections]) {
    const matches = await lookup.lookupTarget(name);
    if (!Array.isArray(matches) || matches.length !== 1) invalid(`ambiguous or missing collection ${name}`);
    const [match] = matches;
    if (match?.kind === 'alias') invalid(`collection ${name} is an alias`);
    if (match?.kind !== 'collection' || match.collection !== name) invalid(`collection ${name} did not match the concrete target`);
  }
}
