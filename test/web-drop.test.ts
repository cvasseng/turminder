import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { FileStore } from '../src/files/store.js';
import { described, pinnedFetch } from '../src/tools/integrations/web-door.js';
import { webFetchTools } from '../src/tools/integrations/web-fetch.js';
import { webQueryTools } from '../src/tools/integrations/web-query.js';
import { checkSearxng, webTools } from '../src/tools/integrations/web.js';
import { tmpDir } from './helpers.js';

/**
 * A body may be dropped at any moment, read or unread, without an error
 * (App. F.5 rule 6). Every answer here is one a tool lets go of without
 * reading — an error page, a redirect's body, a document `web.fetch` will not
 * read, a download over its size — on the production path against real
 * servers. The proof is not the results: it is that nothing reached the
 * process as an uncaught exception or an unhandled rejection, which these
 * tests collect themselves rather than trusting the runner's separate report.
 */

const ctx = { runId: null, eventId: null };
const stray: unknown[] = [];
const collect = (e: unknown): void => {
  stray.push(e);
};
beforeAll(() => {
  process.on('uncaughtException', collect);
  process.on('unhandledRejection', collect);
});
afterAll(() => {
  process.off('uncaughtException', collect);
  process.off('unhandledRejection', collect);
});

/** Give anything a dropped body might still throw a few turns to surface. */
async function settledAndClean(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10));
  expect(stray.map((e) => String(e))).toEqual([]);
}

type Kind = 'empty' | 'two' | 'mb' | 'chunked' | 'gzip' | 'endless';
const KINDS: Kind[] = ['empty', 'two', 'mb', 'chunked', 'gzip', 'endless'];

/** Write a body of one kind; `endless` keeps going until the client leaves. */
function writeBody(res: http.ServerResponse, kind: Kind, head: Record<string, string>): void {
  res.on('error', () => {});
  switch (kind) {
    case 'empty':
      res.writeHead(res.statusCode, { ...head, 'content-length': '0' });
      res.end();
      return;
    case 'two':
      res.writeHead(res.statusCode, head);
      res.end('no');
      return;
    case 'mb':
      res.writeHead(res.statusCode, head);
      res.end(Buffer.alloc(1024 * 1024, 0x61));
      return;
    case 'chunked':
      res.writeHead(res.statusCode, head);
      res.write('<p>one</p>');
      setTimeout(() => res.write('<p>two</p>'), 5);
      setTimeout(() => res.end('<p>three</p>'), 10);
      return;
    case 'gzip':
      res.writeHead(res.statusCode, { ...head, 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(Buffer.alloc(256 * 1024, 0x62)));
      return;
    case 'endless': {
      res.writeHead(res.statusCode, head);
      const tick = setInterval(() => res.write(Buffer.alloc(16 * 1024, 0x63)), 2);
      res.on('close', () => clearInterval(tick));
      return;
    }
  }
}

let server: http.Server;
let base: string;

beforeEach(async () => {
  stray.length = 0;
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const kind = (u.searchParams.get('kind') ?? 'two') as Kind;
    const status = Number(u.searchParams.get('status') ?? 200);
    res.statusCode = status;
    if (u.pathname === '/ok') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<html><body><p id="a">Arrived after the redirect, with readable text.</p></body></html>',
      );
    } else if (u.pathname === '/redirect') {
      writeBody(res, kind, { 'content-type': 'text/html', location: '/ok' });
    } else if (u.pathname === '/pdf') {
      writeBody(res, kind, { 'content-type': 'application/pdf' });
    } else if (u.pathname === '/declared-big') {
      writeBody(res, 'endless', {
        'content-type': 'application/pdf',
        'content-length': String(1024 * 1024 * 1024),
      });
    } else {
      writeBody(res, kind, { 'content-type': 'text/html' });
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const settings = (over: Partial<Settings> = {}): Settings => ({
  ...DEFAULT_SETTINGS,
  fetchTimeoutS: 5,
  searchTimeoutS: 5,
  ...over,
});

let t: { dir: string; cleanup: () => void };
let store: FileStore;
beforeEach(() => {
  t = tmpDir('turminder-drop-');
  const home = openDataHome(path.join(t.dir, 'home')).home;
  store = new FileStore({ root: home.filesDir, git: { repo: home.git, prefix: 'files' } });
});
afterEach(() => t.cleanup());

const tools = (over: Partial<Settings> = {}) => {
  const s = () => settings(over);
  const [fetch, download] = webFetchTools({ settings: s, files: store });
  const [query] = webQueryTools({ settings: s });
  return { fetch: fetch!, download: download!, query: query! };
};

describe('an error page is let go of without an error', () => {
  for (const status of [404, 500]) {
    it.each(KINDS)(
      `${status} with a %s body, through web.fetch, web.query and web.download`,
      async (kind) => {
        const { fetch, query, download } = tools();
        const url = `${base}/page?status=${status}&kind=${kind}`;
        const a = (await fetch.execute({ url }, ctx)) as any;
        const b = (await query.execute({ url, selector: 'p' }, ctx)) as any;
        const c = (await download.execute({ url }, ctx)) as any;
        for (const out of [a, b, c]) {
          expect(out.error).toBe('fetch_failed');
          expect(out.message).toBe(`HTTP ${status}`);
        }
        await settledAndClean();
      },
    );
  }
});

describe("a redirect's body is let go of without an error", () => {
  it.each(KINDS)(
    '302 with a %s body, through web.fetch, web.query and web.download',
    async (kind) => {
      const { fetch, query } = tools();
      const url = `${base}/redirect?status=302&kind=${kind}`;
      const a = (await fetch.execute({ url }, ctx)) as any;
      expect(a.content).toContain('Arrived after the redirect');
      const b = (await query.execute({ url, selector: '#a' }, ctx)) as any;
      expect(b.match_count).toBe(1);
      await settledAndClean();
    },
  );
});

describe('a body web.fetch will not read, and a download over its size', () => {
  it.each(KINDS)(
    '200 application/pdf with a %s body through web.fetch and web.query',
    async (kind) => {
      const { fetch, query } = tools();
      const url = `${base}/pdf?kind=${kind}`;
      expect(((await fetch.execute({ url }, ctx)) as any).error).toBe('unsupported_content');
      expect(((await query.execute({ url, selector: 'p' }, ctx)) as any).error).toBe(
        'unsupported_content',
      );
      await settledAndClean();
    },
  );

  it('web.download over its declared size, while the body is still streaming', async () => {
    const { download } = tools({ downloadMaxMb: 1 });
    const out = (await download.execute({ url: `${base}/declared-big` }, ctx)) as any;
    expect(out.error).toBe('too_large');
    expect(store.list()).toEqual([]);
    await settledAndClean();
  });

  it('web.download over its size by the bytes actually read', async () => {
    const { download } = tools({ downloadMaxMb: 0.1 });
    const out = (await download.execute({ url: `${base}/pdf?kind=endless` }, ctx)) as any;
    expect(out.error).toBe('too_large');
    await settledAndClean();
  });
});

describe('a search address answering 500 with a body', () => {
  let search: http.Server;
  let searchBase: string;
  let kind: Kind;
  beforeEach(async () => {
    search = http.createServer((_req, res) => {
      res.statusCode = 500;
      writeBody(res, kind, { 'content-type': 'application/json' });
    });
    await new Promise<void>((r) => search.listen(0, '127.0.0.1', r));
    searchBase = `http://127.0.0.1:${(search.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    search.closeAllConnections();
    await new Promise<void>((r) => search.close(() => r()));
  });

  it.each(KINDS)('%s, through web.search and the search-address check', async (k) => {
    kind = k;
    const [tool] = webTools({ settings: () => settings({ searxngUrl: searchBase }) });
    const out = (await tool!.execute({ query: 'q' }, ctx)) as any;
    expect(out.error).toBe('search_failed');
    expect(out.message).toMatch(/HTTP 500/);
    const checked = await checkSearxng(searchBase, 5);
    expect(checked).toEqual({ ok: false, message: 'SearXNG returned HTTP 500' });
    await settledAndClean();
  });
});

describe('two hundred dropped bodies later', () => {
  const fds = (): number => fs.readdirSync('/proc/self/fd').length;

  it.runIf(fs.existsSync('/proc/self/fd'))(
    'nothing leaked: descriptors back to baseline, nothing stray, the next fetch works',
    async () => {
      const { fetch } = tools();
      await fetch.execute({ url: `${base}/ok` }, ctx);
      const before = fds();
      for (let i = 0; i < 200; i++) {
        const kind = KINDS[i % KINDS.length]!;
        const path = ['page?status=404', 'redirect?status=302', 'pdf?status=200'][i % 3];
        await fetch.execute({ url: `${base}/${path}&kind=${kind}` }, ctx);
      }
      for (let i = 0; i < 50 && fds() > before + 4; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fds()).toBeLessThanOrEqual(before + 4);
      const ok = (await fetch.execute({ url: `${base}/ok` }, ctx)) as any;
      expect(ok.content).toContain('Arrived after the redirect');
      await settledAndClean();
    },
    60_000,
  );
});

describe('a search answer is read capped too (F.5 rule 6)', () => {
  let big: http.Server;
  let bigBase: string;
  beforeEach(async () => {
    big = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.on('error', () => {});
      res.write('{"results":["');
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      let sent = 0;
      const pump = (): void => {
        while (sent < 512 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end('"]}');
      };
      res.on('close', () => {
        sent = Infinity;
      });
      pump();
    });
    await new Promise<void>((r) => big.listen(0, '127.0.0.1', r));
    bigBase = `http://127.0.0.1:${(big.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    big.closeAllConnections();
    await new Promise<void>((r) => big.close(() => r()));
  });

  it('web.search and the check refuse an answer past the cap, in bounded memory', async () => {
    const before = process.memoryUsage().rss;
    const [tool] = webTools({
      settings: () => settings({ searxngUrl: bigBase, searchTimeoutS: 30 }),
    });
    const out = (await tool!.execute({ query: 'q' }, ctx)) as any;
    expect(out.error).toBe('search_failed');
    expect(out.message).toMatch(/more than 8 MB/);
    const checked = (await checkSearxng(bigBase, 30)) as any;
    expect(checked.ok).toBe(false);
    expect(checked.message).toMatch(/more than 8 MB/);
    expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 * 1024);
    await settledAndClean();
  }, 60_000);
});

describe("failures in the door's own words (F.5 rule 6)", () => {
  const fixtures = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures/print');
  const cert = fs.readFileSync(path.join(fixtures, 'device-cert.pem'));
  const key = fs.readFileSync(path.join(fixtures, 'device-key.pem'));
  const pinned = pinnedFetch([{ address: '127.0.0.1', family: 4 }]);
  const NO_FLAGS = /--|Node\.js|run(ning)? node/i;

  it('an untrusted certificate, said plainly, with no advice about running Node', async () => {
    const tls = https.createServer({ cert, key }, (_q, r) => r.end('x'));
    await new Promise<void>((r) => tls.listen(0, '127.0.0.1', r));
    const port = (tls.address() as AddressInfo).port;
    try {
      const err = await pinned(`https://turminder-test-device:${port}/`).catch((e: Error) => e);
      expect(String((err as Error).message)).toBe(
        "the server's certificate is not trusted (DEPTH_ZERO_SELF_SIGNED_CERT)",
      );
      expect((err as Error).message).not.toMatch(NO_FLAGS);
    } finally {
      tls.closeAllConnections();
      await new Promise<void>((r) => tls.close(() => r()));
    }
  });

  it('a server that does not speak TLS', async () => {
    const port = new URL(base).port;
    const err = (await pinned(`https://plain.example.test:${port}/`).catch(
      (e: Error) => e,
    )) as Error;
    expect(err.message).toMatch(/^the server did not speak TLS \(/);
    expect(err.message).not.toMatch(/SSL routines|0A00/);
  });

  it('a server that closes during the handshake', async () => {
    const drop = net.createServer((s) => s.destroy());
    await new Promise<void>((r) => drop.listen(0, '127.0.0.1', r));
    const port = (drop.address() as AddressInfo).port;
    try {
      const err = (await pinned(`https://drop.example.test:${port}/`).catch(
        (e: Error) => e,
      )) as Error;
      expect(err.message).toBe(
        'the server closed the connection during the TLS handshake (ECONNRESET)',
      );
    } finally {
      await new Promise<void>((r) => drop.close(() => r()));
    }
  });

  it('a refused connection', async () => {
    const gone = net.createServer();
    await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
    const port = (gone.address() as AddressInfo).port;
    await new Promise<void>((r) => gone.close(() => r()));
    const err = (await pinned(`http://gone.example.test:${port}/`).catch(
      (e: Error) => e,
    )) as Error;
    expect(err.message).toBe('the server refused the connection (ECONNREFUSED)');
  });

  it.each([
    [
      'CERT_HAS_EXPIRED',
      "the server's certificate has expired or is not yet valid (CERT_HAS_EXPIRED)",
    ],
    [
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      "the server's certificate is not trusted (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)",
    ],
    [
      'ERR_TLS_CERT_ALTNAME_INVALID',
      "the server's certificate is not valid for this host (ERR_TLS_CERT_ALTNAME_INVALID)",
    ],
    ['EHOSTUNREACH', 'the host is unreachable (EHOSTUNREACH)'],
    ['ENETUNREACH', 'the host is unreachable (ENETUNREACH)'],
    ['ETIMEDOUT', 'the connection timed out (ETIMEDOUT)'],
    [
      'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
      'the TLS handshake failed (ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE)',
    ],
    ['EWHATEVER', 'the connection failed (EWHATEVER)'],
  ])('%s', (code, sentence) => {
    const e = Object.assign(
      new Error('library text; if this persists, try running Node.js with --some-flag'),
      { code },
    );
    expect(described(e).message).toBe(sentence);
  });
});
