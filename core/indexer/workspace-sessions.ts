import { Buffer } from 'node:buffer';
import { basename, isAbsolute, join, relative } from 'node:path';
import { closeSync, fstatSync } from 'node:fs';
import { classifyWorkspaceFileEvent, isWorkspaceSessionDirectory } from '../workspace-file-events.js';
import { listHeldSync, openHeldSync, revalidateHeld, WorkspaceError } from '../workspace-fs.js';
import { openHeldRead } from '../workspace-read.js';
import { resolveWorkspaceRead, type Workspace } from '../workspace.js';
import { authoriseSessionPath, isExcludedSessionPath, sessionSourceKey, type SessionRoot, type SessionRuntime, type WorkspaceIndexRegistry } from '../workspace-index-registry.js';

interface SessionIdentity {
  runtime: SessionRuntime;
  sessionId: string;
  projectPath: string;
  metadataAgentId?: unknown;
}

export interface WorkspaceSession {
  projectDir: string;
  agentName: string;
  filePath: string;
  sessionId: string;
  sourceKey: string;
}

const METADATA_PREFIX_BYTES = 64 * 1024;

export function resolveSessionAgent(identity: SessionIdentity, registry: WorkspaceIndexRegistry): { agentId: string | null; reason: string } {
  const rule = registry.sessionRules.find(item => item.runtime === identity.runtime && item.projectPath === identity.projectPath);
  const metadata = identity.metadataAgentId;
  const known = (id: unknown) => typeof id === 'string' && registry.agents.some(agent => agent.id === id);
  if (metadata !== undefined && !known(metadata)) return { agentId: null, reason: 'invalid-metadata-agent' };
  if (rule && metadata !== undefined && metadata !== rule.agentId) return { agentId: null, reason: 'conflicting-agent' };
  if (rule) return { agentId: rule.agentId, reason: 'project-rule' };
  if (typeof metadata === 'string') return { agentId: metadata, reason: 'session-metadata' };
  const name = basename(identity.projectPath);
  if (known(name)) return { agentId: name, reason: 'declared-agent-basename' };
  return { agentId: null, reason: 'unmapped-session' };
}

function metadataFromPrefix(prefix: string, runtime: SessionRuntime): { projectPath?: string; metadataAgentId?: unknown } {
  let projectPath: string | undefined;
  let metadataAgentId: unknown;
  for (const line of prefix.split('\n').slice(0, 128)) {
    try {
      const record = JSON.parse(line);
      const data = runtime === 'codex' ? (record?.type === 'session_meta' ? record.payload : null) : record;
      if (typeof data?.cwd === 'string' && data.cwd) projectPath ??= data.cwd;
      if (data && Object.hasOwn(data, 'agentId')) {
        if (metadataAgentId !== undefined && metadataAgentId !== data.agentId) return { projectPath, metadataAgentId: null };
        metadataAgentId = data.agentId;
      }
    } catch { /* unrecognised or partial records contain no usable metadata */ }
  }
  return { projectPath, metadataAgentId };
}

async function readMetadata(ws: Workspace, root: SessionRoot, path: string) {
  // Retain the foundation descriptor across the bounded read and confirm the
  // selected route before returning metadata to the attribution logic.
  const key = sessionSourceKey(ws, root, path);
  const authorise = (requested: string) => authoriseSessionPath(ws, root, requested);
  const target = authorise(path);
  const handle = await openHeldRead(path, authorise);
  try {
    revalidateHeld(handle.fd, target, path, authorise);
    const prefix = Buffer.alloc(METADATA_PREFIX_BYTES);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    revalidateHeld(handle.fd, target, path, authorise);
    if (sessionSourceKey(ws, root, path) !== key) throw new Error('Session source changed during read');
    return { prefix: prefix.subarray(0, bytesRead), key };
  } finally {
    await handle.close();
  }
}

/** Use the same bounded attribution for discovery and the snapshot being indexed. */
export function attributeWorkspaceSession(
  ws: Workspace, registry: WorkspaceIndexRegistry, root: SessionRoot, sessionId: string, bytes: Uint8Array,
) {
  const { projectPath, metadataAgentId } = metadataFromPrefix(
    Buffer.from(bytes.subarray(0, METADATA_PREFIX_BYTES)).toString('utf8'), root.runtime,
  );
  return resolveSessionAgent({
    runtime: root.runtime, sessionId, projectPath: chooseProject(ws, projectPath), metadataAgentId,
  }, registry);
}

function chooseProject(ws: Workspace, path: string | undefined): string {
  if (!path || /[\\\0]/.test(path)) return '';
  if (!isAbsolute(path) && path.split('/').some(part => !part || part === '.' || part === '..')) return '';
  try { return resolveWorkspaceRead(ws, path); }
  catch (error) {
    if (error instanceof WorkspaceError && error.code === 'EXTERNAL_READ_NOT_DECLARED') return '';
    throw error;
  }
}

function sessionFiles(ws: Workspace, registry: WorkspaceIndexRegistry, root: SessionRoot, path = root.path, depth = 0): string[] {
  const authorise = (requested: string) => authoriseSessionPath(ws, root, requested);
  const entries = listHeldSync(path, authorise);
  return entries.flatMap(name => {
    const entry = join(path, name);
    const excluded = (candidate: string) => isExcludedSessionPath(ws, candidate);
    // Enumeration supplies a candidate name. The subsequent held metadata read proves its type.
    const event = classifyWorkspaceFileEvent(registry, entry, false, excluded, () => 'file');
    if (event.kind === 'add') return [entry];
    if (excluded(entry) || !isWorkspaceSessionDirectory(root, name, depth)) return [];
    const { fd } = openHeldSync(entry, authorise, 'either');
    try {
      if (!fstatSync(fd).isDirectory()) return [];
    } finally {
      closeSync(fd);
    }
    return sessionFiles(ws, registry, root, entry, depth + 1);
  });
}

export async function discoverWorkspaceSessions(ws: Workspace, registry: WorkspaceIndexRegistry, root: SessionRoot) {
  const sessions: WorkspaceSession[] = [];
  const unmappedDirs: string[] = [];
  const keys = new Set<string>();
  for (const filePath of sessionFiles(ws, registry, root)) {
    const { key, prefix } = await readMetadata(ws, root, filePath);
    if (keys.has(key)) throw new Error('Duplicate workspace session source');
    keys.add(key);
    const sessionId = basename(filePath, '.jsonl');
    const projectDir = relative(root.path, filePath).split('/').slice(0, -1).join('/');
    const result = attributeWorkspaceSession(ws, registry, root, sessionId, prefix);
    if (result.agentId === null) {
      unmappedDirs.push(key);
      continue;
    }
    sessions.push({ projectDir, agentName: result.agentId, filePath, sessionId, sourceKey: key });
  }
  return { sessions, skippedDirs: [], unmappedDirs };
}
