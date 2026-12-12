import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { FileStore } from '../src/files/store.js';
import { webFetchTools } from '../src/tools/integrations/web-fetch.js';
import { webTools } from '../src/tools/integrations/web.js';
import { tmpDir } from './helpers.js';

/**
 * The web tools' transport as the wire sees it, against a real server on
 * loopback and with nothing injected — the production path. Written against
 * the platform `fetch` before the transport became the tools' own (F.5 "Where
 * a fetch may go"), so a difference here is a finding, not a surprise:
 * headers, decompression, timeouts, the size cap and content types behave
 * exactly as they did.
 */

const ctx = { runId: null, eventId: null };

let server: http.Server;
let base: string;
let seen: http.IncomingHttpHeaders[];

const PAGE =
  '<html><head><title>T</title></head><body><p>Hello over the wire.</p></body></html>';

beforeEach(async () => {
  seen = [];
  server = http.createServer((req, res) => {
    seen.push(req.headers);
    const u = req.url ?? '/';
    if (u === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
    } else if (u === '/gzip') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(PAGE));
    } else if (u === '/deflate') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'deflate' });
      res.end(zlib.deflateSync(PAGE));
    } else if (u === '/br') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'br' });
      res.end(zlib.brotliCompressSync(PAGE));
    } else if (u === '/untyped') {
      res.writeHead(200);
      res.end('no type stated');
    } else if (u === '/hang') {
      // Never answers: only the timeout ends this.
    } else if (u === '/stall') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html><body>half');
    } else if (u === '/see-other') {
      res.writeHead(303, { location: '/page' });
      res.end();
    } else if (u === '/temporary') {
      res.writeHead(307, { location: `${base}/page` });
      res.end();
    } else if (u === '/chunked-big.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(Buffer.alloc(8192, 1));
    } else if (u === '/declared-big.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '99999999' });
      res.end();
    } else if (u === '/small.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(Buffer.from('%PDF-1.4 tiny'));
    } else if (u.startsWith('/search')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ results: [{ title: 'a', url: 'http://x.test/', content: 'c' }] }),
      );
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const settings = (over: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, ...over });
const fetchTool = (over: Partial<Settings> = {}) =>
  webFetchTools({ settings: () => settings(over) })[0]!;
const run = (url: string, over: Partial<Settings> = {}) =>
  fetchTool(over).execute({ url }, ctx) as Promise<any>;

describe('what web.fetch puts on the wire', () => {
  it('sends the same headers as before', async () => {
    await run(`${base}/page`);
    const h = seen[0]!;
    expect(h['user-agent']).toBe('turminder/0.1 (personal assistant)');
    expect(h.accept).toBe('text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5');
    expect(h['accept-encoding']).toBe('gzip, deflate');
    expect(h['accept-language']).toBe('*');
    expect(h.host).toBe(base.replace('http://', ''));
  });

  it('web.search sends what it sent before', async () => {
    const [search] = webTools({ settings: () => settings({ searxngUrl: base }) });
    const out = (await search!.execute({ query: 'q' }, ctx)) as any;
    expect(out.results).toHaveLength(1);
    expect(seen[0]!.accept).toBe('application/json');
    expect(seen[0]!['user-agent']).toBe('node');
  });
});

describe('what web.fetch reads back', () => {
  it.each(['gzip', 'deflate', 'br'])('decodes a %s body', async (enc) => {
    const out = await run(`${base}/${enc}`);
    expect(out.error).toBeUndefined();
    expect(out.content).toContain('Hello over the wire.');
    expect(out.title).toBe('T');
  });

  it('reads a response with no content type', async () => {
    expect((await run(`${base}/untyped`)).content).toBe('no type stated');
  });

  it('follows a 303 and a 307 like any other redirect', async () => {
    for (const p of ['/see-other', '/temporary']) {
      const out = await run(`${base}${p}`);
      expect(out.content, p).toContain('Hello over the wire.');
      expect(out.url, p).toBe(`${base}/page`);
      expect(out.redirected_from, p).toBe(`${base}${p}`);
    }
  });

  it('times out a server that never answers, as fetch_failed', async () => {
    const out = await run(`${base}/hang`, { fetchTimeoutS: 0.3 });
    expect(out.error).toBe('fetch_failed');
    expect(out.message).toBe(`no answer from 127.0.0.1 within 0.3 s`);
  });

  it('times out a body that stalls half way, as fetch_failed', async () => {
    const out = await run(`${base}/stall`, { fetchTimeoutS: 0.3 });
    expect(out.error).toBe('fetch_failed');
    expect(out.message).toBe(`no answer from 127.0.0.1 within 0.3 s`);
  });

  it('reports a refused connection as fetch_failed', async () => {
    const dead = http.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const out = await run(`http://127.0.0.1:${port}/`);
    expect(out.error).toBe('fetch_failed');
  });
});

describe('web.download over the wire', () => {
  let t: { dir: string; cleanup: () => void };
  let store: FileStore;
  beforeEach(() => {
    t = tmpDir('turminder-wire-');
    const home = openDataHome(path.join(t.dir, 'home')).home;
    store = new FileStore({ root: home.filesDir, git: { repo: home.git, prefix: 'files' } });
  });
  afterEach(() => t.cleanup());

  const download = (over: Partial<Settings> = {}) =>
    webFetchTools({ settings: () => settings(over), files: store }).find(
      (d) => d.name === 'web.download',
    )!;

  it('saves the bytes and sends its own user agent', async () => {
    const out = (await download().execute({ url: `${base}/small.pdf` }, ctx)) as any;
    expect(out.error).toBeUndefined();
    expect(out.bytes).toBe('%PDF-1.4 tiny'.length);
    expect(out.url).toBe(`${base}/small.pdf`);
    expect(seen[0]!['user-agent']).toBe('turminder/0.1 (personal assistant)');
  });

  it('caps by the body and by the declared length', async () => {
    const small = { downloadMaxMb: 0.001 };
    const body = (await download(small).execute(
      { url: `${base}/chunked-big.pdf` },
      ctx,
    )) as any;
    expect(body.error).toBe('too_large');
    const declared = (await download(small).execute(
      { url: `${base}/declared-big.pdf` },
      ctx,
    )) as any;
    expect(declared.error).toBe('too_large');
    expect(store.list()).toEqual([]);
  });
});
