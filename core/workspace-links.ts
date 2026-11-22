import { relative, resolve } from 'node:path';
import { fail, inside } from './workspace-fs.js';
import { resolveWorkspaceRead, type Workspace } from './workspace.js';

function invalid(): never {
  return fail('WORKSPACE_LINK_INVALID', 'expected a workspace-relative link outside derived local state');
}

function validSegment(segment: string): boolean {
  return !!segment && segment !== '.' && segment !== '..' && !/[\/\\\0]/.test(segment);
}

function authoriseLinkPath(ws: Workspace, requested: string): string {
  const path = resolve(ws.root, requested);
  if ((!inside(ws.root, path, true) && !inside(ws.requestedRoot, path, true)) ||
      inside(ws.paths.local, path) || inside(resolve(ws.root, ws.declaredPaths.local), path)) invalid();
  const target = resolveWorkspaceRead(ws, path);
  if (!inside(ws.root, target, true) || inside(ws.paths.local, target)) invalid();
  return target;
}

export function createWorkspaceLink(ws: Workspace, path: string): string {
  const segments = relative(ws.root, authoriseLinkPath(ws, path)).split('/');
  if (!segments.every(validSegment)) invalid();
  const encoded = segments.map(segment => encodeURIComponent(segment)
    .replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase()));
  return `ws:${encoded.join('/')}`;
}

export function resolveWorkspaceLink(ws: Workspace, link: string): string {
  if (!link.startsWith('ws:') || /[?#\x00-\x20\x7f]/.test(link)) invalid();
  let segments: string[];
  try { segments = link.slice(3).split('/').map(segment => decodeURIComponent(segment)); }
  catch { invalid(); }
  if (!segments.every(validSegment)) invalid();
  return authoriseLinkPath(ws, segments.join('/'));
}
