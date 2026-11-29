import { applyWorkspaceLedgerProvision, planWorkspaceLedgerProvision } from '../../cli/workspace-index.js';
import { loadFoundationEnv } from '../../core/workspace-env.js';
import { loadWorkspaceIndexRegistry } from '../../core/workspace-index-registry.js';

// Exercise the operator directly in a fresh process for fault injection and
// guard checks that isolate ledger behaviour from CLI argument dispatch.
const callerEnv = { ...process.env };
function readInputs() {
  const { workspace, values } = loadFoundationEnv(callerEnv);
  if (!workspace) throw new Error('Workspace ledger provision requires an externally set WORKSPACE_ROOT');
  const registry = loadWorkspaceIndexRegistry(workspace, callerEnv.BRAIN_RUNTIME_CONFIG, values.BRAIN_MESSAGES_COLLECTION);
  return { ws: { ...workspace, env: values }, registry };
}

try {
  const { ws, registry } = readInputs();
  const result = process.argv[2] === '--apply'
    ? await applyWorkspaceLedgerProvision(ws, readInputs)
    : planWorkspaceLedgerProvision(ws, registry);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error('Error:', (error as Error).message);
  process.exitCode = 1;
}
