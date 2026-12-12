import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../src/core/config.js';
import { toResponse } from '../src/tools/integrations/web-door.js';
import { checkSearxng, webTools } from '../src/tools/integrations/web.js';
import {
  fetchPage,
  WEB_FETCH_MAX_BODY_MB,
  webFetchTools,
} from '../src/tools/integrations/web-fetch.js';

/**
 * The door does not trust the server either (App. F.5 rule 6). Each server
 * here speaks raw bytes over TCP — no HTTP library on its side to keep it
 * honest — and every answer must come back as `fetch_failed` with a sentence
 * saying what went wrong, inside the timeout, never as an exception that
 * reaches the process and never as a call that hangs. Production path: a
 * loopback literal, the real transport, nothing injected.
 */

const ctx = { runId: null, eventId: null };
const TIMEOUT_S = 3;

let raw: net.Server;
let rawPort: number;
let answer: (socket: net.Socket) => void;

let good: http.Server;
let goodPort: number;

beforeEach(async () => {
  raw = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => answer(socket));
  });
  await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
  rawPort = (raw.address() as AddressInfo).port;
  good = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('still fine');
  });
  await new Promise<void>((r) => good.listen(0, '127.0.0.1', r));
  goodPort = (good.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise<void>((r) => raw.close(() => r()));
  good.closeAllConnections();
  await new Promise<void>((r) => good.close(() => r()));
});

const settings = (over: Partial<Settings> = {}): Settings => ({
  ...DEFAULT_SETTINGS,
  fetchTimeoutS: TIMEOUT_S,
  ...over,
});
const fetchTool = () => webFetchTools({ settings: () => settings() })[0]!;

/** Answer with these bytes, then end or drop the connection. */
const sends =
  (bytes: string | Buffer, then: 'end' | 'destroy' | 'hold' = 'end') =>
  (socket: net.Socket) => {
    socket.write(bytes);
    if (then === 'end') socket.end();
    else if (then === 'destroy') socket.destroy();
  };

async function fetchRaw(): Promise<{ out: any; ms: number }> {
  const t0 = Date.now();
  const out = await fetchTool().execute({ url: `http://127.0.0.1:${rawPort}/` }, ctx);
  return { out, ms: Date.now() - t0 };
}

async function nextFetchWorks(): Promise<void> {
  const ok = (await fetchTool().execute({ url: `http://127.0.0.1:${goodPort}/` }, ctx)) as any;
  expect(ok.content).toBe('still fine');
}

const HEAD = (status: string, extra = '') =>
  `HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\n${extra}`;

describe('an answer the transport cannot represent is fetch_failed, saying which', () => {
  it.each([
    [
      '101 with Upgrade',
      sends(
        'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n',
        'hold',
      ),
      /switched protocols \(101\)/,
    ],
    [
      '101 without Upgrade',
      sends('HTTP/1.1 101 Switching Protocols\r\n\r\n', 'hold'),
      /switched protocols \(101\)/,
    ],
    [
      'a close before any byte',
      (s: net.Socket) => s.destroy(),
      /closed before the server answered/,
    ],
    [
      'a close in the middle of the headers',
      sends('HTTP/1.1 200 OK\r\ncontent-ty', 'destroy'),
      /closed before the server answered|not valid HTTP/,
    ],
    [
      'a NUL in a header value',
      sends(`${HEAD('200 OK')}x-odd: a\0b\r\ncontent-length: 2\r\n\r\nok`),
      /not valid HTTP/,
    ],
    [
      'an absurd status',
      sends(`${HEAD('999 Whatever')}content-length: 2\r\n\r\nok`),
      /status 999/,
    ],
    [
      'a status that is not three digits',
      sends(`${HEAD('20000 OK')}content-length: 2\r\n\r\nok`),
      /not valid HTTP/,
    ],
    [
      'a body that ends early',
      sends(`${HEAD('200 OK')}content-length: 100\r\n\r\nonly ten b`, 'destroy'),
      /closed before the whole body arrived/,
    ],
    [
      'a corrupt gzip body',
      sends(
        Buffer.concat([
          Buffer.from(`${HEAD('200 OK')}content-encoding: gzip\r\ncontent-length: 12\r\n\r\n`),
          Buffer.from('not gzip at all'.slice(0, 12)),
        ]),
      ),
      /gzip-encoded but does not decode \(.+\)/,
    ],
    [
      'a corrupt deflate body',
      sends(
        Buffer.concat([
          Buffer.from(
            `${HEAD('200 OK')}content-encoding: deflate\r\ncontent-length: 4\r\n\r\n`,
          ),
          Buffer.from([0x78, 0x9c, 0xff, 0xff]),
        ]),
      ),
      /deflate-encoded but does not decode \(.+\)/,
    ],
    [
      'a corrupt br body',
      sends(
        Buffer.concat([
          Buffer.from(`${HEAD('200 OK')}content-encoding: br\r\ncontent-length: 8\r\n\r\n`),
          Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
        ]),
      ),
      /br-encoded but does not decode \(.+\)/,
    ],
  ])('%s', async (_what, serve, message) => {
    answer = serve;
    const { out, ms } = await fetchRaw();
    expect(out.error).toBe('fetch_failed');
    expect(out.message).toMatch(message);
    // Said, not timed out: well inside the call's own timeout.
    expect(ms).toBeLessThan(TIMEOUT_S * 1000 - 500);
    await nextFetchWorks();
  });

  it.each([
    ['a control character', '200 O\x01K'],
    ['a NUL', '200 O\0K'],
  ])('%s in the status text is dropped, and the page read', async (_what, status) => {
    // The reason phrase is decoration nobody reads, and the platform fetch
    // read these pages too; the `Response` constructor refusing it used to
    // throw from a listener and take the service down (review).
    answer = sends(`${HEAD(status)}content-length: 2\r\n\r\nok`);
    const { out, ms } = await fetchRaw();
    expect(out.error).toBeUndefined();
    expect(out.content).toBe('ok');
    expect(ms).toBeLessThan(TIMEOUT_S * 1000 - 500);
    await nextFetchWorks();
  });

  it('a server that never finishes its headers is ended by the timeout', async () => {
    answer = sends('HTTP/1.1 200 OK\r\ncontent-type: te', 'hold');
    const t0 = Date.now();
    const out = (await webFetchTools({
      settings: () => settings({ fetchTimeoutS: 0.5 }),
    })[0]!.execute({ url: `http://127.0.0.1:${rawPort}/` }, ctx)) as any;
    expect(out.error).toBe('fetch_failed');
    expect(out.message).toBe('no answer from 127.0.0.1 within 0.5 s');
    expect(Date.now() - t0).toBeLessThan(2000);
    await nextFetchWorks();
  });

  it('a header the Headers class would refuse never reaches its constructor', () => {
    // Node's parser stops these on the wire today; the guard is for the day
    // it lets one through, which must be this call's failure and nothing more.
    const fake = {
      statusCode: 200,
      statusMessage: 'OK',
      headers: { 'bad name': 'x' },
    } as unknown as http.IncomingMessage;
    expect(toResponse(fake)).toEqual({
      unreadable: 'the server sent a header this client cannot read (bad?name)',
    });
  });
});

describe('a compressed bomb costs megabytes, not what it decompresses to (F.5 rule 6)', () => {
  const DECOMPRESSED = 512 * 1024 * 1024;
  let bomb: Buffer;
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    const gz = zlib.createGzip({ level: 9 });
    const parts: Buffer[] = [];
    gz.on('data', (d: Buffer) => parts.push(d));
    const zeros = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < DECOMPRESSED / zeros.length; i++) {
      if (!gz.write(zeros)) await new Promise((r) => gz.once('drain', r));
    }
    await new Promise<void>((r) => gz.end(r));
    bomb = Buffer.concat(parts);
  }, 60_000);

  beforeEach(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      let at = 0;
      const pump = (): void => {
        while (at < bomb.length) {
          const chunk = bomb.subarray(at, at + 16 * 1024);
          at += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      res.on('error', () => {});
      pump();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('stops at web_fetch_max_body_mb of decoded body, however much is asked for', async () => {
    const before = process.memoryUsage().rss;
    const t0 = Date.now();
    const page = (await fetchPage(`http://127.0.0.1:${port}/`, 1_000_000_000, {
      settings: settings({ fetchTimeoutS: 30 }),
    })) as any;
    expect(page.error).toBeUndefined();
    expect(page.complete).toBe(false);
    expect(page.body.length).toBe(WEB_FETCH_MAX_BODY_MB * 1024 * 1024);
    expect(Date.now() - t0).toBeLessThan(10_000);
    // Generous: far below the 512 MB it decompresses to.
    expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 * 1024);
  }, 30_000);

  it('web.fetch says truncated', async () => {
    const out = (await webFetchTools({
      settings: () => settings({ fetchTimeoutS: 30 }),
    })[0]!.execute({ url: `http://127.0.0.1:${port}/` }, ctx)) as any;
    expect(out.error).toBeUndefined();
    expect(out.truncated).toBe(true);
  }, 30_000);
});

describe('a compressed body with bytes after its end (F.5 rule 6)', () => {
  const PAGE = '<html><body><p>Trailing bytes do not hide this page.</p></body></html>';
  const JSON_OK = JSON.stringify({
    results: [{ title: 't', url: 'http://x.test/', content: 'c' }],
  });
  let server: http.Server;
  let at: string;
  let encoding: string;
  let payload: Buffer;
  beforeEach(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': encoding });
      res.end(payload);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const cases: [string, string, (b: Buffer) => Buffer, string][] = [
    ['zlib deflate + CRLF', 'deflate', zlib.deflateSync, '\r\n'],
    ['zlib deflate + JUNKJUNK', 'deflate', zlib.deflateSync, 'JUNKJUNK'],
    ['raw deflate + JUNK', 'deflate', zlib.deflateRawSync, 'JUNK'],
    ['br + trailing data', 'br', zlib.brotliCompressSync, ''],
  ];

  it.each(cases)('%s reads the page well inside the timeout', async (_w, enc, pack, tail) => {
    encoding = enc;
    payload = Buffer.concat([pack(Buffer.from(PAGE)), Buffer.from(tail)]);
    const t0 = Date.now();
    const out = (await fetchTool().execute({ url: `${at}/` }, ctx)) as any;
    expect(out.error).toBeUndefined();
    expect(out.content).toContain('Trailing bytes do not hide this page.');
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it.each(cases)('%s through the search tools too', async (_w, enc, pack, tail) => {
    encoding = enc;
    payload = Buffer.concat([pack(Buffer.from(JSON_OK)), Buffer.from(tail)]);
    const [search] = webTools({ settings: () => settings({ searxngUrl: at }) });
    const out = (await search!.execute({ query: 'q' }, ctx)) as any;
    expect(out.results).toHaveLength(1);
    expect(await checkSearxng(at, TIMEOUT_S)).toEqual({ ok: true });
  });

  it('gzip + trailing junk stays a decode error, said as one', async () => {
    encoding = 'gzip';
    payload = Buffer.concat([zlib.gzipSync(Buffer.from(PAGE)), Buffer.from('JUNKJUNK')]);
    const out = (await fetchTool().execute({ url: `${at}/` }, ctx)) as any;
    expect(out.error).toBe('fetch_failed');
    expect(out.message).toMatch(/gzip-encoded but does not decode/);
  });
});

describe('a search answer that is not a result list (F.5 rule 6)', () => {
  const NOT = 'that address answered, but not with search results';
  let server: http.Server;
  let at: string;
  let body: string;
  beforeEach(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it.each([
    ['HTML', '<html>login</html>'],
    ['empty', ''],
    ['null', 'null'],
    ['a JSON array', '[1,2]'],
    ['an object without results', '{"answers":[]}'],
  ])('%s: one sentence, no excerpt, and no "could not reach"', async (_w, text) => {
    body = text;
    const [search] = webTools({ settings: () => settings({ searxngUrl: at }) });
    const out = (await search!.execute({ query: 'q' }, ctx)) as any;
    expect(out.error).toBe('search_failed');
    expect(out.message).toBe(
      `${NOT} — if the search address is wrong, setup.configure {integration: "web"} changes it`,
    );
    expect(await checkSearxng(at, TIMEOUT_S)).toEqual({ ok: false, message: NOT });
  });
});
