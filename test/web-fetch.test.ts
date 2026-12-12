import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/core/config.js';
import {
  checkFetchUrl,
  htmlToText,
  PageCache,
  UrlRefused,
  webFetchTools,
} from '../src/tools/integrations/web-fetch.js';
import { NAMES_ONLY } from '../src/tools/integrations/web-door.js';

const ctx = { runId: null, eventId: null };
const fetchTool = (over: Partial<typeof DEFAULT_SETTINGS> = {}) =>
  webFetchTools({ settings: () => ({ ...DEFAULT_SETTINGS, ...over }) })[0]!;

describe('web.fetch url policy', () => {
  it('accepts ordinary http and https urls', () => {
    expect(checkFetchUrl('https://example.com/a?b=c', true).host).toBe('example.com');
    expect(checkFetchUrl('http://example.com', true).protocol).toBe('http:');
  });

  it('refuses non-http schemes, credentials, and cloud metadata', () => {
    expect(() => checkFetchUrl('file:///etc/passwd', true)).toThrowError(UrlRefused);
    expect(() => checkFetchUrl('ftp://example.com', true)).toThrowError(/scheme/);
    expect(() => checkFetchUrl('https://user:pw@example.com', true)).toThrowError(
      /credentials/,
    );
    expect(() => checkFetchUrl('http://169.254.169.254/latest/meta-data', true)).toThrowError(
      /refusing/,
    );
    expect(() => checkFetchUrl('not a url', true)).toThrowError(UrlRefused);
  });

  it('gates private addresses on the config flag', () => {
    for (const url of [
      'http://localhost:8080/x',
      'http://127.0.0.1/x',
      'http://192.168.1.1/x',
      'http://10.0.0.5/x',
      'http://172.20.0.1/x',
      'http://nas.local/x',
    ]) {
      expect(() => checkFetchUrl(url, false)).toThrowError(/private address/);
      expect(checkFetchUrl(url, true).toString()).toContain('http');
    }
  });
});

describe('html to text', () => {
  it('extracts a title and readable text, dropping scripts and styles', () => {
    const { title, text } = htmlToText(
      `<!doctype html><html><head><title>Oslo &amp; Bergen</title>
       <style>body{color:red}</style><script>alert('x')</script></head>
       <body><h1>Oslo</h1><p>Capital of&nbsp;Norway.</p><p>Rain in Bergen.</p>
       <ul><li>One</li><li>Two</li></ul></body></html>`,
    );
    expect(title).toBe('Oslo & Bergen');
    expect(text).toContain('Oslo');
    expect(text).toContain('Capital of Norway.');
    expect(text).toContain('Rain in Bergen.');
    expect(text).not.toContain('alert');
    expect(text).not.toContain('color:red');
  });

  it('decodes numeric entities', () => {
    expect(htmlToText('<p>caf&#233; &#x2014; open</p>').text).toBe('café — open');
  });
});

describe('web.fetch against a real server', () => {
  let server: http.Server;
  let base: string;

  beforeEach(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>A page</title></head><body><p>Hello there.</p></body></html>',
        );
      } else if (req.url === '/plain') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('just text');
      } else if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<body>${'x'.repeat(50_000)}</body>`);
      } else if (req.url === '/binary') {
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end(Buffer.from([1, 2, 3]));
      } else if (req.url === '/gone') {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<h1>nope</h1>');
      } else if (req.url === '/redirect') {
        res.writeHead(302, { location: '/page' });
        res.end();
      } else if (req.url === '/rate-limited') {
        res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '30' });
        res.end('slow down');
      } else if (req.url === '/unavailable') {
        res.writeHead(503, {
          'content-type': 'text/plain',
          'retry-after': new Date(Date.now() + 60_000).toUTCString(),
        });
        res.end('down for maintenance');
      } else if (req.url === '/rate-limited-no-header') {
        res.writeHead(429, { 'content-type': 'text/plain' });
        res.end('slow down');
      } else {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('reads a page as text and marks it untrusted', async () => {
    const result = (await fetchTool().execute({ url: `${base}/page` }, ctx)) as any;
    expect(result.status).toBe(200);
    expect(result.title).toBe('A page');
    expect(result.content).toContain('Hello there.');
    expect(result.untrusted).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('returns raw markup when asked for html', async () => {
    const result = (await fetchTool().execute(
      { url: `${base}/page`, format: 'html' },
      ctx,
    )) as any;
    expect(result.content).toContain('<title>A page</title>');
  });

  it('passes plain text through untouched', async () => {
    const result = (await fetchTool().execute({ url: `${base}/plain` }, ctx)) as any;
    expect(result.content).toBe('just text');
  });

  it('truncates and says so', async () => {
    const result = (await fetchTool().execute(
      { url: `${base}/big`, max_chars: 500 },
      ctx,
    )) as any;
    expect(result.content.length).toBe(500);
    expect(result.truncated).toBe(true);
  });

  it('follows redirects and reports the final url', async () => {
    const result = (await fetchTool().execute({ url: `${base}/redirect` }, ctx)) as any;
    expect(result.content).toContain('Hello there.');
    expect(result.url).toContain('/page');
  });

  it('reports http errors and unsupported content as data', async () => {
    const missing = (await fetchTool().execute({ url: `${base}/gone` }, ctx)) as any;
    expect(missing.error).toBe('fetch_failed');
    expect(missing.message).toBe('HTTP 404');

    const pdf = (await fetchTool().execute({ url: `${base}/binary` }, ctx)) as any;
    expect(pdf.error).toBe('unsupported_content');
  });

  it('carries retry_after_s from a 429, seconds form (X5)', async () => {
    const result = (await fetchTool().execute({ url: `${base}/rate-limited` }, ctx)) as any;
    expect(result.error).toBe('fetch_failed');
    expect(result.retry_after_s).toBe(30);
    expect(result.message).toMatch(/wait 30s/);
    expect(result.message).toMatch(/don't retry/);
  });

  it('carries retry_after_s from a 503, HTTP-date form (X5)', async () => {
    const result = (await fetchTool().execute({ url: `${base}/unavailable` }, ctx)) as any;
    expect(result.error).toBe('fetch_failed');
    // Allow a couple of seconds of slack for the request round trip.
    expect(result.retry_after_s).toBeGreaterThanOrEqual(57);
    expect(result.retry_after_s).toBeLessThanOrEqual(60);
  });

  it('omits retry_after_s when the server sent no Retry-After', async () => {
    const result = (await fetchTool().execute(
      { url: `${base}/rate-limited-no-header` },
      ctx,
    )) as any;
    expect(result.error).toBe('fetch_failed');
    expect(result.retry_after_s).toBeUndefined();
    expect(result.message).toBe('HTTP 429');
  });

  it('refuses a blocked url without making a request', async () => {
    const refused = (await fetchTool({ fetchAllowPrivateHosts: false }).execute(
      { url: `${base}/page` },
      ctx,
    )) as any;
    expect(refused.error).toBe('url_refused');
  });

  it('is read-only so it can auto-execute', () => {
    expect(fetchTool().tier).toBe('ro');
  });
});

/** §37.1: said when the answering page is a different page from the one asked for. */
describe('web.fetch redirects (§37.1)', () => {
  const HOME =
    '<html><head><title>Home</title></head><body><p>The homepage has plenty of readable words on it.</p></body></html>';
  const NOTE = (asked: string, got: string) =>
    `you asked for ${asked}, but the site sent you to ${got} instead — a different page. What you asked for is not at that address.`;

  /**
   * An upstream that redirects every other page to `answering`. The tools
   * follow redirects themselves now (F.5 "Where a fetch may go"), so a
   * redirect is a `302` the fake sends, not a `url` it pretends to have
   * arrived at.
   */
  function sending(answering: string, body = HOME) {
    let calls = 0;
    const fetch = (async (input: URL | string) => {
      calls += 1;
      const asked = new URL(String(input));
      asked.hash = '';
      if (asked.toString() !== answering) {
        return new Response(null, { status: 302, headers: { location: answering } });
      }
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }) as unknown as typeof globalThis.fetch;
    return { fetch, calls: () => calls };
  }
  const tool = (fetch: typeof globalThis.fetch, pages?: PageCache) =>
    webFetchTools({
      settings: () => DEFAULT_SETTINGS,
      fetch,
      resolve: NAMES_ONLY,
      ...(pages ? { pages } : {}),
    })[0]!;
  const run = (t: ReturnType<typeof tool>, url: string) =>
    t.execute({ url }, ctx) as Promise<any>;

  it('flags a feed that redirects to the homepage, with the exact note', async () => {
    const up = sending('https://example.test/');
    const r = await run(tool(up.fetch), 'https://example.test/feed/');
    expect(r.redirected_from).toBe('https://example.test/feed/');
    expect(r.url).toBe('https://example.test/');
    expect(r.note).toBe(NOTE('https://example.test/feed/', 'https://example.test/'));
  });

  it('does not flag an http to https upgrade on the same path', async () => {
    const r = await run(tool(sending('https://example.test/a').fetch), 'http://example.test/a');
    expect(r.redirected_from).toBeUndefined();
    expect(r.note).toBeUndefined();
  });

  it('does not flag www versus the bare host, or a port', async () => {
    const t = tool(sending('https://www.example.test/a').fetch);
    expect((await run(t, 'https://example.test/a')).redirected_from).toBeUndefined();
    const u = tool(sending('https://example.test:8443/a').fetch);
    expect((await run(u, 'https://EXAMPLE.test/a')).redirected_from).toBeUndefined();
  });

  it('does not flag a trailing slash, or a fragment', async () => {
    const t = tool(sending('https://example.test/a/').fetch);
    expect((await run(t, 'https://example.test/a')).redirected_from).toBeUndefined();
    const u = tool(sending('https://example.test/a').fetch);
    expect((await run(u, 'https://example.test/a#top')).redirected_from).toBeUndefined();
  });

  it('flags a changed query', async () => {
    const r = await run(
      tool(sending('https://example.test/a?page=2').fetch),
      'https://example.test/a?page=1',
    );
    expect(r.redirected_from).toBe('https://example.test/a?page=1');
  });

  it('joins the redirect sentence and the JS-rendered tell, redirect first', async () => {
    const shell = `<html><body><div id="root"></div>${'<script>x</script>'.repeat(
      1000,
    )}</body></html>`;
    const r = await run(
      tool(sending('https://example.test/app', shell).fetch),
      'https://example.test/x',
    );
    expect(
      r.note.startsWith(
        NOTE('https://example.test/x', 'https://example.test/app') + ' this page returned',
      ),
    ).toBe(true);
  });

  it('still flags the redirect when the page comes from the cache', async () => {
    const up = sending('https://example.test/');
    const t = tool(up.fetch, new PageCache());
    await run(t, 'https://example.test/feed/');
    const first = up.calls();
    const again = await run(t, 'https://example.test/feed/');
    expect(up.calls()).toBe(first);
    expect(again.redirected_from).toBe('https://example.test/feed/');
    expect(again.note).toBe(NOTE('https://example.test/feed/', 'https://example.test/'));
  });
});
