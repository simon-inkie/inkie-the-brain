import { createHash } from 'node:crypto';
import { bindWorkspaceStoreTarget, matchesWorkspaceStoreTarget, type WorkspaceStoreTarget } from '../workspace-collection.js';
import { fail, readHeldSync } from '../workspace-fs.js';
import {
  authoriseSessionPath, sessionSourceKey, type SessionRoot, type WorkspaceIndexRegistry,
} from '../workspace-index-registry.js';
import type { Workspace } from '../workspace.js';
import { hasLeadingHarnessMessageMarker } from './message-noise.js';
import {
  ccPairToText, ccPointId, extractTextContent, messagePointId, pairClaudeMessages, readCodexMessage,
  sessionRecord, splitSessionText, type ClaudeMessage,
} from './session-primitives.js';
import {
  ingestWorkspaceSources, type WorkspaceIngestOptions, type WorkspaceIngestResult, type WorkspaceSourceWork,
  type WorkspaceWorkUnit,
} from './workspace-ingest.js';
import { attributeWorkspaceSession, discoverWorkspaceSessions, type WorkspaceSession } from './workspace-sessions.js';
import { hasWorkspaceCheckpoint, type WorkspaceAcceptedBoundary } from './workspace-state.js';

export const MAX_SESSION_BYTES = 16 * 1024 * 1024;
const MAX_CHUNK_CHARS = 8000;
const CODEX_ROLLOUT = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

type SessionBoundary = Extract<WorkspaceAcceptedBoundary, { kind: 'session' }>;

function sha256(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function* readRecords(bytes: Buffer, root: SessionRoot, session: WorkspaceSession) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const nativeId = root.runtime === 'codex' ? CODEX_ROLLOUT.exec(session.sessionId)?.[1] : undefined;
  const expectedId = nativeId ?? session.sessionId;
  for (let start = 0, lf = bytes.indexOf(10); lf !== -1; start = lf + 1, lf = bytes.indexOf(10, start)) {
    let record: ReturnType<typeof sessionRecord>;
    try {
      const line = decoder.decode(bytes.subarray(start, lf));
      if (!line.trim()) continue;
      record = sessionRecord(JSON.parse(line));
      if (!record) throw new Error('expected a record');
    } catch {
      fail('WORKSPACE_SESSION_INVALID', `complete transcript line is not a UTF-8 JSON record in ${session.sourceKey}`);
    }
    const metadata = root.runtime === 'claude' ? record
      : record.type === 'session_meta' ? sessionRecord(record.payload) : undefined;
    if (record.type === 'session_meta' && root.runtime === 'codex' && !metadata)
      fail('WORKSPACE_SESSION_IDENTITY_INVALID', `Codex session metadata is malformed in ${session.sourceKey}`);
    if (metadata) {
      const id = root.runtime === 'claude' ? metadata.sessionId : metadata.id;
      if ((id !== undefined && id !== expectedId) || (Object.hasOwn(metadata, 'agentId') && metadata.agentId !== session.agentName))
        fail('WORKSPACE_SESSION_IDENTITY_INVALID', `transcript identity conflicts with the discovered session ${session.sourceKey}`);
    }
    yield { record, end: lf + 1 };
  }
}

function* claudeMessages(records: ReturnType<typeof readRecords>): Generator<ClaudeMessage> {
  for (const { record, end } of records) {
    const { type } = record;
    if (type !== 'user' && type !== 'assistant') continue;
    const message = sessionRecord(record.message);
    if (message?.role !== type) continue;
    const raw = message.content;
    const content = extractTextContent(typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.flatMap(value => {
      const block = sessionRecord(value);
      return block?.type === 'text' && typeof block.text === 'string' ? [{ type: 'text', text: block.text }] : [];
    }) : []);
    if (!content.trim() || hasLeadingHarnessMessageMarker(content)) continue;
    const id = record.uuid ?? record.promptId;
    const timestampStr = typeof record.timestamp === 'string' ? record.timestamp : '';
    // The pairing primitive treats the line position as opaque. Use the byte end.
    yield { type, content, id: typeof id === 'string' ? id : '', timestampStr, timestampMs: 0, lineIndex: end };
  }
}

export function planSession(
  ws: Workspace, root: SessionRoot, session: WorkspaceSession, collection: string, bytes: Buffer,
): WorkspaceSourceWork {
  const { agentName, sessionId, sourceKey: source } = session;
  const namespace = JSON.stringify([ws.workspaceId, source]);
  // Identity generation is stable over append. The boundary independently binds the accepted bytes.
  const generation = sha256(JSON.stringify(['session-v1', root.runtime, sessionId, agentName]));
  const records = readRecords(bytes, root, session);
  const units: WorkspaceWorkUnit[] = [];
  const boundaries: SessionBoundary[] = [];
  const runningHash = createHash('sha256');
  let hashedBytes = 0;
  let pendingInput = bytes.length > 0 && bytes[bytes.length - 1] !== 10;

  function add(
    content: string, end: number, id: (chunk: number) => string, details: Readonly<Record<string, unknown>>,
  ) {
    runningHash.update(bytes.subarray(hashedBytes, end));
    hashedBytes = end;
    const prefixSha256 = runningHash.copy().digest('hex');
    const lineStart = bytes.lastIndexOf(10, end - 2) + 1;
    const fingerprintSha256 = sha256(bytes.subarray(lineStart, end));
    const chunks = splitSessionText(content, MAX_CHUNK_CHARS, true);
    for (const [chunk, text] of chunks.entries()) {
      const boundary = Object.freeze({
        kind: 'session' as const, acceptedUnits: units.length + 1, consumedBytes: end, prefixSha256, fingerprintSha256,
      });
      boundaries.push(boundary);
      units.push(Object.freeze({
        id: id(chunk), text,
        payload: Object.freeze({
          ...details, sessionId, agentName, runtime: root.runtime, content: text, chunk, totalChunks: chunks.length,
          consumedBytes: end, prefixSha256, fingerprintSha256,
        }),
      }));
    }
  }

  if (root.runtime === 'claude') {
    for (const pair of pairClaudeMessages(claudeMessages(records), 0, true)) {
      if (pair.endLineIndex === null) {
        pendingInput = true;
        continue;
      }
      add(ccPairToText(pair), pair.endLineIndex, chunk => ccPointId(namespace, sessionId, pair.pairIndex, chunk), {
        pairIndex: pair.pairIndex, userMessageId: pair.userMessageId, assistantMessageId: pair.assistantMessageId,
        timestamp: pair.timestamp || null,
      });
    }
  } else {
    for (const { record, end } of records) {
      const message = readCodexMessage(record);
      if (!message) continue;
      add(message.content, end, chunk => messagePointId(namespace, `${end}:${chunk}`), {
        role: message.role, timestamp: message.timestamp,
      });
    }
  }

  function verify(boundary: SessionBoundary): void {
    if (boundary.consumedBytes > bytes.length)
      fail('WORKSPACE_SESSION_PREFIX_CHANGED', 'transcript is shorter than the consumed prefix');
    if (sha256(bytes.subarray(0, boundary.consumedBytes)) !== boundary.prefixSha256)
      fail('WORKSPACE_SESSION_PREFIX_CHANGED', 'consumed transcript bytes were rewritten');
    const expected = boundaries[boundary.acceptedUnits - 1];
    if (expected?.consumedBytes !== boundary.consumedBytes)
      fail('WORKSPACE_CHECKPOINT_INVALID', 'accepted session units do not end at the checkpoint byte boundary');
    if (expected.fingerprintSha256 !== boundary.fingerprintSha256)
      fail('WORKSPACE_CHECKPOINT_INVALID', 'session checkpoint line fingerprint does not match');
  }

  return Object.freeze({
    collection, source, generation, units: Object.freeze(units),
    session: Object.freeze({ pendingInput, verify, boundaryAfter: (acceptedUnits: number) => boundaries[acceptedUnits - 1] }),
  });
}

export async function ingestWorkspaceSessions(
  ws: Workspace, registry: WorkspaceIndexRegistry, target: WorkspaceStoreTarget, options: WorkspaceIngestOptions,
): Promise<WorkspaceIngestResult & { readonly unmapped: readonly string[] }> {
  const bound = bindWorkspaceStoreTarget(registry, target.qdrantUrl);
  if (!matchesWorkspaceStoreTarget(target, bound))
    fail('WORKSPACE_TARGET_INVALID', 'target does not match the registry binding');
  const unmapped: string[] = [];
  const result = await ingestWorkspaceSources(ws, bound, prepareWorkspaceSessions(ws, registry, bound, options.store, unmapped), options);
  return { ...result, unmapped };
}

export async function* prepareWorkspaceSessions(
  ws: Workspace, registry: WorkspaceIndexRegistry, target: WorkspaceStoreTarget,
  store: WorkspaceIngestOptions['store'], unmapped: string[],
) {
  const discoveries = [];
  // Check every unmapped checkpoint before contacting the store or yielding mapped work.
  for (const entry of registry.sources) {
    const root = entry.sessionRoot;
    if (!root) continue;
    const selected = await discoverWorkspaceSessions(ws, registry, root);
    for (const source of selected.unmappedDirs) {
      if (hasWorkspaceCheckpoint(ws, source))
        fail('WORKSPACE_SESSION_IDENTITY_INVALID', `previously indexed session is now unmapped: ${source}`);
    }
    discoveries.push({ root, collection: entry.collection, selected });
  }
  for (const { collection, selected } of discoveries) {
    for (const source of selected.unmappedDirs) {
      await store.validateTarget(target, collection);
      const points = await store.findOwnedSource(collection, source);
      if (points.length !== 0)
        fail('WORKSPACE_SESSION_IDENTITY_INVALID', `previously indexed session is now unmapped: ${source}`);
    }
    unmapped.push(...selected.unmappedDirs);
  }
  for (const { root, collection, selected } of discoveries) {
    for (const session of selected.sessions) {
      const bytes = readHeldSync(session.filePath, requested => {
        if (sessionSourceKey(ws, root, requested) !== session.sourceKey)
          fail('WORKSPACE_SESSION_IDENTITY_INVALID', 'transcript source changed after discovery');
        return authoriseSessionPath(ws, root, requested);
      }, MAX_SESSION_BYTES);
      const attribution = attributeWorkspaceSession(ws, registry, root, session.sessionId, bytes);
      if (attribution.agentId !== session.agentName)
        fail('WORKSPACE_SESSION_IDENTITY_INVALID', 'transcript attribution changed after discovery');
      yield planSession(ws, root, session, collection, bytes);
    }
  }
}
