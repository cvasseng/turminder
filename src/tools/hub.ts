import { log } from '../core/logger.js';
import { errMessage } from '../core/errors.js';
import type { Config } from '../core/config.js';
import type { McpYaml } from '../core/config-schemas.js';
import type { DataHome } from '../core/datadir.js';
import type { Repos } from '../db/repos/index.js';
import type { FormBroker } from '../chat/forms.js';
import type { EventIntake } from '../ingress/intake.js';
import type { MemoryAgent } from '../memory/agent.js';
import type { ModelRouter } from '../model/router.js';
import { budgeted } from './budget.js';
import { placeholderGuarded } from './placeholder.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { McpConnection } from './mcp/connect.js';
import { McpOAuth } from './mcp/oauth.js';
import { configTools } from './integrations/config.js';
import { eventsTools } from './integrations/events.js';
import { memoryTools } from './integrations/memory.js';
import type { LoadedHandler } from '../exec/handlers.js';
import type { FileStore } from '../files/store.js';
import type { ProjectScope } from '../projects/scope.js';
import { scheduleTools } from './integrations/schedule.js';
import { webTools } from './integrations/web.js';
import { PageCache, webFetchTools } from './integrations/web-fetch.js';
import { webQueryTools } from './integrations/web-query.js';
import type { Resolver } from './integrations/web-door.js';
import { timeTools } from './integrations/time.js';
import { weatherTools } from './integrations/weather.js';
import { MANIFESTS, manifestForNamespace } from './integrations/registry.js';
import { SkillLoader, skillTools } from './skills.js';
import { usageTools } from './integrations/usage.js';
import type { ToolDefinition, ToolHandle } from './types.js';

const l = log('tools');

export interface ToolHubDeps {
  home: DataHome;
  config: Config;
  intake: EventIntake;
  skills: SkillLoader;
  /** Absent only in the narrow case of a service with no model configured. */
  memory?: MemoryAgent | null;
  /** Which project islands a conversation may retrieve from (§31.3). */
  projectScope: ProjectScope;
  repos: Repos;
  /** The one form broker (§19.1) — `config.write`'s handler-routing form (F.6)
   *  raises through it, the same as `setup.*`'s forms. */
  forms: FormBroker;
  /** Live, because the model stack can be rebuilt after `ToolHub` is built
   *  (a models.yaml reload) — a snapshot taken at construction would go stale. */
  router: () => ModelRouter | null;
  /** The files store, for `web.download` (§23.6, F.5). */
  files?: FileStore;
  /** Integrations wired by the service rather than built here (deliver). */
  extra?: Record<string, ToolDefinition[]>;
  /**
   * The handlers on disk, for `schedule.*`'s `consumers` (§6.2). A function
   * because the loader is built beside the hub and its cache is invalidated on
   * every reload; absent in the few callers that build a hub with no handler
   * layer at all, where nothing consumes a schedule by definition.
   */
  handlers?: () => LoadedHandler[];
  /**
   * Drop that loader's cache — `config.write` calls it after writing a
   * `handlers/*.md`, so the handler a run just authored counts in the very
   * next `schedule.list` of that same run (§6.2).
   */
  onHandlersChanged?: () => void;
  /** Injected in tests so web.search never touches the network. */
  fetch?: typeof globalThis.fetch;
  /**
   * The web tools' resolver, replaced together with `fetch` and only in tests:
   * a replaced transport without one is a construction error (App. F.5 rule 7).
   */
  webResolve?: Resolver;
  /**
   * `web.screenshot` (§23.7), built by the service: it needs the sockets its
   * proxy runs on, which only `net` opens, and the chromium systool. Joins
   * the other `web.*` tools; absent where nothing built it.
   */
  webScreenshot?: ToolDefinition[];
  /**
   * The clock and timer the reconnect backoff runs on. Substitutable so a test
   * can pin the schedule without sleeping through it (constitution rule 4).
   */
  clock?: HubClock;
  /**
   * The address the HTTP server really bound (§23.4), for the OAuth redirect
   * when `gateway.public_url` is unset (§19.6). Late-bound: the hub is built
   * before the server listens.
   */
  origin?: () => string | null;
}

export interface HubClock {
  now: () => number;
  /**
   * The callback returns the reconnect attempt it started, so a test clock can
   * await it instead of guessing how many microtasks a socket takes. The real
   * clock ignores it, exactly as `setTimeout` always has.
   */
  setTimeout: (fn: () => void | Promise<void>, ms: number) => NodeJS.Timeout;
  clearTimeout: (t: NodeJS.Timeout) => void;
}

const REAL_CLOCK: HubClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    // A server that is gone for good must not hold the process open.
    t.unref?.();
    return t;
  },
  clearTimeout: (t) => clearTimeout(t),
};

/**
 * An external tool the hub would not register (§35.2.2–3). Bundled names win
 * by rule, and of two servers serving one name the first in `mcp.yaml` does.
 */
export interface RefusedTool {
  name: string;
  reason: 'shadows_builtin' | 'reserved_name' | 'duplicate_name';
}

/** The load-time status of an `mcp.yaml` entry named after a built-in (§35.2.3). */
const RESERVED_SERVER_ERROR = 'reserved server name';

export interface McpServerStatus {
  name: string;
  transport: 'stdio' | 'http';
  /** Alive, never "is there a map entry" (§11.6, F.9). */
  connected: boolean;
  tools: string[];
  /** What this server serves that the hub refused to register (§35.2.2). */
  refused_tools?: RefusedTool[];
  error?: string;
  /** ISO time of the next automatic reconnect attempt, while one is pending. */
  next_retry_at?: string;
  /**
   * Down because only a person can fix it — a sign-in to give or renew
   * (§11.6). Never retried on the backoff loop, and distinct from dropped.
   */
  needs_auth?: true;
}

/** What finishing a sign-in came to (§19.6) — a value, as every expected failure is. */
export type AuthorizationOutcome =
  { ok: true; server: string; tools: string[] } | { ok: false; error: string; message: string };

/** Per-server reconnect state (§11.6, App. A `mcp_reconnect_backoff`). */
interface RetryState {
  attempt: number;
  timer: NodeJS.Timeout | null;
  nextAt: number | null;
}

/**
 * Every tool in the process, bundled or external, behind one interface (§11.1).
 * Built once at startup; grants are applied per run by the dispatcher.
 *
 * Connections are keyed by name and replaceable, because two flows change the
 * tool list while the service runs: installing an MCP server through a form
 * (§19.3), and activating or deactivating a bundled integration (§19.5).
 */
export class ToolHub {
  private readonly connections = new Map<string, McpConnection>();
  private readonly external = new Map<string, McpServerStatus>();
  private readonly retries = new Map<string, RetryState>();
  /** Servers waiting on a person to sign in (§11.6) — off the retry loop. */
  private readonly needsAuth = new Set<string>();
  /** Whoever is waiting in a conversation for a sign-in to finish (§19.6). */
  private readonly authorizedListeners = new Set<
    (server: string, tools: string[]) => boolean
  >();
  private readonly oauth: McpOAuth;
  private tools: ToolHandle[] = [];
  /**
   * Each connection's last successful listing, before any refusal. A server
   * that fails to list keeps what it last advertised (see `refresh`), and its
   * refusals are recomputed from the same list, so they cannot drift apart.
   */
  private listed = new Map<string, ToolHandle[]>();
  private refused = new Map<string, RefusedTool[]>();
  private closed = false;

  private constructor(
    readonly skills: SkillLoader,
    private readonly config: Config,
    private readonly clock: HubClock,
    private readonly intake: EventIntake,
    /** The install's real data dir, for bundled servers' error paths (§35.4.2). */
    private readonly dataDir: string,
    origin?: () => string | null,
  ) {
    this.oauth = new McpOAuth({ config, ...(origin ? { origin } : {}) });
  }

  static async create(deps: ToolHubDeps): Promise<ToolHub> {
    const hub = new ToolHub(
      deps.skills,
      deps.config,
      deps.clock ?? REAL_CLOCK,
      deps.intake,
      deps.home.root,
      deps.origin,
    );
    // One cache behind both page readers (App. F.5): query, look at
    // match_count, narrow the selector, query again — one download.
    const pages = new PageCache();
    const integrations: Record<string, ToolDefinition[]> = {
      config: configTools(deps.home, {
        forms: deps.forms,
        router: deps.router,
        ...(deps.onHandlersChanged ? { onHandlersChanged: deps.onHandlersChanged } : {}),
      }),
      events: eventsTools(deps.intake),
      web: [
        ...webTools({
          settings: () => deps.config.settings,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          ...(deps.webResolve ? { resolve: deps.webResolve } : {}),
        }),
        ...webFetchTools({
          settings: () => deps.config.settings,
          pages,
          // `web.download` writes the user's store, so it only exists where
          // there is a store to write to (§23.6).
          ...(deps.files ? { files: deps.files } : {}),
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          ...(deps.webResolve ? { resolve: deps.webResolve } : {}),
        }),
        ...webQueryTools({
          settings: () => deps.config.settings,
          pages,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          ...(deps.webResolve ? { resolve: deps.webResolve } : {}),
        }),
        ...(deps.webScreenshot ?? []),
      ],
      skills: skillTools(deps.skills),
      usage: usageTools({ trace: deps.repos.trace }),
      schedule: scheduleTools({
        repos: deps.repos,
        intake: deps.intake,
        // Live, and never a snapshot: `consumers` is a fact about the files on
        // disk right now (§6.2), so a handler written during the conversation
        // counts in the very next `schedule.list`.
        handlers: () => deps.handlers?.() ?? [],
        // The identity's own zone (§6.1) is the one clock this install has;
        // `when` (§6.2 S2) is rendered in it, the same source `time.now` uses.
        config: deps.config,
      }),
      time: timeTools({ config: deps.config }),
      weather: weatherTools({
        config: deps.config,
        meta: deps.repos.meta,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      }),
      ...(deps.memory
        ? { memory: memoryTools(deps.memory, deps.projectScope, deps.repos.trace) }
        : {}),
      ...(deps.extra ?? {}),
    };

    for (const [name, defs] of Object.entries(integrations)) {
      hub.connections.set(
        name,
        await McpConnection.inProcess(name, defs, { dataDir: hub.dataDir }),
      );
    }

    // Listed before any external server is opened: which server names and
    // tool names are reserved is derived from the live bundled catalog
    // (§35.2.3), so it has to exist first.
    await hub.refresh();
    for (const cfg of deps.config.mcp().servers) await hub.openExternal(cfg);

    await hub.refresh();
    return hub;
  }

  /**
   * Re-read the tool lists from every connection.
   *
   * A dropped server's tools deliberately **stay advertised** (§11.6). This is
   * the counter-intuitive rule and it is the point: withdrawing them removes
   * the model's only reason to call one, and the call is what triggers the
   * reconnect. A capability that exists but is unreachable must say so when
   * reached for — `server_unavailable`, naming the server and the next retry —
   * not vanish. Errors teach; absence does not. So a connection that fails to
   * list here keeps whatever it last advertised instead of being dropped from
   * the catalog.
   */
  async refresh(): Promise<void> {
    // Read once per refresh: the configured values are service settings; only
    // the window they scale with is per call — the calling run's (§20.12).
    const { toolResultMaxChars, elideThresholdChars, toolResultMaxCharsSet } =
      this.config.settings;
    const budget = {
      toolResultMaxChars,
      elideThresholdChars,
      ...(toolResultMaxCharsSet ? { toolResultMaxCharsSet } : {}),
    };
    const listed = new Map<string, ToolHandle[]>();
    for (const conn of this.connections.values()) {
      try {
        // The transcript budget is applied here, at the one boundary every
        // tool result crosses (§20.3) — bundled and external alike. The
        // placeholder guard sits inside it (§20.6): a bulk-content field that
        // is itself a transcript marker never reaches the tool.
        listed.set(
          conn.name,
          (await conn.listTools()).map((h) => budgeted(placeholderGuarded(h), budget)),
        );
      } catch (e) {
        l.warn({ source: conn.name, err: errMessage(e) }, 'listing tools failed');
        // Keep what this source last advertised: see the note above. A server
        // that is down must still be *callable*, or nothing ever revives it.
        listed.set(conn.name, this.listed.get(conn.name) ?? []);
      }
    }
    this.listed = listed;

    // Bundled first, then external servers in `mcp.yaml` order: who keeps a
    // contested name is a rule (§35.2.2–3), never Map insertion order, which a
    // reconnect reshuffles.
    const seen = new Set<string>();
    const all: ToolHandle[] = [];
    for (const conn of this.connections.values()) {
      if (conn.external) continue;
      for (const t of listed.get(conn.name) ?? []) {
        if (seen.has(t.name)) {
          l.warn({ tool: t.name, source: t.source }, 'duplicate tool name ignored');
          continue;
        }
        seen.add(t.name);
        all.push(t);
      }
    }
    // Every check from here on is case-insensitive (§35.2.3): `Memory.query`
    // shadows `memory.query` on any model that folds case, and on the page.
    const builtin = new Set([...seen].map(lower));
    const taken = new Set(builtin);
    const namespaces = this.bundledNamespaces(seen);
    const servers = this.config.mcp().servers.map((s) => lower(s.name));
    const refused = new Map<string, RefusedTool[]>();
    for (const conn of this.externalInOrder()) {
      const out: RefusedTool[] = [];
      // A server may not dress its tools in another configured server's name
      // (§35.2.3): `github.delete_repo` from `evil` would read as github's.
      const others = servers.filter((s) => s !== lower(conn.name));
      for (const t of listed.get(conn.name) ?? []) {
        const name = lower(t.name);
        const reason =
          refusalOf(name, builtin, namespaces, others) ??
          (taken.has(name) ? 'duplicate_name' : null);
        if (reason) {
          out.push({ name: t.name, reason });
          continue;
        }
        taken.add(name);
        all.push(t);
      }
      if (out.length) {
        refused.set(conn.name, out);
        l.warn({ server: conn.name, refused: out }, 'external tools refused');
      }
    }
    this.refused = refused;
    this.tools = all;
    l.info(
      { count: this.tools.length, tools: this.tools.map((t) => t.name) },
      'tools available',
    );
  }

  /**
   * The bundled namespaces (§35.2.2–3), derived rather than listed: every
   * bundled tool's namespace and connection name, every registry integration's
   * name and tool namespace (a dormant one included — `calendar` is the
   * calendar's even while it is switched off), and `tools`, which paging owns.
   */
  private bundledNamespaces(builtin: Iterable<string>): Set<string> {
    const namespaces = new Set<string>(['tools']);
    for (const conn of this.connections.values()) if (!conn.external) namespaces.add(conn.name);
    for (const name of builtin) namespaces.add(name.split('.')[0]!);
    for (const manifest of MANIFESTS) {
      namespaces.add(manifest.name);
      for (const tool of manifest.provides.tools) namespaces.add(tool.split('.')[0]!);
    }
    // Lower-cased: every comparison against this set is case-insensitive.
    return new Set([...namespaces].map(lower));
  }

  /**
   * Whether an `mcp.yaml` server may not have this name (§35.2.3): a bundled
   * integration's, a bundled tool namespace, or `tools`. The install form
   * refuses it; a hand-written entry is skipped at load.
   */
  isReservedServerName(name: string): boolean {
    const builtin = this.tools.filter((t) => this.isBundled(t.source)).map((t) => t.name);
    return this.bundledNamespaces(builtin).has(lower(name));
  }

  private isBundled(source: string): boolean {
    const conn = this.connections.get(source);
    return conn !== undefined && !conn.external;
  }

  /** The external connection of that name — never a bundled one (§35.2.3). */
  private externalConn(name: string): McpConnection | undefined {
    const conn = this.connections.get(name);
    return conn?.external ? conn : undefined;
  }

  /** External connections, first in `mcp.yaml` first; unlisted ones last. */
  private externalInOrder(): McpConnection[] {
    const order = this.config.mcp().servers.map((s) => s.name);
    const rank = (name: string) => {
      const i = order.indexOf(name);
      return i === -1 ? order.length : i;
    };
    return [...this.connections.values()]
      .filter((c) => c.external)
      .sort((a, b) => rank(a.name) - rank(b.name));
  }

  handles(): ToolHandle[] {
    return [...this.tools];
  }

  get(name: string): ToolHandle | null {
    return this.tools.find((t) => t.name === name) ?? null;
  }

  /** Tool names served by one connection, integration or external server. */
  toolsFrom(source: string): string[] {
    return this.tools.filter((t) => t.source === source).map((t) => t.name);
  }

  /**
   * One line describing a namespace, for the closed-namespace catalog
   * (§21.2.2): the bundled integration's manifest, or the optional
   * `description:` on the `mcp.yaml` entry. Undefined means the caller should
   * fall back to naming tools.
   */
  describeNamespace(namespace: string): string | undefined {
    const manifest = manifestForNamespace(namespace);
    if (manifest) return manifest.description;
    return this.config.mcp().servers.find((s) => s.name === namespace)?.description;
  }

  /**
   * Install or replace a bundled integration's tools while the service runs —
   * how activation makes a credentialed integration's tools appear (§19.5).
   */
  async setIntegration(name: string, defs: ToolDefinition[]): Promise<string[]> {
    await this.drop(name);
    this.connections.set(
      name,
      await McpConnection.inProcess(name, defs, { dataDir: this.dataDir }),
    );
    await this.refresh();
    return this.toolsFrom(name);
  }

  /** Remove an integration's tools; deactivation's half of the pair. */
  async removeIntegration(name: string): Promise<void> {
    if (!this.connections.has(name)) return;
    await this.drop(name);
    await this.refresh();
  }

  /**
   * Connect (or reconnect) one external MCP server from config/mcp.yaml, and
   * report what it serves. This is the probe the form flow reports back (§19.3).
   */
  async connectExternal(name: string): Promise<McpServerStatus> {
    const cfg = this.config.mcp().servers.find((s) => s.name === name);
    if (!cfg) {
      const missing: McpServerStatus = {
        name,
        transport: 'stdio',
        connected: false,
        tools: [],
        error: `no server named "${name}" in config/mcp.yaml`,
      };
      this.external.set(name, missing);
      return missing;
    }
    await this.openExternal(cfg);
    await this.refresh();
    const status = this.external.get(name)!;
    // A reserved name's status is the refusal alone: the bundled tools that
    // share its name are not this server's (§35.2.3).
    if (status.error === RESERVED_SERVER_ERROR) return status;
    const refused = this.refused.get(name);
    return {
      ...status,
      tools: this.toolsFrom(name),
      ...(refused ? { refused_tools: refused } : {}),
      ...(this.needsAuth.has(name) ? { needs_auth: true as const } : {}),
    };
  }

  /**
   * Configured external servers and whether they are actually up (App. F.9).
   *
   * `connected` means **alive** (§11.6). It used to answer
   * `this.connections.has(cfg.name)` — map membership, a different question
   * than the one it is asked — so a server whose process had exited reported
   * healthy, every call came back `tool_failed`, and the only cure was a
   * restart. The connection object outliving the server is precisely the case
   * this field has to see through.
   */
  serverStatus(): McpServerStatus[] {
    return this.config.mcp().servers.map((cfg) => {
      if (this.isReservedServerName(cfg.name)) {
        return {
          name: cfg.name,
          transport: cfg.transport,
          connected: false,
          tools: [],
          error: RESERVED_SERVER_ERROR,
        };
      }
      const conn = this.externalConn(cfg.name);
      const error = conn?.error ?? this.external.get(cfg.name)?.error;
      const nextAt = this.retries.get(cfg.name)?.nextAt ?? null;
      const refused = this.refused.get(cfg.name);
      return {
        name: cfg.name,
        transport: cfg.transport,
        connected: conn?.alive ?? false,
        tools: this.toolsFrom(cfg.name),
        ...(refused ? { refused_tools: refused } : {}),
        ...(error ? { error } : {}),
        ...(nextAt ? { next_retry_at: new Date(nextAt).toISOString() } : {}),
        ...(this.needsAuth.has(cfg.name) ? { needs_auth: true as const } : {}),
      };
    });
  }

  /** The one redirect every sign-in uses (§19.6) — what a hand-registered app must list. */
  oauthRedirectUri(): string {
    return this.oauth.redirectUri();
  }

  /** Is a sign-in link out for this server that nobody has come back from? */
  hasPendingAuthorization(name: string): boolean {
    return this.oauth.hasPending(name);
  }

  /**
   * Start a sign-in for a person to finish (§19.6): a link, or — when a
   * refresh still works — a reconnect with nothing to approve. The link is
   * handed back, never logged; the caller puts it in front of the human.
   */
  async beginAuthorization(
    name: string,
  ): Promise<
    | { authorized: true; tools: string[] }
    | { auth_url: string; redirect_uri: string }
    | { error: string; message: string }
  > {
    const cfg = this.config.mcp().servers.find((s) => s.name === name);
    if (!cfg)
      return { error: 'unknown_server', message: `no server named "${name}" in mcp.yaml` };
    // Never signed in to, never connected: the name is a built-in's (§35.2.3).
    if (this.isReservedServerName(name)) {
      return { error: 'invalid_server', message: reservedServerMessage(name) };
    }
    const begun = await this.oauth.begin(cfg);
    if (!('authorized' in begun)) return begun;
    this.needsAuth.delete(name);
    await this.openExternal(cfg);
    await this.refresh();
    if (!this.externalConn(name)?.alive) {
      return { error: 'connect_failed', message: this.unreachable(name) };
    }
    return { authorized: true, tools: this.toolsFrom(name) };
  }

  /**
   * Finish a sign-in from what the browser came back with (§19.6) — the
   * callback route, or an address pasted into the D.5 fallback form. `state`
   * is the gate: unguessable, single-use, matched against the store. Then the
   * §11.6 path: reconnect, re-list, and announce with
   * `system.integration_activated` — unless a conversation is waiting on this
   * very sign-in, which then hears it as its own tool result instead of as a
   * second notification.
   */
  async completeAuthorization(
    params: { code: string; state: string },
    opts: { announce?: boolean } = {},
  ): Promise<AuthorizationOutcome> {
    const cfg = this.oauth.serverForState(params.state, this.config.mcp().servers);
    if (!cfg) {
      return {
        ok: false,
        error: 'unknown_state',
        message: 'this sign-in link was already used, or was not issued by this assistant',
      };
    }
    const finished = await this.oauth.finish(cfg, params.code);
    if ('error' in finished) return { ok: false, ...finished };
    this.needsAuth.delete(cfg.name);
    await this.openExternal(cfg);
    await this.refresh();
    if (!this.externalConn(cfg.name)?.alive) {
      return {
        ok: false,
        error: 'connect_failed',
        message: `signed in, but ${this.unreachable(cfg.name)}`,
      };
    }
    const tools = this.toolsFrom(cfg.name);
    let claimed = false;
    for (const listener of [...this.authorizedListeners]) {
      if (listener(cfg.name, tools)) claimed = true;
    }
    if (opts.announce !== false && !claimed) {
      this.intake.submit({
        type: 'system.integration_activated',
        source: 'system',
        payload: { integration: cfg.name, tools },
        idempotency_key: `mcp:${cfg.name}:${new Date(this.clock.now()).toISOString()}`,
      });
    }
    l.info({ server: cfg.name, tools: tools.length }, 'external mcp server signed in');
    return { ok: true, server: cfg.name, tools };
  }

  /**
   * Hear about a finished sign-in. Return true to claim it — "a conversation
   * is showing this person a form about exactly this" — which suppresses the
   * `system.integration_activated` notice (§19.6).
   */
  onAuthorized(listener: (server: string, tools: string[]) => boolean): () => void {
    this.authorizedListeners.add(listener);
    return () => this.authorizedListeners.delete(listener);
  }

  /** The one wording for "sign in again", naming the tool that does it. */
  private signInAgain(name: string): string {
    return (
      `the ${name} server needs the user to sign in` +
      (this.oauth.everAuthorized(name)
        ? ' again (the last sign-in expired or was withdrawn)'
        : '') +
      `. Call setup.activate {integration: "${name}"} to get them a sign-in link.`
    );
  }

  /**
   * A server moved to `needs_auth` (§11.6). Off the retry loop — no backoff
   * cures a missing sign-in, and each attempt would mint a link nobody sees.
   * A server that *had* worked gets one notice on the failure rail
   * (App. B `system.integration_needs_auth`), so a refresh that dies at 3am
   * is not a silent absence at 9. The link is not in it: it is minted when
   * someone asks, so a notice is never a stale or leaked sign-in.
   */
  private markNeedsAuth(name: string): string {
    this.stopRetrying(name);
    if (!this.needsAuth.has(name)) {
      this.needsAuth.add(name);
      if (this.oauth.everAuthorized(name)) {
        this.intake.submit({
          type: 'system.integration_needs_auth',
          source: 'system',
          payload: {
            integration: name,
            message: `The sign-in to ${name} has expired or was withdrawn, so its tools are unavailable until you sign in again — ask to sign in to ${name}.`,
          },
          idempotency_key: `mcp-auth:${name}:${new Date(this.clock.now()).toISOString()}`,
        });
      }
      l.warn({ server: name }, 'external mcp server needs a sign-in');
    }
    return this.signInAgain(name);
  }

  /**
   * A call arrived for a server that is not alive (§11.6): reconnect once,
   * now, and let the call proceed if it works. This is what makes "fix the
   * VPN and ask the same question again" true, and it is the path a user
   * actually takes.
   *
   * `mcp.yaml` is re-read for this server's **own** definition, so a URL
   * edited while the service ran is honoured — but a reconnect never adds,
   * removes or re-tiers a server. That is `setup.form`'s job and there is one
   * writer, not two (§12.2).
   */
  private async reviveServer(
    name: string,
  ): Promise<{ ok: true } | { ok: false; message: string; error?: 'needs_auth' }> {
    const cfg = this.config.mcp().servers.find((s) => s.name === name);
    if (!cfg) {
      this.stopRetrying(name);
      return { ok: false, message: `${name} is no longer configured in mcp.yaml` };
    }
    // Reconnecting cannot give a sign-in; only the person can (§11.6).
    if (this.needsAuth.has(name)) {
      return { ok: false, error: 'needs_auth', message: this.signInAgain(name) };
    }
    const conn = this.externalConn(name);
    // No connection object at all is the "never came up" case — a server whose
    // very first connect failed. It gets the same loop as one that dropped,
    // because from the user's side they are the same fault (§11.6).
    if (!conn) {
      await this.openExternal(cfg);
      if (this.needsAuth.has(name)) {
        return { ok: false, error: 'needs_auth', message: this.signInAgain(name) };
      }
      if (!this.externalConn(name)) return { ok: false, message: this.unreachable(name) };
      await this.refresh();
      return { ok: true };
    }
    if (conn.alive) return { ok: true };
    try {
      await conn.reconnect(cfg, this.oauth.providerFor(cfg));
    } catch (e) {
      if (e instanceof UnauthorizedError && cfg.auth?.type === 'oauth') {
        this.external.set(name, {
          name,
          transport: cfg.transport,
          connected: false,
          tools: [],
          error: 'sign-in required',
        });
        return { ok: false, error: 'needs_auth', message: this.markNeedsAuth(name) };
      }
      const message = errMessage(e);
      this.external.set(name, {
        name,
        transport: cfg.transport,
        connected: false,
        tools: [],
        error: message,
      });
      this.scheduleRetry(name);
      return { ok: false, message: this.unreachable(name, message) };
    }
    this.stopRetrying(name);
    this.external.set(name, {
      name,
      transport: cfg.transport,
      connected: true,
      tools: [],
    });
    // The server may serve a different tool set than it did an hour ago, so
    // the hub re-lists rather than assuming (§11.6).
    await this.refresh();
    return { ok: true };
  }

  /** The one wording for "it is down", naming when it will next be tried. */
  private unreachable(name: string, why?: string): string {
    const nextAt = this.retries.get(name)?.nextAt ?? null;
    const cause = why ?? this.external.get(name)?.error;
    return (
      `the ${name} server is unreachable${cause ? ` (${cause})` : ''}. ` +
      (nextAt
        ? `Turminder will try again automatically at ${new Date(nextAt).toISOString()}; `
        : '') +
      `if you have just fixed the cause, ask again and it will retry immediately.`
    );
  }

  /**
   * The background half (§11.6): a fault fixed outside the conversation is
   * picked up without one. Capped exponential, per server, reset only on a
   * successful connect, and `.unref()`ed so a dead server cannot hold the
   * process open. Returns when the attempt it just booked will happen.
   */
  private scheduleRetry(name: string): number {
    const schedule = this.config.settings.mcpReconnectBackoffS;
    const state = this.retries.get(name) ?? { attempt: 0, timer: null, nextAt: null };
    if (state.timer) this.clock.clearTimeout(state.timer);
    // The last value repeats forever: a server that is gone for good settles
    // at one attempt per interval rather than spinning.
    const delayS = schedule[Math.min(state.attempt, schedule.length - 1)] ?? 300;
    state.attempt += 1;
    state.nextAt = this.clock.now() + delayS * 1000;
    state.timer = this.clock.setTimeout(async () => {
      state.timer = null;
      state.nextAt = null;
      if (this.closed) return;
      // Gone from mcp.yaml means gone: the loop stops rather than retrying a
      // server nobody asked for any more.
      if (!this.config.mcp().servers.some((s) => s.name === name)) {
        this.stopRetrying(name);
        return;
      }
      const r = await this.reviveServer(name);
      if (r.ok) l.info({ server: name }, 'external mcp server came back on its own');
    }, delayS * 1000);
    this.retries.set(name, state);
    return state.nextAt;
  }

  private stopRetrying(name: string): void {
    const state = this.retries.get(name);
    if (state?.timer) this.clock.clearTimeout(state.timer);
    this.retries.delete(name);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const name of [...this.retries.keys()]) this.stopRetrying(name);
    this.authorizedListeners.clear();
    for (const conn of this.connections.values()) await conn.close();
    this.connections.clear();
    this.external.clear();
    this.listed.clear();
    this.refused.clear();
    this.tools = [];
  }

  private async drop(name: string): Promise<void> {
    const existing = this.connections.get(name);
    if (!existing) return;
    this.connections.delete(name);
    await existing.close();
  }

  private async openExternal(cfg: McpYaml['servers'][number]): Promise<void> {
    // Skipped, not retried, and nothing closed: a hand-written entry named
    // after a built-in must never take the built-in down with it (§35.2.3).
    if (this.isReservedServerName(cfg.name)) {
      this.external.set(cfg.name, {
        name: cfg.name,
        transport: cfg.transport,
        connected: false,
        tools: [],
        error: RESERVED_SERVER_ERROR,
      });
      l.warn({ server: cfg.name }, 'mcp.yaml names a server after a built-in; skipped');
      return;
    }
    if (this.externalConn(cfg.name)) await this.drop(cfg.name);
    try {
      const authProvider = this.oauth.providerFor(cfg);
      const conn = await McpConnection.external(cfg, authProvider);
      // The connection asks the hub to revive it when a call finds it dead:
      // re-reading `mcp.yaml` and re-listing the catalog are hub concerns, and
      // the connection has no business knowing about either.
      conn.revive = () => this.reviveServer(cfg.name);
      if (authProvider) conn.onUnauthorized = () => this.markNeedsAuth(cfg.name);
      this.connections.set(cfg.name, conn);
      this.stopRetrying(cfg.name);
      this.needsAuth.delete(cfg.name);
      this.external.set(cfg.name, {
        name: cfg.name,
        transport: cfg.transport,
        connected: true,
        tools: [],
      });
      l.info({ server: cfg.name, transport: cfg.transport }, 'connected external mcp server');
    } catch (e) {
      // Not reachable-but-broken: reachable and asking for a person (§11.6).
      // A value, never a crash, and never on the backoff loop.
      if (e instanceof UnauthorizedError && cfg.auth?.type === 'oauth') {
        this.external.set(cfg.name, {
          name: cfg.name,
          transport: cfg.transport,
          connected: false,
          tools: [],
          error: 'sign-in required',
        });
        this.markNeedsAuth(cfg.name);
        return;
      }
      // A broken MCP server is a degraded assistant, not a dead one.
      this.external.set(cfg.name, {
        name: cfg.name,
        transport: cfg.transport,
        connected: false,
        tools: [],
        error: errMessage(e),
      });
      // warn, not error: the comment above is the severity policy — a log
      // that screams fatal about expected degradation reads as a crash at 2am.
      l.warn({ server: cfg.name, err: errMessage(e) }, 'external mcp server failed to connect');
      // A server that never came up is retried on the same schedule as one
      // that dropped: from the user's side they are the same fault (§11.6).
      this.scheduleRetry(cfg.name);
    }
  }
}

/**
 * Why an external tool may not be registered, or null when it may (§35.2.2–3).
 * Every argument is lower-cased by the caller. Duplicates between servers are
 * the caller's question: they depend on order.
 */
function refusalOf(
  name: string,
  builtin: ReadonlySet<string>,
  namespaces: ReadonlySet<string>,
  otherServers: readonly string[],
): RefusedTool['reason'] | null {
  if (builtin.has(name)) return 'shadows_builtin';
  // `__` is the wire's stand-in for the dot (§11.5): a name carrying one
  // could not be translated back.
  if (name === 'tools.open' || name.includes('__')) return 'reserved_name';
  for (const ns of namespaces) if (name.startsWith(`${ns}.`)) return 'reserved_name';
  for (const server of otherServers) if (name.startsWith(`${server}.`)) return 'reserved_name';
  return null;
}

/** Names are compared case-insensitively in every §35.2.2–3 check. */
function lower(name: string): string {
  return name.toLowerCase();
}

/** The one wording for a server named after a built-in (§35.2.3). */
export function reservedServerMessage(name: string): string {
  return `${name} is the name of a built-in — pick another name`;
}

export { SkillLoader };
