import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../src/core/config.js';
import { classifyAddress, classifyName } from '../src/core/addresses.js';
import { openDataHome } from '../src/core/datadir.js';
import { FileStore } from '../src/files/store.js';
import {
  NAMES_ONLY,
  pinnedFetch,
  WEB_FETCH_MAX_REDIRECTS,
  type Pinned,
  type Resolver,
  type Transport,
} from '../src/tools/integrations/web-door.js';
import { PageCache, webFetchTools } from '../src/tools/integrations/web-fetch.js';
import { webQueryTools } from '../src/tools/integrations/web-query.js';
import { checkSearxng, webTools } from '../src/tools/integrations/web.js';
import { configureTool } from '../src/tools/integrations/setup/configure.js';
import { bootService, type ServiceHarness } from './service-harness.js';
import { tmpDir } from './helpers.js';

/**
 * The one door (App. F.5 "Where a fetch may go"): addresses, not spellings,
 * on every hop, and the connection made to the address that was checked.
 * Every name here resolves through a fake, and every connection is a fake
 * that records where it was sent — nothing touches the network.
 */

const ctx = { runId: null, eventId: null };
const PAGE =
  '<html><head><title>P</title></head><body><p>A perfectly ordinary page of readable text.</p></body></html>';

/** A resolver from a table; `calls` is every name it was asked about, in order. */
function resolver(table: Record<string, string[] | ((n: number) => string[])>) {
  const calls: string[] = [];
  const resolve: Resolver = async (host) => {
    calls.push(host);
    const entry = table[host];
    const answer =
      typeof entry === 'function' ? entry(calls.filter((c) => c === host).length) : entry;
    if (!answer) return { error: 'resolve_failed', message: 'ENOTFOUND' };
    return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return { resolve, calls };
}

type Route = (url: URL) => Response;

/** A connection that records every hop it was handed: the URL and the checked addresses. */
function network(route: Route) {
  const connects: { url: string; to: Pinned[] }[] = [];
  const transport: Transport = (to) =>
    (async (input: URL | string) => {
      const url = new URL(String(input));
      connects.push({ url: url.toString(), to });
      return route(url);
    }) as unknown as typeof globalThis.fetch;
  return { transport, connects };
}

const page = (): Response =>
  new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html' } });
const redirect = (location: string, status = 302): Response =>
  new Response(null, { status, headers: { location } });

const settings = (over: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, ...over });

function fetchTool(
  seams: { resolve: Resolver; transport: Transport },
  over: Partial<Settings> = {},
) {
  return webFetchTools({ settings: () => settings(over), ...seams })[0]!;
}

const PUBLIC = '203.0.113.10';

describe('a name is judged by what it resolves to', () => {
  const PRIVATE_ANSWERS: [string, string][] = [
    ['ten', '10.1.2.3'],
    ['loop', '127.0.0.1'],
    ['loop6', '::1'],
    ['mapped', '::ffff:10.0.0.1'],
    ['nat64', '64:ff9b::a00:1'],
  ];

  it.each(PRIVATE_ANSWERS)(
    'a name resolving to %s (%s) is refused with the private setting off, and nothing connects',
    async (name, address) => {
      const host = `${name}.example.test`;
      const dns = resolver({ [host]: [address] });
      const net = network(page);
      const out = (await fetchTool(
        { resolve: dns.resolve, transport: net.transport },
        { fetchAllowPrivateHosts: false },
      ).execute({ url: `http://${host}/x` }, ctx)) as any;
      expect(out.error).toBe('url_refused');
      expect(out.message).toContain(host);
      expect(out.message).toMatch(/web\.fetch_allow_private_hosts is off/);
      expect(net.connects).toEqual([]);
    },
  );

  it.each(PRIVATE_ANSWERS)(
    'the same name (%s → %s) is fetched with the setting on, at the checked address',
    async (name, address) => {
      const host = `${name}.example.test`;
      const dns = resolver({ [host]: [address] });
      const net = network(page);
      const out = (await fetchTool({ resolve: dns.resolve, transport: net.transport }).execute(
        { url: `http://${host}/x` },
        ctx,
      )) as any;
      expect(out.error).toBeUndefined();
      expect(out.content).toContain('readable text');
      expect(net.connects).toHaveLength(1);
      expect(net.connects[0]!.to.map((t) => t.address)).toEqual([address]);
    },
  );

  it.each([
    ['169.254.169.254'],
    ['169.254.10.1'],
    ['100.100.100.200'],
    ['fd00:ec2::254'],
    ['::ffff:169.254.169.254'],
    ['64:ff9b:1::a00:1'],
    ['224.0.0.1'],
    ['255.255.255.255'],
  ])('a name resolving to %s is refused whatever the setting says', async (address) => {
    const dns = resolver({ 'meta.example.test': [address] });
    const net = network(page);
    const out = (await fetchTool(
      { resolve: dns.resolve, transport: net.transport },
      { fetchAllowPrivateHosts: true },
    ).execute({ url: 'http://meta.example.test/latest' }, ctx)) as any;
    expect(out.error).toBe('url_refused');
    expect(out.message).toMatch(/refusing to fetch meta\.example\.test/);
    expect(net.connects).toEqual([]);
  });

  it('refuses when any one of several addresses is refused', async () => {
    const dns = resolver({ 'mixed.example.test': [PUBLIC, '169.254.169.254'] });
    const net = network(page);
    const out = (await fetchTool({ resolve: dns.resolve, transport: net.transport }).execute(
      { url: 'http://mixed.example.test/' },
      ctx,
    )) as any;
    expect(out.error).toBe('url_refused');
    expect(net.connects).toEqual([]);
  });

  it('a lookup that never answers is bounded by the fetch timeout', async () => {
    const net = network(page);
    const out = (await fetchTool(
      { resolve: () => new Promise(() => {}), transport: net.transport },
      { fetchTimeoutS: 0.2 },
    ).execute({ url: 'http://slow.example.test/' }, ctx)) as any;
    expect(out.error).toBe('fetch_failed');
    expect(out.message).toMatch(
      /^could not resolve slow\.example\.test: no answer from slow\.example\.test within 0\.2 s$/,
    );
    expect(net.connects).toEqual([]);
  });

  it('a name that does not resolve is fetch_failed, and nothing connects', async () => {
    const dns = resolver({});
    const net = network(page);
    const out = (await fetchTool({ resolve: dns.resolve, transport: net.transport }).execute(
      { url: 'http://nowhere.example.test/' },
      ctx,
    )) as any;
    expect(out.error).toBe('fetch_failed');
    expect(out.message).toMatch(/could not resolve nowhere\.example\.test/);
    expect(net.connects).toEqual([]);
  });
});

describe('an address written as an address is classified the same way', () => {
  it.each([
    'http://2130706433/',
    'http://0x7f.1/',
    'http://127.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::]/',
    'http://0.0.0.0/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://[fd12:3456::1]/',
    'http://[64:ff9b::a00:1]/',
    'http://localhost./',
  ])('%s is refused with the private setting off, without a lookup', async (url) => {
    const dns = resolver({});
    const net = network(page);
    const out = (await fetchTool(
      { resolve: dns.resolve, transport: net.transport },
      { fetchAllowPrivateHosts: false },
    ).execute({ url }, ctx)) as any;
    expect(out.error, url).toBe('url_refused');
    expect(dns.calls, url).toEqual([]);
    expect(net.connects, url).toEqual([]);
  });

  it.each([
    'http://2852039166/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[2002:a9fe:a9fe::1]/',
    'http://[64:ff9b:1::1]/',
    'http://[ff02::1]/',
    'http://metadata./',
  ])('%s is refused with the private setting on', async (url) => {
    const dns = resolver({});
    const net = network(page);
    const out = (await fetchTool({ resolve: dns.resolve, transport: net.transport }).execute(
      { url },
      ctx,
    )) as any;
    expect(out.error, url).toBe('url_refused');
    expect(net.connects, url).toEqual([]);
  });

  it('a public literal connects to itself without a lookup', async () => {
    const dns = resolver({});
    const net = network(page);
    const out = (await fetchTool({ resolve: dns.resolve, transport: net.transport }).execute(
      { url: `http://${PUBLIC}/` },
      ctx,
    )) as any;
    expect(out.error).toBeUndefined();
    expect(dns.calls).toEqual([]);
    expect(net.connects[0]!.to).toEqual([{ address: PUBLIC, family: 4 }]);
  });
});

describe('redirects go through the door again, every hop', () => {
  const dns = () =>
    resolver({
      'start.example.test': [PUBLIC],
      'other.example.test': ['203.0.113.20'],
      'inside.example.test': ['10.0.0.7'],
    });

  async function chain(location: string, over: Partial<Settings> = {}) {
    const d = dns();
    const net = network((url) =>
      url.hostname === 'start.example.test' ? redirect(location) : page(),
    );
    const out = (await fetchTool(
      { resolve: d.resolve, transport: net.transport },
      over,
    ).execute({ url: 'http://start.example.test/a' }, ctx)) as any;
    return { out, net, d };
  }

  it('refuses a redirect to a private address with the setting off', async () => {
    const { out, net } = await chain('http://192.168.1.1/admin', {
      fetchAllowPrivateHosts: false,
    });
    expect(out.error).toBe('url_refused');
    expect(out.message).toContain('192.168.1.1');
    expect(net.connects.map((c) => new URL(c.url).hostname)).toEqual(['start.example.test']);
  });

  it('refuses a redirect to a name that resolves privately with the setting off', async () => {
    const { out, net } = await chain('http://inside.example.test/', {
      fetchAllowPrivateHosts: false,
    });
    expect(out.error).toBe('url_refused');
    expect(out.message).toContain('inside.example.test');
    expect(net.connects).toHaveLength(1);
  });

  it('refuses a redirect to the metadata address with the setting on', async () => {
    const { out, net } = await chain('http://169.254.169.254/latest/meta-data/');
    expect(out.error).toBe('url_refused');
    expect(out.message).toContain('169.254.169.254');
    expect(net.connects).toHaveLength(1);
  });

  it('refuses a redirect to file:', async () => {
    const { out, net } = await chain('file:///etc/passwd');
    expect(out.error).toBe('url_refused');
    expect(out.message).toMatch(/unsupported scheme file:/);
    expect(net.connects).toHaveLength(1);
  });

  it('refuses a redirect carrying credentials, naming the host and not the secret', async () => {
    const { out, net } = await chain('http://user:s3cret-sentinel@other.example.test/');
    expect(out.error).toBe('url_refused');
    expect(out.message).toContain('other.example.test');
    expect(out.message).toMatch(/credentials/);
    expect(JSON.stringify(out)).not.toContain('s3cret-sentinel');
    expect(net.connects).toHaveLength(1);
  });

  it(`follows ${WEB_FETCH_MAX_REDIRECTS} redirects and refuses the next`, async () => {
    const d = resolver({ 'loop.example.test': [PUBLIC] });
    const net = network((url) => {
      const n = Number(url.pathname.slice(1));
      return redirect(`/${n + 1}`);
    });
    const out = (await fetchTool({ resolve: d.resolve, transport: net.transport }).execute(
      { url: 'http://loop.example.test/0' },
      ctx,
    )) as any;
    expect(out.error).toBe('url_refused');
    expect(out.message).toContain('loop.example.test');
    expect(out.message).toMatch(/more than 5 redirects/);
    // The first request and five followed hops; the sixth target is never reached.
    expect(net.connects.map((c) => new URL(c.url).pathname)).toEqual([
      '/0',
      '/1',
      '/2',
      '/3',
      '/4',
      '/5',
    ]);
  });

  it('follows http → https, a relative Location and another public host, with the §37.1 note', async () => {
    const d = dns();
    const net = network((url) => {
      if (url.protocol === 'http:') return redirect(`https://${url.host}${url.pathname}`, 301);
      if (url.hostname === 'start.example.test' && url.pathname === '/a') return redirect('/b');
      if (url.hostname === 'start.example.test')
        return redirect('https://other.example.test/c');
      return page();
    });
    const out = (await fetchTool({ resolve: d.resolve, transport: net.transport }).execute(
      { url: 'http://start.example.test/a' },
      ctx,
    )) as any;
    expect(out.error).toBeUndefined();
    expect(out.url).toBe('https://other.example.test/c');
    expect(out.redirected_from).toBe('http://start.example.test/a');
    expect(out.note).toBe(
      'you asked for http://start.example.test/a, but the site sent you to https://other.example.test/c instead — a different page. What you asked for is not at that address.',
    );
    expect(net.connects.map((c) => c.url)).toEqual([
      'http://start.example.test/a',
      'https://start.example.test/a',
      'https://start.example.test/b',
      'https://other.example.test/c',
    ]);
    expect(net.connects[3]!.to).toEqual([{ address: '203.0.113.20', family: 4 }]);
  });

  it('web.download stops at the same hop', async () => {
    const d = dns();
    const net = network((url) =>
      url.hostname === 'start.example.test' ? redirect('http://169.254.169.254/') : page(),
    );
    const t = tmpDir('turminder-door-');
    try {
      const home = openDataHome(path.join(t.dir, 'home')).home;
      const store = new FileStore({
        root: home.filesDir,
        git: { repo: home.git, prefix: 'files' },
      });
      const download = webFetchTools({
        settings: () => settings(),
        files: store,
        resolve: d.resolve,
        transport: net.transport,
      }).find((x) => x.name === 'web.download')!;
      const out = (await download.execute(
        { url: 'http://start.example.test/x.pdf' },
        ctx,
      )) as any;
      expect(out.error).toBe('url_refused');
      expect(out.message).toContain('169.254.169.254');
      expect(store.list()).toEqual([]);
      expect(net.connects).toHaveLength(1);
    } finally {
      t.cleanup();
    }
  });

  it('web.query stops at the same hop (through the injected fetch seam)', async () => {
    const asked: string[] = [];
    const fetch = (async (input: URL | string) => {
      asked.push(String(input));
      return redirect('http://169.254.169.254/latest/meta-data/');
    }) as unknown as typeof globalThis.fetch;
    const query = webQueryTools({ settings: () => settings(), fetch, resolve: NAMES_ONLY })[0]!;
    const out = (await query.execute(
      { url: 'https://start.example.test/', selector: 'p' },
      ctx,
    )) as any;
    expect(out.error).toBe('url_refused');
    expect(out.message).toContain('169.254.169.254');
    expect(asked).toEqual(['https://start.example.test/']);
  });
});

describe('the address checked is the address connected to', () => {
  it('resolves once per hop; a second answer cannot move the connection', async () => {
    // Public on the first lookup, private on every later one: a check and a
    // connect that each resolved would part company here.
    const d = resolver({
      'rebind.example.test': (n) => (n === 1 ? [PUBLIC] : ['10.0.0.1']),
    });
    const net = network(page);
    const out = (await fetchTool(
      { resolve: d.resolve, transport: net.transport },
      { fetchAllowPrivateHosts: false },
    ).execute({ url: 'http://rebind.example.test/' }, ctx)) as any;
    expect(out.error).toBeUndefined();
    expect(d.calls).toEqual(['rebind.example.test']);
    expect(net.connects).toHaveLength(1);
    expect(net.connects[0]!.to).toEqual([{ address: PUBLIC, family: 4 }]);
  });

  it('a redirect back to the same name is a new hop: looked up again, and checked again', async () => {
    const d = resolver({
      'rebind.example.test': (n) => (n === 1 ? [PUBLIC] : ['10.0.0.1']),
    });
    const net = network((url) => (url.pathname === '/' ? redirect('/again') : page()));
    const out = (await fetchTool(
      { resolve: d.resolve, transport: net.transport },
      { fetchAllowPrivateHosts: false },
    ).execute({ url: 'http://rebind.example.test/' }, ctx)) as any;
    expect(out.error).toBe('url_refused');
    expect(d.calls).toEqual(['rebind.example.test', 'rebind.example.test']);
    expect(net.connects).toHaveLength(1);
  });

  it('a cached page read with private hosts allowed does not answer a caller without', async () => {
    const d = resolver({ 'nas.example.test': ['10.0.0.9'] });
    const net = network(page);
    const pages = new PageCache();
    const on = webFetchTools({
      settings: () => settings({ fetchAllowPrivateHosts: true }),
      resolve: d.resolve,
      transport: net.transport,
      pages,
    })[0]!;
    const off = webFetchTools({
      settings: () => settings({ fetchAllowPrivateHosts: false }),
      resolve: d.resolve,
      transport: net.transport,
      pages,
    })[0]!;
    expect(((await on.execute({ url: 'http://nas.example.test/' }, ctx)) as any).error).toBe(
      undefined,
    );
    const refused = (await off.execute({ url: 'http://nas.example.test/' }, ctx)) as any;
    expect(refused.error).toBe('url_refused');
  });
});

describe('the search address', () => {
  it('may be loopback or private, and its redirects are checked', async () => {
    const d = resolver({ 'search.example.test': ['10.0.0.3'] });
    const net = network((url) =>
      url.pathname === '/search'
        ? redirect('http://169.254.169.254/search')
        : new Response('{}', { status: 200 }),
    );
    const checked = await checkSearxng('http://search.example.test', 2, undefined, {
      resolve: d.resolve,
      transport: net.transport,
    });
    expect(checked).toEqual({
      ok: false,
      message: expect.stringContaining('169.254.169.254'),
    });
    expect(net.connects).toHaveLength(1);
    expect(net.connects[0]!.to[0]!.address).toBe('10.0.0.3');

    const [search] = webTools({
      settings: () =>
        settings({ searxngUrl: 'http://search.example.test', fetchAllowPrivateHosts: false }),
      resolve: d.resolve,
      transport: net.transport,
    });
    const out = (await search!.execute({ query: 'q' }, ctx)) as any;
    expect(out.error).toBe('search_failed');
    expect(out.message).toContain('169.254.169.254');
    expect(net.connects).toHaveLength(2);
  });

  it('is refused outright when it resolves to a metadata address', async () => {
    const d = resolver({ 'search.example.test': ['169.254.169.254'] });
    const net = network(() => new Response('{"results":[]}', { status: 200 }));
    const checked = await checkSearxng('http://search.example.test', 2, undefined, {
      resolve: d.resolve,
      transport: net.transport,
    });
    expect(checked.ok).toBe(false);
    expect(net.connects).toEqual([]);
  });

  it('passes on loopback with the private setting off', async () => {
    const d = resolver({ 'search.example.test': ['127.0.0.1'] });
    const net = network(() => new Response('{"results":[]}', { status: 200 }));
    const [search] = webTools({
      settings: () =>
        settings({ searxngUrl: 'http://search.example.test', fetchAllowPrivateHosts: false }),
      resolve: d.resolve,
      transport: net.transport,
    });
    const out = (await search!.execute({ query: 'q' }, ctx)) as any;
    expect(out.results).toEqual([]);
  });
});

describe('the classifier and the names are shared, not copied', () => {
  it('classifies; it does not decide', () => {
    expect(classifyAddress('127.0.0.1')).toBe('loopback');
    expect(classifyAddress('::ffff:10.0.0.1')).toBe('private');
    expect(classifyAddress('fc00::1')).toBe('private');
    expect(classifyAddress('fe00::1')).toBe('public');
    expect(classifyName('metadata.google.internal')).toBe('metadata');
    expect(classifyName('localhost')).toBe('loopback');
    expect(classifyName('nas.local')).toBe('private');
    expect(classifyName('example.test')).toBeNull();
  });
});

describe('pinnedFetch connects to the checked address under the name', () => {
  let server: http.Server;
  let port: number;
  let hosts: string[];
  beforeEach(async () => {
    hosts = [];
    server = http.createServer((req, res) => {
      hosts.push(req.headers.host ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pinned');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('reaches the address for a name DNS has never heard of, and sends the name as Host', async () => {
    const f = pinnedFetch([{ address: '127.0.0.1', family: 4 }]);
    const res = await f(`http://never-resolved.example.test:${port}/`);
    expect(await res.text()).toBe('pinned');
    expect(hosts).toEqual([`never-resolved.example.test:${port}`]);
  });

  it('a production door (no transport injected) connects through it', async () => {
    const d = resolver({ 'svc.example.test': ['127.0.0.1'] });
    const tool = webFetchTools({ settings: () => settings(), resolve: d.resolve })[0]!;
    const out = (await tool.execute({ url: `http://svc.example.test:${port}/` }, ctx)) as any;
    expect(out.content).toBe('pinned');
    expect(hosts).toEqual([`svc.example.test:${port}`]);
  });
});

describe('TLS is verified against the name, not the address', () => {
  const fixtures = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures/print');
  const cert = fs.readFileSync(path.join(fixtures, 'device-cert.pem'));
  const key = fs.readFileSync(path.join(fixtures, 'device-key.pem'));
  // The fixture's certificate names `turminder-test-device`, and nothing else.
  const NAME = 'turminder-test-device';
  let server: https.Server;
  let port: number;
  let sni: (string | false | null)[];
  beforeEach(async () => {
    sni = [];
    server = https.createServer({ cert, key }, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('secure');
    });
    server.on('secureConnection', (s) => sni.push(s.servername));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const pinned = () => pinnedFetch([{ address: '127.0.0.1', family: 4 }], { ca: cert });

  it('accepts the certificate for the name it was asked for, and sends that name as SNI', async () => {
    const res = await pinned()(`https://${NAME}:${port}/`);
    expect(await res.text()).toBe('secure');
    expect(sni).toEqual([NAME]);
  });

  it('refuses the same certificate for a different name at the same address', async () => {
    await expect(pinned()(`https://other-name.example.test:${port}/`)).rejects.toThrow(
      /^the server's certificate is not valid for other-name\.example\.test \(ERR_TLS_CERT_ALTNAME_INVALID\)$/,
    );
  });

  it('refuses it for the bare address too: the address is never what is verified', async () => {
    await expect(pinned()(`https://127.0.0.1:${port}/`)).rejects.toThrow(
      /^the server's certificate is not valid for 127\.0\.0\.1 \(ERR_TLS_CERT_ALTNAME_INVALID\)$/,
    );
  });

  it('and without the test root, the self-signed certificate is not trusted at all', async () => {
    const f = pinnedFetch([{ address: '127.0.0.1', family: 4 }]);
    await expect(f(`https://${NAME}:${port}/`)).rejects.toThrow(
      /^the server's certificate is not trusted \(DEPTH_ZERO_SELF_SIGNED_CERT\)$/,
    );
  });
});

describe('link-local, both ways (F.5 rule 2, as §38.4)', () => {
  // IPv4 link-local is where the metadata and credential endpoints live: it
  // never passes. IPv6 link-local is the LAN's own: private, behind the
  // setting. Pinned in both directions so neither gets "fixed" into the other.
  it.each([
    ['fe80::1', false, 'url_refused'],
    ['fe80::1', true, undefined],
    ['169.254.1.1', false, 'url_refused'],
    ['169.254.1.1', true, 'url_refused'],
  ] as const)('%s with the private setting %s → %s', async (address, allow, error) => {
    const d = resolver({ 'll.example.test': [address] });
    const net = network(page);
    const out = (await fetchTool(
      { resolve: d.resolve, transport: net.transport },
      { fetchAllowPrivateHosts: allow },
    ).execute({ url: 'http://ll.example.test/' }, ctx)) as any;
    expect(out.error).toBe(error);
    expect(net.connects).toHaveLength(error ? 0 : 1);
  });
});

describe('there is no weaker mode (F.5 rule 7)', () => {
  const fake = (async () => page()) as unknown as typeof globalThis.fetch;
  const transport: Transport = () => fake;

  it('a replaced transport without a replaced resolver will not construct', () => {
    const s = () => settings();
    expect(() => webFetchTools({ settings: s, fetch: fake })).toThrow(/replaced resolver/);
    expect(() => webFetchTools({ settings: s, transport })).toThrow(/replaced resolver/);
    expect(() => webQueryTools({ settings: s, fetch: fake })).toThrow(/replaced resolver/);
    expect(() => webTools({ settings: s, fetch: fake })).toThrow(/replaced resolver/);
    expect(() =>
      configureTool({
        forms: {} as never,
        home: {} as never,
        config: {} as never,
        fetch: fake,
      }),
    ).toThrow(/replaced resolver/);
    return expect(checkSearxng('http://search.example.test', 1, fake)).rejects.toThrow(
      /replaced resolver/,
    );
  });

  it('with both replaced, by name, it constructs', () => {
    expect(() =>
      webFetchTools({
        settings: () => settings(),
        fetch: (async () => page()) as never,
        resolve: NAMES_ONLY,
      }),
    ).not.toThrow();
  });

  describe('the service as it runs in production takes the strict path', () => {
    let h: ServiceHarness | undefined;
    let server: http.Server;
    let port: number;
    beforeEach(async () => {
      server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('reached through the system resolver');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(async () => {
      await h?.cleanup();
      await new Promise<void>((r) => server.close(() => r()));
    });

    it('nothing injected: web.fetch resolves a name with the system resolver', async () => {
      h = await bootService({ onboarded: true, watchFiles: false, runScheduler: false });
      // `localhost` is a name: NAMES_ONLY would send it to 192.0.2.1 and fail;
      // only a real lookup (the hosts file, no network) finds this server.
      const r = (await h.service.tools
        .get('web.fetch')!
        .call({ url: `http://localhost:${port}/` }, ctx)) as any;
      expect(r.output.content).toBe('reached through the system resolver');
    });
  });
});
