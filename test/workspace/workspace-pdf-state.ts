import { closeSync, fsyncSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_ASSET_MAP_LEAF } from '../../core/indexer/workspace-assets.js';
import {
  inside, listHeldSync, openHeldSync, readHeldFileSync, readHeldSync, revalidateHeld,
} from '../../core/workspace-fs.js';
import { WORKSPACE_RESERVATION_LOCK, WORKSPACE_WRITER_LOCK } from '../../core/workspace-lock.js';
import { validateWorkspaceIdentity, type Workspace } from '../../core/workspace.js';

function heldIndex(ws: Workspace) {
  const authorise = (path: string) => {
    validateWorkspaceIdentity(ws);
    if (path !== ws.indexDir && !inside(ws.indexDir, path, true)) throw new Error('3E index scope refused');
    return path;
  };
  return { ...openHeldSync(ws.indexDir, authorise, true), authorise };
}

export function observePdfState(ws: Workspace) {
  const { fd, target, authorise } = heldIndex(ws);
  try {
    const parent = revalidateHeld(fd, target, ws.indexDir, authorise);
    const leaves = listHeldSync(ws.indexDir, authorise);
    function lock(leaf: string) {
      if (!leaves.includes(leaf)) return null;
      const { bytes, info } = readHeldFileSync(join(ws.indexDir, leaf), authorise, 4096);
      return { dev: info.dev, ino: info.ino, mode: info.mode & 0o777, receipt: bytes.toString() };
    }
    const files = Object.fromEntries(leaves.filter(leaf => leaf === WORKSPACE_ASSET_MAP_LEAF ||
      leaf === 'embed-spend-ledger.json' || leaf.startsWith('workspace-source-')).map(leaf =>
      [leaf, readHeldSync(join(ws.indexDir, leaf), authorise, 1024 * 1024).toString()]));
    revalidateHeld(fd, target, ws.indexDir, authorise);
    return { parent: { dev: parent.dev, ino: parent.ino }, writer: lock(WORKSPACE_WRITER_LOCK),
      reservation: lock(WORKSPACE_RESERVATION_LOCK), files };
  } finally {
    closeSync(fd);
  }
}

export type PdfState = ReturnType<typeof observePdfState>;

export function reconcilePdfWriter(
  owned: { root: string; indexDir: string; quiescent: boolean }, ws: Workspace, expected: PdfState,
  record: (action: unknown) => void,
) {
  if (!owned.quiescent || ws.root !== owned.root || ws.indexDir !== owned.indexDir || !expected.writer)
    throw new Error('3E reconciliation requires a reaped test-owned workspace and writer');
  const { fd, target, authorise } = heldIndex(ws);
  try {
    const current = observePdfState(ws);
    const { dev, ino } = revalidateHeld(fd, target, ws.indexDir, authorise);
    if (dev !== expected.parent.dev || ino !== expected.parent.ino ||
        JSON.stringify(current.parent) !== JSON.stringify(expected.parent))
      throw new Error('3E reconciliation parent identity changed');
    if (JSON.stringify(current.writer) !== JSON.stringify(expected.writer) || current.writer?.mode !== 0o600 ||
        current.reservation !== null || JSON.stringify(current.files) !== JSON.stringify(expected.files))
      throw new Error('3E reconciliation receipt or state changed');
    const receipt = JSON.parse(expected.writer.receipt);
    if (receipt.schemaVersion !== 1 || receipt.kind !== 'writer' || receipt.workspaceId !== ws.workspaceId ||
        typeof receipt.ownerToken !== 'string' || !receipt.ownerToken)
      throw new Error('3E reconciliation receipt is invalid');
    const slot = `/proc/self/fd/${fd}/${WORKSPACE_WRITER_LOCK}`;
    const final = readHeldFileSync(join(ws.indexDir, WORKSPACE_WRITER_LOCK), authorise, 4096);
    if (final.info.dev !== current.writer.dev || final.info.ino !== current.writer.ino ||
        final.bytes.toString() !== current.writer.receipt)
      throw new Error('3E reconciliation receipt changed before unlink');
    revalidateHeld(fd, target, ws.indexDir, authorise);
    unlinkSync(slot);
    fsyncSync(fd);
    record({ action: 'unlink-owned-writer', slot: WORKSPACE_WRITER_LOCK, parent: current.parent, writer: current.writer });
  } finally {
    closeSync(fd);
  }
}
