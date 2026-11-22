import { handleWorkspaceIndexEntrypoint } from '../core/indexer/workspace-plan.js';

try {
  const handled = await handleWorkspaceIndexEntrypoint('cli', process.argv.slice(2), async (ws, registry, route) => {
    const { applyWorkspaceReindex, compareWorkspaceReindex } = await import('./workspace-index.js');
    return route.kind === 'apply' ? applyWorkspaceReindex(ws, registry, route.spend) : compareWorkspaceReindex(ws, registry);
  });
  if (!handled) {
    await import('./legacy-index.js');
  }
} catch (error) {
  console.error('Error:', (error as Error).message);
  process.exitCode = 1;
}
