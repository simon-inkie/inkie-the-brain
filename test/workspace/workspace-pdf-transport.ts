import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { isIPv4 } from 'node:net';
import type { StoredPoint } from '../../core/indexer/workspace-ingest.js';

export const urlKey = 'S2_PDF_QDRANT_URL';
export const requiredKey = 'S2_PDF_QDRANT_REQUIRED';
export const receiptKey = 'S2_PDF_QDRANT_RECEIPT';
export const skipMessage = 'real PDF fixture skipped: supply S2_PDF_QDRANT_URL for a fresh disposable Qdrant';
const serviceOrigin = 'http://qdrant-test:6333';
const loopback = '127.0.0.1';
export const fakeOrigin = 'http://127.0.0.1:49171';

export interface DisposableEndpoint {
  origin: string;
  peer: string;
  version: string;
  commit: string;
  run: string;
}

function privatePeer(peer: string) {
  if (!isIPv4(peer)) return false;
  const [a, b] = peer.split('.').map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

export function disposableEndpoint(env: NodeJS.ProcessEnv): DisposableEndpoint | undefined {
  const raw = env[urlKey];
  const required = env[requiredKey] === '1';
  if (raw === undefined && !required) return;
  if (raw === undefined) throw new Error(`3E required real PDF fixture has no ${urlKey}`);
  const refused = () => new Error('3E disposable endpoint or launch receipt refused');
  const local = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(raw);
  const ci = raw === serviceOrigin || raw === serviceOrigin + '/';
  if (!ci && !local || local && (+local[1] < 32768 || +local[1] > 65535))
    throw refused();
  const origin = raw.replace(/\/$/, '');
  let receipt;
  try { receipt = JSON.parse(env[receiptKey] ?? 'null'); } catch { throw refused(); }
  if (!receipt || receipt.origin !== origin || receipt.ephemeral !== true ||
      typeof receipt.run !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(receipt.run) ||
      typeof receipt.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(receipt.version) ||
      typeof receipt.commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(receipt.commit) ||
      typeof receipt.peer !== 'string') throw refused();
  if (ci ? !required || receipt.kind !== 'ci' || !privatePeer(receipt.peer)
    : receipt.kind !== 'local' || receipt.peer !== loopback) throw refused();
  const { peer, version, commit, run } = receipt;
  return { origin, peer, version, commit, run };
}

export const collectionName = () => 's2_pdf_' + randomUUID().replaceAll('-', '');

export class OwnedCollections {
  readonly #allocated = new Set<string>();
  readonly #created = new Set<string>();
  allocate() {
    const name = collectionName();
    this.#allocated.add(name);
    return name;
  }
  created(name: string) {
    if (!this.#allocated.has(name)) throw new Error('3E collection was not allocated by this run');
    this.#created.add(name);
  }
  cleanupName(name: string) {
    if (!this.#created.has(name)) throw new Error('3E collection was not created by this run');
    return name;
  }
}

export interface StoreRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
}
type Transport = (url: URL, init: RequestInit, receipt: StoreRequest) => Promise<Response>;

export function guardedFetch(
  endpoint: string, names: readonly string[], role: 'supervisor' | 'watcher' | 'reader', transport: Transport,
  record: (request: StoreRequest) => void = () => {},
) {
  return async (input: string | URL | Request, init: RequestInit = {}) => {
    if (input instanceof Request) throw new Error('3E fixture requires an explicit request URL');
    const url = new URL(input);
    if (url.origin !== endpoint || url.username || url.password || url.hash)
      throw new Error('3E request destination refused');
    const method = init.method ?? 'GET';
    const path = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    if (url.searchParams.size !== Object.keys(query).length)
      throw new Error('3E duplicate request options refused');
    const match = /^\/collections\/(s2_pdf_[0-9a-f]{32})(\/points(?:\/scroll)?)?$/.exec(path);
    const globalRead = method === 'GET' && ['/', '/collections', '/aliases'].includes(path);
    if (!globalRead && (!match || !names.includes(match[1]))) throw new Error('3E request collection is not test-owned');
    const suffix = match?.[2];
    const read = method === 'POST' && (suffix === '/points' || suffix === '/points/scroll');
    const write = role !== 'reader' && method === 'PUT' && suffix === '/points' &&
      query.wait === 'true' && query.ordering === 'strong';
    const lifecycle = role === 'supervisor' && match && !suffix && ['PUT', 'DELETE'].includes(method);
    if (!globalRead && !read && !write && !lifecycle) throw new Error('3E request method or ACK options refused');
    if (init.body != null && typeof init.body !== 'string') throw new Error('3E expected a JSON request body');
    const body = init.body ? JSON.parse(init.body as string) : {};
    const receipt = { method, path, query, body };
    record(receipt);
    const response = await transport(url, init, receipt);
    if (response.redirected || response.status >= 300 && response.status < 400)
      throw new Error('3E redirects refused');
    return response;
  };
}

export function pinnedHttp(endpoint: DisposableEndpoint): Transport {
  const agent = new Agent({ keepAlive: false });
  return (url, init) => new Promise((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers));
    if (['api-key', 'authorization', 'proxy-authorization', 'cookie'].some(key => key in headers))
      return reject(new Error('3E credentialed request refused'));
    const body = typeof init.body === 'string' ? init.body : '';
    const req = request({
      hostname: endpoint.peer, port: url.port, path: url.pathname + url.search,
      method: init.method, agent, signal: init.signal ?? undefined,
      headers: { ...headers, host: url.host, ...(body && { 'content-length': Buffer.byteLength(body) }) },
    }, res => {
      const status = res.statusCode ?? 0;
      if (res.socket.remoteAddress !== endpoint.peer || res.socket.remotePort !== Number(url.port) ||
          status < 200 || status >= 300) {
        res.resume();
        return reject(new Error(`3E pinned peer or HTTP status refused (${status})`));
      }
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 8 * 1024 * 1024) req.destroy(new Error('3E response exceeded byte limit'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status, headers: { 'content-type': 'application/json' } })));
    });
    req.setTimeout(10_000, () => req.destroy(new Error('3E pinned request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

type FakeState = Record<string, StoredPoint[]>;

// The same SDK and production adapter serialise requests in the offline and real cases.
export function fileTransport(path: string, incomplete = false): Transport {
  return async (_url, _init, { method, path: route, body }) => {
    const state: FakeState = JSON.parse(readFileSync(path, 'utf8'));
    const save = () => {
      const staged = path + '.' + randomUUID();
      writeFileSync(staged, JSON.stringify(state));
      renameSync(staged, path);
    };
    const response = (result: unknown) => Response.json({ result, status: 'ok', time: 0 });
    if (route === '/') return Response.json({ version: '1.17.0', commit: 'abcdef0' });
    if (route === '/collections') return response({ collections: Object.keys(state).map(name => ({ name })) });
    if (route === '/aliases') return response({ aliases: [] });

    const [, , collection, suffix, operation] = route.split('/');
    if (!suffix && method === 'PUT') {
      state[collection] = [];
      save();
      return response(true);
    }
    if (!suffix && method === 'DELETE') {
      delete state[collection];
      save();
      return response(true);
    }
    const points = state[collection];
    if (!points) throw new Error('3E offline collection was not provisioned');
    if (method === 'PUT') {
      for (const point of body.points as StoredPoint[]) {
        const i = points.findIndex(existing => existing.id === point.id);
        if (i < 0) points.push(point);
        else points[i] = point;
      }
      save();
      return response({ operation_id: 1, status: incomplete ? 'acknowledged' : 'completed' });
    }
    if (operation === 'scroll') {
      type Condition = { key: string; match: { value: unknown } };
      const filter = body.filter as { should?: Condition[]; must?: Condition[] } | undefined;
      const found = points.filter(point => {
        const matches = (condition: Condition) => point.payload[condition.key] === condition.match.value;
        return (!filter?.should || filter.should.some(matches)) && (!filter?.must || filter.must.every(matches));
      });
      if (found.length > Number(body.limit)) throw new Error('3E offline fixture unexpectedly needs pagination');
      return response({ points: found, next_page_offset: null });
    }
    return response(points.filter(point => (body.ids as string[]).includes(point.id)).map(point => ({
      id: point.id, ...(body.with_payload === true && { payload: point.payload }),
      ...(body.with_vector === true && { vector: point.vector }),
    })));
  };
}
