import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { isWorkspaceCollectionName } from './workspace-collection.js';
import { inside } from './workspace-fs.js';
import { readWorkspaceTextSync } from './workspace-read.js';
import {
  externalReadPath, resolveWorkspaceRead, resolveWorkspaceWrite, type Workspace,
} from './workspace.js';

const ROLES = ['brain', 'observations', 'reflections', 'messages', 'assets'] as const;
const ID = /^[a-z0-9][a-z0-9-]*$/;

export type IndexRole = typeof ROLES[number];
export type SessionRuntime = 'claude' | 'codex';

interface Agent {
  readonly id: string;
  readonly memoryPath: string;
  readonly personaPath?: string;
}

export interface SessionRoot {
  readonly id: string;
  readonly runtime: SessionRuntime;
  readonly path: string;
  readonly externalEnv?: string;
}

interface SessionRule {
  readonly runtime: SessionRuntime;
  readonly projectPath: string;
  readonly agentId: string;
}

export interface IndexSource {
  readonly id: string;
  readonly role: IndexRole;
  readonly collection: string;
  readonly path: string;
  readonly sessionRoot?: SessionRoot;
}

export interface WorkspaceIndexRegistry {
  readonly agents: readonly Agent[];
  readonly sessionRoots: readonly SessionRoot[];
  readonly sessionRules: readonly SessionRule[];
  readonly sources: readonly IndexSource[];
  readonly targets: readonly string[];
}

function invalid(field: string): never {
  throw new Error(`Invalid workspace runtime configuration: ${field}`);
}

function object(raw: unknown, field: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field);
  return raw as Record<string, unknown>;
}

function fields(item: Record<string, unknown>, allowed: readonly string[], field: string): void {
  if (Object.keys(item).some(key => !allowed.includes(key))) invalid(field);
}

function list(raw: unknown, field: string): unknown[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid(field);
  return raw;
}

function identifier(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !ID.test(raw)) invalid(field);
  return raw;
}

function runtime(raw: unknown, field: string): SessionRuntime {
  if (raw !== 'claude' && raw !== 'codex') invalid(field);
  return raw;
}

function relativeInput(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || isAbsolute(raw) || /[\\\0]/.test(raw) ||
      raw.split('/').some(part => !part || part === '..' || part === '.')) invalid(field);
  return raw;
}

function authoredPath(ws: Workspace, raw: unknown, field: string): string {
  const requested = resolve(ws.root, relativeInput(raw, field));
  const declared = Object.entries(ws.declaredPaths)
    .filter(([name, root]) => name !== 'inbox' && name !== 'local' && inside(resolve(ws.root, root), requested))
    .sort(([, a], [, b]) => b.length - a.length)[0];
  if (!declared || isExcludedSessionPath(ws, requested)) invalid(field);
  const path = resolveWorkspaceRead(ws, requested);
  const root = resolveWorkspaceRead(ws, declared[1]);
  if (!inside(root, path) || !inside(ws.root, path, true) || isExcludedSessionPath(ws, path)) invalid(field);
  return path;
}

function unique<T>(values: readonly T[], key: (value: T) => string, field: string): void {
  if (new Set(values.map(key)).size !== values.length) invalid(field);
}

function noOverlap(paths: readonly string[], field: string): void {
  const roots = new Set(paths);
  for (const path of paths) {
    for (let parent = dirname(path); parent !== path; parent = dirname(parent)) {
      if (roots.has(parent)) invalid(field);
      if (dirname(parent) === parent) break;
    }
  }
}

/** The caller supplies the selector captured before processing any env file. */
export function loadWorkspaceIndexRegistry(ws: Workspace, selector?: string, legacyMessageTarget?: string): WorkspaceIndexRegistry {
  let raw: Record<string, unknown> = { schemaVersion: 1 };
  if (selector?.trim()) {
    const configPath = resolveWorkspaceRead(ws, selector.trim());
    const externalConfig = externalReadPath(ws, 'BRAIN_RUNTIME_CONFIG');
    if (!inside(ws.root, configPath) && configPath !== externalConfig) {
      invalid('configuration file is not authorised by BRAIN_RUNTIME_CONFIG');
    }
    const bytes = readWorkspaceTextSync(ws, selector.trim(), 256 * 1024);
    try { raw = object(JSON.parse(bytes), 'document'); }
    catch { invalid('document must be a JSON object'); }
  }
  if (raw.schemaVersion !== 1) invalid('schemaVersion');
  fields(raw, ['schemaVersion', 'agents', 'sessionRoots', 'sessionRules', 'index'], 'configuration fields');

  const agents = list(raw.agents, 'agents').map(value => {
    const item = object(value, 'agents entry');
    fields(item, ['id', 'memoryPath', 'personaPath'], 'agent fields');
    const id = identifier(item.id, 'agent id');
    const memoryPath = resolveWorkspaceWrite(ws, relativeInput(item.memoryPath, 'agent memoryPath'), { within: ws.paths.silos });
    const personaPath = item.personaPath === undefined ? undefined : authoredPath(ws, item.personaPath, 'agent personaPath');
    return Object.freeze({ id, memoryPath, personaPath });
  });
  unique(agents, item => item.id, 'duplicate agent id');
  unique(agents, item => item.memoryPath, 'duplicate agent memory path');

  const sessionRoots = list(raw.sessionRoots, 'sessionRoots').map(value => {
    const item = object(value, 'sessionRoots entry');
    fields(item, ['id', 'runtime', 'path', 'externalEnv'], 'session root fields');
    const id = identifier(item.id, 'session root id');
    const adapter = runtime(item.runtime, 'session root runtime');
    let path: string;
    let externalEnv: string | undefined;
    if (item.externalEnv === undefined) {
      path = authoredPath(ws, item.path, 'session root path');
    } else {
      if (typeof item.externalEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.externalEnv)) invalid('session root externalEnv');
      externalEnv = item.externalEnv;
      const declared = externalReadPath(ws, externalEnv);
      if (!declared || inside(ws.root, declared)) invalid('session root externalEnv');
      path = item.path === undefined ? declared : resolveWorkspaceRead(ws, resolve(declared, relativeInput(item.path, 'external session root path')));
      if (!inside(declared, path) || inside(ws.root, path)) invalid('external session root path');
    }
    return Object.freeze({ id, runtime: adapter, path, externalEnv });
  });
  unique(sessionRoots, item => item.id, 'duplicate session root id');
  unique(sessionRoots, item => item.path, 'duplicate session root path');
  noOverlap(sessionRoots.map(item => item.path), 'overlapping session roots');

  const sessionRules = list(raw.sessionRules, 'sessionRules').map(value => {
    const item = object(value, 'sessionRules entry');
    fields(item, ['runtime', 'projectPath', 'agentId'], 'session rule fields');
    const adapter = runtime(item.runtime, 'session rule runtime');
    const projectPath = authoredPath(ws, item.projectPath, 'session rule projectPath');
    const agentId = identifier(item.agentId, 'session rule agentId');
    if (!agents.some(agent => agent.id === agentId)) invalid('session rule agentId is undeclared');
    return Object.freeze({ runtime: adapter, projectPath, agentId });
  });
  unique(sessionRules, item => `${item.runtime}:${item.projectPath}`, 'duplicate session rule');

  const index = raw.index === undefined ? {} : object(raw.index, 'index');
  fields(index, ['collections', 'sources'], 'index fields');
  const collections = index.collections === undefined ? {} : object(index.collections, 'index collections');
  const targets = Object.entries(collections).map(([role, collection]) => {
    if (!(ROLES as readonly string[]).includes(role) || !isWorkspaceCollectionName(collection) ||
        collection === legacyMessageTarget) invalid('index collection target');
    return collection;
  });
  unique(targets, target => target, 'duplicate collection target');
  const sources = list(index.sources, 'index sources').map(value => {
    const item = object(value, 'index sources entry');
    fields(item, ['id', 'role', 'path', 'sessionRoot'], 'source fields');
    const id = identifier(item.id, 'source id');
    if (typeof item.role !== 'string' || !(ROLES as readonly string[]).includes(item.role)) invalid('source role');
    const role = item.role as IndexRole;
    const collection = collections[role];
    if (typeof collection !== 'string') invalid('source has no declared collection');
    const sessionRoot = role === 'messages' ? sessionRoots.find(root => root.id === item.sessionRoot) : undefined;
    if (role === 'messages' && (!sessionRoot || item.path !== undefined)) invalid('message source sessionRoot');
    if (role !== 'messages' && item.sessionRoot !== undefined) invalid('sessionRoot requires a message source');
    const path = sessionRoot?.path ?? authoredPath(ws, item.path, 'source path');
    return Object.freeze({ id, role, collection, path, sessionRoot });
  });
  unique(sources, item => item.id, 'duplicate source id');
  unique(sources, item => item.path, 'duplicate source path');
  noOverlap(sources.map(item => item.path), 'overlapping source paths');

  return Object.freeze({
    agents: Object.freeze(agents), sessionRoots: Object.freeze(sessionRoots), sessionRules: Object.freeze(sessionRules),
    sources: Object.freeze(sources), targets: Object.freeze([...new Set(sources.map(source => source.collection))]),
  });
}

export function isExcludedSessionPath(ws: Workspace, path: string): boolean {
  return (['inbox', 'local'] as const).some(name =>
    inside(ws.paths[name], path) || inside(resolve(ws.root, ws.declaredPaths[name]), path),
  );
}

export function authoriseSessionPath(ws: Workspace, root: SessionRoot, requested: string): string {
  if (!inside(root.path, requested)) invalid('session path escapes its declared root');
  if (isExcludedSessionPath(ws, requested)) invalid('session path selects inbox or derived local state');
  const path = resolveWorkspaceRead(ws, requested);
  if (!inside(root.path, path)) invalid('session path escapes its declared root');
  if (isExcludedSessionPath(ws, path)) invalid('session path selects inbox or derived local state');
  if (root.externalEnv) {
    const declared = externalReadPath(ws, root.externalEnv);
    if (!declared || !inside(declared, root.path) || inside(ws.root, path)) invalid('external session root has changed');
  }
  return path;
}

export function sessionSourceKey(ws: Workspace, root: SessionRoot, filePath: string): string {
  const path = authoriseSessionPath(ws, root, filePath);
  if (!inside(root.path, path, true)) invalid('session file escapes its declared root');
  if (!root.externalEnv) return workspaceSourceKey(ws, path);
  return `external://${identifier(root.id, 'session root id')}/${relativeInput(relative(root.path, path), 'session source key')}`;
}

/** Canonical POSIX key for a source inside a declared authored subtree. */
export function workspaceSourceKey(ws: Workspace, filePath: string): string {
  const requested = resolve(ws.root, filePath);
  const path = resolveWorkspaceRead(ws, requested);
  if (!inside(ws.root, path, true) || isExcludedSessionPath(ws, requested) || isExcludedSessionPath(ws, path) ||
      !Object.entries(ws.declaredPaths).some(([name, root]) =>
        name !== 'inbox' && name !== 'local' && inside(resolveWorkspaceRead(ws, root), path))) {
    invalid('workspace source key');
  }
  return relativeInput(relative(ws.root, path), 'workspace source key');
}
