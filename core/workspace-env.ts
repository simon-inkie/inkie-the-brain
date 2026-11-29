import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { brainEnvFiles, WATCHER_CALLER_SELECTORS } from './env-files.js';
import { isEmbedDryRun } from './dry-run.mjs';
import { loadWorkspace, resolveWorkspaceRead, validateWorkspaceAliases, workspaceRootAliases, type Workspace } from './workspace.js';
import { canonicalLoose, fail, missing } from './workspace-fs.js';
import { readWorkspaceTextSync } from './workspace-read.js';
export interface FoundationEnv { workspace:Workspace|null; values:NodeJS.ProcessEnv; warnings:string[] }
/** Public TypeScript line syntax and empty-value treatment are intentional.
 * Shell empty-variable semantics remain a separate caller integration concern. */
function entries(text:string):Array<[string,string]> {
  return text.split('\n').flatMap(line=>{const m=line.match(/^([^#]\w*)=(.+)$/); return m?[[m[1],m[2].trim()] as [string,string]]:[];});
}
/** Only for the watcher. Ambiguous settings favour read-only operation. */
export function watcherFileDryRun(text: string, parsed: string | undefined): boolean {
  const assignments = [...text.matchAll(/^[ \t]*(export[ \t]+)?EMBED_DRY_RUN[ \t]*=([^\r\n]*)/gm)];
  const [assignment] = assignments;
  const raw = assignment?.[2].trim();
  return text.startsWith('\uFEFF') || /\\[ \t]*\r?$/m.test(text) ||
    assignments.length > 1 || Boolean(assignment?.[1]) ||
    (raw === undefined) !== (parsed === undefined) || isEmbedDryRun(raw) || isEmbedDryRun(parsed);
}

export function* readFoundationEnvFiles(env: NodeJS.ProcessEnv, workspace: Workspace | null, warnings: string[], watcher = false) {
  const candidates = brainEnvFiles(env, workspace !== null);
  if (workspace && candidates.length && !workspace.externalReadOnlyEnv.includes('BRAIN_ENV_FILE'))
    fail('EXTERNAL_READ_NOT_DECLARED','BRAIN_ENV_FILE must be declared, including in-root files');
  const explicitPath = watcher ? env.BRAIN_ENV_FILE?.trim() : undefined;
  for (const path of candidates) {
    try {
      const text = workspace ? readWorkspaceTextSync(workspace, path, 256 * 1024) : readFileSync(path, 'utf8');
      if (watcher && text.includes('\0')) {
        warnings.push('Environment file contains an invalid NUL byte');
        continue;
      }
      yield { path, text };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!workspace) {
        if (code !== 'ENOENT' || path === explicitPath) warnings.push('Environment file unavailable');
        continue;
      }
      if (missing(error) || code === 'EACCES' || code === 'EPERM') {
        warnings.push('Declared environment file unavailable; retaining caller values');
        continue;
      }
      throw error;
    }
  }
}

export function loadFoundationEnv(env:NodeJS.ProcessEnv=process.env, watcher = false):FoundationEnv {
  const workspace=loadWorkspace(env); const values={...env}; const warnings:string[]=[];
  let dryRun = watcher && isEmbedDryRun(env.EMBED_DRY_RUN);
  for (const { path, text } of readFoundationEnvFiles(env, workspace, warnings, watcher)) {
    const parsed = watcher ? parseEnv(text) : undefined;
    if (parsed) dryRun ||= watcherFileDryRun(text, parsed.EMBED_DRY_RUN);
    const lines = parsed ? Object.entries(parsed) : entries(text);
    if (workspace) {
      const aliases=workspaceRootAliases(workspace);
      for (const [name,value] of lines) {
        if (!value) continue;
        if (name==='WORKSPACE_ROOT' && canonicalLoose(value)!==workspace.root) fail('LEGACY_ENV_CONFLICT','file cannot change WORKSPACE_ROOT');
        if (name==='WORKSPACE_MODE' && value!=='workspace') fail('LEGACY_ENV_CONFLICT','file cannot change workspace mode');
        if (name==='BRAIN_ENV_FILE' && resolveWorkspaceRead(workspace,value)!==resolveWorkspaceRead(workspace,path))
          fail('LEGACY_ENV_CONFLICT','file cannot change its selector');
        if (name in aliases || ['BRAIN_MESSAGE_INDEX_STATE','BRAIN_ASSET_INDEX_STATE','BRAIN_INDEX_STATE'].includes(name))
          validateWorkspaceAliases(workspace,{[name]:value});
      }
    }
    for (const [name,value] of lines) {
      if (name==='WORKSPACE_ROOT' || name==='WORKSPACE_MODE' || (watcher && WATCHER_CALLER_SELECTORS.some(selector => selector === name))) continue;
      if (watcher ? values[name] === undefined : !values[name]) values[name]=value;
    }
  }
  if (watcher) {
    values.EMBED_DRY_RUN = dryRun || warnings.length ? 'true' : 'false';
    if (values.BRAIN_WATCH_EXTRAS === undefined && values.BRAIN_WATCH_EXTRAS_DEFAULT !== undefined)
      values.BRAIN_WATCH_EXTRAS = values.BRAIN_WATCH_EXTRAS_DEFAULT;
  }
  if (workspace) validateWorkspaceAliases(workspace,values);
  return {workspace,values,warnings};
}
/** Mutation is a separate explicit choice after all entries validate. */
export function applyFoundationEnv(result:FoundationEnv,target:NodeJS.ProcessEnv=process.env):void {
  if (result.workspace) validateWorkspaceAliases(result.workspace,result.values);
  Object.assign(target,result.values);
}
