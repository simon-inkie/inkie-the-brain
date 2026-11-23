import { isEmbedDryRun } from "../core/dry-run.mjs";
import { join, relative } from 'node:path';
import type { Workspace } from '../core/workspace.js';
import type { WorkspaceIndexRegistry } from '../core/workspace-index-registry.js';
import {
  bindWorkspaceStoreTarget, canonicalQdrantUrl, isWorkspaceCollectionName, matchesWorkspaceStoreTarget,
} from '../core/workspace-collection.js';
import type { WorkspaceExecutionDependencies } from '../core/indexer/workspace-execution.js';
import type { SearchFilter } from '../core/qdrant/client.js';
import { fail, WorkspaceError } from '../core/workspace-fs.js';

export async function applyWorkspaceReindex(
  ws: Workspace, registry: WorkspaceIndexRegistry, spend: boolean,
  deps?: WorkspaceExecutionDependencies,
) {
  if (isEmbedDryRun(ws.env.EMBED_DRY_RUN)) return { status: 'dry-run', sources: [] };
  const { executeWorkspaceTick, openWorkspaceExecution, workspaceExecutionDependencies, workspaceExecutionTarget } =
    await import('../core/indexer/workspace-execution.js');
  const target = workspaceExecutionTarget(ws, registry);
  const options = await openWorkspaceExecution(ws, target, spend, deps ?? workspaceExecutionDependencies);
  const result = await executeWorkspaceTick(ws, registry, target, options);
  return { ...result, obsoleteAndUnownedPoints: 'retained' };
}

export async function compareWorkspaceReindex(ws: Workspace, registry: WorkspaceIndexRegistry) {
  if (!registry.targets.length) return [];
  const target = bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL ?? '');
  const { compareWorkspaceStore } = await import('../core/qdrant/workspace-read.js');
  return compareWorkspaceStore(target, ws.env.QDRANT_API_KEY);
}

function queryDate(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value))
    fail('WORKSPACE_QUERY_INVALID', 'expected an ISO date or datetime');
  const day = Date.parse(value.slice(0, 10));
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10) ||
      Number(value.slice(11, 13)) > 23)
    fail('WORKSPACE_QUERY_INVALID', 'expected a valid calendar date and time');
  return time;
}

function parseWorkspaceQuery(args: readonly string[], env: NodeJS.ProcessEnv) {
  const [text = '', ...flags] = args;
  if (!text.trim() || text.startsWith('--')) fail('WORKSPACE_QUERY_INVALID', 'expected non-empty query text');
  const seen = new Set<string>();
  const filter: SearchFilter = {};
  let collection: string | undefined;
  let spend = false;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (seen.has(flag)) fail('WORKSPACE_QUERY_INVALID', 'duplicate search flag');
    seen.add(flag);
    if (flag === '--spend') { spend = true; continue; }
    const value = flags[++i];
    if (!value?.trim() || value.startsWith('--')) fail('WORKSPACE_QUERY_INVALID', 'expected a search flag value');
    switch (flag) {
      case '--collection':
        if (!isWorkspaceCollectionName(value)) fail('WORKSPACE_QUERY_INVALID', 'expected a concrete workspace collection name');
        collection = value;
        break;
      case '--agents':
        filter.agentNames = value.split(',').map(name => name.trim()).map(name => name === '__own__' ? env.AGENT_NAME ?? '' : name);
        if (filter.agentNames.some(name => !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)))
          fail('WORKSPACE_QUERY_INVALID', 'expected agent names or a configured __own__ agent');
        break;
      case '--from': filter.from = value; break;
      case '--to': filter.to = value; break;
      default: fail('WORKSPACE_QUERY_INVALID', 'unsupported search flag');
    }
  }
  const from = filter.from ? queryDate(filter.from) : -Infinity;
  const to = filter.to ? queryDate(filter.to) : Infinity;
  if (from > to) fail('WORKSPACE_QUERY_INVALID', 'date bounds are reversed');
  return { text, collection, spend, filter };
}

export async function searchWorkspace(ws: Workspace, registry: WorkspaceIndexRegistry, args: readonly string[]) {
  const { text, collection, spend, filter } = parseWorkspaceQuery(args, ws.env);
  if (collection && !registry.targets.includes(collection))
    fail('WORKSPACE_QUERY_INVALID', 'collection is not enabled in the workspace registry');
  if (!registry.targets.length) {
    if (ws.env.QDRANT_URL !== undefined) canonicalQdrantUrl(ws.env.QDRANT_URL);
    return { status: 'empty', results: [] };
  }
  const target = bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL ?? '');
  const collections = collection ? [collection] : target.collections;
  const { openWorkspaceQdrant, queryWorkspaceStore, workspaceTargetValidator } = await import('../core/qdrant/workspace-read.js');
  const client = await openWorkspaceQdrant(target, ws.env.QDRANT_API_KEY);
  const validate = workspaceTargetValidator(client, target);
  await validate(target, collections[0]);
  if (isEmbedDryRun(ws.env.EMBED_DRY_RUN)) return { status: 'dry-run', results: [] };
  if (!spend) return { status: 'spend-required', results: [] };

  const env = ws.env;
  const providerName = (env.EMBED_PROVIDER || 'gemini').trim().toLowerCase();
  const dimensions = Number(env.EMBED_DIMENSIONS || '768');
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 ||
      (env.EMBED_MODEL !== undefined && !env.EMBED_MODEL.trim()) ||
      (providerName === 'gemini' && !env.GEMINI_API_KEY?.trim()) ||
      (providerName === 'openai' && !env.EMBED_MODEL?.trim()) ||
      !['gemini', 'openai'].includes(providerName)) {
    fail('WORKSPACE_QUERY_PROVIDER_INVALID', 'invalid embedding backend, credentials, model or dimensions');
  }
  if (providerName === 'openai' && env.EMBED_BASE_URL !== undefined) {
    try { canonicalQdrantUrl(env.EMBED_BASE_URL); }
    catch { fail('WORKSPACE_QUERY_PROVIDER_INVALID', 'invalid OpenAI-compatible embedding endpoint'); }
  }
  const { config } = await import('../core/config.js');
  const { workspaceProviderOptions } = await import('../core/embedder/workspace-provider.js');
  // Reuse the text estimate with the actual query prefix and no media capability.
  const { spend: estimation } = workspaceProviderOptions({
    ...env, EMBED_DRY_RUN: 'true', EMBED_DOCUMENT_PREFIX: providerName === 'openai' ? env.EMBED_QUERY_PREFIX : undefined,
  }, dimensions);
  const amount = estimation.estimate({ id: '', text, payload: {} });
  const { createWorkspaceSpendTick, readWorkspaceLedger, readWorkspaceSpendCaps } =
    await import('../core/embedder/workspace-ledger.js');
  readWorkspaceSpendCaps(env);
  readWorkspaceLedger(ws, target, true);
  const { withWorkspaceWriter } = await import('../core/workspace-lock.js');
  return withWorkspaceWriter(ws, async writer => {
    await validate(target, collections[0]);
    const tick = createWorkspaceSpendTick(ws, target, writer, env);
    const vector = await tick.runUnit(amount, async () => {
      const { createProvider } = await import('../core/embedder/provider.js');
      const provider = createProvider(env);
      try { return await provider.embed(text, 'RETRIEVAL_QUERY'); }
      catch (cause) {
        throw Object.assign(new WorkspaceError(
          'WORKSPACE_WRITE_UNCERTAIN', 'provider settlement is unverified and requires writer lock reconciliation',
        ), { cause });
      }
    });
    const { validVector } = await import('../core/indexer/workspace-ingest.js');
    if (!Array.isArray(vector) || !validVector(vector, dimensions))
      fail('WORKSPACE_VECTOR_INVALID', 'query embedding does not match configured dimensions');
    const { limit, scoreThreshold, collectionWeights } = config.searchDefaults;
    const messageCollection = registry.sources.find(source => source.role === 'messages')?.collection;
    const results = await queryWorkspaceStore(client, target, collections, vector, {
      limit, scoreThreshold, messageCollection, messageWeight: collectionWeights[config.collections.messages], filter,
    });
    return { status: 'complete', results };
  });
}

export function planWorkspaceLedgerProvision(ws: Workspace, registry: WorkspaceIndexRegistry) {
  return {
    status: 'plan',
    workspaceId: ws.workspaceId,
    storeTarget: bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL ?? ''),
    ledgerPath: relative(ws.root, join(ws.indexDir, 'embed-spend-ledger.json')),
  };
}

export async function applyWorkspaceLedgerProvision(
  ws: Workspace, reload: () => { ws: Workspace; registry: WorkspaceIndexRegistry },
) {
  const { assertWorkspaceWriter, withWorkspaceWriter } = await import('../core/workspace-lock.js');
  return withWorkspaceWriter(ws, async writer => {
    const readInputs = () => {
      const { ws: current, registry } = reload();
      assertWorkspaceWriter(current, writer);
      const target = bindWorkspaceStoreTarget(registry, current.env.QDRANT_URL ?? '');
      return { ws: current, target, apiKey: current.env.QDRANT_API_KEY };
    };
    const before = readInputs();
    const { openWorkspaceQdrant, workspaceTargetValidator } = await import('../core/qdrant/workspace-read.js');
    const client = await openWorkspaceQdrant(before.target, before.apiKey);
    await workspaceTargetValidator(client, before.target)(before.target, before.target.collections[0]);
    const after = readInputs();
    if (!matchesWorkspaceStoreTarget(after.target, before.target) || after.apiKey !== before.apiKey)
      throw new Error('Workspace store inputs changed during ledger provision');
    const { provisionWorkspaceLedger } = await import('../core/embedder/workspace-ledger.js');
    return { status: 'provisioned', ...provisionWorkspaceLedger(after.ws, after.target, writer) };
  });
}

function maintenanceFlags(args: readonly string[], selectors: readonly string[]) {
  const values = new Map<string, string>();
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag.startsWith('--plan-digest='))
      fail('WORKSPACE_PLAN_DIGEST_INVALID', 'pass the SHA-256 as a separate option value');
    if (seen.has(flag))
      fail(flag === '--plan-digest' ? 'WORKSPACE_PLAN_DIGEST_INVALID' : 'WORKSPACE_OPERATION_INVALID', 'duplicate option');
    seen.add(flag);
    if (flag === '--apply' || flag === '--spend') continue;
    if (flag !== '--plan-digest' && !selectors.includes(flag))
      fail('WORKSPACE_OPERATION_INVALID', 'unsupported workspace operation option');
    const value = args[++i];
    if (!value || value.startsWith('--') || (flag === '--plan-digest' && !/^[0-9a-fA-F]{64}$/.test(value)))
      fail(flag === '--plan-digest' ? 'WORKSPACE_PLAN_DIGEST_INVALID' : 'WORKSPACE_OPERATION_INVALID', 'invalid option value');
    values.set(flag, value);
  }
  const apply = seen.has('--apply');
  const spend = seen.has('--spend');
  const digest = values.get('--plan-digest')?.toLowerCase();
  if (digest && !apply) fail('WORKSPACE_PLAN_DIGEST_INVALID', 'a plan digest is only accepted with --apply');
  if (apply && !digest) fail('WORKSPACE_PLAN_DIGEST_REQUIRED', 'apply requires the digest from a displayed plan');
  if (spend && (!apply || !selectors.length)) fail('WORKSPACE_OPERATION_INVALID', 'spend requires replay apply');
  return { values, spend, digest };
}

export async function runWorkspaceMaintenance(
  args: readonly string[], reload: import('../core/indexer/workspace-operation-plan.js').ReloadWorkspacePlan,
) {
  if (args[0] === 'replay') {
    const { values, spend, digest } = maintenanceFlags(args.slice(1), ['--runtime', '--source', '--agent']);
    const runtime = values.get('--runtime');
    const source = values.get('--source');
    const agent = values.get('--agent');
    if ((runtime !== 'claude' && runtime !== 'codex') || !source || !agent)
      fail('WORKSPACE_OPERATION_INVALID', 'replay requires --runtime claude|codex, --source and --agent');
    const { replayWorkspaceSession } = await import('../core/indexer/workspace-replay.js');
    return replayWorkspaceSession(reload, { runtime, source, agent }, digest, spend);
  }

  const [, subcommand, name, ...flags] = args;
  if (name === '--plan-digest' || name?.startsWith('--plan-digest='))
    fail('WORKSPACE_PLAN_DIGEST_INVALID', 'a plan digest must follow the agent name');
  if (!name || !/^[a-z0-9][a-z0-9-]*$/i.test(name))
    fail('WORKSPACE_OPERATION_INVALID', 'expected an agent name using alphanumerics and hyphens');
  if (subcommand === 'repair') {
    const { digest } = maintenanceFlags(flags, []);
    const { repairWorkspaceAgent } = await import('./workspace-scaffold.js');
    return repairWorkspaceAgent(reload, name, digest);
  }

  let link: string | undefined;
  let relink = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--relink' && !relink) relink = true;
    else if (flags[i] === '--link' && !link && flags[i + 1] && !flags[i + 1].startsWith('--')) link = flags[++i];
    else fail(flags[i] === '--plan-digest' ? 'WORKSPACE_PLAN_DIGEST_INVALID' : 'WORKSPACE_OPERATION_INVALID',
      'agent init accepts --link <dir> and --relink');
  }
  if (relink && !link) fail('WORKSPACE_OPERATION_INVALID', '--relink requires --link');
  const { initWorkspaceAgent } = await import('./workspace-scaffold.js');
  try { return await initWorkspaceAgent(reload, name, link, relink); }
  catch (error) {
    const code = (error as { code?: string }).code;
    process.exitCode = code === 'WORKSPACE_INIT_LINK_CONFLICT' ? 3 : code === 'WORKSPACE_INIT_LINK_INVALID' ? 1 : 2;
    if (error instanceof WorkspaceError) console.error('Error:', error.message);
    else console.error('Error: [workspace] WORKSPACE_INIT_FAILED: scaffold or pointer preflight or publication failed');
    return undefined;
  }
}
