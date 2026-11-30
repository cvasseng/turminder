import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { log } from '../core/logger.js';
import { errMessage } from '../core/errors.js';
import { tokenSha256, VOICE_DEVICE_REFUSAL } from '../core/tokens.js';
import { toCallFrame } from '../model/feed.js';
import type { Service } from '../service.js';
import { ChannelSession } from './session.js';

const l = log('ws');

interface Connection {
  socket: WebSocket;
  session: ChannelSession;
  missedPongs: number;
  /**
   * SHA-256 of the token this socket presented at upgrade (§24). The hash, not
   * the value — the same thing the config holds — so a revoked or rotated
   * token can be recognised on a connection that is already open.
   */
  tokenHash: string;
}

/**
 * The WS half of the channel protocol (App. D): sockets, auth on upgrade, and
 * heartbeats. The frames themselves are handled by ChannelSession, which the
 * bundled daemon drives over an in-process pipe instead (App. D.4).
 */
export class WsGateway {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly connections = new Set<Connection>();
  private heartbeat: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly service: Service) {}

  attach(server: HttpServer): void {
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
    // The live-session half of §19.1's rule: does this device have a session
    // that declared `forms` right now.
    this.service.forms.setSurface({
      deviceHasForms: (device) =>
        [...this.connections].some(
          (c) => c.session.device === device && c.session.can('forms'),
        ),
    });
    this.unsubscribe = this.service.chat.onStream({
      delta: (e) =>
        this.broadcast('chat', 'chat.delta', {
          conversation_id: e.conversationId,
          run_id: e.runId,
          text: e.text,
        }),
      retract: (e) =>
        this.broadcast('chat', 'chat.retract', {
          conversation_id: e.conversationId,
          run_id: e.runId,
        }),
      activity: (e) =>
        this.broadcast('chat', 'chat.activity', {
          conversation_id: e.conversationId,
          run_id: e.runId,
          activity: e.activity,
        }),
      done: (e) =>
        this.broadcast('chat', 'chat.done', {
          conversation_id: e.conversationId,
          run_id: e.runId,
          turn_seq: e.turnSeq,
        }),
      failed: (e) =>
        this.broadcast('chat', 'chat.error', {
          conversation_id: e.conversationId,
          message: e.message,
        }),
      closed: (e) =>
        this.broadcast('chat', 'conversation.closed', {
          conversation_id: e.conversationId,
        }),
      usage: (e) =>
        this.broadcast('chat', 'chat.usage', {
          conversation_id: e.conversationId,
          run_id: e.runId,
          model: e.model,
          turns: e.turns,
          context_used: e.contextUsed,
          prompt_evaluated: e.promptEvaluated,
          billed_with_timings: e.billedWithTimings,
          tokens_in: e.tokensIn,
          tokens_out: e.tokensOut,
          context_size: e.contextSize,
          conversation_tokens_in: e.conversationTokensIn,
          conversation_tokens_out: e.conversationTokensOut,
          cost: e.cost,
          duration_ms: e.durationMs,
          queue_wait_ms: e.queueWaitMs,
        }),
      titled: (e) =>
        this.broadcast('chat', 'conversation.titled', {
          conversation_id: e.conversationId,
          title: e.title,
        }),
      deleted: (e) =>
        this.broadcast('chat', 'conversation.deleted', {
          conversation_id: e.conversationId,
          turns: e.turns,
        }),
      mode: (e) =>
        this.broadcast('chat', 'conversation.mode', {
          conversation_id: e.conversationId,
          mode: e.mode,
        }),
      // Device-targeted, not a broadcast (App. D.2 `voice.said`): the words
      // belong to the one device that is speaking them.
      voiceSaid: (e) => {
        const owner = this.service.repos.conversations.get(e.conversationId)?.voice_device;
        if (!owner) return;
        this.sendToDevice(owner, 'voice', 'voice.said', {
          conversation_id: e.conversationId,
          run_id: e.runId,
          seq: e.seq,
          kind: e.kind,
          text: e.text,
          audio_offset_ms: e.audioOffsetMs,
          audio_ms: e.audioMs,
        });
      },
    });

    // The file panel refreshes on anything the store or the watcher changed.
    const unsubscribeFiles = this.service.fileEvents.subscribe((e) =>
      this.broadcast('files', 'files.changed', { path: e.path, change: e.change }),
    );
    // An embed the assistant just edited is stale in every chat showing it.
    const unsubscribeEmbeds = this.service.embedEvents.subscribe((e) =>
      this.broadcast('chat', 'embed.changed', { embed_id: e.embedId }),
    );
    // Where each event is in its lifecycle (§4.2.1) — push, like chat.activity,
    // because a panel that has to be refreshed to be true is not a live window.
    const unsubscribeEvents = this.service.eventFeed.subscribe((row) =>
      this.broadcast('chat', 'event.status', { ...row }),
    );
    // One row per model call, live (§10.8) — same shape as the activity feed.
    const unsubscribeCalls = this.service.callFeed.subscribe((row) =>
      this.broadcast('chat', 'call.made', { ...toCallFrame(row) }),
    );
    // Revocation bites now, not at the next reconnect (§24.1).
    const unsubscribeTokens = this.service.app.tokens.onChanged(() => this.dropRevoked());
    const unsubscribeChat = this.unsubscribe;
    this.unsubscribe = () => {
      unsubscribeChat?.();
      this.service.forms.setSurface({ deviceHasForms: () => true });
      unsubscribeFiles();
      unsubscribeEmbeds();
      unsubscribeEvents();
      unsubscribeCalls();
      unsubscribeTokens();
    };

    const intervalS = this.service.app.config.settings.wsHeartbeatS;
    this.heartbeat = setInterval(() => this.sweep(), intervalS * 1000);
    this.heartbeat.unref?.();
  }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.unsubscribe?.();
    for (const c of this.connections) {
      c.session.detach();
      c.socket.close(1001, 'server shutting down');
    }
    this.connections.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return;
    // Token auth on the upgrade (App. D): browsers cannot set headers here. A
    // voice token opens no session (§24.6) — that is what keeps it from
    // answering a confirm or approving a pairing — and is refused 403, never
    // 401, because a 401 tells a client its token is dead (§24.4).
    const token = url.searchParams.get('token') ?? '';
    const auth = token ? this.service.app.tokens.verify(token, { voiceAllowed: false }) : null;
    if (auth && 'error' in auth) {
      l.warn(
        { ip: req.socket.remoteAddress },
        `ws upgrade rejected: ${VOICE_DEVICE_REFUSAL.error}`,
      );
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const device = auth?.device ?? null;
    if (!device) {
      l.warn({ ip: req.socket.remoteAddress }, 'ws upgrade rejected: bad token');
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const tokenHash = tokenSha256(url.searchParams.get('token') ?? '');
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, device, tokenHash));
  }

  private onConnection(socket: WebSocket, device: string, tokenHash: string): void {
    const session = new ChannelSession(this.service, device, {
      send: (frame) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
      },
      close: (code, reason) => socket.close(code, reason),
    });
    const connection: Connection = { socket, session, missedPongs: 0, tokenHash };
    this.connections.add(connection);
    l.info({ device }, 'channel connected');

    socket.on('pong', () => {
      connection.missedPongs = 0;
    });
    socket.on('message', (raw) => void session.handleRaw(raw.toString()));
    socket.on('close', () => {
      session.detach();
      this.connections.delete(connection);
      l.info({ device }, 'channel disconnected');
    });
    socket.on('error', (e) => l.warn({ device, err: errMessage(e) }, 'channel error'));
  }

  private broadcast(capability: string, type: string, payload: Record<string, unknown>): void {
    for (const c of this.connections) {
      if (c.session.can(capability)) c.session.send(type, payload);
    }
  }

  /** Like `broadcast`, but only to one device's sessions. Transient: never outboxed. */
  private sendToDevice(
    device: string,
    capability: string,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    for (const c of this.connections) {
      if (c.session.device === device && c.session.can(capability)) {
        c.session.send(type, payload);
      }
    }
  }

  /**
   * Close every socket whose token no longer authenticates — revoked, or
   * rotated out from under it (§24.1), or whose row has become a voice device
   * (§24.6 item 8: a voice token opens no session, so it keeps none). Driven by the store's change
   * notification for in-process revocations, and by the heartbeat for
   * everything else: a `turminder token revoke` in another terminal is a
   * different process, and one heartbeat is the interval it takes to bite.
   */
  private dropRevoked(): void {
    for (const c of [...this.connections]) {
      if (this.service.app.tokens.hasHash(c.tokenHash)) continue;
      l.warn({ device: c.session.device }, 'device token revoked, closing channel');
      c.session.send('error', { code: 'auth_failed', message: 'device token revoked' });
      c.session.detach();
      c.socket.close(4401, 'token revoked');
      this.connections.delete(c);
    }
  }

  /** Heartbeat: ping everyone; two missed pongs and the socket is gone (App. A). */
  private sweep(): void {
    this.dropRevoked();
    const limit = this.service.app.config.settings.wsMissLimit;
    for (const c of [...this.connections]) {
      if (c.missedPongs >= limit) {
        l.warn({ device: c.session.device }, 'channel missed heartbeats, closing');
        c.session.detach();
        c.socket.terminate();
        this.connections.delete(c);
        continue;
      }
      c.missedPongs += 1;
      try {
        c.socket.ping();
      } catch {
        c.session.detach();
        this.connections.delete(c);
      }
    }
  }
}
