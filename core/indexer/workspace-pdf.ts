import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { fail } from '../workspace-fs.js';
import { validVector, type StoredPoint } from './workspace-ingest.js';

const PAGES_PER_UNIT = 6;
const MAX_PDF_PAGES = 50;
export const MAX_MEDIA_UNIT_BYTES = 8 * 1024 * 1024;
export const PDF_MIME = 'application/pdf';

export function rawAssetHash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function range(pages: number, chunk: number): string {
  return `${chunk * PAGES_PER_UNIT + 1}-${Math.min(pages, (chunk + 1) * PAGES_PER_UNIT)}`;
}

function marker(filename: string, pages: number, chunk: number): string {
  return `[PDF: ${filename}, pages ${range(pages, chunk)}]`;
}

function unitHash(rawHash: string, chunk: number): string {
  return rawAssetHash(`${rawHash}:${chunk}`);
}

export async function planWorkspacePdf(bytes: Buffer, filename: string, rawHash: string) {
  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const pages = doc.getPageCount();
  if (pages < 1 || pages > MAX_PDF_PAGES)
    fail('WORKSPACE_PDF_PAGE_LIMIT', 'PDF must have between 1 and 50 pages');
  const totalChunks = Math.ceil(pages / PAGES_PER_UNIT);
  const units = [];
  for (let chunk = 0; chunk < totalChunks; chunk++) {
    let unitBytes: Uint8Array = bytes;
    if (totalChunks > 1) {
      const split = await PDFDocument.create({ updateMetadata: false });
      const start = chunk * PAGES_PER_UNIT;
      const indices = Array.from({ length: Math.min(PAGES_PER_UNIT, pages - start) }, (_, i) => start + i);
      for (const page of await split.copyPages(doc, indices)) split.addPage(page);
      unitBytes = await split.save();
    }
    if (unitBytes.byteLength > MAX_MEDIA_UNIT_BYTES)
      fail('WORKSPACE_MEDIA_UNIT_LIMIT', 'PDF unit exceeds its byte limit');
    units.push({
      media: { mimeType: PDF_MIME, bytes: unitBytes },
      payload: {
        title: filename, assetType: 'pdf', chunk, totalChunks,
        content: marker(filename, pages, chunk), contentHash: unitHash(rawHash, chunk),
      },
    });
  }
  return { pages, units };
}

/** Native producer chunks are page offsets. Maintenance chunks are unit ordinals. */
export function validateNativePdfGroup(
  group: readonly StoredPoint[], source: string, rawHash: string, pages: number, dimensions: number,
): { readonly layout: 'producer' | 'maintenance'; readonly partial: boolean } | undefined {
  const count = Math.ceil(pages / PAGES_PER_UNIT);
  if (!group.length || new Set(group.map(point => point.id)).size !== group.length ||
      new Set(group.map(point => point.payload.chunk)).size !== group.length ||
      group.some(({ id, payload: p, vector }) => typeof id !== 'string' || !id || !validVector(vector, dimensions) ||
        p.fileHash !== `sha256:${rawHash}` || p.assetType !== 'pdf' ||
        typeof p.content !== 'string' || ['textContent', 'text', 'transcript'].some(key => key in p) ||
        !Number.isInteger(p.chunk))) return undefined;

  const producer = group.length === count && group.every(({ payload: p }) => {
    const start = p.chunk as number;
    if (start < 0 || start >= pages || start % PAGES_PER_UNIT !== 0 ||
        typeof p.title !== 'string' || !p.title || p.mimeType !== PDF_MIME || p.totalPages !== pages ||
        p.totalChunks !== (pages <= PAGES_PER_UNIT ? 1 : pages) ||
        p.pageNumber !== (pages <= PAGES_PER_UNIT ? null : start + 1)) return false;
    const label = 'native multimodal embedding';
    if (pages <= PAGES_PER_UNIT) return p.content === `[PDF: ${p.title}, ${pages} pages — ${label}]`;
    const span = range(pages, start / PAGES_PER_UNIT);
    const suffix = ` (p${span})`;
    return p.title.endsWith(suffix) && p.content ===
      `[PDF: ${p.title.slice(0, -suffix.length)}, pages ${span} — ${label}]`;
  });
  if (producer) return { layout: 'producer', partial: false };

  const maintenance = group.every(({ payload: p }) => {
    const chunk = p.chunk as number;
    return chunk >= 0 && chunk < count && p.totalChunks === count &&
      !['mimeType', 'pageNumber', 'totalPages'].some(key => key in p) &&
      p.contentHash === unitHash(rawHash, chunk) &&
      /^\[PDF: .+, pages /.test(p.content as string) &&
      (p.content as string).endsWith(`, pages ${range(pages, chunk)}]`);
  });
  if (!maintenance) return undefined;
  if (group.length === count) return { layout: 'maintenance', partial: false };
  const filename = basename(source);
  return group.every(({ payload: p }) =>
    p.source === source && p.title === filename && p.content === marker(filename, pages, p.chunk as number))
    ? { layout: 'maintenance', partial: true } : undefined;
}
