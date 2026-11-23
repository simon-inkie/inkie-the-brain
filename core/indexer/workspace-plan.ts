import { relative } from 'node:path';
import { applyFoundationEnv, loadFoundationEnv } from '../workspace-env.js';
import type { Workspace } from '../workspace.js';
import { loadWorkspaceIndexRegistry, type WorkspaceIndexRegistry } from '../workspace-index-registry.js';
import { discoverCCSessions } from './cc-session-discovery.js';
import { discoverWorkspaceSessions } from './workspace-sessions.js';

type Entrypoint = 'cli' | 'watcher';
type Route = { kind: 'apply'; spend: boolean } | { kind: 'compare' };
type Request = Route | { kind: 'plan' };
type RunWorkspaceRoute = (
  ws: Workspace, registry: WorkspaceIndexRegistry, route: Route, readRegistry: () => WorkspaceIndexRegistry,
) => Promise<unknown>;

function workspaceRequest(entrypoint: Entrypoint, args: readonly string[]): Request {
  const [command, ...flags] = args;
  if (entrypoint === 'watcher') {
    if (args.length === 0 || args.length === 1 && command === '--plan') return { kind: 'plan' };
    if (command === '--apply') {
      if (flags.length === 0) throw new Error('Workspace watcher apply requires explicit --spend');
      if (flags.length === 1 && flags[0] === '--spend') return { kind: 'apply', spend: true };
    }
  } else if (command === 'reindex') {
    if (flags.length === 0 || flags.length === 1 && flags[0] === '--plan') return { kind: 'plan' };
    if (flags.length === 1 && flags[0] === '--compare-store') return { kind: 'compare' };
    if (flags[0] === '--apply' && (flags.length === 1 || flags.length === 2 && flags[1] === '--spend')) {
      return { kind: 'apply', spend: flags.length === 2 };
    }
  }
  throw new Error('Unsupported workspace indexing arguments');
}

/** Runs before the entrypoint can evaluate legacy config or provider modules. */
export async function handleWorkspaceIndexEntrypoint(
  entrypoint: Entrypoint, args: readonly string[], runRoute: RunWorkspaceRoute,
): Promise<boolean> {
  if (entrypoint === 'cli' && args[0] === 'ledger') {
    const [, subcommand, flag] = args;
    if (subcommand !== 'provision' || args.length > 3 || args.length === 3 && flag !== '--apply')
      throw new Error('Unsupported workspace indexing arguments');

    const callerEnv = { ...process.env };
    const readInputs = () => {
      const foundation = callerEnv.WORKSPACE_ROOT?.trim() ? loadFoundationEnv(callerEnv) : undefined;
      if (!foundation?.workspace)
        throw new Error('Workspace indexing requires an externally set WORKSPACE_ROOT');
      const { workspace, values } = foundation;
      const registry = loadWorkspaceIndexRegistry(workspace, callerEnv.BRAIN_RUNTIME_CONFIG, values.BRAIN_MESSAGES_COLLECTION);
      return { ws: { ...workspace, env: values }, registry };
    };
    const { ws, registry } = readInputs();
    // The OpenClaw hooks typecheck core through a symlink. Resolve this CLI-only import at runtime.
    const operatorModule = '../../cli/workspace-index.js';
    const { planWorkspaceLedgerProvision, applyWorkspaceLedgerProvision }: {
      planWorkspaceLedgerProvision(ws: Workspace, registry: WorkspaceIndexRegistry): unknown;
      applyWorkspaceLedgerProvision(ws: Workspace, reload: typeof readInputs): Promise<unknown>;
    } = await import(operatorModule);
    const result = flag === '--apply'
      ? await applyWorkspaceLedgerProvision(ws, readInputs)
      : planWorkspaceLedgerProvision(ws, registry);
    console.log(JSON.stringify(result));
    return true;
  }

  const [command, ...flags] = args;
  const operator = entrypoint === 'cli' && (command === 'replay' ||
    command === 'agent' && (flags[0] === 'init' || flags[0] === 'repair'));
  if (operator && !process.env.WORKSPACE_ROOT?.trim() && (command === 'replay' || flags[0] === 'repair'))
    throw new Error('Workspace indexing requires an externally set WORKSPACE_ROOT');

  const selector = process.env.BRAIN_RUNTIME_CONFIG;
  const foundation = loadFoundationEnv(process.env, entrypoint === 'watcher');
  const ws = foundation.workspace;
  if (operator && ws) {
    const callerEnv = { ...process.env };
    const reload = () => {
      const { workspace, values } = loadFoundationEnv(callerEnv);
      if (!workspace) throw new Error('Workspace indexing requires an externally set WORKSPACE_ROOT');
      const ws = { ...workspace, env: values };
      return { ws, registry: loadWorkspaceIndexRegistry(ws, callerEnv.BRAIN_RUNTIME_CONFIG, values.BRAIN_MESSAGES_COLLECTION) };
    };
    // Resolve the CLI-only operator at runtime when core is symlinked into a hook.
    const operatorModule = '../../cli/workspace-index.js';
    const { runWorkspaceMaintenance }: {
      runWorkspaceMaintenance(args: readonly string[], readInputs: typeof reload): Promise<unknown>;
    } = await import(operatorModule);
    const result = await runWorkspaceMaintenance(args, reload);
    if (result !== undefined) console.log(JSON.stringify(result));
    return true;
  }
  if (!ws) {
    const workspaceOnly = entrypoint === 'watcher' ? args.length !== 0 :
      command === 'reindex' || command === '--plan' || command === '--compare-store' ||
      command === '--apply' || command === '--spend' || command === 'doctor' ||
      command === 'health' || command === 'prune-orphans';
    if (workspaceOnly) throw new Error('Workspace indexing requires an externally set WORKSPACE_ROOT');
    applyFoundationEnv(foundation);
    return false;
  }

  if (entrypoint === 'cli' && command === 'search') {
    const registry = loadWorkspaceIndexRegistry(ws, selector, foundation.values.BRAIN_MESSAGES_COLLECTION);
    applyFoundationEnv(foundation);
    // Resolve the CLI-only operator at runtime, including when core is symlinked into a hook.
    const operatorModule = '../../cli/workspace-index.js';
    const { searchWorkspace }: {
      searchWorkspace(ws: Workspace, registry: WorkspaceIndexRegistry, args: readonly string[]): Promise<unknown>;
    } = await import(operatorModule);
    console.log(JSON.stringify(await searchWorkspace({ ...ws, env: foundation.values }, registry, flags)));
    return true;
  }
  if (entrypoint === 'cli' && (command === 'doctor' || command === 'health' || command === 'prune-orphans')) {
    const compare = flags.length === 1 && flags[0] === '--compare-store';
    if (flags.length && !compare) throw new Error('Unsupported workspace indexing arguments');
    const registry = loadWorkspaceIndexRegistry(ws, selector, foundation.values.BRAIN_MESSAGES_COLLECTION);
    const { reportWorkspace } = await import('./workspace-report.js');
    console.log(JSON.stringify(await reportWorkspace({ ...ws, env: foundation.values }, registry, command, compare)));
    return true;
  }

  const request = workspaceRequest(entrypoint, args);
  const effective = { ...ws, env: foundation.values };
  const readRegistry = () => loadWorkspaceIndexRegistry(ws, selector, foundation.values.BRAIN_MESSAGES_COLLECTION);
  const registry = readRegistry();
  if (request.kind === 'apply') {
    applyFoundationEnv(foundation);
    const result = await runRoute(effective, registry, request, readRegistry);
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
  const storeCounts = request.kind === 'compare' ? await runRoute(effective, registry, request, readRegistry) : undefined;
  console.log(JSON.stringify({ workspaceId: ws.workspaceId, targets: registry.targets, sources, storeCounts }));
  return true;
}
