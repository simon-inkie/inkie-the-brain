import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import matter from 'gray-matter';
import { classifyWorkspaceFileEvent } from '../workspace-file-events.js';
import { bindWorkspaceStoreTarget, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget } from '../workspace-collection.js';
import { fail, inside, listHeldSync, readHeldSync } from '../workspace-fs.js';
import {
  isExcludedSessionPath, workspaceSourceKey, type IndexSource, type WorkspaceIndexRegistry,
} from '../workspace-index-registry.js';
import { resolveWorkspaceRead, type Workspace } from '../workspace.js';
import {
  ingestWorkspaceSources, type WorkspaceIngestOptions, type WorkspaceSourceWork,
} from './workspace-ingest.js';

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_CHUNK_CHARS = 2000 * 4;

function authoriseTextPath(ws: Workspace, source: IndexSource, requested: string): string {
  const path = resolveWorkspaceRead(ws, requested);
  if (path !== requested || !inside(source.path, path) || isExcludedSessionPath(ws, path))
    fail('WORKSPACE_TEXT_PATH_INVALID', 'text path changed or left its declared source');
  workspaceSourceKey(ws, path);
  return path;
}

function* textPaths(ws: Workspace, registry: WorkspaceIndexRegistry, source: IndexSource, unmapped?: (entry: IndexSource, source: string) => void): Generator<string> {
  const authorise = (requested: string) => authoriseTextPath(ws, source, requested);
  const pending = [authorise(source.path)];
  while (pending.length) {
    const path = pending.pop()!;
    if (isExcludedSessionPath(ws, path)) continue;
    const info = lstatSync(path);
    if (info.isDirectory()) {
      const entries = listHeldSync(path, authorise);
      for (const name of entries.reverse()) {
        if (!name.startsWith('.')) pending.push(join(path, name));
      }
    } else if (classifyWorkspaceFileEvent(
      registry, path, false, candidate => isExcludedSessionPath(ws, candidate), () => info.isFile() ? 'file' : 'unsafe',
    ).kind === 'add') {
      yield path;
    } else if (unmapped) {
      unmapped(source, workspaceSourceKey(ws, authorise(path)));
    }
  }
}

// Keep the public text point ID formula based on collection, source and chunk.
function pointId(collection: string, source: string, chunk: number): string {
  const hash = createHash('sha256').update(`${collection}:${source}:${chunk}`).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

function chunkText(body: string, title: string): { content: string; title: string }[] {
  const chunks = [];
  const sections = body.length <= MAX_CHUNK_CHARS ? [body] : body.split(/(?=^## )/m);
  for (const section of sections) {
    const heading = sections.length > 1 ? /^##\s+(.+)$/m.exec(section) : null;
    const chunkTitle = heading ? `${title} > ${heading[1]}` : title;
    let rest = section.trim();
    while (rest.length > MAX_CHUNK_CHARS) {
      const paragraph = rest.lastIndexOf('\n\n', MAX_CHUNK_CHARS);
      let end = paragraph > 0 ? paragraph : MAX_CHUNK_CHARS;
      // Keep a UTF-16 surrogate pair together at a hard split.
      if (/[\uDC00-\uDFFF]/.test(rest[end])) end--;
      chunks.push({ content: rest.slice(0, end).trimEnd(), title: chunkTitle });
      rest = rest.slice(end).trimStart();
    }
    if (rest) chunks.push({ content: rest, title: chunkTitle });
  }
  return chunks;
}

/** Discover and read only registry-declared text, without touching store or provider. */
export function* planWorkspaceText(
  ws: Workspace, registry: WorkspaceIndexRegistry, unmapped?: (entry: IndexSource, source: string) => void,
): Generator<WorkspaceSourceWork> {
  for (const entry of registry.sources) {
    if (entry.role === 'messages' || entry.role === 'assets') continue;
    for (const path of textPaths(ws, registry, entry, unmapped)) {
      const source = workspaceSourceKey(ws, authoriseTextPath(ws, entry, path));
      const bytes = readHeldSync(path, requested => authoriseTextPath(ws, entry, requested), MAX_INPUT_BYTES);
      const input = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const { content: body, data } = matter(input, {
        engines: {
          javascript: () => fail('WORKSPACE_TEXT_FRONTMATTER_INVALID', 'JavaScript frontmatter is disabled'),
        },
      });
      const { collection } = entry;
      const generation = createHash('sha256').update(bytes).digest('hex');
      const filename = basename(path, '.md');
      const title = typeof data.title === 'string' && data.title ? data.title : /^#\s+(.+)$/m.exec(body)?.[1].trim() ?? filename;
      const date = typeof data.date === 'string' && data.date ? data.date : /^\d{4}-\d{2}-\d{2}/.exec(filename)?.[0] ?? null;
      const tags = Object.freeze(Array.isArray(data.tags) ? data.tags.filter(tag => typeof tag === 'string') : []);
      const chunks = chunkText(body, title);
      const units = chunks.map(({ content, title }, chunk) => Object.freeze({
        id: pointId(collection, source, chunk),
        text: content,
        payload: Object.freeze({ title, date, tags, chunk, totalChunks: chunks.length, content }),
      }));
      yield Object.freeze({ collection, source, generation, units: Object.freeze(units) });
    }
  }
}

export function ingestWorkspaceText(
  ws: Workspace, registry: WorkspaceIndexRegistry, target: WorkspaceStoreTarget, options: WorkspaceIngestOptions,
) {
  const boundTarget = bindWorkspaceStoreTarget(registry, target.qdrantUrl);
  if (!matchesWorkspaceStoreTarget(target, boundTarget))
    fail('WORKSPACE_TARGET_INVALID', 'target does not match the registry binding');
  return ingestWorkspaceSources(ws, boundTarget, planWorkspaceText(ws, registry), options);
}
