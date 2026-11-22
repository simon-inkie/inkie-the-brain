import type { Workspace } from '../core/workspace.js';
import type { WorkspaceIndexRegistry } from '../core/workspace-index-registry.js';
import { bindWorkspaceStoreTarget } from '../core/workspace-collection.js';
import type { WorkspaceExecutionDependencies } from '../core/indexer/workspace-execution.js';

export async function applyWorkspaceReindex(
  ws: Workspace, registry: WorkspaceIndexRegistry, spend: boolean,
  deps?: WorkspaceExecutionDependencies,
) {
  if (ws.env.EMBED_DRY_RUN === 'true') return { status: 'dry-run', sources: [] };
  const { executeWorkspaceTick, openWorkspaceExecution, workspaceExecutionDependencies, workspaceExecutionTarget } =
    await import('../core/indexer/workspace-execution.js');
  const target = workspaceExecutionTarget(ws, registry);
  const options = await openWorkspaceExecution(ws, target, spend, deps ?? workspaceExecutionDependencies);
  const result = await executeWorkspaceTick(ws, registry, target, options);
  return { ...result, obsoleteAndUnownedPoints: 'retained' };
}

export async function compareWorkspaceReindex(ws: Workspace, registry: WorkspaceIndexRegistry) {
  const target = bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL ?? '');
  const { compareWorkspaceStore } = await import('../core/qdrant/workspace-read.js');
  return compareWorkspaceStore(target, ws.env.QDRANT_API_KEY);
}
