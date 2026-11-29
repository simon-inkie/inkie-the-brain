import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { fail } from '../workspace-fs.js';
import type { WorkspaceIndexRegistry } from '../workspace-index-registry.js';
import type { Workspace } from '../workspace.js';

export type ReloadWorkspacePlan = () => { ws: Workspace; registry: WorkspaceIndexRegistry };

export const planVersion = 1;

export function planSha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function entryIdentity({ dev, ino, mode }: Stats) {
  return [dev, ino, mode];
}

export function workspacePlanIdentity(ws: Workspace) {
  return [ws.workspaceId, ws.root, ws.rootIdentity.dev, ws.rootIdentity.ino, ws.indexDir];
}

export function workspacePlanDigest(command: 'agent repair' | 'replay', inputs: readonly unknown[]): string {
  return planSha256(JSON.stringify([planVersion, command, ...inputs]));
}

export function requireCurrentPlan(expected: string, actual: string): void {
  if (expected !== actual) fail('WORKSPACE_PLAN_STALE', 'inputs changed; display a fresh plan before applying');
}
