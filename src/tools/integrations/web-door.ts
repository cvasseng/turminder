import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { PassThrough, Readable, Transform, type TransformCallback } from 'node:stream';
import zlib from 'node:zlib';
import { errMessage } from '../../core/errors.js';
import {
  canonicalAddress,
  classifyAddress,
  classifyName,
  type AddressClass,
} from '../../core/addresses.js';

/**
 * The one door to "may I fetch this" (App. F.5 "Where a fetch may go"):
 * `web.fetch`, `web.download`, `web.query` and the search address all come
 * through here, and it judges **addresses, on every hop** — never the spelling
 * of a host name, and never only the first URL. Checking the text of a name
 * and then handing the URL to a client that resolves it again and follows
 * redirects on its own was the bug: a name resolving to a private address, an
 * IPv4 address inside an IPv6 one, and a public page answering `302` to the
 * metadata address all went through.
 *
 * Sockets: like the print transport (§34.2), the connection is a `fetch`-shaped
 * function on `node:http`/`node:https`, because the platform `fetch` has no
 * way to be told which address to connect to.
 */

/** App. A: redirect hops a fetch follows, each one checked again. */
export const WEB_FETCH_MAX_REDIRECTS = 5;

/** App. A: decoded bytes of a body the web tools will read (F.5 rule 6). */
export const WEB_FETCH_MAX_BODY_MB = 8;

/** A refusal of step 1, as the message a tool returns under `url_refused`. */
export class UrlRefused extends Error {}

/**
 * Step 1, the URL as written: http(s), no credentials, and the host judged on
 * its face — the metadata names and addresses always refused, `localhost`,
 * `*.local`, `*.internal` and loopback or private address literals gated on
 * `allowPrivate`. An address literal is read in whatever spelling the URL
 * standard accepts (`2130706433`, `0x7f.1`, `[::ffff:127.0.0.1]`), because
 * that is the spelling the connection will use.
 */
export function checkFetchUrl(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlRefused('not a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UrlRefused(`unsupported scheme ${url.protocol} — only http and https`);
  }
  if (url.username || url.password)
    throw new UrlRefused('credentials in the URL are not allowed');
  const host = url.hostname.toLowerCase();
  const literal = canonicalAddress(host);
  // A trailing dot is the same name, fully qualified: `localhost.` reaches
  // loopback exactly as `localhost` does.
  const verdict = webVerdict(
    literal ? classifyAddress(literal.text) : classifyName(host.replace(/\.$/, '')),
  );
  if (verdict === 'never') throw new UrlRefused(`refusing to fetch ${host}`);
  if (verdict === 'private' && !allowPrivate) {
    throw new UrlRefused(
      `${host} is a private address and web.fetch_allow_private_hosts is off`,
    );
  }
  return url;
}

/**
 * What a class means **on this door** (F.5 rule 2). The one difference from
 * the sandbox proxy is loopback: the owner's own services live there as well
 * as on the LAN, so it is gated with private addresses rather than refused.
 * Null is a name nothing is known about until it resolves.
 */
export function webVerdict(c: AddressClass | null): 'pass' | 'private' | 'never' {
  if (c === null || c === 'public') return 'pass';
  if (c === 'private' || c === 'loopback') return 'private';
  return 'never';
}

/** A class in words, for a refusal that names what the host resolved to. */
export function classWords(c: AddressClass): string {
  switch (c) {
    case 'loopback':
      return 'a loopback address';
    case 'private':
      return 'a private address';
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

/** One address a hop may connect to — already checked. */
export interface Pinned {
  address: string;
  family: 4 | 6;
}

export type Resolver = (host: string) => Promise<Pinned[] | { error: string; message: string }>;

/** The fetch-shaped function that reaches one hop's checked addresses. */
export type Transport = (to: Pinned[]) => typeof globalThis.fetch;

/** Every address a name has, once per hop (F.5 rule 2), from the system resolver. */
export async function systemResolve(host: string): ReturnType<Resolver> {
  try {
    const all = await dns.promises.lookup(host, { all: true, verbatim: true });
    return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
  } catch (e) {
    return { error: 'resolve_failed', message: (e as NodeJS.ErrnoException).code ?? 'error' };
  }
}

/**
 * For tests that replace the transport and want names judged by their
 * spelling alone: every name resolves to one documentation address
 * (`192.0.2.1`, RFC 5737), which classifies as public. Named, so a test says
 * it out loud (F.5 rule 7); production never uses it.
 */
export const NAMES_ONLY: Resolver = async () => [{ address: '192.0.2.1', family: 4 }];

/** The seams a web tool takes — tests only; production passes none. */
export interface DoorSeams {
  /** A replaced connection that ignores the checked addresses. */
  fetch?: typeof globalThis.fetch;
  /** A replaced connection that sees the checked addresses. */
  transport?: Transport;
  resolve?: Resolver;
}

/**
 * F.5 rule 7: there is no weaker mode. A replaced transport without a
 * replaced resolver would have to choose between real DNS in a test and no
 * DNS check at all, and the second is a door that quietly stops resolving —
 * so it is a construction error, a bug, and it throws.
 */
export function assertDoorSeams(seams: DoorSeams, who: string): void {
  if ((seams.fetch || seams.transport) && !seams.resolve) {
    throw new Error(
      `${who}: a replaced transport needs a replaced resolver (App. F.5 rule 7) — pass NAMES_ONLY or a table`,
    );
  }
}

/**
 * A timeout in the door's own words (F.5 rule 6): which host, how long. The
 * platform's "The operation was aborted due to timeout" said neither.
 */
export class DoorTimeout extends Error {
  constructor(host: string, seconds: number) {
    super(`no answer from ${host} within ${seconds} s`);
    this.name = 'DoorTimeout';
  }
}

export interface DoorDeps extends DoorSeams {
  /** `web.fetch_allow_private_hosts`; the search address passes true (F.5 rule 2). */
  allowPrivate: boolean;
  maxRedirects?: number;
}

export interface Opened {
  response: Response;
  /** The URL that answered, fragment dropped, as a response URL has it. */
  url: string;
}

export type DoorFailure =
  { error: 'url_refused'; message: string } | { error: 'fetch_failed'; message: string };

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Open a URL through the door: step 1, resolve once, classify every address,
 * connect to a checked one, and on a redirect go round again with the
 * `Location` resolved against the current URL — at most `maxRedirects` times.
 * Every expected failure is a value; a refused hop names that hop's host.
 */
export async function openUrl(
  raw: string,
  init: { headers: Record<string, string>; timeoutS: number },
  deps: DoorDeps,
): Promise<Opened | DoorFailure> {
  // One clock for the whole call — every hop, the lookups, and the body the
  // caller reads after this returns — and its reason names the host the call
  // was waiting on when it ran out.
  let waitingOn = hostOf(raw);
  const clock = new AbortController();
  // The platform's timer, so the live setting is what a test sees asked for
  // (§35.4.4); the door's own reason, so the sentence is the door's.
  AbortSignal.timeout(init.timeoutS * 1000).addEventListener(
    'abort',
    () => clock.abort(new DoorTimeout(waitingOn, init.timeoutS)),
    { once: true },
  );
  const signal = clock.signal;
  const sendInit = { headers: init.headers, signal };
  const max = deps.maxRedirects ?? WEB_FETCH_MAX_REDIRECTS;
  assertDoorSeams(deps, 'openUrl');
  const resolve = deps.resolve ?? systemResolve;
  let current = raw;
  for (let hop = 0; ; hop++) {
    let url: URL;
    try {
      url = checkFetchUrl(current, deps.allowPrivate);
    } catch (e) {
      if (!(e instanceof UrlRefused)) throw e;
      return refused(hop, current, e.message);
    }

    let to: Pinned[];
    const host = bareHost(url.hostname);
    waitingOn = host;
    const literal = canonicalAddress(host);
    if (literal) {
      to = [{ address: literal.text, family: literal.v }];
    } else {
      // A lookup cannot be cancelled, but the caller's timeout still bounds
      // the wait for it, as it bounded the platform `fetch`'s own.
      const found = await untilAborted(resolve(host), signal);
      if ('error' in found) {
        return {
          error: 'fetch_failed',
          message: `could not resolve ${host}: ${found.message}`,
        };
      }
      if (found.length === 0) {
        return { error: 'fetch_failed', message: `could not resolve ${host}: no addresses` };
      }
      for (const a of found) {
        const c = classifyAddress(a.address);
        const verdict = webVerdict(c);
        if (verdict === 'never') {
          return refused(
            hop,
            current,
            `refusing to fetch ${host}: it resolves to ${classWords(c)}`,
          );
        }
        if (verdict === 'private' && !deps.allowPrivate) {
          return refused(
            hop,
            current,
            `${host} resolves to ${classWords(c)} and web.fetch_allow_private_hosts is off`,
          );
        }
      }
      to = found;
    }

    const send = deps.transport ? deps.transport(to) : (deps.fetch ?? pinnedFetch(to));
    let response: Response;
    try {
      response = await send(url, { ...sendInit, redirect: 'manual' });
    } catch (e) {
      return { error: 'fetch_failed', message: errMessage(e) };
    }

    const location = response.headers.get('location');
    if (!REDIRECTS.has(response.status) || location === null) {
      const answered = new URL(url);
      answered.hash = '';
      return { response, url: answered.toString() };
    }
    // The body of a redirect is nobody's business; release the connection.
    dropBody(response);
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return {
        error: 'url_refused',
        message: `${url.hostname} redirected to something that is not a URL`,
      };
    }
    if (hop >= max) {
      return {
        error: 'url_refused',
        message: `more than ${max} redirects — the next one, to ${next.hostname || next.protocol}, was not followed`,
      };
    }
    current = next.toString();
  }
}

function hostOf(raw: string): string {
  try {
    return bareHost(new URL(raw).hostname) || 'the server';
  } catch {
    return 'the server';
  }
}

/** A wait that ends when `signal` does, as a value — never a hang, never a throw. */
export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T | { error: 'aborted'; message: string }> {
  const gaveUp = (): { error: 'aborted'; message: string } => ({
    error: 'aborted',
    message: errMessage(signal.reason),
  });
  if (signal.aborted) return Promise.resolve(gaveUp());
  return new Promise((resolve) => {
    const abort = (): void => resolve(gaveUp());
    signal.addEventListener('abort', abort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', abort);
        resolve({ error: 'aborted', message: errMessage(e) });
      },
    );
  });
}

/** A refusal; past the first hop it says the page sent us there (F.5 rule 4). */
function refused(hop: number, raw: string, reason: string): DoorFailure {
  if (hop === 0) return { error: 'url_refused', message: reason };
  let where: string;
  try {
    const u = new URL(raw);
    where = u.hostname || u.protocol;
  } catch {
    where = 'an unreadable address';
  }
  return {
    error: 'url_refused',
    message: `the page redirected to ${where}, refused: ${reason}`,
  };
}

export function bareHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * What the platform `fetch` sent unasked, so the wire does not change because
 * the transport did (a test pins it): a caller's own header always wins.
 */
const DEFAULT_HEADERS: Record<string, string> = {
  accept: '*/*',
  'accept-language': '*',
  'sec-fetch-mode': 'cors',
  'user-agent': 'node',
  'accept-encoding': 'gzip, deflate',
};

const NULL_BODY = new Set([101, 204, 205, 304]);

export interface PinnedFetchOptions {
  /** Extra trust roots — a test's self-signed certificate; never set in production. */
  ca?: string | Buffer;
}

/**
 * A `fetch` that connects only to `to` (F.5 rule 3). The URL's host name is
 * still the name: it is what `Host` carries, what SNI sends and what the
 * certificate is verified against; only the lookup is answered from the
 * addresses already checked, so a second DNS answer cannot change where the
 * connection goes. Redirects are never followed here — that is the door's job.
 *
 * It talks to servers nobody vouched for, from inside the service (F.5 rule
 * 6), so every listener is a place a hostile answer could throw or stall: the
 * promise settles exactly once, every way a connection can end before an
 * answer rejects it, and nothing a server sends is handed to a constructor
 * that could throw outside the promise.
 */
export function pinnedFetch(
  to: Pinned[],
  opts: PinnedFetchOptions = {},
): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const secure = url.protocol === 'https:';
    const headers: Record<string, string> = { ...DEFAULT_HEADERS };
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    const signal = init.signal ?? undefined;

    return await new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      let settled = false;
      // Set once the answer starts, so an abort mid-body ends the body with
      // the abort's own reason, as the platform `fetch` did.
      let body: Readable | null = null;
      const release = (): void => signal?.removeEventListener('abort', abort);
      const fail = (e: unknown): void => {
        if (settled) return;
        settled = true;
        release();
        request.destroy();
        reject(e instanceof Error ? e : new Error(String(e)));
      };
      function abort(): void {
        const reason = signal?.reason as Error;
        body?.destroy(reason);
        request.destroy(reason);
        fail(reason);
      }

      const request = (secure ? https : http).request(
        {
          protocol: url.protocol,
          hostname: bareHost(url.hostname),
          port: url.port || (secure ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          headers,
          // One connection per request: a pooled socket would be one opened
          // for an earlier hop, to an address checked for a different name.
          agent: false,
          lookup: (_host, options, cb) => {
            const first = to[0];
            if (!first) {
              cb(new Error('no checked address to connect to'), '', 4);
              return;
            }
            // With `all` (Node's happy-eyeballs path) every checked address is
            // offered; otherwise the first. Never anything unchecked.
            if ((options as { all?: boolean }).all) {
              (cb as unknown as (e: null, a: Pinned[]) => void)(null, to);
            } else {
              cb(null, first.address, first.family);
            }
          },
          ...(opts.ca ? { ca: opts.ca } : {}),
        },
        (res) => {
          try {
            if (settled) {
              res.destroy();
              return;
            }
            const answered = toResponse(res);
            if ('unreadable' in answered) {
              res.destroy();
              fail(new Error(answered.unreadable));
              return;
            }
            body = answered.body;
            settled = true;
            if (body) body.once('close', release);
            else {
              release();
              res.resume();
            }
            resolve(answered.response);
          } catch (e) {
            // Nothing above should throw; if it ever does, it is this call's
            // failure, never the process's.
            res.destroy();
            fail(new Error(`the server's answer could not be read (${errMessage(e)})`));
          }
        },
      );
      signal?.addEventListener('abort', abort, { once: true });
      // An unasked protocol switch: with no `upgrade` listener Node drops the
      // socket without a word and the call would wait for ever (review).
      request.on('upgrade', (_res, socket) => {
        socket.destroy();
        fail(new Error('the server switched protocols (101), which was not asked for'));
      });
      request.on('information', (info) => {
        if (info.statusCode === 101) {
          fail(new Error('the server switched protocols (101), which was not asked for'));
        }
      });
      request.on('error', (e: NodeJS.ErrnoException) =>
        fail(described(e, bareHost(url.hostname))),
      );
      request.on('close', () => {
        fail(new Error('the connection closed before the server answered'));
      });
      request.end();
    });
  }) as typeof globalThis.fetch;
}

/** A request error as a sentence that says what the server did, where one can. */
export function described(e: NodeJS.ErrnoException, host = 'this host'): Error {
  const code = typeof e.code === 'string' ? e.code : '';
  const say = (sentence: string, shown = code): Error =>
    new Error(shown ? `${sentence} (${shown})` : sentence);
  if (code.startsWith('HPE_')) return say("the server's answer is not valid HTTP");
  if (UNTRUSTED.has(code)) return say("the server's certificate is not trusted");
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || code === 'HOSTNAME_MISMATCH') {
    return say(`the server's certificate is not valid for ${host}`);
  }
  if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') {
    return say("the server's certificate has expired or is not yet valid");
  }
  if (code === 'ERR_SSL_WRONG_VERSION_NUMBER' || /wrong version number/i.test(e.message)) {
    return say('the server did not speak TLS', code || 'EPROTO');
  }
  if (code === 'EPROTO' || code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_')) {
    return say('the TLS handshake failed');
  }
  if (code === 'ECONNRESET' && /secure TLS connection/i.test(e.message)) {
    return say('the server closed the connection during the TLS handshake');
  }
  if (code === 'ECONNRESET') return say('the connection closed before the server answered');
  if (code === 'ECONNREFUSED') return say('the server refused the connection');
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return say('the host is unreachable');
  if (code === 'ETIMEDOUT') return say('the connection timed out');
  // Anything else in the door's words too: a library's text can carry advice
  // meant for whoever runs Node, not for the model reading the result.
  return say('the connection failed', code || 'unknown error');
}

/** Verification failures that mean "no root this process trusts vouches for it". */
const UNTRUSTED = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_CHAIN_TOO_LONG',
  'INVALID_CA',
]);

/**
 * A Node stream as a web `ReadableStream`, by hand. `Readable.toWeb` was the
 * bug: dropping its stream while data was still arriving threw
 * `ERR_INVALID_STATE` from inside the adapter's `data` listener, outside any
 * promise — the service died on the first 404 page it did not read (review).
 *
 * Why no ordering can throw: every call on the controller sits behind one
 * `done` flag *and* a try/catch, and `done` is set before the controller is
 * closed, errored, or the stream cancelled — so a `data`, `end`, `error` or
 * `close` that arrives after any of those (including the ones `destroy()`
 * itself provokes) touches nothing. `cancel` sets `done` first, then destroys
 * the Node side, and returns nothing that could reject; the Node side's
 * `error` always has a listener, so destroying it with or without a reason
 * never becomes an uncaught error. Pull-based: the Node side is paused
 * whenever the web side has a chunk waiting, so nothing is read ahead of the
 * reader beyond one chunk.
 */
function webBody(node: Readable): ReadableStream<Uint8Array> {
  let done = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const finish = (how: () => void): void => {
    if (done) return;
    done = true;
    try {
      how();
    } catch {
      // Already closed or errored by the platform: nothing left to tell.
    }
  };
  node.on('data', (chunk: Buffer) => {
    if (done) return;
    try {
      controller.enqueue(chunk);
      if ((controller.desiredSize ?? 0) <= 0) node.pause();
    } catch {
      done = true;
      node.destroy();
    }
  });
  node.on('end', () => finish(() => controller.close()));
  node.on('error', (e) => finish(() => controller.error(e)));
  node.on('close', () =>
    finish(() => controller.error(new Error('the body ended before it was complete'))),
  );
  node.pause();
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      pull() {
        if (!done) node.resume();
      },
      cancel() {
        done = true;
        node.destroy();
      },
    },
    { highWaterMark: 1 },
  );
}

/**
 * A body's text, read only as far as anyone will use it: past `maxBytes` of
 * *decoded* body (F.5 rule 6), or past `limitChars` of text, the read stops
 * and the rest is never pulled off the wire — a gzip of zeros costs
 * megabytes, not the gigabyte it decompresses to. UTF-8, BOM dropped, as
 * `Response.text()`. `complete` is false when either ceiling bit.
 */
export async function readText(
  res: Response,
  maxBytes: number,
  limitChars = Infinity,
): Promise<{ text: string; complete: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', complete: true };
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), complete: true };
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      text += decoder.decode(value.subarray(0, value.byteLength - (bytes - maxBytes)));
      await reader.cancel().catch(() => undefined);
      return { text, complete: false };
    }
    text += decoder.decode(value, { stream: true });
    if (text.length > limitChars) {
      await reader.cancel().catch(() => undefined);
      return { text, complete: false };
    }
  }
}

/**
 * Let go of a body nobody will read (F.5 rule 6): the one way every caller
 * drops one. Never throws and never leaves a rejection behind, whatever state
 * the body is in — unread, half read, locked by a reader, already ended or
 * cancelled — and dropping it closes the connection under it.
 */
export function dropBody(res: Response): void {
  try {
    const body = res.body;
    if (body && !body.locked) body.cancel().catch(() => undefined);
  } catch {
    // A body in a state that cannot be cancelled is a body already let go.
  }
}

/** RFC 9110's reason-phrase: what the `Response` constructor will accept. */
const REASON_PHRASE = /^[\t\x20-\x7e\x80-\xff]*$/;

/**
 * An answer as a `Response`, or what made it unreadable. Everything that can
 * refuse a server's bytes — the status range, a header value, the reason
 * phrase — is checked here rather than left to throw from a listener.
 */
export function toResponse(
  res: http.IncomingMessage,
): { response: Response; body: Readable | null } | { unreadable: string } {
  const status = res.statusCode ?? 0;
  if (status === 101) {
    return { unreadable: 'the server switched protocols (101), which was not asked for' };
  }
  if (status < 200 || status > 599) {
    return {
      unreadable: `the server answered with status ${status}, which is not one HTTP has`,
    };
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    try {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) for (const one of v) headers.append(k, one);
    } catch {
      return {
        unreadable: `the server sent a header this client cannot read (${printable(k)})`,
      };
    }
  }
  // The reason phrase is decoration nobody reads; one the constructor would
  // refuse is dropped, as a browser would show the status alone.
  const raw = res.statusMessage ?? '';
  const statusText = REASON_PHRASE.test(raw) ? raw : '';
  const body = NULL_BODY.has(status) ? null : decodedBody(res, headers);
  try {
    const response = new Response(body ? webBody(body) : null, { status, statusText, headers });
    return { response, body };
  } catch (e) {
    body?.destroy();
    return { unreadable: `the server's answer could not be read (${errMessage(e)})` };
  }
}

function printable(text: string): string {
  return text.replace(/[^\x21-\x7e]/g, '?').slice(0, 60);
}

/**
 * The body as the platform `fetch` handed it over: decompressed when every
 * coding named is one it knows (gzip, deflate, br — innermost last), as served
 * otherwise, lenient on a truncated stream as it was. Whatever goes wrong
 * underneath ends the body with a sentence saying what (F.5 rule 6), and a
 * body its reader stops reading closes the connection — so a caller that
 * reads only the first megabytes of a bomb never decompresses the rest.
 */
function decodedBody(res: http.IncomingMessage, headers: Headers): Readable {
  const codings = (headers.get('content-encoding') ?? '')
    .toLowerCase()
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c && c !== 'identity')
    .reverse();
  const known = codings.every((c) => ['gzip', 'x-gzip', 'deflate', 'br'].includes(c));
  const sync = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
  const stages: { coding: string; stream: Transform }[] = known
    ? codings.map((coding) => ({
        coding,
        stream:
          coding === 'br'
            ? zlib.createBrotliDecompress({
                flush: zlib.constants.BROTLI_OPERATION_FLUSH,
                finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
              })
            : coding === 'deflate'
              ? new InflateEither(sync)
              : zlib.createGunzip(sync),
      }))
    : [];
  const out = new PassThrough();
  const end = (message: string): void => {
    if (!out.destroyed) out.destroy(new Error(message));
  };
  let from: Readable = res;
  for (const s of stages) from = from.pipe(s.stream);
  from.pipe(out);

  const cut = 'the connection closed before the whole body arrived';
  res.on('error', () => end(cut));
  res.on('close', () => {
    if (!res.complete) end(cut);
  });
  for (const s of stages) {
    s.stream.on('error', (e: NodeJS.ErrnoException) =>
      end(
        `the body says it is ${s.coding}-encoded but does not decode (${e.message || e.code || 'corrupt data'})`,
      ),
    );
  }
  // However the body ends — read to the end, cancelled at a cap, or failed —
  // the connection and the decoders go with it.
  out.once('close', () => {
    for (const s of stages) s.stream.destroy();
    res.destroy();
  });
  return out;
}

/**
 * `deflate` on the web is zlib-wrapped by the standard and raw by a good many
 * servers; the first byte tells which (a zlib header's low nibble is 8).
 */
class InflateEither extends Transform {
  private inner: zlib.Inflate | zlib.InflateRaw | null = null;
  /**
   * The inflater ends at the end of the deflate stream, not at the end of the
   * body: a server that appends anything (even a CRLF) leaves bytes after it.
   * Those are ignored, as the platform `fetch` ignored them, and a flush that
   * comes after the inner end must finish at once — waiting for an `end`
   * that already fired hung the call until its timeout (review).
   */
  private innerEnded = false;
  private flushed: TransformCallback | null = null;

  constructor(private readonly opts: zlib.ZlibOptions) {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    if (chunk.length === 0 || this.innerEnded) {
      done();
      return;
    }
    if (!this.inner) {
      this.inner =
        (chunk[0]! & 0x0f) === 0x08
          ? zlib.createInflate(this.opts)
          : zlib.createInflateRaw(this.opts);
      this.inner.on('data', (d: Buffer) => this.push(d));
      this.inner.on('error', (e) => this.destroy(e));
      this.inner.on('end', () => {
        this.innerEnded = true;
        const flushed = this.flushed;
        this.flushed = null;
        flushed?.();
      });
    }
    let called = false;
    const once = (): void => {
      if (called) return;
      called = true;
      done();
    };
    this.inner.write(chunk, once);
    // A write that lands after the deflate stream ended may never call back.
    if (this.innerEnded) once();
  }

  override _flush(done: TransformCallback): void {
    if (!this.inner || this.innerEnded) {
      done();
      return;
    }
    this.flushed = done;
    this.inner.end();
  }

  override _destroy(err: Error | null, done: (e: Error | null) => void): void {
    this.inner?.destroy();
    done(err);
  }
}
