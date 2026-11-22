import { relative } from 'node:path';
import { applyFoundationEnv, loadFoundationEnv } from '../workspace-env.js';
import type { Workspace } from '../workspace.js';
import { loadWorkspaceIndexRegistry, type WorkspaceIndexRegistry } from '../workspace-index-registry.js';
import { discoverCCSessions } from './cc-session-discovery.js';
import { discoverWorkspaceSessions } from './workspace-sessions.js';

type Entrypoint = 'cli' | 'watcher';
type Route = { kind: 'apply'; spend: boolean } | { kind: 'compare' };
type RunWorkspaceRoute = (
  ws: Workspace, registry: WorkspaceIndexRegistry, route: Route, readRegistry: () => WorkspaceIndexRegistry,
) => Promise<unknown>;

/** Runs before the entrypoint can evaluate legacy config or provider modules. */
export async function handleWorkspaceIndexEntrypoint(
  entrypoint: Entrypoint, args: readonly string[], runRoute: RunWorkspaceRoute,
): Promise<boolean> {
  const selector = process.env.BRAIN_RUNTIME_CONFIG;
  const foundation = loadFoundationEnv();
  const ws = foundation.workspace;
  const plan = entrypoint === 'watcher'
    ? (ws !== null && args.length === 0) || args.length === 1 && args[0] === '--plan'
    : args[0] === 'reindex' && (args.length === 1 || args.length === 2 && args[1] === '--plan');

  if (!ws) {
    if (plan) throw new Error('Planning workspace indexing requires an externally set WORKSPACE_ROOT');
    applyFoundationEnv(foundation);
    return false;
  }
  const apply = entrypoint === 'cli'
    ? args[0] === 'reindex' && args[1] === '--apply' && (args.length === 2 || args.length === 3 && args[2] === '--spend')
    : args[0] === '--apply' && args[1] === '--spend' && args.length === 2;
  const compare = entrypoint === 'cli' && args.length === 2 && args[0] === 'reindex' && args[1] === '--compare-store';
  if (!plan && !apply && !compare) {
    if (entrypoint === 'watcher' && args.length === 1 && args[0] === '--apply')
      throw new Error('Workspace watcher apply requires explicit --spend');
    throw new Error('Unsupported workspace indexing arguments');
  }

  const effective = { ...ws, env: foundation.values };
  const readRegistry = () => loadWorkspaceIndexRegistry(ws, selector, foundation.values.BRAIN_MESSAGES_COLLECTION);
  const registry = readRegistry();
  if (apply) {
    applyFoundationEnv(foundation);
    const result = await runRoute(effective, registry, { kind: 'apply', spend: args.includes('--spend') }, readRegistry);
    if (result !== undefined) console.log(JSON.stringify(result));
    return true;
  }
  const sources = [];
  for (const source of registry.sources) {
    const root = source.sessionRoot;
    const selected = root?.runtime === 'claude' ? await discoverCCSessions({ ws, registry, root })
      : root ? await discoverWorkspaceSessions(ws, registry, root) : undefined;
    sources.push({
      id: source.id,
      role: source.role,
      collection: source.collection,
      sourceRoot: root?.externalEnv ? `external://${root.id}` : relative(ws.root, source.path),
      ...(selected && {
        sessions: selected.sessions.map(({ sessionId, agentName, sourceKey }) => ({ sessionId, agentName, sourceKey })),
        unmapped: selected.unmappedDirs,
      }),
    });
  }
  const storeCounts = compare ? await runRoute(effective, registry, { kind: 'compare' }, readRegistry) : undefined;
  console.log(JSON.stringify({ workspaceId: ws.workspaceId, targets: registry.targets, sources, storeCounts }));
  return true;
}
