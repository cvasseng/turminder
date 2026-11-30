import fs from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import YAML from 'yaml';
import { errMessage } from './errors.js';
import { log } from './logger.js';
import { nowIso } from './time.js';
import { randomToken } from './ids.js';
import type { Config } from './config.js';
import type { ChannelsDevice } from './config-schemas.js';
import type { DataHome } from './datadir.js';

const l = log('tokens');

/**
 * Device tokens (§24) — the gateway's whole auth story, and the one door
 * `config/channels.yaml` is written through (G.4: the CLI and
 * `setup.token_create` are its only writers, and both come here).
 *
 * **Values are never at rest.** A row stores `token_sha256`; the value exists
 * only in the moment of creation — printed once by the CLI, or carried once by
 * a `token.reveal` frame (§24.2). Nothing here can re-display a token, which
 * is why a lost one is revoke + recreate rather than a recovery flow. That is
 * deliberately stronger than the secret store (§27): a secret gets replayed
 * outward and must be recoverable, a gateway token only ever gets *verified*.
 */

/**
 * What a device may be called (G.4). Exported because both doors that mint a
 * token have to agree — the model's `setup.pair_approve` validates its args
 * against this, and the pairing form's free-text answer is checked against the
 * same thing rather than a second regex that drifts from it.
 */
export const DEVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export const DEVICE_NAME_MAX = 64;

/** The SHA-256 of a token value, hex — what a row actually holds. */
export function tokenSha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Constant-time hash comparison. Both sides are fixed-width SHA-256 hex by
 * construction, so an early length exit leaks nothing about the value — a
 * malformed row is simply not a match.
 */
function sameHash(a: string, b: string): boolean {
  if (a.length !== 64 || b.length !== 64) return false;
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length !== 32 || right.length !== 32) return false;
  return timingSafeEqual(left, right);
}

/**
 * What a device token may do (§24.6). `screen` is the default and is never
 * written — a row without `kind` is one. `voice` is a device that only listens
 * and speaks, and the gateway accepts its token on {@link VOICE_DEVICE_ROUTES}
 * and nowhere else.
 */
export type DeviceKind = 'screen' | 'voice';
export const DEVICE_KINDS: readonly DeviceKind[] = ['screen', 'voice'];

/**
 * The routes a voice token is accepted on (§24.6), as `METHOD /path`. The one
 * list: the HTTP gate refuses a voice token on anything not in it, so a route
 * added later is closed to voice devices without anyone having to remember to
 * close it.
 */
export const VOICE_DEVICE_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/voice',
  'POST /api/speak',
  'GET /api/whoami',
]);

/** Whether a voice token may use this `METHOD /path` (§24.6) — default deny. */
export function voiceDeviceAllowed(route: string): boolean {
  return VOICE_DEVICE_ROUTES.has(route);
}

/** The refusal every other route answers a voice token with (§24.6), as a 403. */
export const VOICE_DEVICE_REFUSAL = {
  error: 'voice_device',
  message:
    'This token belongs to a voice-only device. It can use /api/voice and /api/speak and nothing else.',
} as const;

/** What a listing may show: everything about a device except its token (§24.1). */
export interface DeviceListing {
  device: string;
  label?: string;
  created_at?: string;
  /** Present only for a voice-only device (§24.6, D.1). */
  kind?: 'voice';
}

/**
 * Who a presented token is (§24.6): the device and its kind, or `voice_device`
 * when it is a voice token somewhere a voice token is not accepted. A refusal
 * names no device, so no caller can mistake it for an identity.
 */
export type Authentication =
  { device: string; kind: DeviceKind } | { error: 'voice_device'; message: string };

export interface CreateOptions {
  label?: string;
  /** The run that minted it, for `setup.token_create` provenance (G.4). */
  runId?: string;
  /**
   * Replace an existing row instead of refusing. The CLI's `token create` has
   * always rotated in place — a person at a terminal holding the data dir does
   * not need to be told to revoke first. `setup.token_create` does not set it:
   * the model gets `device_exists` and has to ask (§24.2).
   */
  rotate?: boolean;
  /**
   * The device's kind (§24.6) — only the CLI passes it. Absent on a rotation,
   * the row keeps the kind it had, so a voice device never becomes a screen
   * device by being rotated; absent on a fresh row, it is a screen device.
   */
  kind?: DeviceKind;
}

export type CreateResult =
  | { device: string; label?: string; kind?: 'voice'; token: string }
  | { error: 'device_exists'; message: string };

export class DeviceTokens {
  private readonly listeners = new Set<() => void>();
  private readonly authListeners = new Set<(device: string, kind: DeviceKind) => void>();

  constructor(
    private readonly home: DataHome,
    private readonly config: Config,
  ) {}

  /**
   * Fires whenever the device rows change under this process — revoke, or a
   * rotate that invalidates the value someone is still holding. The gateway
   * subscribes so a revocation reaches a live socket now rather than at its
   * next reconnect (§24.1). A revoke from the CLI is a different process and
   * never gets here; the heartbeat sweep is what catches that one.
   */
  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Fires on every successful `authenticate` — the one place a presented token
   * is verified, for bearer `/api/*` calls and `/ws` upgrades alike. The
   * first-device door (§24.5) listens here, because "a device authenticated"
   * has to mean any route or socket, and one hook cannot miss one the way a
   * hook per route would. Told the device and its kind, never the token. A
   * voice token on a route it may not use is not an authentication (§24.6)
   * and fires nothing.
   */
  onAuthenticated(listener: (device: string, kind: DeviceKind) => void): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  /** Devices and their metadata. Never a value — there is none to return. */
  list(): DeviceListing[] {
    return this.rows().map((row) => ({
      device: row.device,
      ...(row.label ? { label: row.label } : {}),
      ...(row.created_at ? { created_at: row.created_at } : {}),
      ...(row.kind === 'voice' ? { kind: 'voice' as const } : {}),
    }));
  }

  /**
   * The kind of the device this token belongs to, or null when it matches no
   * row (§24.6). No hooks and no log line: the HTTP gate asks this ahead of
   * routing, and the route it lets through authenticates properly afterwards,
   * so this must not count as an authentication or a refusal in its own right.
   */
  kindOf(presented: string): DeviceKind | null {
    const match = this.match(presented);
    return match ? match.kind : null;
  }

  /**
   * Whether some device could approve a pairing (§24.6 item 4): a screen
   * device exists. A voice device approves nothing, so an install whose only
   * device is one is not linked. `/healthz` and the pairing broker both ask
   * this, so the two cannot disagree about it.
   */
  linked(): boolean {
    return this.rows().some((row) => row.kind !== 'voice');
  }

  has(device: string): boolean {
    return this.rows().some((row) => row.device === device);
  }

  /**
   * Whether some device still authenticates with this hash *for a session*.
   * The gateway holds the hash of the token each live socket presented —
   * never the value — and asks this to decide whether that socket is still
   * allowed to exist. A row that has become `voice` counts as gone (§24.6
   * item 8): a voice token opens no session, so one must not keep one open
   * because the row changed under it without a rotation.
   */
  hasHash(hash: string): boolean {
    return this.rows().some((row) => {
      if (row.kind === 'voice') return false;
      const stored = row.token_sha256 ?? (row.token ? tokenSha256(row.token) : '');
      return sameHash(hash, stored);
    });
  }

  /**
   * The device a presented token authenticates as, or null — for callers with
   * no route to speak of. A voice token is refused here (§24.6: default deny),
   * which is null to these callers; `verify` is how a route says it takes one.
   */
  authenticate(presented: string): string | null {
    const result = this.verify(presented, { voiceAllowed: false });
    return result && !('error' in result) ? result.device : null;
  }

  /**
   * Verify a presented token for a caller that knows whether a voice token is
   * welcome where it stands (§24.6). Every row is compared — no early exit on
   * the first match — so the work does not depend on which device is asking.
   * A voice token where it is not allowed is a refusal, not an authentication,
   * and fires no `onAuthenticated` hook.
   */
  verify(presented: string, opts: { voiceAllowed: boolean }): Authentication | null {
    if (!presented) return null;
    const match = this.match(presented);
    // A refusal is the event that costs someone a re-pairing, and until now it
    // left no record, so "the browser keeps asking for a token" could not be
    // told apart from a genuinely revoked one. Say how many devices were loaded
    // when it happened: zero, with devices on disk, is a broken read rather than
    // a bad token. Never the token, never its hash.
    if (match === null) {
      l.warn({ devices_loaded: this.rows().length }, 'token not recognised');
      return null;
    }
    const { device, kind } = match;
    if (kind === 'voice' && !opts.voiceAllowed) {
      return { ...VOICE_DEVICE_REFUSAL };
    }
    // Hooks never fail an authentication (§24.5): a valid token refused — a
    // 500, or a throw out of the synchronous ws upgrade — because some
    // bookkeeping write failed is the worse outcome.
    for (const listener of this.authListeners) {
      try {
        listener(device, kind);
      } catch (e) {
        l.warn({ device, err: errMessage(e) }, 'authentication hook failed');
      }
    }
    return { device, kind };
  }

  /** The row a token matches, compared against every row with no early exit. */
  private match(presented: string): { device: string; kind: DeviceKind } | null {
    if (!presented) return null;
    const offered = tokenSha256(presented);
    let found: { device: string; kind: DeviceKind } | null = null;
    for (const row of this.rows()) {
      const stored = row.token_sha256 ?? (row.token ? tokenSha256(row.token) : '');
      if (sameHash(offered, stored)) {
        found = { device: row.device, kind: row.kind === 'voice' ? 'voice' : 'screen' };
      }
    }
    return found;
  }

  create(device: string, opts: CreateOptions = {}): CreateResult {
    const rows = this.rows();
    if (!opts.rotate && rows.some((r) => r.device === device)) {
      return {
        error: 'device_exists',
        message: `a device named ${device} already has a token — revoke it first, or pick another name`,
      };
    }
    const token = randomToken(32);
    // Rotation keeps the kind unless the caller names one (§24.6); a screen
    // device is never written with a `kind` key at all.
    const previous = rows.find((r) => r.device === device);
    const kind: DeviceKind = opts.kind ?? (previous?.kind === 'voice' ? 'voice' : 'screen');
    const row: ChannelsDevice = {
      device,
      token_sha256: tokenSha256(token),
      ...(opts.label ? { label: opts.label } : {}),
      created_at: nowIso(),
      ...(opts.runId ? { created_by_run: opts.runId } : {}),
      ...(kind === 'voice' ? { kind: 'voice' as const } : {}),
    };
    this.write(
      [...rows.filter((r) => r.device !== device), row],
      `config: token for device ${device}`,
    );
    return {
      device,
      ...(opts.label ? { label: opts.label } : {}),
      ...(kind === 'voice' ? { kind: 'voice' as const } : {}),
      token,
    };
  }

  /** Remove a device's row. False when there was nothing to remove. */
  revoke(device: string): boolean {
    const rows = this.rows();
    const kept = rows.filter((r) => r.device !== device);
    if (kept.length === rows.length) return false;
    this.write(kept, `config: revoke device ${device}`);
    return true;
  }

  /**
   * Fold pre-§24 plaintext `token:` rows into hashes, in place (G.4). Called
   * once at boot: an install that predates hash-at-rest starts clean, keeps
   * authenticating the tokens its devices already hold, and never writes the
   * plaintext again. Returns the devices it rewrote.
   */
  healLegacy(): string[] {
    const rows = this.rows();
    const legacy = rows.filter((r) => r.token !== undefined);
    if (!legacy.length) return [];
    const healed = rows.map((row) => {
      if (row.token === undefined) return row;
      const { token, ...rest } = row;
      return { ...rest, token_sha256: row.token_sha256 ?? tokenSha256(token) };
    });
    this.write(healed, 'config: hash device tokens at rest (§24)');
    const devices = legacy.map((r) => r.device);
    l.info({ devices }, 'hashed legacy plaintext device tokens');
    return devices;
  }

  private rows(): ChannelsDevice[] {
    return this.config.channels().devices;
  }

  private write(devices: ChannelsDevice[], message: string): void {
    // Temp file + rename, never an in-place write. `writeFileSync` truncates
    // first, and `authenticate()` re-reads this file on every request, so a
    // check landing in that window saw an empty file, which parses as no
    // devices at all. It then answered 401 to a working token, and a 401 is
    // the one answer that makes a browser throw its token away (§24.4). A
    // rename is atomic on one filesystem: a reader sees the old file or the
    // new one, never neither.
    const target = this.home.path('config', 'channels.yaml');
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, YAML.stringify({ devices }), 'utf8');
    fs.renameSync(tmp, target);
    this.home.git.commit(message, ['config/channels.yaml']);
    for (const listener of this.listeners) listener();
  }
}
