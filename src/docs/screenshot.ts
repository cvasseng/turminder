import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Frame, Page, Request as PwRequest } from 'playwright-core';
import { classifyAddress, type AddressClass } from '../core/addresses.js';
import { errMessage } from '../core/errors.js';
import { log } from '../core/logger.js';
import { lookupOnPath, type SystoolMissing, type SystoolRegistry } from '../core/systools.js';
import {
  EgressProxy,
  type Connector,
  type EgressPolicy,
  type Resolver,
} from '../code/egress.js';
import type {
  EgressConnection,
  EgressListenAt,
  EgressListener,
} from '../net/egress-listener.js';

const l = log('docs:screenshot');

/* ── App. A ─────────────────────────────────────────────────────────────── */

/** One `web.screenshot`, from asking for its turn to the last byte (§23.7). */
export const SCREENSHOT_TIMEOUT_S = 30;
/** The tallest full-page capture (§23.7). */
export const SCREENSHOT_MAX_HEIGHT_PX = 16384;
/** The most pixels one picture may have, in millions (§23.7). */
export const SCREENSHOT_MAX_MEGAPIXELS = 20;
/** The largest picture that is saved, in MB (§23.7). */
export const SCREENSHOT_MAX_MB = 20;
/** Captures running at once; the rest wait their turn (§23.7). */
export const SCREENSHOT_MAX_CONCURRENT = 1;
/** `title` and `final_url` in a result, each (§23.7). */
export const SCREENSHOT_TEXT_MAX_CHARS = 300;

/** The sockets the proxy runs on; `net` owns them and the service hands them in. */
export interface ShotSockets {
  listen: (
    at: EgressListenAt,
    onConnection: (conn: EgressConnection) => void,
  ) => Promise<EgressListener | { error: 'listen_failed'; message: string }>;
  connect: Connector;
  /** Every host but the target is resolved here, once per call (§38.4). */
  resolve: Resolver;
}

export interface ShotTarget {
  /** As the proxy sees it: lower-case, an IPv6 literal without brackets. */
  host: string;
  /** The port of the page's own origin. */
  port: number;
  /** The addresses the tool's own check judged — the proxy uses exactly these. */
  addresses: { address: string; family: 4 | 6 }[];
  /** The URL policy allowed this host to be on the owner's network (§23.7). */
  mayBePrivate: boolean;
}

export interface ShotRequest {
  url: string;
  target: ShotTarget;
  width: number;
  height: number;
  fullPage: boolean;
  waitMs: number;
  signal?: AbortSignal;
}

export interface Shot {
  png: Buffer;
  width: number;
  height: number;
  finalUrl: string;
  title: string;
}

export type ShotFailure = {
  error: 'screenshot_failed' | 'timeout' | 'too_large';
  message: string;
};

export interface ShooterDeps {
  systools: SystoolRegistry;
  sockets: ShotSockets;
  /** `classifyAddress` in production; a test lets its loopback fakes stand in. */
  classify?: (address: string) => AddressClass;
  /** App. A, each replaceable by a test: */
  timeoutMs?: number;
  maxHeightPx?: number;
  maxMegapixels?: number;
  maxMb?: number;
  maxConcurrent?: number;
  /** Told each time a browser is about to be launched — tests count them. */
  onLaunch?: () => void;
}

/**
 * Who the browser may reach (§23.7), as the egress proxy's policy. The target
 * host may be on the owner's network exactly when the URL policy allowed it;
 * every other host may be public only. The proxy's own address check keeps
 * loopback, metadata, link-local, multicast and the rest out whatever this
 * says — the target included.
 *
 * Ports: the target's own origin port, and 80 and 443 for every host — what a
 * page's links, assets and redirects use. A page on the owner's network may
 * not use the browser to knock on its host's other ports, and a public page
 * gets nothing a browser on the web would not.
 */
export function screenshotPolicy(
  target: Pick<ShotTarget, 'host' | 'port' | 'mayBePrivate'>,
): EgressPolicy {
  return (req) => {
    const own = req.host === target.host;
    const portOk = req.port === 80 || req.port === 443 || (own && req.port === target.port);
    if (!portOk) return { allow: false };
    return { allow: true, allowPrivate: own && target.mayBePrivate };
  };
}

/**
 * `--disable-features` as Chromium reads it: one switch, the last one wins. So
 * the list `playwright-core` 1.65.1 passes is repeated here whole, and ours
 * follows it — a second switch with only ours would silently switch theirs
 * back on (observed: `clients2.google.com` and `www.google.com` came back).
 * The live test reads the browser's real command line and fails when an
 * upgrade changes their list.
 */
const PLAYWRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'HttpsUpgrades',
  'HttpsFirstBalancedModeAutoEnable',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'TcpPortRandomizationWin',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'PreconnectToSearch',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
];

/** Reporting to Chromium's maker that a flag can switch off (§23.7). */
const REPORTING_DISABLED_FEATURES = [
  // Sends the shape of every form the page has to content-autofill.googleapis.com.
  'AutofillServerCommunication',
  'OptimizationGuideModelDownloading',
  'OptimizationHintsFetching',
  'OptimizationTargetPrediction',
  'Translate',
  'CertificateTransparencyComponentUpdater',
];

/**
 * The switches beyond what `playwright-core` already passes (its own set
 * carries §23.4's `--disable-background-networking`, `--disable-extensions`
 * and `--no-first-run`). Each one closes a way out that does not go through
 * the proxy; the live tests try every one of them.
 */
export function chromiumArgs(proxyPort: number): string[] {
  return [
    '--headless=new',
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    // Chromium bypasses a proxy for loopback by default; `<-loopback>` takes
    // that implicit rule away and leaves the list empty.
    '--proxy-bypass-list=<-loopback>',
    // WebRTC sends UDP straight past an HTTP proxy (a STUN request reached a
    // local socket without this, observed on 153).
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    // QUIC and WebTransport are UDP: no HTTP proxy carries them.
    '--disable-quic',
    // The browser resolves no name itself: everything proxied names its host
    // to the proxy, and a connection that tried to go direct finds nothing.
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--dns-prefetch-disable',
    `--disable-features=${[...PLAYWRIGHT_DISABLED_FEATURES, ...REPORTING_DISABLED_FEATURES].join(',')}`,
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--no-pings',
  ];
}

/**
 * The browser's whole environment (§23.7): nothing of the service's — its
 * secrets and tokens live there — only what Chromium needs to run, with its
 * home, config and cache inside the throwaway profile.
 */
export function chromiumEnv(profile: string, executablePath: string): Record<string, string> {
  return {
    PATH: [path.dirname(executablePath), '/usr/local/bin', '/usr/bin', '/bin'].join(
      path.delimiter,
    ),
    HOME: path.join(profile, 'home'),
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    XDG_CONFIG_HOME: path.join(profile, 'config'),
    XDG_CACHE_HOME: path.join(profile, 'cache'),
  };
}

/** One capture at a time (`screenshot_max_concurrent`); the rest queue in order. */
class Turns {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly max: () => number) {}

  /**
   * A turn, and a way to give up the wait for one: a waiter whose call ended
   * leaves the queue, and a turn granted to it in the same instant is handed
   * straight on.
   */
  take(): { granted: Promise<void>; cancel: () => void } {
    if (this.active < this.max()) {
      this.active += 1;
      return { granted: Promise.resolve(), cancel: () => this.release() };
    }
    let wake!: () => void;
    let got = false;
    const granted = new Promise<void>((resolve) => {
      wake = () => {
        got = true;
        resolve();
      };
    });
    this.waiting.push(wake);
    return {
      granted,
      cancel: () => {
        const i = this.waiting.indexOf(wake);
        if (i >= 0) this.waiting.splice(i, 1);
        else if (got) this.release();
      },
    };
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }
}

/**
 * A page as a picture (§23.7): headless Chromium driven by `playwright-core`,
 * every request it makes sent through an egress proxy opened for this one
 * call, a profile that exists for this one call, one capture at a time, and
 * nothing left running whichever way the call ends.
 */
export class ChromiumShooter {
  private readonly turns: Turns;

  constructor(private readonly deps: ShooterDeps) {
    this.turns = new Turns(() => deps.maxConcurrent ?? SCREENSHOT_MAX_CONCURRENT);
  }

  /** Absent chromium is an honest refusal with an install hint (§23.1). */
  available(): SystoolMissing | null {
    return this.deps.systools.missing('chromium');
  }

  async capture(req: ShotRequest): Promise<Shot | ShotFailure | SystoolMissing> {
    const missing = this.available();
    if (missing) return missing;
    // `playwright-core` takes a file, not a name to look up the way `execFile`
    // does; the registry's answer is walked across PATH the registry's way.
    const command = this.deps.systools.command('chromium')!;
    const executablePath = lookupOnPath(command);
    if (!executablePath) {
      return {
        error: 'screenshot_failed',
        message: 'chromium was found but is not a file this process can run',
      };
    }
    const timeoutMs = this.deps.timeoutMs ?? SCREENSHOT_TIMEOUT_S * 1000;
    // The clock starts now: waiting for a turn is part of the call's time.
    const clock = new Deadline(timeoutMs, req.signal);
    const turn = this.turns.take();
    try {
      await clock.race(turn.granted);
    } catch (e) {
      clock.clear();
      turn.cancel();
      return clockFailure(e, req.target.host, timeoutMs);
    }
    try {
      return await this.inTurn(req, executablePath, clock, timeoutMs);
    } finally {
      clock.clear();
      turn.cancel();
    }
  }

  private async inTurn(
    req: ShotRequest,
    executablePath: string,
    clock: Deadline,
    timeoutMs: number,
  ): Promise<Shot | ShotFailure> {
    const target = req.target;
    const proxy = new EgressProxy({
      policy: screenshotPolicy(target),
      // The proxy's own reading of addresses: loopback never passes, for the
      // target as for everything else (§23.7 "Never the machine itself").
      classify: this.deps.classify ?? classifyAddress,
      // The target is the answer the tool judged, not a second lookup that
      // could say something else (F.5 rule 3).
      resolve: async (host) =>
        host === target.host ? target.addresses : this.deps.sockets.resolve(host),
      connect: this.deps.sockets.connect,
      refusal: (host) => `turminder: a screenshot may not reach ${host}`,
    });
    const listener = await this.deps.sockets.listen({ kind: 'loopback', port: 0 }, (c) =>
      proxy.handle(c),
    );
    if ('error' in listener || listener.port === null) {
      proxy.close();
      return {
        error: 'screenshot_failed',
        message: 'the screenshot proxy could not be opened, so no browser was started',
      };
    }

    // A throwaway profile per call (§23.7): no cookie, storage or cache outlives
    // it, and the browser's home, config and cache are inside it too.
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), PROFILE_PREFIX));
    let launching: Promise<BrowserContext> | null = null;
    let context: BrowserContext | null = null;
    try {
      const { chromium } = await import('playwright-core');
      this.deps.onLaunch?.();
      launching = chromium.launchPersistentContext(profile, {
        executablePath,
        headless: true,
        // Chromium's own sandbox stays on (§23.7): `--no-sandbox` is never used.
        chromiumSandbox: true,
        args: chromiumArgs(listener.port),
        env: chromiumEnv(profile, executablePath),
        // The service owns its signals; the browser goes when this call ends.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        timeout: timeoutMs,
        viewport: { width: req.width, height: req.height },
        deviceScaleFactor: 1,
        acceptDownloads: false,
      });
      context = await clock.race(launching);
      const page = context.pages()[0] ?? (await clock.race(context.newPage()));
      page.setDefaultTimeout(0);
      page.setDefaultNavigationTimeout(0);
      const navigations = watchNavigations(page);

      let navError: string | null = null;
      try {
        await clock.race(page.goto(req.url, { waitUntil: 'load' }));
      } catch (e) {
        if (e instanceof DeadlinePassed) throw e;
        navError = errMessage(e);
      }
      if (navError !== null) return loadFailure(navError, proxy, target.host);
      if (req.waitMs > 0) await clock.race(sleep(req.waitMs));

      // Where the page ended up (§23.7): after any navigation still in flight
      // has settled, against the page's own address — and again after the
      // picture, because a page can move between the check and the capture.
      await clock.race(settle(page, navigations));
      const before = ownPage(page.url(), proxy, target.host);
      if ('error' in before) return before;
      // From here the page must stay where it is (§23.7). Chromium answers a
      // capture or an evaluation that a main-frame navigation overtakes by
      // failing it, or — observed under load — by never answering at all, so
      // every step races the page moving, and a move ends the call at once.
      const moving = watchMove(page, before.origin);
      try {
        const maxHeight = Math.min(
          this.deps.maxHeightPx ?? SCREENSHOT_MAX_HEIGHT_PX,
          Math.floor(
            ((this.deps.maxMegapixels ?? SCREENSHOT_MAX_MEGAPIXELS) * 1_000_000) / req.width,
          ),
        );
        let clipHeight = Math.min(req.height, maxHeight);
        if (req.fullPage) {
          const measured: unknown = await clock.race(
            // A string, because it runs in the page and this build has no DOM types.
            moving.race(page.evaluate<unknown>(SCROLL_HEIGHT)),
          );
          // The page answered this, so it is a number to clamp, not a fact.
          const n = typeof measured === 'number' && Number.isFinite(measured) ? measured : 0;
          clipHeight = Math.min(Math.max(Math.round(n), 1), maxHeight);
        }
        const png = await clock.race(
          moving.race(
            page.screenshot({
              type: 'png',
              fullPage: req.fullPage,
              clip: { x: 0, y: 0, width: req.width, height: clipHeight },
              animations: 'disabled',
              timeout: 0,
            }),
          ),
        );
        const title = await clock.race(moving.race(page.title()));
        const after = ownPage(page.url(), proxy, target.host);
        if ('error' in after) return after;
        if (after.origin !== before.origin) return movedFailure(before.shown, after.shown);
        const maxMb = this.deps.maxMb ?? SCREENSHOT_MAX_MB;
        if (png.length > maxMb * 1024 * 1024) {
          return {
            error: 'too_large',
            message: `the picture came to ${(png.length / 1024 / 1024).toFixed(1)} MB and the ceiling is ${maxMb} MB — nothing was saved; a smaller width, or not the full page, makes a smaller one`,
          };
        }
        const size = pngSize(png);
        return {
          png,
          width: size?.width ?? req.width,
          height: size?.height ?? clipHeight,
          finalUrl: page.url(),
          title: typeof title === 'string' ? title : '',
        };
      } catch (e) {
        if (e instanceof DeadlinePassed) throw e;
        // A step that failed because the page went somewhere is the page
        // moving, whichever of the two Chromium reported first.
        const to = moving.to() ?? movedTo(page.url(), before.origin);
        if (to !== null) return movedFailure(before.shown, to);
        throw e;
      } finally {
        moving.off();
      }
    } catch (e) {
      if (e instanceof DeadlinePassed) return clockFailure(e, target.host, timeoutMs);
      l.warn({ err: errMessage(e) }, 'screenshot failed');
      return {
        error: 'screenshot_failed',
        message: 'the browser failed before the page was captured',
      };
    } finally {
      await shutDown(context ?? (await settled(launching)), timeoutMs);
      killLeftovers(profile);
      await listener.close();
      proxy.close();
      fs.rmSync(profile, { recursive: true, force: true });
    }
  }
}

const PROFILE_PREFIX = 'turminder-shot-';
/** What `mkdtemp` makes of the prefix: six more characters, nothing else. */
const PROFILE_NAME = /^turminder-shot-[A-Za-z0-9]{6}$/;

/**
 * Profiles a service killed mid-capture left behind (§23.7), removed at
 * start. Only directories with exactly the name a capture makes, owned by
 * this user, looked at with `lstat` so a link is never followed — and none a
 * running browser still names or that is younger than one capture may take,
 * so another service sharing the temp directory keeps its capture.
 */
export function sweepScreenshotProfiles(dir: string = os.tmpdir()): number {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => PROFILE_NAME.test(n));
  } catch {
    return 0;
  }
  if (!names.length) return 0;
  const inUse = browserCommandLines();
  const uid = process.getuid?.();
  let removed = 0;
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (uid !== undefined && st.uid !== uid) continue;
      // Younger than one capture may take: possibly a capture of another
      // service sharing this directory, between making it and launching.
      if (Date.now() - st.mtimeMs < SCREENSHOT_TIMEOUT_S * 1000) continue;
      if (inUse.some((cmdline) => cmdline.includes(full))) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Gone, or not ours to remove.
    }
  }
  if (removed) l.info({ removed }, 'removed screenshot profiles left by an earlier run');
  return removed;
}

/** Every process's command line, where `/proc` has them; empty elsewhere. */
function browserCommandLines(): string[] {
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const pid of pids) {
    try {
      out.push(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
    } catch {
      // gone
    }
  }
  return out;
}

function clockFailure(e: unknown, host: string, timeoutMs: number): ShotFailure {
  if (e instanceof DeadlinePassed && !e.stopped) {
    return {
      error: 'timeout',
      message: `the page at ${host} was not captured within ${Math.round(timeoutMs / 1000)}s — nothing was saved`,
    };
  }
  return {
    error: 'screenshot_failed',
    message: 'the call was stopped before the page was captured',
  };
}

/** The page's full scroll height, evaluated in the page. */
const SCROLL_HEIGHT =
  'Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, ' +
  'document.body ? document.body.scrollHeight : 0)';

/* ── the clock ──────────────────────────────────────────────────────────── */

class DeadlinePassed extends Error {
  constructor(readonly stopped: boolean) {
    super(stopped ? 'stopped' : 'deadline passed');
  }
}

/**
 * One deadline for the whole call, and the caller's abort with it. Every wait
 * goes through `race`, so a page that never answers ends the call on time; a
 * promise that loses is still caught, because the browser it belonged to is
 * about to be closed under it and its rejection must not reach the process.
 */
class Deadline {
  private readonly ended: Promise<never>;
  private timer: NodeJS.Timeout | null = null;
  private fire: ((e: DeadlinePassed) => void) | null = null;
  private readonly onAbort = (): void => this.fire?.(new DeadlinePassed(true));

  constructor(
    ms: number,
    private readonly signal?: AbortSignal,
  ) {
    this.ended = new Promise<never>((_resolve, reject) => {
      this.fire = reject;
    });
    this.ended.catch(() => undefined);
    this.timer = setTimeout(() => this.fire?.(new DeadlinePassed(false)), ms);
    if (signal?.aborted) this.onAbort();
    else signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  race<T>(work: Promise<T>): Promise<T> {
    work.catch(() => undefined);
    return Promise.race([work, this.ended]);
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.signal?.removeEventListener('abort', this.onAbort);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A launch that lost the race still has to be closed once it lands. */
async function settled(
  launching: Promise<BrowserContext> | null,
): Promise<BrowserContext | null> {
  if (!launching) return null;
  try {
    return await launching;
  } catch {
    return null;
  }
}

/** Close the browser, giving it no longer than the call itself had. */
async function shutDown(context: BrowserContext | null, graceMs: number): Promise<void> {
  if (!context) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    context.close().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Whatever is still running against this call's profile is killed. Playwright
 * closes the browser it launched; this is the backstop for a close that did
 * not finish, read from `/proc` where there is one. Every chromium process —
 * the crash handler included, its database being inside the profile — names
 * the profile on its command line, and no other process does.
 */
function killLeftovers(profile: string): void {
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return;
  }
  for (const pid of pids) {
    let cmdline: string;
    try {
      cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    } catch {
      continue;
    }
    if (!cmdline.includes(profile)) continue;
    try {
      process.kill(Number(pid), 'SIGKILL');
      l.warn({ pid }, 'killed a browser process the close left behind');
    } catch {
      // Gone already.
    }
  }
}

/* ── words ──────────────────────────────────────────────────────────────── */

/** `host:port`, an IPv6 host in brackets. */
function hostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * The page's own address, if it is a page that may be captured: not an error
 * page, and not a page the proxy answered for itself — a refusal, or a host
 * it could not resolve, reach or relay (§23.7). A refused *part* of a page is
 * not this; only the page's own address is asked about.
 */
function ownPage(
  raw: string,
  proxy: EgressProxy,
  target: string,
): { origin: string; shown: string } | ShotFailure {
  const landed = addressOf(raw);
  if (landed === null) {
    return {
      error: 'screenshot_failed',
      message: `the page at ${target} ended on an error page, not on a page that could be captured; nothing was saved`,
    };
  }
  const shown = hostPort(landed.host, landed.port);
  if (proxy.answeredItself(landed.host, landed.port)) {
    return {
      error: 'screenshot_failed',
      message:
        `the page went to ${shown}, which the screenshot proxy refused or could not reach — ` +
        `only ${target} on its own port, 80 and 443 may be on your network, and every other host must be public; nothing was saved`,
    };
  }
  return { origin: `${landed.scheme}//${shown}`, shown };
}

/** The main frame's navigations still in flight, and a way to wait for none. */
interface Navigations {
  pending: Set<unknown>;
  idle: () => Promise<void>;
}

function watchNavigations(page: Page): Navigations {
  const pending = new Set<unknown>();
  let waiters: (() => void)[] = [];
  const mine = (r: PwRequest): boolean => {
    try {
      return r.isNavigationRequest() && r.frame() === page.mainFrame();
    } catch {
      return false;
    }
  };
  const wakeAll = (): void => {
    const wake = waiters;
    waiters = [];
    for (const w of wake) w();
  };
  const done = (r: PwRequest): void => {
    if (pending.delete(r) && !pending.size) wakeAll();
  };
  page.on('request', (r) => {
    if (mine(r)) pending.add(r);
  });
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  // Reconciled against the page itself, not only the request events: when
  // the main frame has loaded a document, whatever was counted before it has
  // ended one way or another. A lost event cannot hold the call to its
  // deadline, and what is read next is checked anyway — the address now, and
  // any move after it by `watchMove`.
  page.on('load', () => {
    pending.clear();
    wakeAll();
  });
  return {
    pending,
    idle: () =>
      pending.size ? new Promise<void>((resolve) => waiters.push(resolve)) : Promise.resolve(),
  };
}

/**
 * Let a navigation that has started finish, and its page load, before the
 * page's address is read: a redirect or refresh in flight would otherwise be
 * read as the page it is leaving.
 */
async function settle(page: Page, navigations: Navigations): Promise<void> {
  await navigations.idle();
  await page.waitForLoadState('load');
}

class PageMoved extends Error {
  constructor(readonly to: string) {
    super('page moved');
  }
}

function movedFailure(from: string, to: string): ShotFailure {
  return {
    error: 'screenshot_failed',
    message: `the page moved from ${from} to ${to} while it was being captured; nothing was saved`,
  };
}

/** Where a URL is, when that is not `origin`; null when it is the same page's. */
function movedTo(raw: string, origin: string): string | null {
  const a = addressOf(raw);
  if (a === null) return 'an error page';
  const shown = hostPort(a.host, a.port);
  return `${a.scheme}//${shown}` === origin ? null : shown;
}

/**
 * The page leaving: a main-frame navigation request (any address), or the
 * main frame committing a page of another origin. `pushState` and a hash
 * change do neither. `race` rejects with `PageMoved` the moment it happens.
 */
function watchMove(
  page: Page,
  origin: string,
): { race: <T>(work: Promise<T>) => Promise<T>; to: () => string | null; off: () => void } {
  let to: string | null = null;
  let fire: ((e: PageMoved) => void) | null = null;
  const moved = new Promise<never>((_resolve, reject) => {
    fire = reject;
  });
  moved.catch(() => undefined);
  const leave = (where: string): void => {
    if (to !== null) return;
    to = where;
    fire?.(new PageMoved(where));
  };
  const onRequest = (r: PwRequest): void => {
    try {
      if (!r.isNavigationRequest() || r.frame() !== page.mainFrame()) return;
      const a = addressOf(r.url());
      leave(a ? hostPort(a.host, a.port) : 'another page');
    } catch {
      leave('another page');
    }
  };
  const onNavigated = (frame: Frame): void => {
    if (frame !== page.mainFrame()) return;
    const where = movedTo(frame.url(), origin);
    if (where !== null) leave(where);
  };
  page.on('request', onRequest);
  page.on('framenavigated', onNavigated);
  return {
    race: <T>(work: Promise<T>): Promise<T> => {
      work.catch(() => undefined);
      return Promise.race([work, moved]);
    },
    to: () => to,
    off: () => {
      page.off('request', onRequest);
      page.off('framenavigated', onNavigated);
    },
  };
}

/** The page's own address: host and port, or null for an error page. */
function addressOf(raw: string): { scheme: string; host: string; port: number } | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const h = u.hostname.toLowerCase();
    return {
      scheme: u.protocol,
      host: h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
    };
  } catch {
    return null;
  }
}

/**
 * A page that did not load, in this tool's words (F.5 rule 6): the network
 * error's own code is kept because it says which (`ERR_NAME_NOT_RESOLVED`),
 * the library's sentence around it is not. Hosts the proxy refused on the
 * way are named, because a redirect to one is the commonest reason.
 */
function loadFailure(message: string, proxy: EgressProxy, target: string): ShotFailure {
  const refused = proxy.report().denied_hosts.slice(0, 3);
  const code = /net::(ERR_[A-Z_]+)/.exec(message)?.[1];
  const why = code ? ` (${code})` : '';
  const named = refused.length
    ? `; the screenshot proxy refused ${refused.join(', ')} on the way`
    : '';
  return {
    error: 'screenshot_failed',
    message: `the page at ${target} could not be loaded${why}${named}; nothing was saved`,
  };
}

/** Width and height from a PNG's header — what was actually captured. */
export function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}
