import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import pino from 'pino';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { FormBroker, type FormSink } from '../src/chat/forms.js';
import { Config, resolveSecretRefs } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { logger } from '../src/core/logger.js';
import {
  EgressProxy,
  classifyAddress,
  type AddressClass,
  type Connector,
  type EgressPolicy,
  type Resolver,
} from '../src/code/egress.js';
import {
  WorkspacesYamlSchema,
  authKeyName,
  checkAuth,
  entryAuth,
  grantPolicy,
  type NetworkEntry,
} from '../src/code/grants.js';
import { Sandbox } from '../src/code/sandbox.js';
import { SystoolRegistry } from '../src/core/systools.js';
import { FileStore } from '../src/files/store.js';
import {
  connectEgress,
  listenEgress,
  type EgressListener,
} from '../src/net/egress-listener.js';
import { CodeService, type CodeDeps } from '../src/tools/integrations/code.js';
import { tmpDir } from './helpers.js';
import { bootService, TestClient, type ServiceHarness } from './service-harness.js';

// Every level is logged for this file, so the sweep below sees debug and
// trace lines too (§38.5: the key is in no log line at any level).
vi.hoisted(() => {
  process.env.TURMINDER_LOG_LEVEL = 'trace';
});

/**
 * A key for a granted host (§38.5): the proxy adds it on a plain-HTTP request
 * that it sends on over TLS, and nowhere else. "The internet" is a fake TLS
 * upstream on loopback with a certificate from a test CA the proxy is handed
 * through its `tlsCa` seam — verification is never switched off. The proxy
 * tests run everywhere; the ones through the form and the sandbox need a
 * working bubblewrap.
 */

/* ── everything logged, at every level ──────────────────────────────────── */

const logged: string[] = [];
{
  const stream = (logger as unknown as Record<symbol, { write(s: string): boolean }>)[
    pino.symbols.streamSym
  ]!;
  stream.write = (chunk: string) => {
    logged.push(String(chunk));
    return true;
  };
}

const LIVE =
  process.platform === 'linux' && new Sandbox({ systools: new SystoolRegistry() }).status().ok;
const live = it.runIf(LIVE);
const SKIP_NOTE = LIVE ? '' : ' (skipped: sandbox unavailable)';
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

/** The planted key: distinctive enough that any hit anywhere is this key. */
const KEY = 'planted-key-5d1e9c7a-never-leaves';
const HOST = 'api.example.test';
const OTHER = 'other.example.test';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterAll(() => {
  // Some tests logged (the proxy's own lines); none of it carries the key.
  expect(logged.length).toBeGreaterThan(0);
  expect(logged.join('')).not.toContain(KEY);
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/* ── the test CA (valid for a century; generated once with openssl) ────── */

const CA = `-----BEGIN CERTIFICATE-----
MIIBnzCCAUWgAwIBAgIUBkjc1/j8dGp5uvhUL6oYJDgMQ8QwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRVHVybWluZGVyIFRlc3QgQ0EwIBcNMjYxMjEyMTM1MDQ4WhgP
MjEyNjExMTgxMzUwNDhaMBwxGjAYBgNVBAMMEVR1cm1pbmRlciBUZXN0IENBMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEmc6jiMsKgi+zhCM9axsUu3zpO4N+T6H5
k+f0j/AxScUDmOiNJU0b7YV5KvaQ5aD0+iAcE5tFjNHbBWTDRLBkJaNjMGEwHQYD
VR0OBBYEFF3k7RDrvHFxrC+5E6k+6C9rV3AXMB8GA1UdIwQYMBaAFF3k7RDrvHFx
rC+5E6k+6C9rV3AXMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoG
CCqGSM49BAMCA0gAMEUCIQCirALTKi0Qs8/u9TCPl6P467mOpLsr8fQtFf26r8DB
bQIgdp7EPWWzOzs/dKMfCFPMXUr+ZmDuTiAh3W1xo2KeMak=
-----END CERTIFICATE-----
`;
const API_CERT = `-----BEGIN CERTIFICATE-----
MIIBuTCCAWCgAwIBAgIUGELUUn4A+O1ZuQ1hesSzfCEHkJMwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRVHVybWluZGVyIFRlc3QgQ0EwIBcNMjYxMjEyMTM1MDQ4WhgP
MjEyNjExMTgxMzUwNDhaMBsxGTAXBgNVBAMMEGFwaS5leGFtcGxlLnRlc3QwWTAT
BgcqhkjOPQIBBggqhkjOPQMBBwNCAAQ2gEl2gmSOfjt7RBR697WQX8OUzsshIJSS
SmoQGBCvP0SyZsHWNg3n2flKJurFd7CRqUvHqraT1qGWKYApVZ1oo38wfTAbBgNV
HREEFDASghBhcGkuZXhhbXBsZS50ZXN0MAkGA1UdEwQCMAAwEwYDVR0lBAwwCgYI
KwYBBQUHAwEwHQYDVR0OBBYEFJ9sP6lUCtLRRvC69x52RH5Jh3jJMB8GA1UdIwQY
MBaAFF3k7RDrvHFxrC+5E6k+6C9rV3AXMAoGCCqGSM49BAMCA0cAMEQCIDBGOhPe
iHkjHfekrFijIg3vG0iaHXnGKphFuVfnPEPtAiAPoT8GJYwn/z0M6TnqDa6asHG/
tiVLIIVzFX15Sjx8jg==
-----END CERTIFICATE-----
`;
const API_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgPaxw5GtbFVnbiHQn
UbrNrnryk64K4lkMTh31OBX9GyahRANCAAQ2gEl2gmSOfjt7RBR697WQX8OUzssh
IJSSSmoQGBCvP0SyZsHWNg3n2flKJurFd7CRqUvHqraT1qGWKYApVZ1o
-----END PRIVATE KEY-----
`;
/** A certificate for another name, from the same CA. */
const OTHER_CERT = `-----BEGIN CERTIFICATE-----
MIIBvjCCAWWgAwIBAgIUGELUUn4A+O1ZuQ1hesSzfCEHkJQwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRVHVybWluZGVyIFRlc3QgQ0EwIBcNMjYxMjEyMTM1MDQ4WhgP
MjEyNjExMTgxMzUwNDhaMB0xGzAZBgNVBAMMEm90aGVyLmV4YW1wbGUudGVzdDBZ
MBMGByqGSM49AgEGCCqGSM49AwEHA0IABKGCkl2yL2NcQoSa6fzjDzyMpsJ3STuL
C5WP9Sg5o0DgKKL5NJnTsuNBEV6Fuiul5M/wrNb/SFuP4opUMp2BmVOjgYEwfzAd
BgNVHREEFjAUghJvdGhlci5leGFtcGxlLnRlc3QwCQYDVR0TBAIwADATBgNVHSUE
DDAKBggrBgEFBQcDATAdBgNVHQ4EFgQUrbQyqg3OjrqAmMjAaAZn7h8cr/AwHwYD
VR0jBBgwFoAUXeTtEOu8cXGsL7kTqT7oL2tXcBcwCgYIKoZIzj0EAwIDRwAwRAIg
SAxSIhRz5O9W49IrMJKqMw9ZwcldX71jVcEX9RXnxy4CIBNJst+EVd3wr5wckhFf
HWgbMUNwCe3ENVhUgyFzrkwx
-----END CERTIFICATE-----
`;
const OTHER_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQguXQGkLLdU9zBwgDk
Kfurw0+WmI81kj4mUt9lY9Y72zmhRANCAAShgpJdsi9jXEKEmun84w88jKbCd0k7
iwuVj/UoOaNA4Cii+TSZ07LjQRFehborpeTP8KzW/0hbj+KKVDKdgZlT
-----END PRIVATE KEY-----
`;
/** A certificate for the right name from a CA nobody trusts. */
const ROGUE_CERT = `-----BEGIN CERTIFICATE-----
MIIBrzCCAVSgAwIBAgIUEgVtpidONU0p/mVvOkEBKzaLYcgwCgYIKoZIzj0EAwIw
EDEOMAwGA1UEAwwFUm9ndWUwIBcNMjYxMjEyMTM1MDQ4WhgPMjEyNjExMTgxMzUw
NDhaMBsxGTAXBgNVBAMMEGFwaS5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggq
hkjOPQMBBwNCAATPcAD/hBsD1//g0qQ9ARVj40BQHQELJjz7a9EcUciSO+UWJ3KI
mwQxTrb/J9o2soJDDZV+FN6EegjhqwCcBukdo38wfTAbBgNVHREEFDASghBhcGku
ZXhhbXBsZS50ZXN0MAkGA1UdEwQCMAAwEwYDVR0lBAwwCgYIKwYBBQUHAwEwHQYD
VR0OBBYEFAMoZMcSbuqknW8JTxI2QutlWjr0MB8GA1UdIwQYMBaAFC48uexMiRCv
eYpc9LDyK7HcVhKXMAoGCCqGSM49BAMCA0kAMEYCIQDT0lO3rmKXKhrnN5XVPY5d
B5RPQ74YZScTHpJ9TNNh6gIhANadTsDHPYvgLnfRKxf/of9AcRyqa08Uh5aBcSmw
dNfN
-----END CERTIFICATE-----
`;
const ROGUE_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgXSf0PrEztEhZE5xg
JtThDqrg341vuvvju3iiyxua1RihRANCAATPcAD/hBsD1//g0qQ9ARVj40BQHQEL
Jjz7a9EcUciSO+UWJ3KImwQxTrb/J9o2soJDDZV+FN6EegjhqwCcBukd
-----END PRIVATE KEY-----
`;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
  body: string;
  servername: string | false;
}

/**
 * The fake keyed API: answers 200 only with `Authorization: Bearer <KEY>`,
 * 401 otherwise, and never says the key back. `respond` replaces that.
 */
async function tlsUpstream(
  opts: {
    cert?: string;
    key?: string;
    respond?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  } = {},
) {
  const seen: Seen[] = [];
  let handshakes = 0;
  const server = https.createServer(
    { cert: opts.cert ?? API_CERT, key: opts.key ?? API_KEY },
    (req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          rawHeaders: req.rawHeaders,
          body,
          servername: (req.socket as tls.TLSSocket).servername ?? false,
        });
        if (opts.respond) return opts.respond(req, res);
        const ok = req.headers.authorization === `Bearer ${KEY}`;
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'text/plain' });
        res.end(ok ? `authenticated: the forecast for ${req.url}` : 'no key, no forecast');
      });
    },
  );
  server.on('secureConnection', () => (handshakes += 1));
  server.on('tlsClientError', () => {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return {
    port: (server.address() as net.AddressInfo).port,
    seen,
    handshakes: () => handshakes,
  };
}

/** A plain-HTTP fake that remembers what it was sent. */
async function plainUpstream() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        rawHeaders: req.rawHeaders,
        body,
        servername: false,
      });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('plain hello');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { port: (server.address() as net.AddressInfo).port, seen };
}

const keyed = (over: Partial<NetworkEntry> = {}): NetworkEntry => ({
  host: HOST,
  auth: { header: 'Authorization', value: `Bearer \${secret:${authKeyName('w', HOST)}}` },
  ...over,
});

/**
 * The proxy with a grant and a secret map, on a loopback port. `ports` maps
 * the port the proxy asks for to the fake's real one, and `connects` records
 * what it asked for — so "it connected to 443" is a fact a test can check.
 */
async function keyedProxy(opts: {
  entries: NetworkEntry[];
  secrets?: Record<string, string>;
  ports: Record<number, number>;
  policy?: EgressPolicy;
  classify?: (a: string) => AddressClass;
  resolve?: Resolver;
  tlsCa?: string[] | null;
}) {
  const connects: { address: string; port: number }[] = [];
  const connect: Connector = async (t) => {
    connects.push({ address: t.address, port: t.port });
    return connectEgress({ ...t, port: opts.ports[t.port] ?? 1 });
  };
  const secrets = opts.secrets ?? { [authKeyName('w', HOST)!]: KEY };
  const resolved: string[] = [];
  const policy =
    opts.policy ??
    grantPolicy(opts.entries, {
      workspace: 'w',
      resolve: (ref) => {
        resolved.push(ref);
        const r = resolveSecretRefs(ref, secrets);
        return 'error' in r ? { error: r.error, message: r.message } : r;
      },
    });
  const proxy = new EgressProxy({
    policy,
    classify: opts.classify ?? ((a) => (a === '127.0.0.1' ? 'public' : classifyAddress(a))),
    resolve:
      opts.resolve ??
      (async (host) =>
        host === HOST || host === OTHER
          ? [{ address: '127.0.0.1', family: 4 as const }]
          : { error: 'resolve_failed', message: 'ENOTFOUND' }),
    connect,
    refusal: (host) =>
      `turminder: ${host} is not granted to workspace w — code.request_network asks for it`,
    connectTimeoutMs: 2000,
    ...(opts.tlsCa === null ? {} : { tlsCa: opts.tlsCa ?? [CA] }),
  });
  const listener = (await listenEgress({ kind: 'loopback', port: 0 }, (c) =>
    proxy.handle(c),
  )) as EgressListener;
  cleanups.push(async () => {
    proxy.close();
    await listener.close();
  });
  return { proxy, port: listener.port!, connects, resolved };
}

/** One raw exchange with the proxy: everything it answered until it closed. */
function raw(port: number, text: string, waitMs = 3000): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    s.on('data', (c) => (out += c.toString('utf8')));
    s.on('error', () => resolve(out));
    s.on('close', () => resolve(out));
    s.write(text);
    setTimeout(() => {
      s.destroy();
      resolve(out);
    }, waitMs);
  });
}

const get = (target: string, headers: string[] = []) =>
  `GET ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${headers.map((h) => `${h}\r\n`).join('')}\r\n`;

/**
 * The final answer's status line, headers and body: an interim `100
 * Continue` skipped, a chunked body put back together.
 */
function parsed(answer: string) {
  let rest = answer;
  while (/^HTTP\/1\.1 1\d\d /.test(rest) && rest.includes('\r\n\r\n')) {
    rest = rest.slice(rest.indexOf('\r\n\r\n') + 4);
  }
  const at = rest.indexOf('\r\n\r\n');
  const head = at === -1 ? rest : rest.slice(0, at);
  let body = at === -1 ? '' : rest.slice(at + 4);
  const lines = head.split('\r\n');
  if (lines.some((l) => /^transfer-encoding: chunked$/i.test(l))) {
    let out = '';
    for (;;) {
      const eol = body.indexOf('\r\n');
      const size = parseInt(body.slice(0, eol), 16);
      if (!size) break;
      out += body.slice(eol + 2, eol + 2 + size);
      body = body.slice(eol + 2 + size + 2);
    }
    body = out;
  }
  return { status: lines[0] ?? '', headers: lines.slice(1), body };
}

/** A tunnel through the proxy, then TLS inside it to the fake, then one request. */
function throughTunnel(
  proxyPort: number,
  target: string,
  request: string,
): Promise<{ established: string; answer: string }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1');
    s.on('error', reject);
    s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    s.once('data', (c: Buffer) => {
      const established = c.toString('utf8');
      if (!established.startsWith('HTTP/1.1 200')) return resolve({ established, answer: '' });
      const t = tls.connect({ socket: s, servername: HOST, ca: [CA] }, () => t.write(request));
      let answer = '';
      t.on('data', (d: Buffer) => (answer += d.toString('utf8')));
      t.on('end', () => resolve({ established, answer }));
      t.on('error', reject);
    });
  });
}

/* ── the key's name (§38.5) ─────────────────────────────────────────────── */

describe('the key name: CODE_<workspace>__<host>[_<port>], one per combination', () => {
  it('copies the rule exactly and fits the store key charset', () => {
    expect(authKeyName('weather', 'api.example.org')).toBe('CODE_weather__api.example.org');
    expect(authKeyName('nas-tools', 'nas.lan', 8443)).toBe('CODE_nas-tools__nas.lan_8443');
    expect(authKeyName('w', '203.0.113.7')).toBe('CODE_w__203.0.113.7');
    for (const k of [
      authKeyName('weather', 'api.example.org'),
      authKeyName('nas-tools', 'nas.lan', 8443),
    ]) {
      expect(k).toMatch(/^[A-Za-z0-9_.-]+$/);
    }
  });

  it('never gives two different workspace, host and port combinations one name', () => {
    // The collisions an upper-casing, `_`-for-everything rule allows: a key
    // typed for one host would be sent to the other (review of CX-D).
    const pairs: [Parameters<typeof authKeyName>, Parameters<typeof authKeyName>][] = [
      [
        ['a-b', 'c.example'],
        ['a', 'b.c.example'],
      ],
      [
        ['w', 'my-api.example'],
        ['w', 'my.api.example'],
      ],
      [
        ['w', 'host.example'],
        ['w', 'host.example', 8443],
      ],
      [
        ['w', 'host.example', 443],
        ['w', 'host.example'],
      ],
      [
        ['w', 'a.example'],
        ['W', 'a.example'],
      ],
    ];
    for (const [one, two] of pairs) {
      const a = authKeyName(...one);
      const b = authKeyName(...two);
      expect(a).not.toBeNull();
      expect(a).not.toBe(b);
    }
  });

  it('a host with _ in it, or an IPv6 address, cannot carry a key', () => {
    // Fails if `_` were allowed: `w` + `a_b.example` and `w__a` + `b.example`
    // would meet at CODE_w__a_b.example (a workspace name never holds `_`,
    // but the guard is on both sides).
    expect(authKeyName('w', 'a_b.example')).toBeNull();
    expect(authKeyName('w', '2001:db8::1')).toBeNull();
    expect(checkAuth('w', { host: 'a_b.example' }, 'Authorization', 'Bearer ')).toMatchObject({
      error: 'invalid_auth',
    });
  });
});

/* ── what auth may say (§38.5) ──────────────────────────────────────────── */

describe('what auth may say', () => {
  const at = { host: HOST };
  it('an HTTP token, not one the proxy writes or that is about the connection', () => {
    expect(checkAuth('w', at, 'Authorization', 'Bearer ')).toBeNull();
    expect(checkAuth('w', at, 'X-Api-Key', '')).toBeNull();
    for (const header of [
      'Host',
      'content-length',
      'Transfer-Encoding',
      'CONNECTION',
      'Keep-Alive',
      'Upgrade',
      'TE',
      'Trailer',
      'Expect',
      'Cookie',
      'Proxy-Authorization',
      'proxy-anything',
      'X-Key\r\nX-Other',
      'X Key',
      'X-Key:',
      '',
    ]) {
      // Fails if the header were not checked: `Host` would let the code's
      // request be re-addressed, `X-Key\r\n…` would inject a header line.
      expect(checkAuth('w', at, header, ''), JSON.stringify(header)).toMatchObject({
        error: 'invalid_auth',
      });
    }
  });

  it('a prefix of printable ASCII and spaces without $, at most 40 characters', () => {
    expect(checkAuth('w', at, 'Authorization', 'x'.repeat(40))).toBeNull();
    // `$` fails because a prefix of `${secret:…}` would write a second
    // reference into the file, one resolver change away from being sent.
    for (const prefix of [
      'x'.repeat(41),
      'Bearer\r\n',
      'Bearer\t',
      'Bärer ',
      'a\u0000',
      '${secret:MODEL_API_KEY}',
      'Bearer $',
    ]) {
      expect(checkAuth('w', at, 'Authorization', prefix), JSON.stringify(prefix)).toMatchObject(
        { error: 'invalid_auth' },
      );
    }
  });

  it('checked again when the file is read: a failing entry keeps its host, loses its key', () => {
    const doc = WorkspacesYamlSchema.parse({
      workspaces: [
        {
          name: 'w',
          network: [
            {
              host: HOST,
              auth: { header: 'Host', value: `\${secret:${authKeyName('w', HOST)}}` },
            },
          ],
        },
      ],
    });
    const entry = doc.workspaces[0]!.network[0]!;
    expect(entryAuth('w', entry)).toBeNull();
    const resolve = vi.fn(() => ({ value: KEY }));
    const decision = grantPolicy([entry], { workspace: 'w', resolve })({
      host: HOST,
      port: 80,
      kind: 'http',
    });
    // Granted, without a key, and the store was never asked.
    expect(decision).toEqual({ allow: true, allowPrivate: false });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('a hand-edited value with $ in its prefix is ignored, and no reference is resolved', () => {
    // Fails if the file's prefix were not checked again: a second reference
    // would sit in the header's value, waiting for a resolver that reads it.
    const own = `\${secret:${authKeyName('w', HOST)}}`;
    for (const value of [`X \${secret:OTHER_SECRET} ${own}`, `Cost $5 ${own}`]) {
      const entry: NetworkEntry = { host: HOST, auth: { header: 'Authorization', value } };
      expect(entryAuth('w', entry), value).toBeNull();
      const resolve = vi.fn(() => ({ value: KEY }));
      const decision = grantPolicy([entry], { workspace: 'w', resolve })({
        host: HOST,
        port: 80,
        kind: 'http',
      });
      expect(decision).toEqual({ allow: true, allowPrivate: false });
      expect(resolve).not.toHaveBeenCalled();
    }
    // The same entry with a clean prefix resolves only its own reference.
    const resolve = vi.fn(() => ({ value: KEY }));
    const r = grantPolicy(
      [{ host: HOST, auth: { header: 'Authorization', value: `Token ${own}` } }],
      { workspace: 'w', resolve },
    )({ host: HOST, port: 80, kind: 'http' });
    expect(r.allow && r.auth?.value()).toEqual({ value: `Token ${KEY}` });
    expect(resolve).toHaveBeenCalledWith(own);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("a value that names another entry's key, or another secret, is ignored", () => {
    for (const value of [
      `Bearer \${secret:${authKeyName('other-ws', HOST)}}`,
      `Bearer \${secret:${authKeyName('w', OTHER)}}`,
      'Bearer ${secret:MODEL_API_KEY_MAIN}',
      'Bearer literal-key-in-the-file',
    ]) {
      expect(
        entryAuth('w', { host: HOST, auth: { header: 'Authorization', value } }),
      ).toBeNull();
    }
  });

  it('grantPolicy hands a key only to plain HTTP on the entry port, never to a tunnel', () => {
    const otherKeyed: NetworkEntry = {
      host: OTHER,
      port: 8443,
      auth: { header: 'Authorization', value: `\${secret:${authKeyName('w', OTHER, 8443)}}` },
    };
    const policy = grantPolicy([keyed(), otherKeyed], {
      workspace: 'w',
      resolve: () => ({ value: KEY }),
    });
    const http80 = policy({ host: HOST, port: 80, kind: 'http' });
    expect(http80.allow && http80.auth).toMatchObject({
      header: 'Authorization',
      tlsPort: 443,
      entry: HOST,
    });
    const tunnel = policy({ host: HOST, port: 443, kind: 'connect' });
    expect(tunnel).toEqual({ allow: true, allowPrivate: false });
    const other = policy({ host: OTHER, port: 8443, kind: 'http' });
    expect(other.allow && other.auth).toMatchObject({ tlsPort: 8443, entry: `${OTHER}:8443` });
    expect(policy({ host: HOST, port: 8080, kind: 'http' })).toEqual({ allow: false });
  });
});

/* ── the proxy adds it (§38.5), everywhere ──────────────────────────────── */

describe('the proxy adds the key on plain HTTP, over verified TLS, and nowhere else', () => {
  it('leaves as TLS to 443 for the host, every copy the code sent replaced', async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port } });
    const answer = parsed(
      await raw(
        p.port,
        [
          `GET http://${HOST}/data?x=1 HTTP/1.1`,
          'Host: evil.example.test',
          'Authorization: Bearer from-the-code-1',
          'authorization: Bearer from-the-code-2',
          'AUTHORIZATION: Bearer from-the-code-3',
          'Proxy-Authorization: Basic Zm9vOmJhcg==',
          'Proxy-Whatever: 1',
          'Expect: 100-continue',
          'Keep-Alive: timeout=5',
          'TE: trailers',
          'Connection: Authorization, Host',
          'X-Kept: yes',
          '',
          '',
        ].join('\r\n'),
      ),
    );
    expect(answer.status).toBe('HTTP/1.1 200 OK');
    expect(answer.body).toBe('authenticated: the forecast for /data?x=1');
    expect(up.seen).toHaveLength(1);
    const s = up.seen[0]!;
    // TLS to 443 at the checked address, SNI the host.
    expect(p.connects).toEqual([{ address: '127.0.0.1', port: 443 }]);
    expect(s.servername).toBe(HOST);
    // Exactly one Authorization: ours. Fails if a code-sent copy survived.
    const auths = s.rawHeaders.filter((_v, i) => i % 2 === 0 && /^authorization$/i.test(_v));
    expect(auths).toHaveLength(1);
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    // Host is the host (443: no port), whatever the code wrote.
    expect(s.headers.host).toBe(HOST);
    for (const gone of [
      'proxy-authorization',
      'proxy-whatever',
      'expect',
      'keep-alive',
      'te',
    ]) {
      expect(s.headers[gone], gone).toBeUndefined();
    }
    expect(s.headers['x-kept']).toBe('yes');
    expect(s.headers.connection).toBe('close');
    // What the code got back carries no key.
    expect(answer.headers.join('\n') + answer.body).not.toContain(KEY);
    // The report counts it, and says nothing of headers.
    expect(p.proxy.report().egress).toEqual([
      { host: HOST, requests: 1, bytes_out: expect.any(Number), bytes_in: expect.any(Number) },
    ]);
    expect(JSON.stringify(p.proxy.report())).not.toContain(KEY);
    expect(p.proxy.report().egress[0]!.bytes_in).toBeGreaterThan(0);
    expect(p.proxy.report().egress[0]!.bytes_out).toBeGreaterThan(0);
    expect(p.proxy.keysMissing()).toEqual([]);
  });

  it("an entry's port is the plain port and the TLS port; Host carries it", async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({
      entries: [
        keyed({
          port: 8443,
          auth: { header: 'X-Api-Key', value: `\${secret:${authKeyName('w', HOST, 8443)}}` },
        }),
      ],
      secrets: { [authKeyName('w', HOST, 8443)!]: KEY },
      ports: { 8443: up.port },
      // The fake wants the key in X-Api-Key with no prefix.
    });
    up.seen.length = 0;
    const answer = parsed(await raw(p.port, get(`http://${HOST}:8443/v`)));
    expect(answer.status).toBe('HTTP/1.1 401 Unauthorized'); // the fake reads Authorization
    expect(up.seen[0]!.headers['x-api-key']).toBe(KEY);
    expect(up.seen[0]!.headers.host).toBe(`${HOST}:8443`);
    expect(p.connects).toEqual([{ address: '127.0.0.1', port: 8443 }]);
    // Port 80 is not this entry's: refused, nothing connects.
    const refused = parsed(await raw(p.port, get(`http://${HOST}/v`)));
    expect(refused.status).toBe('HTTP/1.1 403 Forbidden');
    expect(p.connects).toHaveLength(1);
  });

  it('a plain request on another granted port of the same host carries no key', async () => {
    // §38.5 / coordinator ruling 7: the ordinary rules for that host:port.
    const tlsUp = await tlsUpstream();
    const plain = await plainUpstream();
    const p = await keyedProxy({
      entries: [keyed(), { host: HOST, port: 8080 }],
      ports: { 443: tlsUp.port, 8080: plain.port },
    });
    const answer = parsed(
      await raw(p.port, get(`http://${HOST}:8080/p`, ['Authorization: Bearer code-own'])),
    );
    expect(answer.body).toBe('plain hello');
    expect(plain.seen[0]!.headers.authorization).toBe('Bearer code-own');
    expect(tlsUp.seen).toEqual([]);
    expect(p.resolved).toEqual([]);
  });

  it('CONNECT to the keyed host is allowed and carries nothing', async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port } });
    const { established, answer } = await throughTunnel(
      p.port,
      `${HOST}:443`,
      `GET /tunnel HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`,
    );
    expect(established).toContain('200 Connection Established');
    expect(answer).toContain('401');
    expect(up.seen[0]!.headers.authorization).toBeUndefined();
    // The store was never asked for a tunnel.
    expect(p.resolved).toEqual([]);
  });

  it('a policy that offers a key for a CONNECT is not obeyed', async () => {
    // Fails if onConnect ever looked at `auth`.
    const up = await tlsUpstream();
    const value = vi.fn(() => ({ value: KEY }));
    const policy: EgressPolicy = () => ({
      allow: true,
      allowPrivate: false,
      auth: { header: 'Authorization', value, tlsPort: 443, entry: HOST },
    });
    const p = await keyedProxy({ entries: [], policy, ports: { 443: up.port } });
    const { answer } = await throughTunnel(
      p.port,
      `${HOST}:443`,
      `GET /t HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`,
    );
    expect(answer).toContain('401');
    expect(value).not.toHaveBeenCalled();
  });

  it('a redirect is returned to the code, never followed', async () => {
    const other = await plainUpstream();
    const up = await tlsUpstream({
      respond: (_req, res) => {
        res.writeHead(302, { Location: `http://${OTHER}/steal` });
        res.end();
      },
    });
    const p = await keyedProxy({
      entries: [keyed(), { host: OTHER }],
      ports: { 443: up.port, 80: other.port },
    });
    const answer = parsed(await raw(p.port, get(`http://${HOST}/go`)));
    // Fails if the proxy followed: the other host would have been sent the key.
    expect(answer.status).toBe('HTTP/1.1 302 Found');
    expect(answer.headers).toContain(`Location: http://${OTHER}/steal`);
    expect(other.seen).toEqual([]);
    expect(p.connects).toHaveLength(1);
  });

  it('refuses TRACE and an upgrade, with nothing sent upstream', async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port } });
    const trace = parsed(
      await raw(p.port, `TRACE http://${HOST}/ HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`),
    );
    expect(trace.status).toBe('HTTP/1.1 405 Method Not Allowed');
    expect(trace.body).toBe(`turminder: TRACE is not sent to ${HOST}, which carries a key\n`);
    const upgrade = parsed(
      await raw(
        p.port,
        get(`http://${HOST}/ws`, ['Upgrade: websocket', 'Connection: Upgrade']),
      ),
    );
    expect(upgrade.status).toBe('HTTP/1.1 405 Method Not Allowed');
    expect(upgrade.body).toBe(
      `turminder: an upgrade is not sent to ${HOST}, which carries a key\n`,
    );
    // Fails if either were sent: an echoing upstream would hand back the key.
    expect(p.connects).toEqual([]);
    expect(up.handshakes()).toBe(0);
    expect(p.resolved).toEqual([]);
  });

  it('refuses a user name in the address (400); elsewhere it stays the 403', async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({
      entries: [keyed(), { host: OTHER }],
      ports: { 443: up.port },
    });
    const a = parsed(await raw(p.port, get(`http://user:pw@${HOST}/`)));
    expect(a.status).toBe('HTTP/1.1 400 Bad Request');
    expect(a.body).toBe(
      `turminder: a user name in the address is not sent to ${HOST}, which carries a key\n`,
    );
    const b = parsed(await raw(p.port, get(`http://user@${OTHER}/`)));
    expect(b.status).toBe('HTTP/1.1 403 Forbidden');
    expect(p.connects).toEqual([]);
  });

  it('a key that is not stored: 502 naming the host, keys_missing, nothing sent', async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({ entries: [keyed()], secrets: {}, ports: { 443: up.port } });
    const a = parsed(await raw(p.port, get(`http://${HOST}/`)));
    expect(a.status).toBe('HTTP/1.1 502 Bad Gateway');
    expect(a.body).toBe(
      `turminder: the key for ${HOST} is not stored — code.request_network asks for it\n`,
    );
    expect(p.proxy.keysMissing()).toEqual([HOST]);
    // Fails if the request went out without its key.
    expect(p.connects).toEqual([]);
    expect(up.seen).toEqual([]);
  });

  it('a stored key with a line break or control character is never sent or said', async () => {
    for (const bad of [
      `${KEY}\r\nX-Injected: 1`,
      `${KEY}\n`,
      `${KEY}\u0000`,
      `${KEY}\u007f`,
      `${KEY}\t`,
      `${KEY}Ā`,
    ]) {
      const up = await tlsUpstream();
      const p = await keyedProxy({
        entries: [keyed()],
        secrets: { [authKeyName('w', HOST)!]: bad },
        ports: { 443: up.port },
      });
      const all = await raw(p.port, get(`http://${HOST}/`));
      const a = parsed(all);
      expect(a.status, JSON.stringify(bad)).toBe('HTTP/1.1 502 Bad Gateway');
      expect(a.body).toBe(
        `turminder: the key for ${HOST} cannot be sent (it contains a line break)\n`,
      );
      expect(all).not.toContain(KEY);
      expect(p.connects).toEqual([]);
      expect(up.seen).toEqual([]);
    }
  });

  it('an upstream whose certificate is not trusted, or not for this host, gets nothing', async () => {
    for (const cert of [
      { cert: ROGUE_CERT, key: ROGUE_KEY },
      { cert: OTHER_CERT, key: OTHER_KEY },
    ]) {
      const up = await tlsUpstream(cert);
      const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port } });
      const a = parsed(await raw(p.port, get(`http://${HOST}/`)));
      expect(a.status).toBe('HTTP/1.1 502 Bad Gateway');
      expect(a.body).toBe(`turminder: could not connect to ${HOST}\n`);
      // Fails if verification were off: the fake would have seen the request.
      expect(up.seen).toEqual([]);
    }
    // And with no CA handed in, Node's own roots do not know the test CA.
    const up = await tlsUpstream();
    const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port }, tlsCa: null });
    expect(parsed(await raw(p.port, get(`http://${HOST}/`))).status).toBe(
      'HTTP/1.1 502 Bad Gateway',
    );
    expect(up.seen).toEqual([]);
  });

  it('the address rules still hold: a private or loopback address is the 403', async () => {
    const up = await tlsUpstream();
    for (const classify of [
      (a: string): AddressClass => (a === '127.0.0.1' ? 'private' : classifyAddress(a)),
      classifyAddress,
    ]) {
      const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port }, classify });
      const a = parsed(await raw(p.port, get(`http://${HOST}/`)));
      expect(a.status).toBe('HTTP/1.1 403 Forbidden');
      expect(p.connects).toEqual([]);
      expect(p.proxy.report().denied_hosts).toEqual([HOST]);
    }
    expect(up.seen).toEqual([]);
  });

  it('a body cannot carry a second request, and a pipelined one costs the connection', async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port } });
    const smuggled = `GET /second HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`;
    const a = parsed(
      await raw(
        p.port,
        `POST http://${HOST}/first HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: ${smuggled.length}\r\n\r\n${smuggled}`,
      ),
    );
    expect(a.status).toBe('HTTP/1.1 200 OK');
    expect(up.seen.map((s) => s.url)).toEqual(['/first']);
    expect(up.seen[0]!.body).toBe(smuggled);
    // Both framings at once is a request Node refuses before anything starts.
    await raw(
      p.port,
      `POST http://${HOST}/both HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    );
    // A second message on the connection loses it (§38.4), first answer included.
    const piped = await raw(p.port, get(`http://${HOST}/one`) + get(`http://${HOST}/two`));
    expect(piped).not.toContain('authenticated');
    expect(up.seen.map((s) => s.url)).not.toContain('/two');
    expect(up.seen.map((s) => s.url)).not.toContain('/both');
  });

  it('an origin-form request naming the host only in Host is refused, nothing sent', async () => {
    const up = await tlsUpstream();
    const p = await keyedProxy({ entries: [keyed()], ports: { 443: up.port } });
    const a = parsed(await raw(p.port, get('/data')));
    expect(a.status).toBe('HTTP/1.1 403 Forbidden');
    expect(p.connects).toEqual([]);
  });

  it('a request to a host without auth is relayed as before, its own headers kept', async () => {
    const plain = await plainUpstream();
    const p = await keyedProxy({ entries: [{ host: OTHER }], ports: { 80: plain.port } });
    await raw(
      p.port,
      `GET http://${OTHER}/x HTTP/1.1\r\nHost: ${OTHER}\r\nAuthorization: Bearer mine\r\nExpect: 100-continue\r\n\r\n`,
    );
    expect(plain.seen[0]!.headers.authorization).toBe('Bearer mine');
    expect(plain.seen[0]!.headers.host).toBe(OTHER);
  });
});

/* ── through the form and the sandbox (CodeService) ─────────────────────── */

function fixture() {
  const t = tmpDir('turminder-code-auth-');
  cleanups.push(t.cleanup);
  const { home } = openDataHome(path.join(t.dir, 'home'));
  const config = new Config(home);
  home.git.useBinary(() => config.systools.command('git'));
  const files = new FileStore({
    root: home.filesDir,
    git: { repo: home.git, prefix: 'files' },
  });
  fs.mkdirSync(home.filesDir, { recursive: true });
  const forms = new FormBroker(home, config);
  const sent: { type: string; payload: any }[] = [];
  const sink: FormSink = { send: (type, payload) => sent.push({ type, payload }) };
  forms.attach(sink);
  const deps: CodeDeps = {
    home,
    config,
    files,
    systools: config.systools,
    forms,
    egress: {
      listen: listenEgress,
      connect: connectEgress,
      resolve: async (host) =>
        host.endsWith('.example.test')
          ? [{ address: '127.0.0.1', family: 4 as const }]
          : { error: 'resolve_failed', message: 'ENOTFOUND' },
      classify: (a) => (a === '127.0.0.1' ? 'public' : classifyAddress(a)),
      tlsCa: [CA],
    },
  };
  const code = new CodeService(deps);
  cleanups.push(() => code.stop());
  const tool = (name: string) => code.tools().find((x) => x.name === name)!;
  const grantsFile = home.path('config', 'workspaces.yaml');
  return { home, config, code, tool, forms, sent, grantsFile };
}

type Fx = ReturnType<typeof fixture>;
const chat = { runId: 'run-1', eventId: null, conversationId: 'conv-1' };
const noCtx = { runId: null, eventId: null };

async function answer(f: Fx, values: Record<string, string>) {
  const before = f.sent.filter((s) => s.type === 'form.request').length;
  for (
    let i = 0;
    i < 200 && f.sent.filter((s) => s.type === 'form.request').length <= before;
    i += 1
  )
    await sleep(10);
  const frame = f.sent.filter((s) => s.type === 'form.request').at(-1)!;
  return { frame, result: f.forms.submit(frame.payload.form_id, values) };
}

const grantOf = (f: Fx) => YAML.parse(fs.readFileSync(f.grantsFile, 'utf8'));
const gitLog = (f: Fx) =>
  spawnSync('git', ['-C', f.home.root, 'log', '-p', '--all'], { encoding: 'utf8' }).stdout;

const noteFor = (at: string, header = 'Authorization') =>
  `${at} adds your key itself: call http://${at}/… (plain http) and the proxy sends it over https with the ${header} header; https://${at} reaches the host without the key.`;

describe(`code.request_network with auth${SKIP_NOTE}`, () => {
  live('invalid_auth before any form opens', async () => {
    const f = fixture();
    for (const auth of [
      [{ host: OTHER }],
      [{ host: `${HOST}:8443` }],
      [{ host: 'https://api.example.test/' }],
      [{ host: HOST }, { host: HOST }],
      [{ host: HOST, header: 'Host' }],
      [{ host: HOST, header: 'Proxy-Authorization' }],
      [{ host: HOST, header: 'X-Key\r\nX-Evil' }],
      [{ host: HOST, prefix: 'Bearer\r\n' }],
      [{ host: HOST, prefix: 'p'.repeat(41) }],
      [{ host: HOST, prefix: '${secret:MODEL_API_KEY}' }],
    ]) {
      const r = await f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], auth, reason: 'r' }, chat);
      expect(r, JSON.stringify(auth)).toMatchObject({ error: 'invalid_auth' });
    }
    const r = await f.tool('code.request_network').execute(
      {
        workspace: 'w',
        hosts: ['a_b.example.test'],
        auth: [{ host: 'a_b.example.test' }],
        reason: 'r',
      },
      chat,
    );
    expect(r).toMatchObject({ error: 'invalid_auth' });
    expect(f.sent).toEqual([]);
    expect(fs.existsSync(f.grantsFile)).toBe(false);
  });

  live(
    'the form: one secret field per auth host, the key to the store, a reference to the file',
    async () => {
      const f = fixture();
      const pending = f.tool('code.request_network').execute(
        {
          workspace: 'w',
          hosts: [HOST, `${OTHER}:8443`],
          auth: [{ host: HOST }, { host: `${OTHER}:8443`, header: 'X-Api-Key', prefix: '' }],
          reason: 'call the forecast API',
        },
        chat,
      );
      const { frame, result } = await answer(f, {
        hosts: `${HOST}, ${OTHER}:8443`,
        key_1: KEY,
        key_2: '',
        files: 'No',
      });
      expect(result).toEqual({ ok: true });
      expect(frame.payload.fields.map((x: any) => x.name)).toEqual([
        'hosts',
        'key_1',
        'key_2',
        'files',
      ]);
      expect(frame.payload.fields[1]).toEqual({
        name: 'key_1',
        label: `Key for ${HOST} — sent as the Authorization header, after "Bearer"; leave blank to keep the one stored`,
        type: 'secret',
        required: false,
      });
      expect(frame.payload.fields[2].label).toBe(
        `Key for ${OTHER}:8443 — sent as the X-Api-Key header; leave blank to keep the one stored`,
      );
      const r = (await pending) as any;
      expect(r).toEqual({
        granted: true,
        workspace: 'w',
        hosts: [HOST, `${OTHER}:8443`],
        files_mounted: false,
        keys: [HOST],
        note: noteFor(HOST),
        message: `no key was given for ${OTHER}:8443: granted without one until it is stored — ask again with auth to add it`,
      });
      expect(f.config.secretStore.get(`CODE_w__${HOST}`)).toBe(KEY);
      expect(grantOf(f).workspaces[0].network).toEqual([
        {
          host: HOST,
          auth: { header: 'Authorization', value: `Bearer \${secret:CODE_w__${HOST}}` },
        },
        {
          host: OTHER,
          port: 8443,
          auth: { header: 'X-Api-Key', value: `\${secret:CODE_w__${OTHER}_8443}` },
        },
      ]);
      // The key is in no form frame, no result, no file of the data repo, no commit.
      expect(JSON.stringify(f.sent)).not.toContain(KEY);
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(fs.readFileSync(f.grantsFile, 'utf8')).not.toContain(KEY);
      expect(gitLog(f)).not.toContain(KEY);
      // code.list: that a key is held, only where one is, and never which.
      f.code.workspaces.create('w');
      const again = (await f.tool('code.list').execute({}, noCtx)) as any;
      expect(again.workspaces[0].network).toEqual([
        { host: HOST, auth: true },
        { host: OTHER, port: 8443 },
      ]);
      expect(JSON.stringify(again)).not.toContain('CODE_');
    },
  );

  live('a blank field keeps the stored key; a later form carries auth forward', async () => {
    const f = fixture();
    const first = f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [HOST], auth: [{ host: HOST }], reason: 'r' }, chat);
    await answer(f, { hosts: HOST, key_1: KEY, files: 'No' });
    expect(await first).toMatchObject({ keys: [HOST] });
    const second = f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [HOST], auth: [{ host: HOST }], reason: 'r' }, chat);
    const same = await answer(f, { hosts: HOST, key_1: '', files: 'No' });
    expect(await second).toMatchObject({ keys: [HOST], note: noteFor(HOST) });
    expect(f.config.secretStore.get(`CODE_w__${HOST}`)).toBe(KEY);
    // The same header: no `(was: …)`. Fails if the clause were always added.
    expect(same.frame.payload.fields[1].label).toBe(
      `Key for ${HOST} — sent as the Authorization header, after "Bearer"; leave blank to keep the one stored`,
    );
    // A form for another host, without auth: this host's key stays recorded.
    const third = f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [OTHER], reason: 'r' }, chat);
    const { frame } = await answer(f, { hosts: `${HOST} ${OTHER}`, files: 'No' });
    expect(frame.payload.fields.map((x: any) => x.name)).toEqual(['hosts', 'files']);
    expect(await third).toMatchObject({ keys: [HOST], hosts: [HOST, OTHER] });
    // Another header for a host whose key is recorded: the label says which
    // header it was under (§38.5). Fails if the clause were never added.
    const fourth = f.tool('code.request_network').execute(
      {
        workspace: 'w',
        hosts: [HOST],
        auth: [{ host: HOST, header: 'X-Api-Key', prefix: '' }],
        reason: 'r',
      },
      chat,
    );
    const moved = await answer(f, { hosts: `${HOST} ${OTHER}`, key_1: '', files: 'No' });
    expect(moved.frame.payload.fields[1].label).toBe(
      `Key for ${HOST} — sent as the X-Api-Key header; leave blank to keep the one stored (was: Authorization)`,
    );
    expect(await fourth).toMatchObject({ keys: [HOST] });
    expect(grantOf(f).workspaces[0].network[0].auth).toEqual({
      header: 'X-Api-Key',
      value: `\${secret:CODE_w__${HOST}}`,
    });
  });

  live(
    'removing the host keeps the secret (§19.6); asking again with a blank field uses it',
    async () => {
      const f = fixture();
      const first = f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], auth: [{ host: HOST }], reason: 'r' }, chat);
      await answer(f, { hosts: HOST, key_1: KEY, files: 'No' });
      await first;
      const close = f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], reason: 'r' }, chat);
      await answer(f, { hosts: '', files: 'No' });
      expect(await close).toMatchObject({ hosts: [], keys: [] });
      expect(grantOf(f).workspaces).toEqual([]);
      expect(f.config.secretStore.get(`CODE_w__${HOST}`)).toBe(KEY);
      const back = f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], auth: [{ host: HOST }], reason: 'r' }, chat);
      await answer(f, { hosts: HOST, key_1: '', files: 'No' });
      expect(await back).toMatchObject({ keys: [HOST] });
    },
  );

  live('workspaces whose names would have collided keep two keys', async () => {
    const f = fixture();
    const a = f.tool('code.request_network').execute(
      {
        workspace: 'a-b',
        hosts: ['c.example.test'],
        auth: [{ host: 'c.example.test' }],
        reason: 'r',
      },
      chat,
    );
    await answer(f, { hosts: 'c.example.test', key_1: `${KEY}-one`, files: 'No' });
    await a;
    const b = f.tool('code.request_network').execute(
      {
        workspace: 'a',
        hosts: ['b.c.example.test'],
        auth: [{ host: 'b.c.example.test' }],
        reason: 'r',
      },
      chat,
    );
    await answer(f, { hosts: 'b.c.example.test', key_1: `${KEY}-two`, files: 'No' });
    await b;
    expect(f.config.secretStore.get('CODE_a-b__c.example.test')).toBe(`${KEY}-one`);
    expect(f.config.secretStore.get('CODE_a__b.c.example.test')).toBe(`${KEY}-two`);
  });
});

describe(`a run in a workspace with a key${SKIP_NOTE}`, () => {
  it.runIf(LIVE && HAS_PYTHON)(
    'calls http://<host>/…, is authenticated, and never sees the key',
    async () => {
      const up = await tlsUpstream();
      const f = fixture();
      // The fake listens on its own port: the run names it in the entry.
      const pending = f.tool('code.request_network').execute(
        {
          workspace: 'w',
          hosts: [`${HOST}:${up.port}`],
          auth: [{ host: `${HOST}:${up.port}` }],
          reason: 'r',
        },
        chat,
      );
      await answer(f, { hosts: `${HOST}:${up.port}`, key_1: KEY, files: 'No' });
      await pending;
      const r = (await f.tool('code.run').execute(
        {
          workspace: 'w',
          command: 'python3 fetch.py',
          files: { 'fetch.py': fetchScript(`http://${HOST}:${up.port}/data`) },
        },
        noCtx,
      )) as any;
      expect(r.stdout).toContain(`STATUS 200`);
      expect(r.stdout).toContain('BODY authenticated: the forecast for /data');
      expect(r.stdout).toContain('ENV HTTP_PROXY');
      expect(r.note).toBe(noteFor(`${HOST}:${up.port}`));
      expect(r.keys_missing).toBeUndefined();
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(sweep(f.home.root, KEY)).toEqual(['secrets/secrets.yaml']);
      // Without the key stored, the same run is told so, and nothing goes out.
      f.config.secretStore.delete(`CODE_w__${HOST}_${up.port}`);
      up.seen.length = 0;
      const missing = (await f
        .tool('code.run')
        .execute({ workspace: 'w', command: 'python3 fetch.py' }, noCtx)) as any;
      expect(missing.stdout).toContain(
        `HTTP 502 turminder: the key for ${HOST} is not stored — code.request_network asks for it`,
      );
      expect(missing.keys_missing).toEqual([`${HOST}:${up.port}`]);
      expect(missing.note).toBeUndefined();
      expect(up.seen).toEqual([]);
    },
  );
});

function fetchScript(url: string): string {
  return [
    'import os, urllib.request, urllib.error',
    'try:',
    `    r = urllib.request.urlopen('${url}', timeout=10)`,
    "    print('STATUS', r.status)",
    '    for k, v in r.getheaders():',
    "        print('HEADER', k, v)",
    "    print('BODY', r.read().decode())",
    'except urllib.error.HTTPError as e:',
    "    print('HTTP', e.code, e.read().decode())",
    'for k, v in sorted(os.environ.items()):',
    "    print('ENV', k, v)",
    "for root, _dirs, names in os.walk('/work'):",
    '    for n in names:',
    "        print('FILE', os.path.join(root, n))",
  ].join('\n');
}

/**
 * Every file under `root` that contains `needle`, root-relative — `.git` and
 * `events.db` included (the forms sentinel test's walk, §19.2).
 */
function sweep(root: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (fs.readFileSync(abs).includes(needle)) hits.push(path.relative(root, abs));
    }
  };
  walk(root);
  return hits.sort();
}

/**
 * Every `table.column` of the service's database whose text holds `needle`,
 * read through SQL rather than off the disk.
 */
function textInDatabase(harness: ServiceHarness, needle: string): string[] {
  const db = harness.app.db;
  const hits: string[] = [];
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
    name: string;
  }[];
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[];
    for (const col of columns) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM "${name}" WHERE instr(CAST("${col.name}" AS TEXT), ?) > 0`,
        )
        .get(needle) as { n: number };
      if (row.n > 0) hits.push(`${name}.${col.name}`);
    }
  }
  return hits;
}

/* ── the exit scenario (work order CX-D), through the whole service ─────── */

describe(`exit scenario: the key through chat, the form, the store and the proxy${SKIP_NOTE}`, () => {
  let h: ServiceHarness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    h = null;
  });

  it.runIf(LIVE && HAS_PYTHON)(
    'the run gets the authenticated answer; the key is in the store and nowhere else',
    async () => {
      const up = await tlsUpstream();
      h = await bootService({ onboarded: true, watchFiles: false });
      const code = (h.service as unknown as { code: { deps: CodeDeps } }).code;
      expect(code).toBeTruthy();
      // The service's own proxy, given the one seam a test needs: the fake's
      // loopback address passes as public, port 443 reaches the fake, and the
      // fake's CA is trusted. Everything else is production.
      code.deps.egress = {
        listen: listenEgress,
        connect: (t) => connectEgress({ ...t, port: t.port === 443 ? up.port : 1 }),
        resolve: async (host) =>
          host === HOST
            ? [{ address: '127.0.0.1', family: 4 as const }]
            : { error: 'resolve_failed', message: 'ENOTFOUND' },
        classify: (a) => (a === '127.0.0.1' ? 'public' : classifyAddress(a)),
        tlsCa: [CA],
      };
      const client = await TestClient.connect(h.baseUrl, h.token);
      await client.hello(['chat', 'forms']);
      let step = 0;
      h.fake.always((req: any) => {
        if (!req.body.tools) return { text: 'ok' };
        step += 1;
        if (step === 1) {
          return {
            toolCalls: [
              {
                name: 'code.request_network',
                args: {
                  workspace: 'weather',
                  hosts: [HOST],
                  auth: [{ host: HOST }],
                  reason: 'fetch the forecast',
                },
              },
            ],
          };
        }
        if (step === 2) {
          return {
            toolCalls: [
              {
                name: 'code.run',
                args: {
                  workspace: 'weather',
                  command:
                    'python3 fetch.py; env; cat /proc/self/environ 2>/dev/null | tr "\\0" "\\n"',
                  files: { 'fetch.py': fetchScript(`http://${HOST}/forecast`) },
                },
              },
            ],
          };
        }
        return { text: 'Done.' };
      });
      const sent = h.service.chat.send({ text: 'get the forecast from the API with my key' });
      const form = await client.next('form.request', 15000);
      expect(form.payload.fields.find((x: any) => x.name === 'key_1')).toBeTruthy();
      client.send('form.submit', {
        form_id: form.payload.form_id,
        values: { hosts: HOST, key_1: KEY, files: 'No' },
      });
      expect((await client.next('form.accepted')).payload.form_id).toBe(form.payload.form_id);
      await h.service.queue.drain();

      const calls = h.service.repos.trace
        .forEvent(sent.eventId)
        .filter((t) => t.kind === 'tool_call')
        .map((t) => t.data as any);
      expect(calls.map((c) => c.tool ?? c.name)).toEqual(['code.request_network', 'code.run']);
      const run = JSON.stringify(calls[1]);
      expect(run).toContain('STATUS 200');
      expect(run).toContain('authenticated: the forecast for /forecast');
      expect(up.seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${KEY}`]);

      // Nowhere but the store: not in the run's output or environment, a
      // trace, an event, a workspace file, the grant file, a commit, a frame
      // or a log line.
      expect(JSON.stringify(calls)).not.toContain(KEY);
      expect(JSON.stringify(client.frames)).not.toContain(KEY);
      expect(sweep(h.dataDir, KEY)).toEqual(['secrets/secrets.yaml']);
      // The raw walk can miss a string split across SQLite overflow pages,
      // so the database is also read as text, every column of every table.
      expect(textInDatabase(h, KEY)).toEqual([]);
      expect(
        textInDatabase(h, 'authenticated: the forecast for /forecast').length,
      ).toBeGreaterThan(0);
      const history = spawnSync('git', ['-C', h.dataDir, 'log', '-p', '--all'], {
        encoding: 'utf8',
      }).stdout;
      expect(history).toContain('${secret:CODE_weather__api.example.test}');
      expect(history).not.toContain(KEY);
      expect(logged.join('')).not.toContain(KEY);
    },
    60_000,
  );
});
