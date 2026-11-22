import { PDFDocument } from 'pdf-lib';
import type { WorkspaceExecutionDependencies } from '../../core/indexer/workspace-execution.js';
import { readWorkspaceLedger } from '../../core/embedder/workspace-ledger.js';
import { rawAssetHash } from '../../core/indexer/workspace-pdf.js';
import type { WorkspaceStoreTarget } from '../../core/workspace-collection.js';
import type { Workspace } from '../../core/workspace.js';
import { day, firstVector, secondVector, secondFailure, reservationFailure } from './workspace-pdf-receipts.js';

export function fakeProvider(
  ws: Workspace, binding: WorkspaceStoreTarget, before: number, failSecond: boolean, record: (event: string, data?: unknown) => void,
  hasFirstAck: () => boolean,
): ReturnType<ReturnType<WorkspaceExecutionDependencies['providerOptions']>['spend']['createProvider']> {
  let ordinal = 0;
  return {
    dimensions: 2,
    async embedText() { throw new Error('3E unexpected text in PDF-only case'); },
    async embedMedia({ bytes }) {
      ordinal++;
      const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
      const pages = pdf.getPageCount();
      const start = pdf.getPage(0).getWidth() === 78 ? 7 : 1;
      const ledger = readWorkspaceLedger(ws, binding).days[day];
      record('fake-embed', { ordinal, pages, range: [start, start + pages - 1], hash: rawAssetHash(bytes), ledger });
      if (ledger?.calls !== before + ordinal || ledger.tokens !== ledger.calls * 7 ||
          ledger.costUsd !== ledger.calls * 0.25)
        throw new Error(reservationFailure);
      if (failSecond && ordinal === 2) {
        if (!hasFirstAck()) throw new Error('3E second embed ran before first completed ACK');
        throw new Error(secondFailure);
      }
      return start === 1 ? firstVector : secondVector;
    },
  };
}
