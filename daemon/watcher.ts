import { handleWorkspaceIndexEntrypoint } from '../core/indexer/workspace-plan.js';

try {
  const handled = await handleWorkspaceIndexEntrypoint('watcher', process.argv.slice(2), async (ws, registry, route, readRegistry) => {
    if (route.kind !== 'apply') throw new Error('Unsupported workspace watcher route');
    const { startWorkspaceWatcher } = await import('./workspace-watcher.js');
    const result = await startWorkspaceWatcher(ws, registry, route.spend, readRegistry);
    return result.status === 'watching' ? undefined : result;
  });
  if (!handled) {
    await import('./legacy-watcher.js');
  }
} catch (error) {
  console.error('Fatal:', (error as Error).message);
  process.exitCode = 1;
}
