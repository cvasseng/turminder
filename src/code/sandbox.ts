import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { errMessage } from '../core/errors.js';
import { log } from '../core/logger.js';
import { lookupOnPath, type SystoolRegistry } from '../core/systools.js';
import {
  CODE_EGRESS_PORT,
  FORWARDER_SCRIPT,
  SANDBOX_EGRESS_SOCKET,
  SANDBOX_NODE,
} from './egress.js';

const l = log('code');

/* ── App. A ─────────────────────────────────────────────────────────────── */

/**
 * The most a call's `timeout_s` may ask for; also the CPU seconds ceiling. It
 * sits under the 120 s every bundled tool call is given (`TOOL_CALL_TIMEOUT_MS`),
 * or a long run would be cut off by the transport and end as `stopped` rather
 * than `timeout`.
 */
export const CODE_TIMEOUT_MAX_S = 100;
/** One file a run writes (`ulimit -f`). */
export const CODE_FILE_MAX_MB = 256;
/** Processes in one run (`ulimit -u`). */
export const CODE_NPROC = 256;
/** The `/tmp` tmpfs. */
export const CODE_TMP_MB = 256;
/** The `/dev/shm` tmpfs: ordinary programs (Python's multiprocessing) expect one. */
export const CODE_SHM_MB = 64;
/** The `files` a call writes before running, in total. */
export const CODE_FILES_ARG_MAX_KB = 256;
/**
 * …and how many keys, and how long one key may be: checked before any key is
 * resolved, because walking thousands of keys, or keys a thousand segments
 * deep, blocks the service before the content cap is ever reached.
 */
export const CODE_FILES_MAX_KEYS = 100;
export const CODE_FILES_KEY_MAX_CHARS = 1024;
/** Workspaces that may exist (§38.1). */
export const CODE_MAX_WORKSPACES = 50;
/** Entries counted before a workspace is called over quota (§38.1). */
export const CODE_WORKSPACE_MAX_ENTRIES = 100_000;
/** Runs at once, across workspaces. */
export const CODE_MAX_CONCURRENT = 2;
/** One `code.export`. */
export const CODE_EXPORT_MAX_MB = 20;

/** The `bwrap` floor (§38.2); the registry enforces it, the message names it. */
export const BWRAP_MIN_VERSION = '0.8.0';

/* ── §38.2 the invocation ───────────────────────────────────────────────── */

/**
 * The wrapper bash runs before the command. The limits and the command arrive
 * as positional arguments — `$5` is the command, passed to an inner bash as one
 * argument — so nothing a model writes is ever spliced into this string. No
 * core files: a process the file-size limit kills would otherwise dump core
 * to whatever handler the host has installed.
 */
export const SANDBOX_WRAPPER =
  'ulimit -c 0 -t "$1" -f "$2" -u "$3" -v "$4"; exec /bin/bash -c "$5"';

/** Host top-level paths that are either links into `/usr` or real dirs. */
export const HOST_ROOTS = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'] as const;
/** What a program needs from `/etc` to find its libraries and trust a certificate. */
export const HOST_ETC = [
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/alternatives',
  '/etc/ld.so.cache',
] as const;

/**
 * The facts about the host the invocation depends on, read once and passed in,
 * so the argument builder is a pure function a test can pin for a merged-`/usr`
 * host and a split one alike.
 */
export interface HostLayout {
  /** Each `HOST_ROOTS` entry that exists, with its link target or null. */
  roots: { path: string; symlinkTarget: string | null }[];
  /** Each `HOST_ETC` entry that exists. */
  etc: string[];
}

export function readHostLayout(): HostLayout {
  const roots: HostLayout['roots'] = [];
  for (const p of HOST_ROOTS) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    roots.push({ path: p, symlinkTarget: st.isSymbolicLink() ? fs.readlinkSync(p) : null });
  }
  const etc = HOST_ETC.filter((p) => fs.existsSync(p));
  return { roots, etc };
}

export interface SandboxLimits {
  /** CPU seconds = the run's timeout (§38.2). */
  cpuS: number;
  /** `ulimit -f` in bash's 1024-byte blocks; 0 over quota (§38.1). */
  fileBlocks: number;
  nproc: number;
  memoryKb: number;
}

export interface SandboxInput {
  workspace: string;
  workspaceAbs: string;
  layout: HostLayout;
  /** Whether the probe found a fresh `/proc` mount allowed here. */
  proc: boolean;
  tmpBytes: number;
  /** The `/dev/shm` tmpfs (`code_shm_mb`). */
  shmBytes: number;
  /** The file store root mounted read-only at `/files`, or null (§38.4 decides). */
  filesRoot: string | null;
  limits: SandboxLimits;
  command: string;
  /**
   * A workspace with granted hosts (§38.4): the proxy's socket and the
   * service's own `node`, bound in read-only, and the forwarder as the
   * sandbox's command. Absent, the invocation is §38.2's, byte for byte.
   */
  egress?: SandboxEgress;
}

export interface SandboxEgress {
  /** The per-run unix socket, in a private (0700) temp directory. */
  socketPath: string;
  /** The service's `node` binary, resolved to a real file. */
  nodePath: string;
}

/** What every client in the sandbox is told the proxy is (§38.4). */
export const SANDBOX_PROXY_URL = `http://127.0.0.1:${CODE_EGRESS_PORT}`;
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const;

/**
 * §38.2, exactly. Everything after `bwrap` in the spec's listing, in order —
 * with §38.4's additions only when `egress` is given.
 */
export function buildBwrapArgs(input: SandboxInput): string[] {
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--setenv',
    'PATH',
    '/usr/local/bin:/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/work',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--setenv',
    'TURMINDER_WORKSPACE',
    input.workspace,
  ];
  if (input.egress) {
    for (const name of PROXY_VARIABLES) args.push('--setenv', name, SANDBOX_PROXY_URL);
  }
  args.push('--ro-bind', '/usr', '/usr');
  for (const root of input.layout.roots) {
    if (root.symlinkTarget !== null) args.push('--symlink', root.symlinkTarget, root.path);
    else args.push('--ro-bind', root.path, root.path);
  }
  for (const p of input.layout.etc) args.push('--ro-bind', p, p);
  // bwrap's /dev is a tmpfs of its own with no size limit: a capped /dev/shm
  // goes in, then /dev is made read-only (not recursively, so /dev/shm stays
  // writable). Device nodes keep working on a read-only mount.
  args.push('--dev', '/dev');
  args.push('--size', String(input.shmBytes), '--tmpfs', '/dev/shm');
  args.push('--remount-ro', '/dev');
  // A fresh mount of the sandbox's own pid namespace, never the host's: that
  // one holds the environment of every process of the same uid (§38.2).
  if (input.proc) args.push('--proc', '/proc');
  args.push('--size', String(input.tmpBytes), '--tmpfs', '/tmp');
  args.push('--bind', input.workspaceAbs, '/work');
  if (input.filesRoot !== null) args.push('--ro-bind', input.filesRoot, '/files');
  if (input.egress) {
    args.push('--ro-bind', input.egress.nodePath, SANDBOX_NODE);
    args.push('--ro-bind', input.egress.socketPath, SANDBOX_EGRESS_SOCKET);
  }
  // The root is bwrap's own tmpfs, with no size limit: left writable, a run
  // could fill memory beside /work and /tmp. Read-only once the binds are in.
  args.push('--remount-ro', '/');
  args.push('--chdir', '/work', '--');
  // The forwarder runs the wrapper as its child; its argv after `--` is the
  // §38.2 command line unchanged.
  if (input.egress) args.push(SANDBOX_NODE, '-e', FORWARDER_SCRIPT, '--');
  args.push(
    '/bin/bash',
    '-c',
    SANDBOX_WRAPPER,
    '_',
    String(input.limits.cpuS),
    String(input.limits.fileBlocks),
    String(input.limits.nproc),
    String(input.limits.memoryKb),
    input.command,
  );
  return args;
}

/* ── §38.2 the probe ────────────────────────────────────────────────────── */

export type SandboxReason = 'bwrap_missing' | 'bwrap_too_old' | 'namespaces_denied';

export type SandboxStatus =
  | { ok: true; command: string; proc: boolean; version?: string }
  | { ok: false; reason: SandboxReason; message: string };

/** The refusal every `code.*` tool returns where the probe failed (§38.2). */
export interface SandboxUnavailable {
  error: 'sandbox_unavailable';
  reason: SandboxReason;
  message: string;
}

const NAMESPACES_HINT =
  'in a container, start it with the seccomp profile from contrib/docker (see Running in a container); on a host, unprivileged user namespaces must be enabled';

export interface SandboxDeps {
  systools: SystoolRegistry;
  /** Injected in tests; the real one reads `/bin`, `/lib*` and `/etc`. */
  layout?: () => HostLayout;
  /** Runs one probe sandbox; true when it exited 0. Injected in tests. */
  tryRun?: (command: string, args: string[]) => boolean;
}

function defaultTryRun(command: string, args: string[]): boolean {
  const r = spawnSync(command, args, {
    stdio: 'ignore',
    timeout: 10_000,
    killSignal: 'SIGKILL',
    env: {},
  });
  return r.status === 0;
}

/**
 * The code sandbox (§38.2): the probe, once per process, and runs. There is no
 * other way to run a command here: where the probe fails, nothing runs.
 */
export class Sandbox {
  private cached: SandboxStatus | null = null;
  private layoutCache: HostLayout | null = null;
  /** Runs in flight, each with the one way to end it early. */
  private readonly active = new Map<ChildProcess, () => void>();

  constructor(private readonly deps: SandboxDeps) {}

  layout(): HostLayout {
    if (!this.layoutCache) this.layoutCache = (this.deps.layout ?? readHostLayout)();
    return this.layoutCache;
  }

  status(): SandboxStatus {
    if (!this.cached) {
      this.cached = this.probe();
      if (this.cached.ok) l.info({ proc: this.cached.proc }, 'code sandbox available');
      else
        l.warn({ reason: this.cached.reason }, 'code sandbox unavailable; code.* will say why');
    }
    return this.cached;
  }

  /** The tool-shaped refusal, or null when runs may start. */
  unavailable(): SandboxUnavailable | null {
    const s = this.status();
    return s.ok ? null : { error: 'sandbox_unavailable', reason: s.reason, message: s.message };
  }

  private probe(): SandboxStatus {
    const tool = this.deps.systools.probe('bwrap');
    if (!tool.ok || !tool.command) {
      if (tool.outdated) {
        return {
          ok: false,
          reason: 'bwrap_too_old',
          message: `the code sandbox cannot start: ${tool.reason ?? 'bubblewrap is too old'} — bubblewrap ${BWRAP_MIN_VERSION} or newer is needed`,
        };
      }
      return {
        ok: false,
        reason: 'bwrap_missing',
        message: 'the code sandbox needs bubblewrap, which was not found — install bubblewrap',
      };
    }
    // Absolute, because bwrap is started with an empty environment (no PATH).
    const command = lookupOnPath(tool.command) ?? tool.command;
    const tryRun = this.deps.tryRun ?? defaultTryRun;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turminder-sandbox-probe-'));
    try {
      const input = (proc: boolean): SandboxInput => ({
        workspace: 'probe',
        workspaceAbs: dir,
        layout: this.layout(),
        proc,
        tmpBytes: CODE_TMP_MB * 1024 * 1024,
        shmBytes: CODE_SHM_MB * 1024 * 1024,
        filesRoot: null,
        limits: { cpuS: 10, fileBlocks: 0, nproc: CODE_NPROC, memoryKb: 512 * 1024 },
        command: '/bin/true',
      });
      let works = false;
      try {
        works = tryRun(command, buildBwrapArgs(input(false)));
      } catch (e) {
        l.warn({ err: errMessage(e) }, 'sandbox probe could not spawn bwrap');
      }
      if (!works) {
        return {
          ok: false,
          reason: 'namespaces_denied',
          message: `bubblewrap is installed but could not build a sandbox — ${NAMESPACES_HINT}`,
        };
      }
      let proc = false;
      try {
        proc = tryRun(command, buildBwrapArgs(input(true)));
      } catch {
        proc = false;
      }
      return {
        ok: true,
        command,
        proc,
        ...(tool.version ? { version: tool.version } : {}),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * One run (§38.2–38.3). Both streams are written whole to the descriptors the
   * caller opened and captured, capped, for the result. The wall clock, the
   * abort signal and `stopAll` all end it the same way: SIGKILL to `bwrap`,
   * the sandbox's pid-1 parent, so everything in its pid namespace dies too.
   */
  run(req: RunRequest): Promise<RunOutcome> {
    const started = Date.now();
    const stdout = new StreamCapture(req.outputMaxChars);
    const stderr = new StreamCapture(req.outputMaxChars);
    return new Promise<RunOutcome>((resolve) => {
      let ended: 'timeout' | 'stopped' | null = null;
      let child: ChildProcess;
      try {
        child = spawn(req.command, req.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          // `--clearenv` empties the command's environment, but bwrap's own
          // copy becomes the sandbox's pid 1, whose `/proc/1/environ` a run
          // can read. So bwrap itself is started with nothing at all.
          env: {},
        });
      } catch (e) {
        resolve({
          outcome: 'failed',
          message: errMessage(e),
          exitCode: null,
          stdout: stdout.result('stdout'),
          stderr: stderr.result('stderr'),
          held: { stdout: stdout.held(), stderr: stderr.held() },
          durationMs: Date.now() - started,
        });
        return;
      }
      const kill = (why: 'timeout' | 'stopped'): void => {
        if (ended === null) ended = why;
        child.kill('SIGKILL');
      };
      this.active.set(child, () => kill('stopped'));
      const timer = setTimeout(() => kill('timeout'), req.timeoutMs);
      const onAbort = (): void => kill('stopped');
      if (req.signal?.aborted) onAbort();
      else req.signal?.addEventListener('abort', onAbort, { once: true });

      const pipe = (
        stream: NodeJS.ReadableStream | null,
        fd: number | null,
        capture: StreamCapture,
      ): void => {
        const decoder = new StringDecoder('utf8');
        // A saved stream is cut off at `code_file_max_mb`, like any file a run
        // writes (§38.3 step 4): the run is not throttled, the file just stops.
        let saved = 0;
        stream?.on('data', (chunk: Buffer) => {
          const room = req.saveMaxBytes - saved;
          if (fd !== null && room > 0) {
            const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
            try {
              fs.writeSync(fd, part);
              saved += part.length;
            } catch (e) {
              l.warn({ err: errMessage(e) }, 'could not save a run stream');
            }
          }
          capture.push(decoder.write(chunk));
        });
        stream?.on('end', () => capture.push(decoder.end()));
      };
      pipe(child.stdout, req.stdoutFd, stdout);
      pipe(child.stderr, req.stderrFd, stderr);
      // A command that never reads its stdin must not fail the run with EPIPE.
      child.stdin?.on('error', () => {});
      if (req.stdin !== undefined) child.stdin?.end(req.stdin);
      else child.stdin?.end();

      let spawnError: string | null = null;
      child.on('error', (e) => {
        spawnError = errMessage(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        this.active.delete(child);
        const base = {
          exitCode: code,
          stdout: stdout.result('stdout'),
          stderr: stderr.result('stderr'),
          held: { stdout: stdout.held(), stderr: stderr.held() },
          durationMs: Date.now() - started,
        };
        if (ended) resolve({ outcome: ended, ...base });
        else if (spawnError !== null)
          resolve({ outcome: 'failed', message: spawnError, ...base });
        else resolve({ outcome: 'exited', ...base });
      });
    });
  }

  /** Service shutdown (§38.2): every run in flight is killed like an abort. */
  stopAll(): void {
    for (const stop of this.active.values()) stop();
  }
}

export interface RunRequest {
  /** The `bwrap` binary the probe accepted. */
  command: string;
  args: string[];
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Where the whole streams go (`/work/.run/*`), opened by the caller. */
  stdoutFd: number | null;
  stderrFd: number | null;
  /** Each saved stream stops here (`code_file_max_mb`). */
  saveMaxBytes: number;
  /**
   * Each stream in the result: the first third and the last two thirds
   * (§38.3). Not a constant: it follows the calling run's result cap
   * (§20.12, `code_output_max_chars`); `code.run` cuts further if escapes
   * would still overrun it. The complete output is in `.run/`, which is what
   * `head`, `tail` and `rg` are for.
   */
  outputMaxChars: number;
}

export interface CapturedStream {
  text: string;
  /** Chars left out of `text`, when it was capped. */
  omitted: number;
}

/**
 * What a capture still holds of one stream: its first chars, its last ones,
 * and how many it saw in all. Enough to cut it again, shorter, without the
 * stream (§20.12) — the whole of it is in `.run/` regardless.
 */
export interface HeldStream {
  head: string;
  tail: string;
  total: number;
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * A held stream as a result carries it, at `keep` chars of output: whole when
 * it fits, else the first third and the last two thirds joined by the line
 * that points at `.run/<name>` (§38.3). `keep` may be anything up to the size
 * the capture held; 0 leaves only that line. A cut never splits a surrogate
 * pair, so a stream may keep one char less than `keep`.
 */
export function renderStream(
  name: 'stdout' | 'stderr',
  held: HeldStream,
  keep: number,
): CapturedStream {
  const contiguous = held.total === held.head.length + held.tail.length;
  if (held.total <= keep && contiguous) return { text: held.head + held.tail, omitted: 0 };
  const h = Math.floor(keep / 3);
  const t = keep - h;
  let head: string;
  let tail: string;
  if (contiguous) {
    const whole = held.head + held.tail;
    head = whole.slice(0, h);
    tail = t > 0 ? whole.slice(whole.length - t) : '';
  } else {
    head = held.head.slice(0, h);
    // `slice(-0)` is the whole string: a zero-sized tail keeps nothing.
    tail = t > 0 ? held.tail.slice(-t) : '';
  }
  // A cut between the halves of a surrogate pair would leave a lone half,
  // which `JSON.stringify` writes as `\udXXX` and a strict parser refuses:
  // each cut backs off by one instead, and the omitted count includes it.
  if (isHighSurrogate(head.charCodeAt(head.length - 1))) head = head.slice(0, -1);
  if (isLowSurrogate(tail.charCodeAt(0))) tail = tail.slice(1);
  const omitted = held.total - head.length - tail.length;
  return {
    text: `${head}\n… [${omitted} chars omitted — the whole output is in .run/${name}: head, tail or rg it] …\n${tail}`,
    omitted,
  };
}

export interface RunOutcome {
  outcome: 'exited' | 'timeout' | 'stopped' | 'failed';
  /** Only on `failed`: why `bwrap` could not be started. */
  message?: string;
  exitCode: number | null;
  stdout: CapturedStream;
  stderr: CapturedStream;
  /** What the captures hold, for cutting the streams again to fit (§20.12). */
  held: { stdout: HeldStream; stderr: HeldStream };
  durationMs: number;
}

/**
 * A stream capped the §38.3 way without holding all of it: the first third is
 * kept as it arrives, the rest as a rolling tail of the last two thirds.
 */
export class StreamCapture {
  private head = '';
  private tail = '';
  private total = 0;
  private readonly headMax: number;
  private readonly tailMax: number;

  constructor(private readonly maxChars: number) {
    this.headMax = Math.floor(maxChars / 3);
    this.tailMax = maxChars - this.headMax;
  }

  push(text: string): void {
    if (!text) return;
    this.total += text.length;
    let rest = text;
    if (this.head.length < this.headMax) {
      const take = rest.slice(0, this.headMax - this.head.length);
      this.head += take;
      rest = rest.slice(take.length);
    }
    if (!rest) return;
    this.tail += rest;
    // `slice(-0)` is the whole string: a zero-sized tail keeps nothing.
    if (this.tail.length > this.tailMax * 2) this.tail = this.lastOf(this.tail);
  }

  private lastOf(text: string): string {
    return this.tailMax > 0 ? text.slice(-this.tailMax) : '';
  }

  held(): HeldStream {
    return { head: this.head, tail: this.tail, total: this.total };
  }

  result(name: 'stdout' | 'stderr'): CapturedStream {
    return renderStream(name, this.held(), this.maxChars);
  }
}
