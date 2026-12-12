import dns from 'node:dns';
import net from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * The sockets behind the code sandbox's egress proxy (§38.4). `net` is the
 * only module that touches sockets (App. I), so the proxy in `src/code/egress.ts`
 * never opens one: it is handed the connections a listener accepts, and the
 * one function here that connects out, and it decides everything else.
 *
 * One listener shape serves both kinds of client the proxy has: a unix socket
 * a sandbox has bound in (no interface, so no other way to reach it), and a
 * port on the host's loopback for a client that runs beside the service.
 */

/** A connection the proxy reads from and writes to. */
export type EgressConnection = Duplex;

/** An upstream connection, with the byte counts the run's result reports. */
export type UpstreamConnection = Duplex & {
  readonly bytesRead: number;
  readonly bytesWritten: number;
};

export type EgressListenAt =
  /** A socket file; its directory is the caller's to create (0700) and remove. */
  | { kind: 'unix'; path: string }
  /** `127.0.0.1` only — never a wildcard address. 0 picks a free port. */
  | { kind: 'loopback'; port: number };

export interface EgressListener {
  /** The port actually bound, for `loopback`; null for a unix socket. */
  readonly port: number | null;
  /** Stop accepting and destroy every connection still open. */
  close(): Promise<void>;
}

/**
 * Listen, and hand each accepted connection to `onConnection`. Errors on a
 * connection are the handler's to deal with; a connection the handler never
 * touches is still destroyed by `close`.
 */
export function listenEgress(
  at: EgressListenAt,
  onConnection: (conn: EgressConnection) => void,
): Promise<EgressListener | { error: 'listen_failed'; message: string }> {
  const open = new Set<net.Socket>();
  // Half-open: a client that half-closes after its request still reads the
  // answer (§38.4); the proxy decides when a connection is finished.
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    onConnection(socket);
  });
  return new Promise((resolve) => {
    const fail = (e: NodeJS.ErrnoException): void =>
      resolve({ error: 'listen_failed', message: e.code ?? 'error' });
    server.once('error', fail);
    const ready = (): void => {
      server.off('error', fail);
      const addr = server.address();
      resolve({
        port: addr !== null && typeof addr === 'object' ? addr.port : null,
        close: () =>
          new Promise<void>((done) => {
            for (const s of open) s.destroy();
            open.clear();
            server.close(() => done());
          }),
      });
    };
    if (at.kind === 'unix') server.listen(at.path, ready);
    else server.listen(at.port, '127.0.0.1', ready);
  });
}

/**
 * Connect to one address the proxy has already checked (§38.4 step 3) — an
 * address, never a name, so nothing here resolves anything a second time.
 */
export function connectEgress(target: {
  address: string;
  family: 4 | 6;
  port: number;
  timeoutMs: number;
  /** Aborting destroys a connect still in flight (§38.4: nothing outlives its client). */
  signal?: AbortSignal;
}): Promise<UpstreamConnection | { error: 'connect_failed'; message: string }> {
  return new Promise((resolve) => {
    if (target.signal?.aborted) {
      resolve({ error: 'connect_failed', message: 'aborted' });
      return;
    }
    const socket = net.connect({
      host: target.address,
      port: target.port,
      family: target.family,
      // A literal address resolves to itself; this makes "no lookup" a fact
      // rather than a property of the input.
      lookup: (_host, _opts, cb) => cb(null, target.address, target.family),
    });
    const onAbort = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ error: 'connect_failed', message: 'aborted' });
    };
    const timer = setTimeout(() => {
      target.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve({ error: 'connect_failed', message: 'timed out' });
    }, target.timeoutMs);
    target.signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', () => {
      clearTimeout(timer);
      target.signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners('error');
      // From here an error ends in 'close', which is what the proxy listens
      // for; an unheard 'error' would take the service down with it.
      socket.on('error', () => {});
      resolve(socket);
    });
    socket.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      target.signal?.removeEventListener('abort', onAbort);
      resolve({ error: 'connect_failed', message: e.code ?? 'error' });
    });
  });
}

/**
 * Every address a name has, once (§38.4 step 2). The proxy checks each and
 * connects to one of them; nothing resolves the name again.
 */
export async function resolveEgress(
  host: string,
): Promise<
  { address: string; family: 4 | 6 }[] | { error: 'resolve_failed'; message: string }
> {
  try {
    const all = await dns.promises.lookup(host, { all: true, verbatim: true });
    return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
  } catch (e) {
    return { error: 'resolve_failed', message: (e as NodeJS.ErrnoException).code ?? 'error' };
  }
}
