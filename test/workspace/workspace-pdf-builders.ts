import { basename } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';
import { rawAssetHash } from '../../core/indexer/workspace-pdf.js';
import { collection } from './workspace-asset-fixture.js';

export const source = 'attachments/current.pdf';
export const oldSource = 'attachments/previous.pdf';
const nativeSuffix = '— native multimodal embedding';

export async function makePdf(pages: number, width = 72) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < pages; i++) pdf.addPage([width + i, 72]);
  return Buffer.from(await pdf.save());
}

export function uuid(seed: string) {
  const h = rawAssetHash(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function maintenance(hash: string, key = source, chunk = 0): StoredPoint {
  return {
    id: `maintenance-${key}-${chunk}`, vector: [chunk + 0.25, 0.5],
    payload: {
      source: key, collection, fileHash: `sha256:${hash}`, assetType: 'pdf',
      title: basename(key), chunk, totalChunks: 2,
      content: `[PDF: ${basename(key)}, pages ${chunk === 0 ? '1-6' : '7-7'}]`,
      contentHash: rawAssetHash(`${hash}:${chunk}`),
    },
  };
}

export function producer(hash: string, key = source, chunk = 0, pages = 7): StoredPoint {
  const small = pages <= 6;
  const span = `${chunk + 1}-${Math.min(pages, chunk + 6)}`;
  return {
    id: `producer-${key}-${chunk}`, vector: [chunk + 0.75, 0.25],
    payload: {
      source: key, collection, fileHash: `sha256:${hash}`, assetType: 'pdf', mimeType: 'application/pdf',
      title: small ? 'Document' : `Document (p${span})`, chunk, totalChunks: small ? 1 : pages,
      totalPages: pages, pageNumber: small ? null : chunk + 1,
      content: `[PDF: Document, ${small ? `${pages} pages` : `pages ${span}`} ${nativeSuffix}]`,
    },
  };
}

export function patch(point: StoredPoint, payload: Record<string, unknown>): StoredPoint {
  return { ...point, payload: { ...point.payload, ...payload } };
}
