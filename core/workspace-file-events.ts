import { extname, isAbsolute, relative, resolve } from 'node:path';
import { inside } from './workspace-fs.js';
import type { IndexSource, SessionRoot, WorkspaceIndexRegistry } from './workspace-index-registry.js';

export type WorkspacePathKind = 'file' | 'absent' | 'directory' | 'unsafe';
export type WorkspaceAssetType = 'image' | 'audio' | 'pdf';

export type WorkspaceFileEvent =
  | { readonly kind: 'ignore' | 'refuse' }
  | { readonly kind: 'add' | 'change' | 'unlink'; readonly entry: IndexSource; readonly assetType?: WorkspaceAssetType };

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
};

export function getMimeType(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

export function classifyWorkspaceAsset(path: string): WorkspaceAssetType | 'sidecar' | undefined {
  const mime = getMimeType(path);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  const owner = /^(.*)(\.transcript\.txt|\.md)$/i.exec(path)?.[1];
  if (owner && getMimeType(owner) !== 'application/octet-stream') return 'sidecar';
  return undefined;
}

export function isWorkspaceSessionDirectory(root: SessionRoot, name: string, depth: number): boolean {
  if (name.startsWith('.') || name === 'subagents' || name.endsWith('.jsonl')) return false;
  return root.runtime === 'claude' ? depth === 0 && !extname(name) : depth < 3 && /^\d{2,4}$/.test(name);
}

/** Classify registry eligibility from caller-supplied observations. Presence
 * alone grants neither ingest attribution nor permission to delete. */
export function classifyWorkspaceFileEvent(
  registry: WorkspaceIndexRegistry,
  path: string,
  known: boolean,
  excluded: (path: string) => boolean,
  observe: (path: string) => WorkspacePathKind,
): WorkspaceFileEvent {
  if (!isAbsolute(path) || /[\\\0]/.test(path) || resolve(path) !== path) return { kind: 'refuse' };

  const unmapped = { kind: known ? 'refuse' : 'ignore' } as const;
  const entries = registry.sources.filter(entry => inside(entry.path, path));
  if (entries.length > 1) return { kind: 'refuse' };
  const [entry] = entries;
  if (!entry || excluded(path)) return unmapped;
  const parts = relative(entry.path, path).split('/').filter(Boolean);
  if (parts.some(part => part.startsWith('.'))) return unmapped;

  let assetType: WorkspaceAssetType | undefined;
  if (entry.role === 'messages') {
    const root = entry.sessionRoot;
    if (!root || !parts.at(-1)?.endsWith('.jsonl') ||
        !parts.slice(0, -1).every((part, depth) => isWorkspaceSessionDirectory(root, part, depth))) return unmapped;
  } else if (entry.role === 'assets') {
    const type = classifyWorkspaceAsset(path);
    if (!type || type === 'sidecar') return unmapped;
    assetType = type;
  } else if (!path.endsWith('.md')) return unmapped;

  const kind = observe(path);
  if (kind === 'file') return { kind: known ? 'change' : 'add', entry, assetType };
  if (kind === 'absent') return known ? { kind: 'unlink', entry, assetType } : unmapped;
  return kind === 'directory' ? unmapped : { kind: 'refuse' };
}
