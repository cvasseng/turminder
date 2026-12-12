import http from 'node:http';
import type net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { log } from '../core/logger.js';
import type { EgressConnection, UpstreamConnection } from '../net/egress-listener.js';
import {
  canonicalAddress,
  classifyAddress,
  classifyName,
  type AddressClass,
} from '../core/addresses.js';

const l = log('code:egress');

/* ── App. A ─────────────────────────────────────────────────────────────── */

/** The forwarder's port on the sandbox's own loopback (§38.4). */
export const CODE_EGRESS_PORT = 3128;
/** One upstream connect. */
export const CODE_EGRESS_CONNECT_TIMEOUT_S = 10;

/** Where the proxy's socket and the service's `node` appear inside a sandbox. */
export const SANDBOX_EGRESS_SOCKET = '/run/turminder/egress.sock';
export const SANDBOX_NODE = '/run/turminder/node';

/**
 * The forwarder (§38.4): the sandbox's command when its workspace has granted
 * hosts. It listens on the sandbox's loopback — the only interface there is —
 * pipes each connection to the proxy's socket, runs the §38.2 wrapper (its
 * argv, after `--`) as its child, and exits with the child's status.
 *
 * A constant: nothing a run supplies is spliced into it, and it can reach
 * nothing the run could not reach itself — the socket is in the sandbox too.
 */
export const FORWARDER_SCRIPT = [
  "'use strict';",
  "const net = require('net'), cp = require('child_process'), os = require('os');",
  'const server = net.createServer({ allowHalfOpen: true }, (c) => {',
  `  const u = net.connect({ path: ${JSON.stringify(SANDBOX_EGRESS_SOCKET)}, allowHalfOpen: true });`,
  '  c.pipe(u); u.pipe(c);',
  "  c.on('error', () => u.destroy()); u.on('error', () => c.destroy());",
  "  c.on('close', () => u.destroy()); u.on('close', () => c.destroy());",
  '});',
  "server.on('error', (e) => {",
  "  process.stderr.write('turminder: the network forwarder could not start (' + e.code + ')\\n');",
  '  process.exit(125);',
  '});',
  `server.listen(${CODE_EGRESS_PORT}, '127.0.0.1', () => {`,
  '  const argv = process.argv.slice(1);',
  "  const child = cp.spawn(argv[0], argv.slice(1), { stdio: 'inherit' });",
  "  child.on('error', () => process.exit(127));",
  "  child.on('exit', (code, signal) =>",
  '    process.exit(code !== null ? code : 128 + (os.constants.signals[signal] || 0)));',
  '});',
].join('\n');

/* ── addresses (§38.4 "What counts as which address") ───────────────────── */

/**
 * The classifier is shared with the web tools (App. F.5 rule 5) and lives in
 * `core`; what each class *means* is this proxy's own call, below.
 */
export { canonicalAddress, classifyAddress, type AddressClass };

/**
 * Never passes, whatever a grant says: the service's own port is on loopback,
 * the cloud's credentials on link-local, and nothing a run should reach is a
 * multicast or broadcast address.
 */
export function neverPasses(c: AddressClass): boolean {
  return c !== 'private' && c !== 'public';
}

/** What a never-passing class is, in words for a refusal. */
export function neverPassesWords(c: AddressClass): string {
  switch (c) {
    case 'loopback':
      return 'a loopback address';
    case 'metadata':
      return 'a link-local or cloud metadata address';
    case 'multicast':
      return 'a multicast address';
    case 'broadcast':
      return 'a broadcast address';
    case 'nat64_local':
      return 'a local NAT64 address, whose IPv4 address cannot be told';
    default:
      return 'not an address';
  }
}

/**
 * What a host is **on its face**, before anything resolves it (§38.4, the
 * form's field rejections): an address literal is judged as the address it
 * is — in any spelling the URL standard reads as one, `2130706433` included —
 * and a name is metadata when it is a metadata name (`classifyName`), loopback when it
 * is `localhost`. Null when it may pass, or only resolving it can tell.
 */
export function classifyOnItsFace(host: string): AddressClass | null {
  let urlHost: string;
  try {
    urlHost = new URL(`http://${host.includes(':') ? `[${host}]` : host}/`).hostname;
  } catch {
    return null;
  }
  const literal = canonicalAddress(urlHost);
  if (literal) {
    const c = classifyAddress(literal.text);
    return neverPasses(c) ? c : null;
  }
  if (urlHost === 'localhost') return 'loopback';
  if (classifyName(urlHost) === 'metadata') return 'metadata';
  return null;
}

/* ── a host as the agent and the form spell it ──────────────────────────── */

export interface HostSpec {
  /** Lower-case; an IPv6 literal in its canonical form, without brackets. */
  host: string;
  port?: number;
}

const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

/**
 * `host` or `host:port` (F.24): an exact name or address, nothing else. No
 * wildcards (§38.4), no URL — a scheme, a path or credentials mean the agent
 * did not say which host it means. Expected failures are values.
 */
export function parseHostSpec(
  raw: string,
): HostSpec | { error: 'invalid_host'; message: string } {
  const text = raw.trim().toLowerCase();
  const bad = (message: string) => ({ error: 'invalid_host' as const, message });
  if (!text) return bad('a host is empty');
  if (text.includes('*')) {
    return bad(`${raw} is a wildcard; name each host exactly, e.g. api.example.com`);
  }
  if (/[/?#@\s]/.test(text) || text.includes('://')) {
    return bad(
      `${raw} is not a host; give the host name alone, e.g. api.example.com, not a URL`,
    );
  }
  let host: string;
  let portText: string | undefined;
  const bracketed = text.match(/^\[([^\]]+)\](?::(.*))?$/);
  if (bracketed) {
    host = bracketed[1]!;
    portText = bracketed[2];
  } else if ((text.match(/:/g) ?? []).length > 1) {
    host = text; // a bare IPv6 address; a port needs brackets
  } else {
    const i = text.indexOf(':');
    host = i === -1 ? text : text.slice(0, i);
    portText = i === -1 ? undefined : text.slice(i + 1);
  }
  let port: number | undefined;
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
      return bad(`${raw} has a port that is not one (1–65535)`);
    }
    port = Number(portText);
  }
  if (host.includes(':')) {
    const a = canonicalAddress(host);
    if (!a || a.v !== 6) return bad(`${raw} is not a host name or an address`);
    host = a.text;
  } else if (!HOSTNAME.test(host) || host.length > 253) {
    return bad(`${raw} is not a host name or an address`);
  }
  return port === undefined ? { host } : { host, port };
}

/** The spelling a host is shown and returned in: `host` or `host:port`. */
export function formatHostSpec(h: HostSpec): string {
  const host = h.host.includes(':') ? `[${h.host}]` : h.host;
  if (h.port === undefined) return h.host;
  return `${host}:${h.port}`;
}

/* ── the proxy ──────────────────────────────────────────────────────────── */

/** App. A: connections open at once per run, and the time to send a request head. */
export const CODE_EGRESS_MAX_CONNECTIONS = 64;
export const CODE_EGRESS_HEADER_TIMEOUT_S = 10;
/** App. A: rows in a result's `denied_hosts` and `egress`. */
export const CODE_DENIED_HOSTS_MAX = 10;
export const CODE_EGRESS_HOSTS_MAX = 20;
/** App. A: name lookups in flight per run. */
export const CODE_EGRESS_MAX_LOOKUPS = 2;

export interface EgressRequest {
  /** Lower-cased; an IPv6 literal without its brackets. */
  host: string;
  port: number;
  kind: 'connect' | 'http';
}

/**
 * A key the proxy adds on the way out (§38.5). Only ever on a plain-HTTP
 * request: a policy that hands one out for a `CONNECT` is ignored.
 */
export interface UpstreamAuth {
  /** The header that carries it — an HTTP token the grant was checked for. */
  header: string;
  /**
   * The header's value — prefix and key — resolved at this moment, for this
   * one request, and never kept: the proxy calls it right before it connects.
   */
  value: () => KeyResolution;
  /** The port the request leaves on, over TLS. */
  tlsPort: number;
  /** How the run's `keys_missing` names the entry: `host` or `host:port`. */
  entry: string;
}

/** A key, or why there is none — which never says anything stored. */
export type KeyResolution = { value: string } | { error: 'secret_missing'; message: string };

export type PolicyDecision =
  /** `allowPrivate`: private addresses may pass for this host (the never-pass classes never do). */
  { allow: true; allowPrivate: boolean; auth?: UpstreamAuth } | { allow: false };

/**
 * Who may go where. The workspace grant is one policy (`src/code/grants.ts`);
 * the proxy knows nothing of workspaces.
 */
export type EgressPolicy = (req: EgressRequest) => PolicyDecision;

export type Resolver = (
  host: string,
) => Promise<{ address: string; family: 4 | 6 }[] | { error: string; message: string }>;

export type Connector = (target: {
  address: string;
  family: 4 | 6;
  port: number;
  timeoutMs: number;
  /** Aborts a connect still in flight: its client went away, or the run ended. */
  signal?: AbortSignal;
}) => Promise<UpstreamConnection | { error: string; message: string }>;

export interface EgressProxyDeps {
  policy: EgressPolicy;
  /** `classifyAddress` in production; a test lets its one loopback fake through. */
  classify: (address: string) => AddressClass;
  resolve: Resolver;
  connect: Connector;
  /** The 403's body for a refused host (§38.4 words it per workspace). */
  refusal: (host: string) => string;
  connectTimeoutMs?: number;
  /** `code_egress_max_connections`; a test may lower it. */
  maxConnections?: number;
  /** `code_egress_header_timeout_s`, in ms; a test may lower it. */
  headerTimeoutMs?: number;
  /** `code_egress_max_lookups`; a test may lower it. */
  maxLookups?: number;
  /**
   * The roots a TLS upstream's certificate is checked against (§38.5).
   * Production passes none and gets Node's own; a test passes its CA.
   * Verification itself is never switched off.
   */
  tlsCa?: string[];
}

/** Per host, for the run's result: counts only, never a header or a body. */
export interface EgressTally {
  host: string;
  requests: number;
  bytes_out: number;
  bytes_in: number;
}

export interface EgressReport {
  egress: EgressTally[];
  denied_hosts: string[];
  /** Refused well-formed hosts beyond the listed ones. */
  denied_more: number;
}

/** Headers the proxy writes itself on a forwarded request, never the client. */
const PROXY_WRITES = new Set(['content-length', 'transfer-encoding', 'host']);

/** Headers that describe one hop, not the request: never forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * On a request that carries a key (§38.5), besides the above: every copy of
 * the key's own header, anything addressed to a proxy, and `Expect`, which
 * asks the upstream to answer before it has the request.
 */
const NOT_WITH_A_KEY = (name: string, header: string): boolean =>
  name === header || name === 'expect' || name.startsWith('proxy-');

/**
 * What a key may be sent as: printable text, nothing that ends a header line
 * or that Node would refuse to write (§38.5 "a line break or control character").
 */
const SENDABLE = /^[\x20-\x7e\xa0-\xff]*$/;

type Refused = { ok: false; status: 400 | 403 | 405 | 502; body: string };
type Admitted = { ok: true; addresses: { address: string; family: 4 | 6 }[] } | Refused;

/**
 * The egress proxy (§38.4): `CONNECT host:port` and absolute-form plain HTTP.
 * Each request is admitted in three steps — the policy, one resolution with
 * every address checked, a connection to a checked address — and a refusal
 * is a 403. It speaks to whatever connections it is handed, from a listener
 * `net` owns, and connects out only through the injected connector.
 *
 * It lives in the service process and trusts neither side: nothing the code
 * or an upstream sends may throw out of here (every handler ends in one
 * connection being closed, never the process), carry a second request in a
 * body, hold unbounded connections, or put unbounded text in the result.
 */
export class EgressProxy {
  private readonly server: http.Server;
  private readonly clients = new Set<Duplex>();
  /**
   * A connection's slot (`code_egress_max_connections`) is held while the
   * client is open **or** anything is still being done on its behalf, so
   * closing and reconnecting cannot start unbounded work (§38.4).
   */
  private readonly slots = new Set<Duplex>();
  private readonly working = new Map<Duplex, number>();
  /** Connections that have had their one request or tunnel. */
  private readonly served = new WeakSet<Duplex>();
  /** Fires when a client goes away: a connect it started is aborted. */
  private readonly gone = new Map<Duplex, AbortController>();
  /** Fires when the run ends: every connect still in flight is aborted. */
  private readonly ended = new AbortController();
  /** One lookup per host per run, failures included. */
  private readonly lookups = new Map<string, ReturnType<Resolver>>();
  private lookupsInFlight = 0;
  private readonly lookupQueue: (() => void)[] = [];
  private connectsInFlight = 0;
  private readonly headTimers = new Map<Duplex, NodeJS.Timeout>();
  private readonly upstreams = new Map<UpstreamConnection, string>();
  private readonly tallies = new Map<string, EgressTally>();
  private readonly denied = new Set<string>();
  private readonly deniedOver = new Set<string>();
  /** Entries whose key was asked for and was not stored (§38.5 `keys_missing`). */
  private readonly missingKeys = new Set<string>();
  /**
   * Every `host\nport` the proxy answered for itself — refused (403), or
   * could not resolve, reach or relay (502) — for `answeredItself`.
   */
  private readonly answeredAt = new Set<string>();
  private closed = false;

  constructor(private readonly deps: EgressProxyDeps) {
    this.server = http.createServer((req, res) => {
      const socket = req.socket;
      if (!this.firstOn(socket)) return;
      this.headArrived(socket);
      // One request, one connection (§38.4): the connection closes when this
      // answer ends.
      res.on('close', () => socket.destroy());
      // A body cut short is a client that went away, not a half-close.
      req.on('close', () => {
        if (!req.complete) socket.destroy();
      });
      this.during(socket, () => this.onRequest(req, res)).catch((e: unknown) => {
        l.warn({ err: describe(e) }, 'egress request failed');
        failResponse(res, 'turminder: the request could not be relayed');
      });
    });
    // Anything after a connection's one message loses the connection at
    // once, its first answer included (§38.4), so nothing past that message
    // is ever kept. Node's limit turns a surplus keep-alive request into
    // 'dropRequest' (its 503 is never written: the socket is gone); a
    // surplus non-keep-alive request still arrives as 'request', and a
    // CONNECT behind a request as 'connect' — `firstOn` destroys those.
    // Destroying the socket aborts the first request's pending work too.
    this.server.maxRequestsPerSocket = 1;
    this.server.on('dropRequest', (_req: http.IncomingMessage, socket: Duplex) =>
      socket.destroy(),
    );
    // A client that sends its request and then half-closes (`shutdown`,
    // `nc -N`) is waiting for the answer, and gets it; the listener's
    // sockets allow half-open for the same reason.
    // `httpAllowHalfOpen` is Node's own Server field (set in its constructor,
    // read by its end-of-socket handling since Node 0.x); the typings omit it.
    (this.server as http.Server & { httpAllowHalfOpen: boolean }).httpAllowHalfOpen = true;
    this.server.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!this.firstOn(socket)) return;
      this.headArrived(socket);
      this.during(socket, () => this.onConnect(req, socket, head)).catch((e: unknown) => {
        l.warn({ err: describe(e) }, 'egress tunnel failed');
        socket.destroy();
      });
    });
    this.server.on('clientError', (_e, socket: Duplex) => socket.destroy());
  }

  /**
   * The one piece of work a connection may start — a request or a tunnel
   * (§38.4 "One request, one connection"). A second message on the same
   * connection — a pipelined request Node still emits, a CONNECT behind a
   * request — destroys the connection, which aborts the first one's work,
   * and starts nothing.
   */
  private firstOn(socket: Duplex): boolean {
    if (this.served.has(socket)) {
      socket.destroy();
      return false;
    }
    this.served.add(socket);
    return true;
  }

  private get maxConnections(): number {
    return this.deps.maxConnections ?? CODE_EGRESS_MAX_CONNECTIONS;
  }

  /** Serve one accepted connection — or close it at once past the cap. */
  handle(conn: EgressConnection): void {
    conn.on('error', () => {});
    if (this.closed || this.slots.size >= this.maxConnections) {
      conn.destroy();
      return;
    }
    // Node's server sees the connection through a gate that hands it a few
    // kilobytes at a time and nothing once the connection is destroyed — so
    // the parser never runs far past a message that ends the connection.
    const front = gate(conn);
    this.slots.add(front);
    this.clients.add(front);
    const gone = new AbortController();
    this.gone.set(front, gone);
    front.on('close', () => {
      this.clients.delete(front);
      this.headArrived(front);
      gone.abort();
      this.gone.delete(front);
      this.freeSlot(front);
    });
    this.awaitHead(front);
    this.server.emit('connection', front);
  }

  /** Do `work` on a connection's behalf: its slot is held until it ends. */
  private async during<T>(conn: Duplex, work: () => Promise<T>): Promise<T> {
    this.working.set(conn, (this.working.get(conn) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (this.working.get(conn) ?? 1) - 1;
      if (left > 0) this.working.set(conn, left);
      else this.working.delete(conn);
      this.freeSlot(conn);
    }
  }

  private freeSlot(conn: Duplex): void {
    if (!this.clients.has(conn) && !this.working.has(conn)) this.slots.delete(conn);
  }

  /** What is in flight now — for tests and the run's own bookkeeping. */
  inFlight(): { slots: number; lookups: number; connects: number; upstreams: number } {
    return {
      slots: this.slots.size,
      lookups: this.lookupsInFlight,
      connects: this.connectsInFlight,
      upstreams: this.upstreams.size,
    };
  }

  /** A connection must send its one request head within the timeout. */
  private awaitHead(conn: Duplex): void {
    const timer = setTimeout(
      () => conn.destroy(),
      this.deps.headerTimeoutMs ?? CODE_EGRESS_HEADER_TIMEOUT_S * 1000,
    );
    timer.unref?.();
    this.headTimers.set(conn, timer);
  }

  private headArrived(conn: Duplex): void {
    const timer = this.headTimers.get(conn);
    if (timer) clearTimeout(timer);
    this.headTimers.delete(conn);
  }

  /** What went out, per host reached, and the hosts refused — bounded (§38.4). */
  report(): EgressReport {
    const out = new Map<string, EgressTally>();
    for (const t of this.tallies.values()) out.set(t.host, { ...t });
    for (const [sock, host] of this.upstreams) {
      const t = out.get(host);
      if (t) {
        t.bytes_out += sock.bytesWritten;
        t.bytes_in += sock.bytesRead;
      }
    }
    return {
      egress: [...out.values()].filter((t) => t.requests > 0).slice(0, CODE_EGRESS_HOSTS_MAX),
      denied_hosts: [...this.denied],
      denied_more: this.deniedOver.size,
    };
  }

  /**
   * Hosts whose key was asked for during the run and was not stored —
   * bounded by the grant, whose entries these are.
   */
  keysMissing(): string[] {
    return [...this.missingKeys];
  }

  /** Destroy everything still open; nothing is accepted afterwards. */
  close(): void {
    this.closed = true;
    this.ended.abort();
    for (const wake of this.lookupQueue.splice(0)) wake();
    for (const t of this.headTimers.values()) clearTimeout(t);
    this.headTimers.clear();
    for (const c of this.clients) c.destroy();
    this.clients.clear();
    for (const u of [...this.upstreams.keys()]) u.destroy();
  }

  /**
   * A 403, and the host recorded — only a well-formed one, and only so many:
   * what the code put in a request line is not text the result carries.
   */
  private refuse(host: string): Refused {
    const spec = parseHostSpec(host);
    const shown = 'error' in spec || spec.port !== undefined ? null : spec.host;
    if (shown !== null && !this.denied.has(shown)) {
      if (this.denied.size < CODE_DENIED_HOSTS_MAX) this.denied.add(shown);
      else this.deniedOver.add(shown);
    }
    return { ok: false, status: 403, body: this.deps.refusal(shown ?? '(no host)') };
  }

  /** `refuse`, remembering the host *and port* that were refused. */
  private refuseAt(req: EgressRequest): Refused {
    this.answered(req.host, req.port);
    return this.refuse(req.host);
  }

  private answered(host: string, port: number): void {
    this.answeredAt.add(`${host.toLowerCase()}\n${port}`);
  }

  /**
   * Did the proxy answer a request for this host on this port itself — a
   * refusal, or a 502 because it could not resolve, reach or relay it? For a
   * caller that must know whether one particular page is the proxy's own
   * message rather than the server's (§23.7). The sandbox's report does not
   * use it.
   */
  answeredItself(host: string, port: number): boolean {
    return this.answeredAt.has(`${host.toLowerCase()}\n${port}`);
  }

  private async admit(req: EgressRequest, decided?: PolicyDecision): Promise<Admitted> {
    // 1. The policy: exact host, and its port.
    const decision = decided ?? this.deps.policy(req);
    if (!decision.allow) return this.refuseAt(req);
    // 2. Resolve once; every address must pass.
    const resolved = await this.lookup(req.host);
    if ('error' in resolved || resolved.length === 0) {
      this.answered(req.host, req.port);
      return { ok: false, status: 502, body: `turminder: ${req.host} could not be resolved` };
    }
    for (const a of resolved) {
      const c = this.deps.classify(a.address);
      if (neverPasses(c) || (c === 'private' && !decision.allowPrivate)) {
        l.info({ host: req.host, class: c }, 'egress refused an address');
        return this.refuseAt(req);
      }
    }
    return { ok: true, addresses: resolved };
  }

  /**
   * One lookup per host per run, its answer (a failure included) reused, and
   * at most `code_egress_max_lookups` in flight. A lookup cannot be aborted;
   * whoever waits on it holds its slot until it ends.
   */
  private lookup(host: string): ReturnType<Resolver> {
    const known = this.lookups.get(host);
    if (known) return known;
    const answer = (async () => {
      const max = this.deps.maxLookups ?? CODE_EGRESS_MAX_LOOKUPS;
      while (this.lookupsInFlight >= max && !this.closed) {
        await new Promise<void>((wake) => this.lookupQueue.push(wake));
      }
      if (this.closed) return { error: 'closed', message: 'the run ended' };
      this.lookupsInFlight += 1;
      try {
        return await this.deps.resolve(host);
      } finally {
        this.lookupsInFlight -= 1;
        this.lookupQueue.shift()?.();
      }
    })();
    this.lookups.set(host, answer);
    return answer;
  }

  /** 3. Connect to an address that was checked — never to the name again. */
  private async open(
    client: Duplex,
    host: string,
    port: number,
    addresses: { address: string; family: 4 | 6 }[],
  ): Promise<UpstreamConnection | null> {
    const clientGone = this.gone.get(client)?.signal;
    if (!clientGone) return null;
    const signal = AbortSignal.any([clientGone, this.ended.signal]);
    for (const a of addresses) {
      if (this.closed || signal.aborted) return null;
      this.connectsInFlight += 1;
      let sock: Awaited<ReturnType<Connector>>;
      try {
        sock = await this.deps.connect({
          address: a.address,
          family: a.family,
          port,
          timeoutMs: this.deps.connectTimeoutMs ?? CODE_EGRESS_CONNECT_TIMEOUT_S * 1000,
          signal,
        });
      } finally {
        this.connectsInFlight -= 1;
      }
      if ('error' in sock) continue;
      if (this.closed || signal.aborted) {
        sock.destroy();
        return null;
      }
      const tally = this.tallies.get(host) ?? { host, requests: 0, bytes_out: 0, bytes_in: 0 };
      tally.requests += 1;
      this.tallies.set(host, tally);
      this.upstreams.set(sock, host);
      sock.on('close', () => {
        if (!this.upstreams.delete(sock)) return;
        tally.bytes_out += sock.bytesWritten;
        tally.bytes_in += sock.bytesRead;
      });
      return sock;
    }
    return null;
  }

  private async onConnect(
    req: http.IncomingMessage,
    client: Duplex,
    head: Buffer,
  ): Promise<void> {
    client.on('error', () => {});
    // A client that closes before its tunnel is up has gone: its connect is
    // aborted, as round 6's rule wants. (Inside a tunnel a half-close is
    // passed on to the upstream like any byte.)
    const goneEarly = (): void => {
      client.destroy();
    };
    client.once(PEER_ENDED, goneEarly);
    const target = parseAuthority(req.url ?? '');
    if (!target) return rawAnswer(client, this.refuse(hostOfAuthority(req.url ?? '')));
    const admitted = await this.admit({ ...target, kind: 'connect' });
    if (!admitted.ok) return rawAnswer(client, admitted);
    const up = await this.open(client, target.host, target.port, admitted.addresses);
    if (!up) {
      this.answered(target.host, target.port);
      return rawAnswer(client, {
        ok: false,
        status: 502,
        body: `turminder: could not connect to ${target.host}`,
      });
    }
    if (client.destroyed) {
      up.destroy();
      return;
    }
    client.off(PEER_ENDED, goneEarly);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    client.pipe(up);
    up.pipe(client);
    client.on('close', () => up.destroy());
    up.on('close', () => client.destroy());
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    req.on('error', () => res.destroy());
    res.on('error', () => {});
    let url: URL | null;
    try {
      url = new URL(req.url ?? '');
    } catch {
      url = null;
    }
    if (!url || url.protocol !== 'http:') {
      const host = url ? stripBrackets(url.hostname) : hostOfAuthority(req.headers.host ?? '');
      return httpAnswer(res, this.refuse(host.toLowerCase()));
    }
    const host = stripBrackets(url.hostname).toLowerCase();
    const port = url.port ? Number(url.port) : 80;
    const asked: EgressRequest = { host, port, kind: 'http' };
    const decision = this.deps.policy(asked);
    // A key goes only where the grant says, on the port it says (§38.5).
    const auth = decision.allow ? decision.auth : undefined;
    if (url.username || url.password) {
      if (!auth) return httpAnswer(res, this.refuse(host));
      return this.answerItself(
        res,
        asked,
        400,
        `a user name in the address is not sent to ${host}, which carries a key`,
      );
    }
    if (auth) {
      // An upstream that echoes the request, or one the connection is handed
      // over to, would show the code its key (§38.5).
      if (req.method === 'TRACE' || req.headers.upgrade !== undefined) {
        const what = req.method === 'TRACE' ? 'TRACE' : 'an upgrade';
        return this.answerItself(
          res,
          asked,
          405,
          `${what} is not sent to ${host}, which carries a key`,
        );
      }
    }
    const admitted = await this.admit(asked, decision);
    if (!admitted.ok) return httpAnswer(res, admitted);

    // The key, read now and for this request only; refused before anything
    // leaves for the upstream.
    let keyed: string | null = null;
    if (auth) {
      const v = auth.value();
      if ('error' in v) {
        this.missingKeys.add(auth.entry);
        return this.answerItself(
          res,
          asked,
          502,
          `the key for ${host} is not stored — code.request_network asks for it`,
        );
      }
      if (!SENDABLE.test(v.value)) {
        return this.answerItself(
          res,
          asked,
          502,
          `the key for ${host} cannot be sent (it contains a line break)`,
        );
      }
      keyed = v.value;
    }

    const upPort = auth ? auth.tlsPort : port;
    const sock = await this.open(req.socket, host, upPort, admitted.addresses);
    if (!sock) {
      this.answered(host, port);
      return httpAnswer(res, {
        ok: false,
        status: 502,
        body: `turminder: could not connect to ${host}`,
      });
    }
    // The way to the upstream: the connection itself, or TLS over it for a
    // request that carries a key — verified for this host, never not.
    let wire: Duplex = sock;
    if (auth) {
      const secured = await this.secure(req.socket, sock, host);
      if (!secured) {
        this.answered(host, port);
        return httpAnswer(res, {
          ok: false,
          status: 502,
          body: `turminder: could not connect to ${host}`,
        });
      }
      wire = secured;
    }
    const drop = (): void => {
      wire.destroy();
      sock.destroy();
    };
    const failed = (): void => {
      this.answered(host, port);
      failResponse(res, `turminder: ${host} failed`);
      drop();
    };
    const header = auth?.header.toLowerCase() ?? '';
    const headers: string[] = [];
    const named = connectionNamed(req.headers.connection);
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]!;
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower) || named.has(lower) || PROXY_WRITES.has(lower)) continue;
      if (auth && NOT_WITH_A_KEY(lower, header)) continue;
      headers.push(k, req.rawHeaders[i + 1]!);
    }
    // The body is re-framed, never piped unframed (§38.4): a GET's body sent
    // bare would reach the upstream as a second request. The framing and
    // `Host` are written here, after the stripping above, from what Node
    // parsed — so nothing the client sends, a `Connection` header naming
    // them included, can remove or alter them. A request with neither length
    // nor chunking has no body.
    const chunked = req.headers['transfer-encoding'] !== undefined;
    const length = req.headers['content-length'];
    const sized = !chunked && length !== undefined && /^\d+$/.test(length);
    if (chunked) headers.push('Transfer-Encoding', 'chunked');
    else if (sized) headers.push('Content-Length', length);
    headers.push('Host', auth ? tlsHostHeader(host, upPort) : url.host, 'Connection', 'close');
    if (auth && keyed !== null) headers.push(auth.header, keyed);
    const up = http.request({
      method: req.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      headers,
      setHost: false,
      createConnection: () => wire as unknown as net.Socket,
    });
    up.on('error', failed);
    // An upstream that answers 101 is not something a plain request asked for.
    up.on('upgrade', (_r, s: Duplex) => {
      s.destroy();
      failed();
    });
    up.on('response', (upRes) => {
      upRes.on('error', () => res.destroy());
      // Only what can be relayed as it is: a final status, headers Node
      // will write. Anything else is the upstream's failure, not ours. A
      // redirect is relayed like any answer — the proxy follows nothing,
      // so a key never goes where the code did not send it (§38.5).
      const status = upRes.statusCode ?? 0;
      if (status < 200 || status > 599) {
        upRes.resume();
        return failed();
      }
      const out: string[] = [];
      const upNamed = connectionNamed(upRes.headers.connection);
      for (let i = 0; i + 1 < upRes.rawHeaders.length; i += 2) {
        const k = upRes.rawHeaders[i]!;
        const lower = k.toLowerCase();
        if (HOP_BY_HOP.has(lower) || upNamed.has(lower)) continue;
        out.push(k, upRes.rawHeaders[i + 1]!);
      }
      try {
        res.writeHead(status, upRes.statusMessage, [...out, 'Connection', 'close']);
      } catch {
        upRes.resume();
        return failed();
      }
      upRes.pipe(res);
    });
    res.on('close', drop);
    if (chunked || sized) req.pipe(up);
    else {
      req.resume();
      up.end();
    }
  }

  /** An answer the proxy gives itself, with nothing sent upstream (§38.5). */
  private answerItself(
    res: http.ServerResponse,
    req: EgressRequest,
    status: 400 | 405 | 502,
    text: string,
  ): void {
    this.answered(req.host, req.port);
    httpAnswer(res, { ok: false, status, body: `turminder: ${text}` });
  }

  /**
   * TLS over a connection to a checked address (§38.5): the certificate is
   * verified for `host` — SNI too, for a name — and nothing is written until
   * the handshake is done. Null when it fails, times out, or the client or
   * the run goes away meanwhile; the connection is destroyed then.
   */
  private secure(
    client: Duplex,
    sock: UpstreamConnection,
    host: string,
  ): Promise<Duplex | null> {
    const clientGone = this.gone.get(client)?.signal;
    if (!clientGone || clientGone.aborted || this.closed) {
      sock.destroy();
      return Promise.resolve(null);
    }
    const signal = AbortSignal.any([clientGone, this.ended.signal]);
    return new Promise((resolve) => {
      const isAddress = canonicalAddress(host) !== null;
      const wrapped = tls.connect({
        socket: sock,
        host,
        ...(isAddress ? {} : { servername: host }),
        rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1'],
        ...(this.deps.tlsCa ? { ca: this.deps.tlsCa } : {}),
      });
      let settled = false;
      const settle = (ok: boolean, why?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (ok) {
          // From here an error ends in 'close', which the request hears.
          wrapped.on('error', () => {});
          wrapped.on('close', () => sock.destroy());
          resolve(wrapped);
          return;
        }
        l.info({ host, err: why ?? 'error' }, 'egress TLS to a keyed host failed');
        wrapped.destroy();
        sock.destroy();
        resolve(null);
      };
      const onAbort = (): void => settle(false, 'aborted');
      const timer = setTimeout(
        () => settle(false, 'timed out'),
        this.deps.connectTimeoutMs ?? CODE_EGRESS_CONNECT_TIMEOUT_S * 1000,
      );
      signal.addEventListener('abort', onAbort, { once: true });
      wrapped.once('secureConnect', () => settle(true));
      wrapped.once('error', (e) => settle(false, describe(e)));
      wrapped.once('close', () => settle(false, 'closed'));
    });
  }
}

/** Emitted on a gated connection when the client half-closes (sends FIN). */
const PEER_ENDED = 'turminder:peer-ended';

/** How much of what a client sent Node's parser is given at a time. */
const GATE_SLICE_BYTES = 4096;

/**
 * The connection as Node's HTTP server sees it. A plain socket would be
 * parsed in whole reads (up to 64 KB, thousands of pipelined requests, each
 * costing parse time and objects even once the connection is condemned).
 * Through this the parser gets one slice at a time, synchronously, and the
 * next slice only while the connection is alive: destroying it on a surplus
 * message stops the parsing there. Half-open passes through both ways.
 */
function gate(conn: Duplex): Duplex {
  const front: Duplex = new Duplex({
    allowHalfOpen: true,
    read() {
      conn.resume();
    },
    write(chunk: Buffer, encoding: BufferEncoding, cb: (e?: Error | null) => void) {
      if (conn.destroyed) return cb();
      conn.write(chunk, encoding, (e) => cb(e ?? null));
    },
    final(cb: () => void) {
      conn.end();
      cb();
    },
    destroy(err: Error | null, cb: (e: Error | null) => void) {
      conn.destroy();
      cb(err);
    },
  });
  front.on('error', () => {});
  conn.on('data', (chunk: Buffer) => {
    for (let at = 0; at < chunk.length && !front.destroyed; at += GATE_SLICE_BYTES) {
      if (!front.push(chunk.subarray(at, at + GATE_SLICE_BYTES))) conn.pause();
    }
  });
  conn.on('end', () => {
    // Said at once, whether or not anyone is reading `front` yet: a CONNECT
    // whose tunnel is not up has nobody reading, and must still hear it.
    front.emit(PEER_ENDED);
    front.push(null);
  });
  conn.on('close', () => front.destroy());
  return front;
}

/** `host:port` or `[v6]:port`; the port is required on a CONNECT. */
export function parseAuthority(raw: string): { host: string; port: number } | null {
  const m = raw.match(/^\[([^\]]+)\]:(\d{1,5})$/) ?? raw.match(/^([^:[\]]+):(\d{1,5})$/);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1]!.toLowerCase(), port };
}

function hostOfAuthority(raw: string): string {
  const m = raw.match(/^\[([^\]]+)\]/) ?? raw.match(/^([^:]*)/);
  return (m?.[1] ?? '').toLowerCase();
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function connectionNamed(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** An error's code or name — never its message, which may quote what was sent. */
function describe(e: unknown): string {
  return (e as NodeJS.ErrnoException)?.code ?? (e as Error)?.name ?? 'error';
}

function rawAnswer(client: Duplex, a: Refused): void {
  const body = Buffer.from(`${a.body}\n`, 'utf8');
  const reason = a.status === 403 ? 'Forbidden' : 'Bad Gateway';
  client.end(
    `HTTP/1.1 ${a.status} ${reason}\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.toString('utf8')}`,
  );
}

function httpAnswer(res: http.ServerResponse, a: Refused): void {
  const body = Buffer.from(`${a.body}\n`, 'utf8');
  try {
    res.writeHead(a.status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': body.length,
      Connection: 'close',
    });
    res.end(body);
  } catch {
    res.destroy();
  }
}

/** A 502 while nothing has been sent yet; otherwise the connection is cut. */
function failResponse(res: http.ServerResponse, body: string): void {
  if (res.headersSent || res.writableEnded) res.destroy();
  else httpAnswer(res, { ok: false, status: 502, body });
}

/** `Host` for a request that left over TLS: the port only when it is not 443. */
function tlsHostHeader(host: string, port: number): string {
  const name = host.includes(':') ? `[${host}]` : host;
  return port === 443 ? name : `${name}:${port}`;
}
