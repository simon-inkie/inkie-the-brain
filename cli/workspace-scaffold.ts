import { closeSync, fsyncSync, lstatSync, mkdirSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicDerivedSync, canonicalLoose, createDerivedSync, fail, inside, missing, openHeldSync,
  readHeldFileSync, revalidateHeld, sameIdentity, WorkspaceError, type Authorise,
} from '../core/workspace-fs.js';
import { bindWorkspaceStoreTarget, canonicalQdrantUrl } from '../core/workspace-collection.js';
import { assertWorkspaceWriter, withWorkspaceWriter, type WorkspaceWriterLock } from '../core/workspace-lock.js';
import {
  resolveWorkspaceRead, resolveWorkspaceWrite, workspaceAgentPaths, type Workspace,
} from '../core/workspace.js';
import {
  entryIdentity, planSha256, planVersion, requireCurrentPlan, workspacePlanDigest, workspacePlanIdentity,
  type ReloadWorkspacePlan,
} from '../core/indexer/workspace-operation-plan.js';

import { parseWorkspaceMemoryPointer, resolveWorkspaceMemoryPointer } from '../core/workspace-memory.js';

const templateDir = fileURLToPath(new URL('../templates', import.meta.url));
const byteLimit = 2 * 1024 * 1024;
const templates = [
  'MEMORY.md', 'OBSERVATION-PROMPT.md', 'live-state.json',
  ...[0, 1, 2, 3].map(level => `prompts/compress-era-level-${level}.md`),
  'prompts/compress-era-cap.md',
];

type Entry = { path: string; directory: boolean; info: Stats | null; seed?: Buffer };
type Link = { dir: string; path: string; before?: Buffer; next: Buffer };

function stateObject(bytes: Buffer) {
  let state: Record<string, unknown>;
  try { state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('WORKSPACE_STATE_INVALID', 'state must be valid UTF-8 JSON'); }
  if (!state || typeof state !== 'object' || Array.isArray(state))
    fail('WORKSPACE_STATE_INVALID', 'state must be a JSON object');
  // Match the S1 state fields without opening unrelated notes or derived generations.
  for (const [key, value] of Object.entries(state)) {
    if (/(?:Threshold|MaxAgeMs|MinGapMs|Count|Chars)$/.test(key) &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0))
      fail('WORKSPACE_STATE_INVALID', 'invalid state counter or configuration');
    if ((key === 'eraCompressionLevel' || key === 'maxEraCompressionLevel') &&
        (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 3))
      fail('WORKSPACE_STATE_INVALID', 'invalid era level');
    if (/At$/.test(key) && value !== null && (typeof value !== 'string' || !Number.isFinite(Date.parse(value))))
      fail('WORKSPACE_STATE_INVALID', 'invalid state timestamp');
  }
  const date = state.eraCoverageThroughReflectionDate;
  if (date !== undefined && date !== null && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date))
    fail('WORKSPACE_STATE_INVALID', 'invalid era coverage date');
  if (Number(state.softBudgetChars ?? 80000) > Number(state.hardBudgetChars ?? 120000) ||
      Number(state.minHotReflectionCount ?? 1) > Number(state.hotReflectionCount ?? 3))
    fail('WORKSPACE_STATE_INVALID', 'state budgets or hot target conflict');
}

function readTemplates() {
  return templates.map(name => {
    const path = join(templateDir, name);
    let file: ReturnType<typeof readHeldFileSync>;
    try {
      file = readHeldFileSync(path, requested => {
        if (canonicalLoose(requested) !== path) fail('WORKSPACE_TEMPLATE_INVALID', 'template path must resolve directly');
        return path;
      }, byteLimit);
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      fail('WORKSPACE_TEMPLATE_INVALID', `cannot read required packaged template ${name}`);
    }
    if (name === 'live-state.json') stateObject(file.bytes);
    return { name, ...file };
  });
}

function inspect(ws: Workspace, name: string, options?: { linkDir?: string; relink: boolean }) {
  const files = readTemplates();
  const { siloRoot, memoryDir } = workspaceAgentPaths(ws, name);
  if (siloRoot !== join(ws.paths.silos, name) || memoryDir !== join(siloRoot, 'memory') ||
      inside(ws.paths.local, siloRoot) || inside(siloRoot, ws.paths.local))
    fail('WORKSPACE_SCAFFOLD_INVALID', 'silo must use its direct authorised path outside local state');

  const authorise: Authorise = path => {
    if (resolveWorkspaceWrite(ws, path) !== path)
      fail('WORKSPACE_SCAFFOLD_INVALID', 'scaffold or pointer must use its direct authorised path');
    return path;
  };
  const entries = new Map<string, Entry>();
  function observe(path: string, directory: boolean, seed?: Buffer): Entry {
    if (path === ws.root) fail('WORKSPACE_SCAFFOLD_INVALID', 'invalid scaffold slot');
    const known = entries.get(path);
    if (known) {
      if (known.directory !== directory) fail('WORKSPACE_FILE_TYPE', 'conflicting scaffold slot types');
      return known;
    }
    authorise(path);
    if (dirname(path) !== ws.root) observe(dirname(path), true);
    let info: Stats | null;
    try { info = lstatSync(path); }
    catch (error) { if (!missing(error)) throw error; info = null; }
    if (info && !(directory ? info.isDirectory() : info.isFile()))
      fail('WORKSPACE_FILE_TYPE', 'present scaffold slot has the wrong type');
    if (info) {
      const { fd } = openHeldSync(path, authorise, 'either');
      try {
        if (!sameIdentity(info, revalidateHeld(fd, path, path, authorise)))
          fail('WORKSPACE_IDENTITY_CHANGED', 'scaffold entry changed while observed');
      } finally { closeSync(fd); }
    }
    const entry = { path, directory, info, seed };
    entries.set(path, entry);
    return entry;
  }

  for (const dir of ['observations', 'observer-pointers', 'prompts']) observe(join(memoryDir, dir), true);
  for (const { name: file, bytes } of files)
    observe(join(file === 'MEMORY.md' ? siloRoot : memoryDir, file), false, bytes);
  observe(join(memoryDir, 'observer-state.json'), false, Buffer.from('{}\n'));
  for (const file of ['live-state.json', 'observer-state.json']) {
    const path = join(memoryDir, file);
    const info = entries.get(path)?.info;
    if (info) {
      const observed = readHeldFileSync(path, authorise, byteLimit);
      if (!sameIdentity(info, observed.info)) fail('WORKSPACE_IDENTITY_CHANGED', 'state entry changed while observed');
      stateObject(observed.bytes);
    }
  }

  let link: Link | undefined;
  if (options?.linkDir !== undefined) {
    const requested = resolve(options.linkDir);
    const dir = resolveWorkspaceRead(ws, requested);
    if (!inside(ws.root, dir)) fail('WORKSPACE_INIT_LINK_INVALID', 'link directory must be inside the workspace');
    const parent = join(dir, '.the-brain');
    if (inside(ws.paths.local, parent) || inside(parent, ws.paths.local))
      fail('WORKSPACE_INIT_LINK_INVALID', 'link directory overlaps local state');
    try {
      const { fd } = openHeldSync(requested, path => {
        if (resolveWorkspaceRead(ws, path) !== dir) fail('WORKSPACE_IDENTITY_CHANGED', 'link directory changed');
        return dir;
      }, true);
      closeSync(fd);
    } catch (error) {
      if (missing(error)) fail('WORKSPACE_INIT_LINK_INVALID', 'link directory does not exist');
      throw error;
    }
    const path = join(parent, 'memory_root');
    const { info } = observe(path, false);
    let before: Buffer | undefined;
    let alreadyLinked = false;
    const next = Buffer.from(relative(ws.root, memoryDir) + '\n');
    if (info) {
      const observed = readHeldFileSync(path, authorise, 4096);
      if (!sameIdentity(info, observed.info)) fail('WORKSPACE_IDENTITY_CHANGED', 'pointer changed while observed');
      before = observed.bytes;
      const value = parseWorkspaceMemoryPointer(before);
      // Explicit relink may replace a legacy absolute pointer left behind
      // by relocation. It must never resolve or open the old external path.
      const staleAbsolute = options.relink && isAbsolute(value) && !inside(ws.root, resolve(value));
      if (!staleAbsolute) {
        const current = resolveWorkspaceMemoryPointer(ws, value);
        alreadyLinked = current === memoryDir;
        if (!alreadyLinked && !options.relink)
          fail('WORKSPACE_INIT_LINK_CONFLICT', 'pointer already selects a different silo; use --relink');
      }
    }
    if ((!alreadyLinked || options.relink) && !before?.equals(next)) link = { dir, path, before, next };
  }
  return { authorise, entries, files, link };
}

type Scaffold = ReturnType<typeof inspect>;

function publish(ws: Workspace, observed: Scaffold, writer: WorkspaceWriterLock) {
  const { authorise, entries, link } = observed;
  const created: string[] = [];
  const checkEntry = (entry: Entry) => {
    const current = lstatSync(entry.path);
    if (!entry.info || !sameIdentity(entry.info, current) || entry.info.mode !== current.mode)
      fail('WORKSPACE_IDENTITY_CHANGED', 'observed scaffold entry changed before publication');
  };
  function authoriseSlot(entry: Entry): Authorise {
    return path => {
      assertWorkspaceWriter(ws, writer);
      if (path !== entry.path) fail('WORKSPACE_SCAFFOLD_INVALID', 'unexpected scaffold slot');
      for (let parent = dirname(path); parent !== ws.root; parent = dirname(parent))
        checkEntry(entries.get(parent)!);
      return authorise(path);
    };
  }

  for (const entry of entries.values()) {
    if (entry.info || (!entry.directory && !entry.seed)) continue;
    const slot = authoriseSlot(entry);
    if (entry.directory) {
      const parent = dirname(entry.path);
      const authoriseParent: Authorise = path => { slot(entry.path); return path; };
      const { fd } = openHeldSync(parent, authoriseParent, true);
      try {
        revalidateHeld(fd, parent, parent, authoriseParent);
        mkdirSync(`/proc/self/fd/${fd}/${basename(entry.path)}`, { mode: 0o700 });
        entry.info = lstatSync(`/proc/self/fd/${fd}/${basename(entry.path)}`);
        revalidateHeld(fd, parent, parent, authoriseParent);
        checkEntry(entry);
        fsyncSync(fd);
      } finally { closeSync(fd); }
    } else {
      createDerivedSync(entry.path, entry.seed!, slot);
    }
    created.push(relative(ws.root, entry.path));
  }
  if (link) {
    const entry = entries.get(link.path)!;
    const slot = authoriseSlot(entry);
    if (!link.before) createDerivedSync(link.path, link.next, slot);
    else atomicDerivedSync(link.path, link.next, path => {
      slot(path);
      checkEntry(entry);
      if (!readHeldFileSync(path, authorise, 4096).bytes.equals(link.before!))
        fail('WORKSPACE_IDENTITY_CHANGED', 'memory pointer changed before relink');
      return path;
    });
  }
  return { status: 'complete', created, ...(link && { linked: relative(ws.root, link.dir) }) };
}

export async function initWorkspaceAgent(reload: ReloadWorkspacePlan, name: string, linkDir: string | undefined, relink: boolean) {
  const { ws } = reload();
  const options = { linkDir, relink };
  inspect(ws, name, options);
  return withWorkspaceWriter(ws, writer => {
    const { ws: current } = reload();
    assertWorkspaceWriter(current, writer);
    return publish(current, inspect(current, name, options), writer);
  });
}

function observeRepair(reload: ReloadWorkspacePlan, name: string) {
  const { ws, registry } = reload();
  const observed = inspect(ws, name);
  const target = registry.targets.length && ws.env.QDRANT_URL !== undefined
    ? bindWorkspaceStoreTarget(registry, ws.env.QDRANT_URL)
    : { qdrantUrl: ws.env.QDRANT_URL === undefined ? null : canonicalQdrantUrl(ws.env.QDRANT_URL),
      collections: [...registry.targets].sort() };
  const selection = registry.agents.find(agent => agent.id === name);
  const entries = [...observed.entries.values()];
  const planDigest = workspacePlanDigest('agent repair', [
    name, workspacePlanIdentity(ws), target, selection ?? null,
    entries.map(entry => [relative(ws.root, entry.path), entry.info ? entryIdentity(entry.info) : null]),
    observed.files.map(file => [file.name, entryIdentity(file.info), planSha256(file.bytes)]),
  ]);
  const missing = entries.filter(entry => !entry.info).map(entry => relative(ws.root, entry.path));
  return { ws, observed, plan: {
    status: 'plan', planVersion, planDigest, workspaceId: ws.workspaceId, name, target, storePresence: 'unobserved', missing,
  } };
}

export async function repairWorkspaceAgent(reload: ReloadWorkspacePlan, name: string, digest?: string) {
  const before = observeRepair(reload, name);
  if (digest === undefined) return before.plan;
  requireCurrentPlan(digest, before.plan.planDigest);
  return withWorkspaceWriter(before.ws, writer => {
    const after = observeRepair(reload, name);
    requireCurrentPlan(digest, after.plan.planDigest);
    assertWorkspaceWriter(after.ws, writer);
    return publish(after.ws, after.observed, writer);
  });
}
