import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  FormRejected,
  agentWords,
  type FormBroker,
  type FormOutcome,
} from '../../chat/forms.js';
import { resolveSecretRefs, type Config } from '../../core/config.js';
import type { DataHome } from '../../core/datadir.js';
import { log } from '../../core/logger.js';
import { resultBudget } from '../../core/result-budget.js';
import { nowIso } from '../../core/time.js';
import type { SystoolRegistry } from '../../core/systools.js';
import { FileStoreError, looksBinary, type FileStore } from '../../files/store.js';
import {
  CODE_EXPORT_MAX_MB,
  CODE_FILE_MAX_MB,
  CODE_FILES_ARG_MAX_KB,
  CODE_FILES_KEY_MAX_CHARS,
  CODE_FILES_MAX_KEYS,
  CODE_MAX_CONCURRENT,
  CODE_MAX_WORKSPACES,
  CODE_NPROC,
  CODE_TIMEOUT_MAX_S,
  CODE_TMP_MB,
  CODE_SHM_MB,
  CODE_WORKSPACE_MAX_ENTRIES,
  Sandbox,
  buildBwrapArgs,
  renderStream,
  type CapturedStream,
  type RunOutcome,
  type SandboxDeps,
} from '../../code/sandbox.js';
import {
  CODE_EGRESS_CONNECT_TIMEOUT_S,
  CODE_EGRESS_HEADER_TIMEOUT_S,
  CODE_EGRESS_MAX_CONNECTIONS,
  EgressProxy,
  classifyAddress,
  classifyOnItsFace,
  formatHostSpec,
  neverPasses,
  neverPassesWords,
  parseHostSpec,
  type HostSpec,
  type AddressClass,
  type Connector,
  type EgressReport,
  type KeyResolution,
  type Resolver,
} from '../../code/egress.js';
import {
  DEFAULT_AUTH_HEADER,
  DEFAULT_AUTH_PREFIX,
  WorkspaceGrants,
  authKeyName,
  authValue,
  checkAuth,
  entryAuth,
  filesMounted as filesMountedFor,
  grantPolicy,
  type InvalidAuth,
  type NetworkEntry,
  type WorkspaceRecord,
} from '../../code/grants.js';
import type {
  EgressConnection,
  EgressListenAt,
  EgressListener,
} from '../../net/egress-listener.js';
import {
  Workspaces,
  measureWorkspace,
  resolveWorkspacePath,
  validWorkspaceName,
  type InvalidPath,
} from '../../code/workspaces.js';
import { PathRejected } from '../paths.js';
import { toolError, type ToolContext, type ToolDefinition } from '../types.js';

const l = log('tool:code');

/**
 * App. A limits a test may shrink, so a timeout or a cut-off stream can be
 * shown without waiting 100 s or writing 256 MB. Production passes none.
 */
export interface CodeLimits {
  timeoutMaxS: number;
  /** Where `.run/stdout` and `.run/stderr` are cut off. */
  streamSaveMaxBytes: number;
  /** Entries counted before a workspace is called over quota (App. A). */
  workspaceMaxEntries: number;
  /** Workspaces that may exist (`code_max_workspaces`). */
  maxWorkspaces: number;
  /** One upstream connect (`code_egress_connect_timeout_s`). */
  egressConnectTimeoutMs: number;
  /** `code_egress_max_connections`, per run. */
  egressMaxConnections: number;
  /** `code_egress_header_timeout_s`, in ms. */
  egressHeaderTimeoutMs: number;
}

/**
 * The sockets behind a granted workspace's proxy (§38.4). Integrations never
 * import `net` (App. I), so the service hands these in from
 * `src/net/egress-listener.ts`.
 */
export interface CodeEgressDeps {
  listen(
    at: EgressListenAt,
    onConnection: (conn: EgressConnection) => void,
  ): Promise<EgressListener | { error: string; message: string }>;
  connect: Connector;
  resolve: Resolver;
  /**
   * The address check. Production passes none and gets `classifyAddress`; a
   * test lets the one loopback address its fake upstream listens on through.
   */
  classify?: (address: string) => AddressClass;
  /**
   * The roots a keyed host's certificate is checked against (§38.5).
   * Production passes none and gets Node's own; a test passes its CA.
   */
  tlsCa?: string[];
}

export interface CodeDeps {
  home: DataHome;
  config: Config;
  /** `/files` is this store's root, read-only (§38.2). */
  files: FileStore;
  systools: SystoolRegistry;
  /** Probe seams for tests (§38.2); production reads the host. */
  sandbox?: Pick<SandboxDeps, 'layout' | 'tryRun'>;
  limits?: Partial<CodeLimits>;
  /** For `code.request_network`'s form (§19). */
  forms?: FormBroker;
  /** For a granted workspace's network (§38.4). Absent: no run gets any. */
  egress?: CodeEgressDeps;
}

interface WorkspaceInfo {
  bytes: number;
  over_quota: boolean;
  last_run_at?: string;
}

const nameArg = z.string().describe('workspace name: lower-case letters, digits, -');

/** A run's proxy, as its result reports it (§38.4–38.5). */
type RunEgress = EgressReport & { keys_missing: string[] };

/**
 * The `note` for hosts that hold a key (§38.5): one sentence each, so the
 * code is written to call plain http and let the proxy add the key.
 */
function keyNote(entries: readonly NetworkEntry[]): string[] {
  return entries.map((e) => {
    const at = formatHostSpec(e);
    const header = e.auth?.header ?? DEFAULT_AUTH_HEADER;
    return `${at} adds your key itself: call http://${at}/… (plain http) and the proxy sends it over https with the ${header} header; https://${at} reaches the host without the key.`;
  });
}

const MB = 1024 * 1024;

/**
 * Code workspaces (§38, App. F.24): a run in a bubblewrap sandbox that sees its
 * own workspace, `/tmp`, and the file store read-only — and nothing else but,
 * where the user granted the workspace hosts, a proxy to those hosts (§38.4).
 * There is no other way in: where the sandbox cannot be built, every tool says
 * why.
 */
export class CodeService {
  readonly sandbox: Sandbox;
  readonly workspaces: Workspaces;
  readonly grants: WorkspaceGrants;
  /** Each workspace as last measured, for `code.list` while one is busy. */
  private readonly measured = new Map<string, WorkspaceInfo>();

  private readonly limits: CodeLimits;

  constructor(private readonly deps: CodeDeps) {
    this.limits = {
      timeoutMaxS: CODE_TIMEOUT_MAX_S,
      streamSaveMaxBytes: CODE_FILE_MAX_MB * MB,
      workspaceMaxEntries: CODE_WORKSPACE_MAX_ENTRIES,
      maxWorkspaces: CODE_MAX_WORKSPACES,
      egressConnectTimeoutMs: CODE_EGRESS_CONNECT_TIMEOUT_S * 1000,
      egressMaxConnections: CODE_EGRESS_MAX_CONNECTIONS,
      egressHeaderTimeoutMs: CODE_EGRESS_HEADER_TIMEOUT_S * 1000,
      ...deps.limits,
    };
    this.sandbox = new Sandbox({ systools: deps.systools, ...(deps.sandbox ?? {}) });
    this.workspaces = new Workspaces(deps.home, CODE_MAX_CONCURRENT);
    this.grants = new WorkspaceGrants(deps.home);
  }

  /**
   * One `${secret:…}` reference, resolved now through the config loader's
   * resolver (G.6, §38.5). A store that cannot be read is a key that is not
   * there: nothing is sent, and nothing about the store is said.
   */
  private resolveKey(ref: string): KeyResolution {
    try {
      const r = resolveSecretRefs(ref, this.deps.config.secrets);
      return 'error' in r ? { error: r.error, message: r.message } : r;
    } catch {
      l.warn('the secret store could not be read for a workspace key');
      return { error: 'secret_missing', message: 'the secret store could not be read' };
    }
  }

  /** Whether an entry's key may be used and is stored — never which, never what. */
  private holdsKey(workspace: string, entry: NetworkEntry): boolean {
    const auth = entryAuth(workspace, entry);
    return auth !== null && !('error' in this.resolveKey(auth.ref));
  }

  private classify(address: string): AddressClass {
    return (this.deps.egress?.classify ?? classifyAddress)(address);
  }

  /** Service shutdown kills every run in flight (§38.2). */
  stop(): void {
    this.sandbox.stopAll();
  }

  private get quotaBytes(): number {
    return this.deps.config.settings.codeWorkspaceMaxMb * MB;
  }

  tools(): ToolDefinition[] {
    return [this.runTool(), this.listTool(), this.exportTool(), this.requestNetworkTool()];
  }

  private runTool(): ToolDefinition {
    return {
      name: 'code.run',
      description:
        'Run a bash command in a sandboxed code workspace: /work is kept between runs, /files is the file store read-only, /tmp is scratch, no network unless granted. Fetch the running-code skill first.',
      tier: 'se',
      args: z.object({
        workspace: nameArg,
        command: z.string().min(1).describe('run by bash in /work'),
        files: z
          .record(z.string(), z.string())
          .optional()
          .describe('relative path → content, written into the workspace before the run'),
        stdin: z.string().optional(),
        timeout_s: z.number().int().positive().max(CODE_TIMEOUT_MAX_S).optional(),
      }),
      execute: (args, ctx) => this.run(args, ctx),
    };
  }

  async run(
    args: {
      workspace: string;
      command: string;
      files?: Record<string, string>;
      stdin?: string;
      timeout_s?: number;
    },
    ctx: ToolContext,
  ): Promise<unknown> {
    const status = this.sandbox.status();
    if (!status.ok) return this.sandbox.unavailable();
    const name = args.workspace;
    if (!validWorkspaceName(name)) return invalidWorkspace(name);

    const release = this.workspaces.tryLock(name);
    if (!release) {
      return toolError(
        'busy',
        `a run is already going in workspace ${name}; wait for it to end`,
      );
    }
    let releaseSlot: (() => void) | null = null;
    let egress: Awaited<ReturnType<CodeService['openEgress']>> = null;
    try {
      releaseSlot = await this.workspaces.acquireSlot(ctx.signal);
      if (!releaseSlot) return toolError('stopped', 'the run was stopped before it started');

      const workspaceAbs = this.workspaces.dir(name);
      const keys = Object.keys(args.files ?? {});
      if (keys.length > CODE_FILES_MAX_KEYS) {
        return toolError(
          'too_large',
          `files has ${keys.length} keys; at most ${CODE_FILES_MAX_KEYS} are written per call — write a script that makes the rest`,
          { max_kb: CODE_FILES_ARG_MAX_KB },
        );
      }
      const longKey = keys.find((k) => k.length > CODE_FILES_KEY_MAX_CHARS);
      if (longKey !== undefined) {
        return toolError(
          'too_large',
          `a files key is ${longKey.length} chars; a key may be at most ${CODE_FILES_KEY_MAX_CHARS}`,
          { max_kb: CODE_FILES_ARG_MAX_KB },
        );
      }
      // Before anything looks beneath the name: a link or a file holding it is
      // refused here, so its target is never probed (F.24).
      const kind = this.workspaces.kind(name);
      if (kind === 'other') return notAWorkspace(name);
      // Every `files` key is checked — against the others and against what is
      // on disk — and the total sized, before anything is created or written:
      // a refused call leaves no trace.
      const writes = planFiles(workspaceAbs, args.files ?? {});
      if ('error' in writes) return writes;
      const total = writes.reduce((n, w) => n + Buffer.byteLength(w.content, 'utf8'), 0);
      if (total > CODE_FILES_ARG_MAX_KB * 1024) {
        return toolError(
          'too_large',
          `files add up to ${Math.ceil(total / 1024)} KB; at most ${CODE_FILES_ARG_MAX_KB} KB are written per call — write a smaller script, or build the data inside the run`,
          { max_kb: CODE_FILES_ARG_MAX_KB },
        );
      }
      if (kind === 'absent') {
        const max = this.limits.maxWorkspaces;
        if (this.workspaces.list().length >= max) {
          return toolError(
            'too_many_workspaces',
            `there are already ${max} workspaces, the most there may be — reuse one (code.list shows them) instead of starting ${name}`,
            { max },
          );
        }
      }

      // The grant as it is now: a run uses it as it was when it started
      // (§38.4). Its proxy is opened before anything in the workspace is
      // touched, so a proxy that cannot open changes nothing there.
      const record = this.grants.recordFor(name);
      const entries = record?.network ?? [];
      const filesMounted = filesMountedFor(record);
      if (entries.length) {
        const opened = await this.openEgress(name, entries);
        if (opened && 'error' in opened) return opened;
        egress = opened;
      }

      const created = this.workspaces.create(name);
      if (created === null) return notAWorkspace(name);
      for (const w of writes) {
        const written = writeWorkspaceFile(workspaceAbs, w);
        if (written) return written;
      }

      const overQuota = this.measure(name).over_quota;
      const streams = openRunStreams(workspaceAbs);
      if ('error' in streams) return streams;

      this.deps.files.ensure();
      const settings = this.deps.config.settings;
      // A configured default above the max is used as the max (App. A).
      const timeoutS = Math.min(
        args.timeout_s ?? settings.codeTimeoutS,
        this.limits.timeoutMaxS,
      );
      const budget = resultBudget(ctx.runWindow, settings);
      let outcome: RunOutcome;
      let traffic: RunEgress | null = null;
      try {
        outcome = await this.sandbox.run({
          command: status.command,
          args: buildBwrapArgs({
            workspace: name,
            workspaceAbs,
            layout: this.sandbox.layout(),
            proc: status.proc,
            tmpBytes: CODE_TMP_MB * MB,
            shmBytes: CODE_SHM_MB * MB,
            filesRoot: filesMounted ? this.deps.files.root : null,
            limits: this.sandboxLimits(timeoutS, overQuota),
            command: args.command,
            ...(egress
              ? { egress: { socketPath: egress.socketPath, nodePath: egress.nodePath } }
              : {}),
          }),
          ...(args.stdin !== undefined ? { stdin: args.stdin } : {}),
          timeoutMs: timeoutS * 1000,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          stdoutFd: streams.stdout,
          stderrFd: streams.stderr,
          saveMaxBytes: this.limits.streamSaveMaxBytes,
          // The calling run's result cap decides how much of each stream the
          // result carries (§20.12): 1,500 at the reference window, more where
          // the run has room for it.
          outputMaxChars: budget.codeStreamChars,
        });
      } finally {
        fs.closeSync(streams.stdout);
        fs.closeSync(streams.stderr);
        if (egress) traffic = await egress.close();
      }

      if (outcome.outcome === 'failed') {
        return {
          error: 'sandbox_unavailable',
          reason: 'bwrap_missing',
          message: `bubblewrap could not be started: ${outcome.message ?? 'unknown error'} — install bubblewrap`,
        };
      }
      l.debug(
        { workspace: name, outcome: outcome.outcome, duration_ms: outcome.durationMs },
        'code run',
      );

      // §38.3 step 5: measure, then the lock goes (in `finally`).
      this.measure(name, new Date().toISOString());
      if (outcome.outcome === 'stopped') {
        return toolError('stopped', 'the run was stopped; everything it started was killed');
      }

      if (outcome.outcome === 'timeout') {
        return fitStreams(outcome, budget.capChars, (stdout, stderr) =>
          toolError(
            'timeout',
            `the run took longer than ${timeoutS}s and was killed with everything it started — the streams so far are below, and in .run/`,
            { timeout_s: timeoutS, stdout: stdout.text, stderr: stderr.text },
          ),
        );
      }

      const notes = [
        ...(entries.length && !egress
          ? [
              'this workspace has granted hosts, but the network proxy is not running in this process, so this run had no network',
            ]
          : []),
        ...(overQuota
          ? [
              `this workspace is over its ${settings.codeWorkspaceMaxMb} MB limit, so this run could not write files — delete what it no longer needs (rm in a run) to get writing back`,
            ]
          : []),
        ...(egress ? keyNote(entries.filter((e) => this.holdsKey(name, e))) : []),
      ];
      return fitStreams(outcome, budget.capChars, (stdout, stderr) => {
        const truncated = {
          ...(stdout.omitted ? { stdout: stdout.omitted } : {}),
          ...(stderr.omitted ? { stderr: stderr.omitted } : {}),
        };
        return {
          workspace: name,
          ...(created ? { created: true } : {}),
          exit_code: outcome.exitCode ?? -1,
          stdout: stdout.text,
          stderr: stderr.text,
          ...(Object.keys(truncated).length ? { truncated } : {}),
          duration_ms: outcome.durationMs,
          files_mounted: filesMounted,
          network: egress ? entries.map(formatHostSpec) : [],
          ...(traffic?.denied_hosts.length ? { denied_hosts: traffic.denied_hosts } : {}),
          ...(traffic?.denied_more ? { denied_more: traffic.denied_more } : {}),
          ...(traffic?.egress.length ? { egress: traffic.egress } : {}),
          ...(traffic?.keys_missing.length ? { keys_missing: traffic.keys_missing } : {}),
          ...(overQuota ? { over_quota: true } : {}),
          ...(notes.length ? { note: notes.join(' ') } : {}),
        };
      });
    } finally {
      // Every return path, early ones included: nothing the run's proxy
      // started outlives it (§38.4). Closing twice returns the same report.
      if (egress && !('error' in egress)) await egress.close();
      releaseSlot?.();
      release();
    }
  }

  /**
   * A granted workspace's way out (§38.4): a per-run proxy that knows only
   * this workspace's hosts, on a unix socket in a fresh private directory,
   * which the sandbox gets bound in. Everything it opened goes when the run
   * ends. Null when this process was given no sockets to do it with;
   * `proxy_unavailable` when the socket cannot be opened — then nothing runs.
   */
  private async openEgress(
    name: string,
    entries: readonly NetworkEntry[],
  ): Promise<
    | {
        socketPath: string;
        nodePath: string;
        close(): Promise<RunEgress>;
      }
    | { error: string; message: string }
    | null
  > {
    const net = this.deps.egress;
    if (!net) return null;
    const proxy = new EgressProxy({
      policy: grantPolicy(entries, {
        workspace: name,
        resolve: (ref) => this.resolveKey(ref),
      }),
      classify: (a) => this.classify(a),
      resolve: net.resolve,
      connect: net.connect,
      refusal: (host) =>
        `turminder: ${host} is not granted to workspace ${name} — code.request_network asks for it`,
      connectTimeoutMs: this.limits.egressConnectTimeoutMs,
      maxConnections: this.limits.egressMaxConnections,
      headerTimeoutMs: this.limits.egressHeaderTimeoutMs,
      ...(net.tlsCa ? { tlsCa: net.tlsCa } : {}),
    });
    const unavailable = (why: string) =>
      toolError(
        'proxy_unavailable',
        `the network proxy for workspace ${name} could not be opened (${why}), so nothing ran — try again; if it keeps happening, the service's temp directory needs looking at`,
      );
    let dir: string;
    try {
      dir = fs.mkdtempSync(path.join(egressTempRoot(), 'turminder-egress-'));
      fs.chmodSync(dir, 0o700);
    } catch (e) {
      return unavailable(fsCode(e));
    }
    const socketPath = path.join(dir, 'egress.sock');
    // Resolved before the listener exists, so a throw here leaks nothing.
    // The real file: a bind mount of a link would bind the link's target
    // anyway, and saying so keeps the argv honest.
    let nodePath: string;
    try {
      nodePath = fs.realpathSync(process.execPath);
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      return unavailable(fsCode(e));
    }
    const listener = await net.listen({ kind: 'unix', path: socketPath }, (c) =>
      proxy.handle(c),
    );
    if ('error' in listener) {
      fs.rmSync(dir, { recursive: true, force: true });
      return unavailable(listener.message);
    }
    let closing: Promise<RunEgress> | null = null;
    return {
      socketPath,
      nodePath,
      close: () =>
        (closing ??= (async () => {
          const report = { ...proxy.report(), keys_missing: proxy.keysMissing() };
          proxy.close();
          await listener.close();
          fs.rmSync(dir, { recursive: true, force: true });
          return report;
        })()),
    };
  }

  private requestNetworkTool(): ToolDefinition {
    return {
      name: 'code.request_network',
      description:
        'Ask the user to let a code workspace reach named hosts. Name each host exactly; the user approves or edits the list.',
      tier: 'se',
      awaitsHuman: () => this.deps.config.settings.formTimeoutS,
      effect: (args: { workspace: string }, result: { granted?: boolean; hosts?: string[] }) =>
        result.granted
          ? `network of workspace ${args.workspace}: ${result.hosts?.length ? result.hosts.join(', ') : 'closed'}`
          : null,
      args: z.object({
        workspace: nameArg,
        hosts: z.array(z.string().min(1)).min(1).describe('host or host:port, exact'),
        files: z.boolean().optional().describe('keep /files mounted beside the network'),
        auth: z
          .array(
            z.object({
              host: z.string().min(1),
              header: z.string().optional().describe('default Authorization'),
              prefix: z.string().optional().describe('default "Bearer "'),
            }),
          )
          .optional()
          .describe('hosts that need a key: the user types it, the proxy adds it'),
        reason: z.string().min(1).describe('shown to the user as your words'),
      }),
      execute: (args, ctx) => this.requestNetwork(args, ctx),
    };
  }

  /** Resolve once and judge every address (§38.4); unresolvable says nothing. */
  private async lookHost(host: string): Promise<HostLook> {
    const resolve = this.deps.egress?.resolve;
    if (!resolve) return { never: null, private: false };
    const r = await resolve(host);
    if ('error' in r) return { never: null, private: false };
    const classes = r.map((a) => this.classify(a.address));
    return {
      never: classes.find(neverPasses) ?? null,
      private: classes.includes('private'),
    };
  }

  async requestNetwork(
    args: {
      workspace: string;
      hosts: string[];
      files?: boolean;
      auth?: { host: string; header?: string; prefix?: string }[];
      reason: string;
    },
    ctx: ToolContext,
  ): Promise<unknown> {
    const unavailable = this.sandbox.unavailable();
    if (unavailable) return unavailable;
    const name = args.workspace;
    if (!validWorkspaceName(name)) return invalidWorkspace(name);

    const asked: HostSpec[] = [];
    for (const raw of args.hosts) {
      const spec = checkHostOnItsFace(raw);
      if ('error' in spec) return spec;
      asked.push(spec);
    }
    // What `auth` may say (§38.5), before anything else happens.
    const keyed: { at: HostSpec; header: string; prefix: string }[] = [];
    for (const a of args.auth ?? []) {
      const at = parseHostSpec(a.host);
      const invalid = (message: string): InvalidAuth => ({ error: 'invalid_auth', message });
      if ('error' in at || !asked.some((h) => sameSpec(h, at))) {
        return invalid(
          `${'error' in at ? 'a host in auth' : formatHostSpec(at)} is not one of hosts; auth names hosts that are asked for in the same call`,
        );
      }
      if (keyed.some((k) => sameSpec(k.at, at))) {
        return invalid(`${formatHostSpec(at)} is named twice in auth`);
      }
      const header = a.header ?? DEFAULT_AUTH_HEADER;
      const prefix = a.prefix ?? DEFAULT_AUTH_PREFIX;
      const bad = checkAuth(name, at, header, prefix);
      if (bad) return bad;
      keyed.push({ at, header, prefix });
    }
    const doc = this.grants.read();
    if ('error' in doc) return doc;
    const current = doc.workspaces.find((w) => w.name === name) ?? null;

    // Before the form: the requested hosts, resolved once (§38.4).
    const onNetwork: string[] = [];
    for (const h of uniqueSpecs(asked)) {
      const look = await this.lookHost(h.host);
      if (look.never) {
        return toolError(
          'invalid_host',
          `${formatHostSpec(h)} resolves to ${neverPassesWords(look.never)}, which code in a workspace may never reach`,
        );
      }
      if (look.private) onNetwork.push(formatHostSpec(h));
    }

    if (!this.deps.forms || !ctx.runId || !ctx.conversationId) {
      return toolError(
        'no_conversation',
        'granting network needs a form, and forms are shown in a chat conversation',
      );
    }

    const currentSpecs: HostSpec[] = (current?.network ?? []).map((e) =>
      e.port !== undefined ? { host: e.host, port: e.port } : { host: e.host },
    );
    const resulting = uniqueSpecs([...currentSpecs, ...asked]).map(formatHostSpec);
    const filesNow = args.files ?? current?.files ?? false;
    // The agent's words as one line it cannot break out of (§14.2 item 6).
    const reason = agentWords(args.reason);
    const description = [
      `Workspace: ${name}`,
      `The assistant says, in its own words: "${reason}"`,
      ...(onNetwork.length ? [`On your network: ${onNetwork.join(', ')}`] : []),
      NETWORK_FORM_WARNING,
      NAME_IS_ADDRESSES,
      "Hosts are exact names, separated by spaces or commas. Empty the list to close this workspace's network. The answer is kept in config/workspaces.yaml.",
    ].join('\n\n');

    const outcome: FormOutcome = await this.deps.forms.request({
      runId: ctx.runId,
      conversationId: ctx.conversationId,
      title: `Let code in workspace ${name} reach these hosts?`,
      description,
      fields: [
        {
          name: 'hosts',
          label: 'Hosts this workspace may reach',
          type: 'text',
          required: false,
          value: resulting.join(', '),
        },
        // One per host that needs a key (§38.5). The header is a checked
        // token; the prefix is the agent's text, shown as its words.
        ...keyed.map((k, i) => {
          const prefix = agentWords(k.prefix);
          // A key already recorded under another header says which (§38.5):
          // the human is about to move it.
          const held = current?.network.find((e) => sameSpec(e, k.at));
          const was = held ? entryAuth(name, held)?.header : undefined;
          const moved = was !== undefined && was.toLowerCase() !== k.header.toLowerCase();
          return {
            name: `key_${i + 1}`,
            label: `Key for ${formatHostSpec(k.at)} — sent as the ${k.header} header${k.prefix ? `, after "${prefix}"` : ''}; leave blank to keep the one stored${moved ? ` (was: ${was})` : ''}`,
            type: 'secret' as const,
            required: false,
            secret_key: authKeyName(name, k.at.host, k.at.port)!,
          };
        }),
        {
          name: 'files',
          label: 'Also let this workspace read my files',
          type: 'select',
          options: [...FILES_CHOICES],
          value: filesNow ? 'Yes' : 'No',
        },
      ],
      // Field rejections (§38.4): what a host is on its face. Resolving is
      // asynchronous and the form's check is not, so names are judged after.
      validate: (values) => {
        for (const raw of splitHosts(String(values.hosts ?? ''))) {
          const spec = checkHostOnItsFace(raw);
          if ('error' in spec) throw new FormRejected(spec.message);
        }
      },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (!outcome.submitted) {
      return {
        granted: false,
        reason: outcome.reason,
        ...(outcome.reason === 'no_form_surface' ? { message: outcome.message } : {}),
      };
    }
    // Answered in the instant the call was given up on: nobody is left to
    // hear it, so nothing is written (§19.1).
    if (ctx.signal?.aborted) return { granted: false, reason: 'abandoned' };

    const submitted: HostSpec[] = [];
    for (const raw of splitHosts(String(outcome.values.hosts ?? ''))) {
      const spec = checkHostOnItsFace(raw);
      if (!('error' in spec)) submitted.push(spec);
    }
    // After submit: every host resolved once more (§38.4).
    const entries: NetworkEntry[] = [];
    const leftOut: string[] = [];
    for (const h of uniqueSpecs(submitted)) {
      const look = await this.lookHost(h.host);
      if (look.never) {
        leftOut.push(formatHostSpec(h));
        continue;
      }
      const kept = current?.network.find((e) => e.host === h.host && e.port === h.port);
      // A key asked for now is recorded with this call's header and prefix;
      // one recorded before is carried forward (§38.5).
      const key = keyed.find((k) => sameSpec(k.at, h));
      const auth = key
        ? { header: key.header, value: authValue(name, h, key.prefix) }
        : kept?.auth;
      entries.push({
        host: h.host,
        ...(h.port !== undefined ? { port: h.port } : {}),
        ...(look.private ? { private: true } : {}),
        ...(auth ? { auth } : {}),
      });
    }
    const files = outcome.values.files === 'Yes';
    const record: WorkspaceRecord | null = entries.length
      ? { name, files, granted_at: nowIso(), reason, network: entries }
      : null;
    const hosts = entries.map(formatHostSpec);
    const written = this.grants.replace(
      name,
      record,
      hosts.length
        ? `code: workspace ${name} may reach ${hosts.join(', ')}`
        : `code: close the network of workspace ${name}`,
    );
    if (written) return written;
    const holding = entries.filter((e) => this.holdsKey(name, e));
    const notGiven = entries
      .filter((e) => entryAuth(name, e) !== null && !holding.includes(e))
      .map(formatHostSpec);
    l.info(
      { workspace: name, hosts: hosts.length, files, keys: holding.length },
      'workspace network granted',
    );
    const messages = [
      ...(leftOut.length
        ? [
            `left out ${leftOut.join(', ')}: it resolves to a loopback or cloud metadata address, which a workspace may never reach`,
          ]
        : []),
      ...(hosts.length ? [] : [`workspace ${name} has no network now, and reads /files again`]),
      ...(notGiven.length
        ? [
            `no key was given for ${notGiven.join(', ')}: granted without one until it is stored — ask again with auth to add it`,
          ]
        : []),
    ];
    const note = keyNote(holding);
    return {
      granted: true,
      workspace: name,
      hosts,
      files_mounted: filesMountedFor(record),
      keys: holding.map(formatHostSpec),
      ...(note.length ? { note: note.join(' ') } : {}),
      ...(messages.length ? { message: messages.join(' ') } : {}),
    };
  }

  private sandboxLimits(cpuS: number, overQuota: boolean) {
    return {
      cpuS,
      fileBlocks: overQuota ? 0 : CODE_FILE_MAX_MB * 1024,
      nproc: CODE_NPROC,
      memoryKb: this.deps.config.settings.codeMemoryMb * 1024,
    };
  }

  /** Measure a workspace (§38.1 *Size*) and remember it. The walk fails closed. */
  private measure(name: string, lastRunAt?: string): WorkspaceInfo {
    const m = measureWorkspace(this.workspaces.dir(name), this.limits.workspaceMaxEntries);
    const previous = this.measured.get(name)?.last_run_at;
    const at = lastRunAt ?? previous;
    const info: WorkspaceInfo = {
      bytes: m.bytes,
      over_quota: m.incomplete || m.bytes > this.quotaBytes,
      ...(at ? { last_run_at: at } : {}),
    };
    this.measured.set(name, info);
    return info;
  }

  private listTool(): ToolDefinition {
    return {
      name: 'code.list',
      description: 'List the code workspaces, their size, and whether the sandbox works here.',
      tier: 'ro',
      isEmpty: (result) =>
        ((result as { workspaces?: unknown[] }).workspaces ?? []).length === 0,
      args: z.object({}),
      execute: async () => this.list(),
    };
  }

  list(): unknown {
    // A file that does not parse grants nothing (§35.1.2), so it lists nothing.
    const doc = this.grants.read();
    const records = 'error' in doc ? [] : doc.workspaces;
    const workspaces = this.workspaces.list().map((name) => {
      const info = this.inspect(name);
      const record = records.find((r) => r.name === name) ?? null;
      return {
        name,
        bytes: info.bytes,
        over_quota: info.over_quota,
        ...(info.last_run_at ? { last_run_at: info.last_run_at } : {}),
        files_mounted: filesMountedFor(record),
        network: (record?.network ?? []).map((e) => ({
          host: e.host,
          ...(e.port !== undefined ? { port: e.port } : {}),
          ...(e.private ? { private: true } : {}),
          // That a key is held, never which (F.24).
          ...(this.holdsKey(name, e) ? { auth: true } : {}),
        })),
      };
    });
    const status = this.sandbox.status();
    if (!status.ok) {
      return { available: false, reason: status.reason, message: status.message, workspaces };
    }
    return { available: true, workspaces };
  }

  /**
   * Size and last run of one workspace. Measured under its lock; a workspace a
   * run holds is reported as last measured, since the service touches a
   * workspace only while holding its lock (§38.1).
   */
  private inspect(name: string): WorkspaceInfo {
    const release = this.workspaces.tryLock(name);
    if (!release) return this.measured.get(name) ?? { bytes: 0, over_quota: false };
    try {
      const abs = this.workspaces.dir(name);
      let lastRunAt = this.measured.get(name)?.last_run_at;
      if (!lastRunAt) {
        const stdout = resolveWorkspacePath(abs, '.run/stdout');
        if (!('error' in stdout)) {
          try {
            const st = fs.lstatSync(stdout.abs);
            if (st.isFile()) lastRunAt = st.mtime.toISOString();
          } catch {
            /* never ran */
          }
        }
      }
      return this.measure(name, lastRunAt);
    } finally {
      release();
    }
  }

  private exportTool(): ToolDefinition {
    return {
      name: 'code.export',
      description:
        "Copy one file from a code workspace into the file store, committed — the only way a run's output reaches the store.",
      tier: 'se',
      args: z.object({
        workspace: nameArg,
        path: z.string().min(1).describe('path in the workspace'),
        to: z.string().min(1).describe('file-store path'),
        message: z.string().min(1).describe('git commit message, one line'),
      }),
      execute: async (args) => this.export(args),
    };
  }

  export(args: { workspace: string; path: string; to: string; message: string }): unknown {
    const unavailable = this.sandbox.unavailable();
    if (unavailable) return unavailable;
    const name = args.workspace;
    if (!validWorkspaceName(name)) return invalidWorkspace(name);
    const kind = this.workspaces.kind(name);
    if (kind === 'other') return notAWorkspace(name);
    if (kind === 'absent') {
      return toolError('not_found', `there is no workspace called ${name}`);
    }
    const release = this.workspaces.tryLock(name);
    if (!release) {
      return toolError('busy', `a run is going in workspace ${name}; export once it ends`);
    }
    try {
      const resolved = resolveWorkspacePath(this.workspaces.dir(name), args.path);
      if ('error' in resolved) return resolved;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(resolved.abs);
      } catch {
        return toolError('not_found', `${resolved.rel} does not exist in workspace ${name}`);
      }
      if (!st.isFile()) {
        return toolError(
          'not_a_file',
          `${resolved.rel} is not a regular file; export one file`,
        );
      }
      if (st.size > CODE_EXPORT_MAX_MB * MB) {
        return toolError(
          'too_large',
          `${resolved.rel} is ${(st.size / MB).toFixed(1)} MB; one export is at most ${CODE_EXPORT_MAX_MB} MB`,
        );
      }
      // O_NOFOLLOW on the last component too: the resolver saw a regular file,
      // and the open must not meet anything else.
      let data: Buffer;
      try {
        const fd = fs.openSync(resolved.abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          data = fs.readFileSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      } catch (e) {
        return toolError('not_a_file', `${resolved.rel} could not be read (${fsCode(e)})`);
      }
      return writeToStore(this.deps.files, args.to, data, args.message);
    } finally {
      release();
    }
  }
}

const FILES_CHOICES = ['No', 'Yes'] as const;

/** The server's own sentence on the form (§38.4), never the agent's. */
export const NETWORK_FORM_WARNING =
  'Code in this workspace will be able to send anything the assistant knows to these hosts.';
/** …and what a granted name means (§38.4 "A name is its addresses"). */
export const NAME_IS_ADDRESSES =
  'A granted name means the addresses it resolves to; other sites served from those addresses can be reached too.';

/** What `host` is, resolved once: whether it may be recorded, and how. */
interface HostLook {
  /** A class that never passes, when any address has one. */
  never: AddressClass | null;
  private: boolean;
}

/** Split the form's `hosts` field: spaces or commas (§38.4). */
function splitHosts(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/**
 * One host, checked the way the form's submit checks it: its spelling, then
 * what it is on its face. A refusal is the sentence the form shows.
 */
function checkHostOnItsFace(
  raw: string,
): HostSpec | { error: 'invalid_host'; message: string } {
  const spec = parseHostSpec(raw);
  if ('error' in spec) return spec;
  const face = classifyOnItsFace(spec.host);
  if (face) {
    return {
      error: 'invalid_host',
      message: `${raw} is ${neverPassesWords(face)}, which code in a workspace may never reach`,
    };
  }
  return spec;
}

function uniqueSpecs(specs: HostSpec[]): HostSpec[] {
  const seen = new Set<string>();
  return specs.filter((h) => {
    const key = formatHostSpec(h);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The `code` integration exists on Linux only (§38): on any other platform it
 * is not registered at all — no tools, no catalog line.
 */
export function codeServiceFor(platform: NodeJS.Platform, deps: CodeDeps): CodeService | null {
  return platform === 'linux' ? new CodeService(deps) : null;
}

/**
 * Where a run's proxy socket goes. A unix socket path is at most 107 bytes,
 * so the directory is the temp dir when its path is short enough to hold
 * `turminder-egress-XXXXXX/egress.sock`, and `/tmp` otherwise.
 */
export function egressTempRoot(tmp: string = os.tmpdir()): string {
  const needed = path.join(tmp, 'turminder-egress-XXXXXX', 'egress.sock');
  return Buffer.byteLength(needed) <= 100 ? tmp : '/tmp';
}

/**
 * The errno code alone: a filesystem error's message carries the host path of
 * the data dir, which has no business in a tool result.
 */
function fsCode(e: unknown): string {
  return (e as NodeJS.ErrnoException).code ?? 'error';
}

function notAWorkspace(name: string): { error: string; message: string } {
  return toolError(
    'invalid_workspace',
    `something that is not a workspace is in the way of ${name}; use another name`,
  );
}

function invalidWorkspace(name: string): { error: string; message: string } {
  return toolError(
    'invalid_workspace',
    `"${name}" is not a workspace name: 1–40 lower-case letters, digits and -, starting with a letter or digit`,
  );
}

interface PlannedWrite {
  abs: string;
  rel: string;
  content: string;
}

/**
 * Every `files` key checked before anything is written (§38.3 step 2): through
 * the resolver, against each other (one key may not be a directory another
 * key needs as a file), and against what exists (a parent that is a regular
 * file, a target that is a directory). Read-only; runs under the run lock.
 */
function planFiles(
  workspaceAbs: string,
  files: Record<string, string>,
): PlannedWrite[] | InvalidPath {
  const writes: PlannedWrite[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const resolved = resolveWorkspacePath(workspaceAbs, rel);
    if ('error' in resolved) return resolved;
    writes.push({ ...resolved, content });
  }
  const refuse = (p: string, message: string): InvalidPath => ({
    error: 'invalid_path',
    path: p,
    message,
  });
  const asFiles = new Set(writes.map((w) => w.rel));
  for (const w of writes) {
    const segments = w.rel.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const parent = segments.slice(0, i).join('/');
      if (asFiles.has(parent)) {
        return refuse(
          w.rel,
          `${parent} is written as a file in this call, so it cannot also be a directory`,
        );
      }
      let st: fs.Stats;
      try {
        st = fs.lstatSync(path.join(workspaceAbs, parent));
      } catch {
        break; // the rest is created
      }
      if (!st.isDirectory()) return refuse(w.rel, `${parent} exists and is not a directory`);
    }
    try {
      if (!fs.lstatSync(w.abs).isFile()) {
        return refuse(w.rel, `${w.rel} exists and is not a regular file`);
      }
    } catch {
      /* new file */
    }
  }
  return writes;
}

/**
 * A `files` entry, written after the resolver passed it (§38.3 step 2):
 * missing parents are created as real directories, and the file itself is
 * opened without following a link.
 */
function writeWorkspaceFile(
  workspaceAbs: string,
  w: { abs: string; rel: string; content: string },
): InvalidPath | null {
  const refuse = (message: string): InvalidPath => ({
    error: 'invalid_path',
    path: w.rel,
    message,
  });
  try {
    const segments = w.rel.split('/');
    let cursor = workspaceAbs;
    for (const seg of segments.slice(0, -1)) {
      cursor = path.join(cursor, seg);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cursor);
      } catch {
        fs.mkdirSync(cursor);
        continue;
      }
      if (!st.isDirectory()) return refuse(`${seg} is not a directory`);
    }
    try {
      const st = fs.lstatSync(w.abs);
      if (!st.isFile()) return refuse(`${w.rel} exists and is not a regular file`);
    } catch {
      /* new file */
    }
    const fd = fs.openSync(
      w.abs,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_TRUNC |
        fs.constants.O_NOFOLLOW,
      0o644,
    );
    try {
      fs.writeSync(fd, w.content);
    } finally {
      fs.closeSync(fd);
    }
    return null;
  } catch (e) {
    // What the filesystem refuses (a name it will not take, no space) is the
    // caller's path problem, not a crash.
    return refuse(`${w.rel} could not be written (${fsCode(e)})`);
  }
}

/**
 * `.run/stdout` and `.run/stderr`, truncated for this run. A run may have left
 * anything at those names — a link, a directory — so whatever is there that is
 * not a regular file is removed (a link is removed, never followed) and the
 * files are opened with `O_NOFOLLOW`. The descriptors are held for the whole
 * run, so what the run does to the names meanwhile cannot redirect the writes.
 */
function openRunStreams(
  workspaceAbs: string,
): { stdout: number; stderr: number } | InvalidPath {
  const runDir = path.join(workspaceAbs, '.run');
  const clear = (p: string, keep: (st: fs.Stats) => boolean): void => {
    try {
      const st = fs.lstatSync(p);
      if (!keep(st)) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* absent */
    }
  };
  clear(runDir, (st) => st.isDirectory());
  fs.mkdirSync(runDir, { recursive: true });
  const open = (file: string): number => {
    const p = path.join(runDir, file);
    clear(p, (st) => st.isFile());
    return fs.openSync(
      p,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_TRUNC |
        fs.constants.O_NOFOLLOW,
      0o644,
    );
  };
  const stdout = open('stdout');
  try {
    return { stdout, stderr: open('stderr') };
  } catch (e) {
    fs.closeSync(stdout);
    return {
      error: 'invalid_path',
      path: '.run/stderr',
      message: `.run/stderr could not be opened (${fsCode(e)})`,
    };
  }
}

/**
 * Into the store by the F.8 write rules, commit included (§38.3): text goes
 * through the same write `files.write` uses, so the index and the marker scan
 * see it; anything else is written as bytes, the way `web.download` saves one.
 */
function writeToStore(store: FileStore, to: string, data: Buffer, message: string): unknown {
  try {
    const abs = store.resolve(to);
    let existed = false;
    try {
      const st = fs.lstatSync(abs);
      if (st.isDirectory())
        return toolError('is_directory', `${to} is a directory in the store`);
      existed = true;
    } catch {
      /* new */
    }
    const text = asText(data);
    if (text !== null) {
      const r = store.write(to, text, message);
      return { path: r.path, committed: r.committed, action: r.action };
    }
    const r = store.writeBinary(to, data, message);
    return {
      path: r.path,
      committed: r.committed,
      action: existed ? 'overwritten' : 'created',
    };
  } catch (e) {
    if (e instanceof FileStoreError) return toolError(e.code, e.message);
    if (e instanceof PathRejected) return toolError('path_rejected', e.reason);
    throw e;
  }
}

function asText(data: Buffer): string | null {
  if (looksBinary(data)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null;
  }
}

/**
 * A `code.run` result arrives as itself, never as the hub's excerpt of itself
 * (§20.12). The streams were sized in characters of output, and a result
 * spends two on every newline or quote and six on a control character, so a
 * dense stream can still overrun the run's cap. Then both streams are cut
 * further by the same number of characters — head and tail in the same
 * proportion, the omitted count with them — from what the captures hold; the
 * whole streams are in `.run/` regardless. A cut that fits is found by
 * bisection, so the same run always gets the same result. Size is not
 * monotonic in the cut (a whole stream gains its marker at a cut of 1), so it
 * may cut more than strictly necessary, never less than fits. Should even
 * empty streams not fit (a cap set by hand far below the rest of the result),
 * the streams carry only their pointers and the hub does what it must.
 */
export function fitStreams<T>(
  outcome: Pick<RunOutcome, 'stdout' | 'stderr' | 'held'>,
  capChars: number,
  build: (stdout: CapturedStream, stderr: CapturedStream) => T,
): T {
  const size = (r: T) => JSON.stringify(r).length;
  const first = build(outcome.stdout, outcome.stderr);
  if (size(first) <= capChars) return first;
  const { held } = outcome;
  // Characters of output each stream carries now.
  const out = held.stdout.total - outcome.stdout.omitted;
  const err = held.stderr.total - outcome.stderr.omitted;
  const at = (cut: number) =>
    build(
      renderStream('stdout', held.stdout, Math.max(0, out - cut)),
      renderStream('stderr', held.stderr, Math.max(0, err - cut)),
    );
  let lo = 1;
  let hi = Math.max(out, err);
  if (hi < 1) return first;
  const most = at(hi);
  if (size(most) > capChars) return most;
  // `hi` always fits, and bisection only ever moves it to another cut that does.
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (size(at(mid)) <= capChars) hi = mid;
    else lo = mid + 1;
  }
  return at(hi);
}

function sameSpec(a: HostSpec, b: HostSpec): boolean {
  return a.host === b.host && a.port === b.port;
}
