import { closeSync, readFileSync } from 'node:fs';
import { fail, inside, openHeldSync, revalidateHeld } from '../core/workspace-fs.js';
import { resolveWorkspaceRead, type Workspace } from '../core/workspace.js';
import { authoriseSessionPath, type IndexSource } from '../core/workspace-index-registry.js';

/** Evidence from a fresh held open, including nested mounts that may be lost
 * even while the declared root itself remains on the same mount. */
export function observeWorkspaceWatchRoot(ws: Workspace, entry: IndexSource): string {
  const authorise = (requested: string) => {
    const canonical = entry.sessionRoot
      ? authoriseSessionPath(ws, entry.sessionRoot, requested)
      : resolveWorkspaceRead(ws, requested);
    if (canonical !== requested) fail('WORKSPACE_WATCH_READINESS', 'watch root changed canonical identity');
    return canonical;
  };
  const { fd, target } = openHeldSync(entry.path, authorise, 'either');
  try {
    const mountId = /^mnt_id:\s+(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
    const mounts = readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n');
    if (!mountId || !mounts.some(row => row.startsWith(mountId + ' ')))
      fail('WORKSPACE_WATCH_READINESS', 'watch root mount identity is unavailable');
    const nested = mounts.filter(row => {
      const path = row.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
      return path && inside(entry.path, path, true);
    }).sort();
    const stat = revalidateHeld(fd, target, entry.path, authorise);
    return JSON.stringify([stat.dev, stat.ino, mountId, nested]);
  } finally {
    closeSync(fd);
  }
}
