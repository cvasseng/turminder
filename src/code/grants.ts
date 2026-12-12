import fs from 'node:fs';
import YAML from 'yaml';
import { z } from 'zod';
import { loadYamlFile } from '../core/config.js';
import type { DataHome } from '../core/datadir.js';
import { UserFacingError, errMessage } from '../core/errors.js';
import { log } from '../core/logger.js';
import {
  formatHostSpec,
  parseHostSpec,
  type EgressPolicy,
  type KeyResolution,
  type UpstreamAuth,
} from './egress.js';

const l = log('code:grants');

/** Data-dir-relative; carved out of `config.write` (F.6). */
export const WORKSPACES_FILE = 'config/workspaces.yaml';

/* ── G.15 ───────────────────────────────────────────────────────────────── */

const HostField = z.string().refine((h) => {
  const p = parseHostSpec(h);
  return !('error' in p) && p.port === undefined && p.host === h;
}, 'an exact host, lower-case, no port, no wildcard');

export const NetworkEntrySchema = z.strictObject({
  host: HostField,
  port: z.number().int().min(1).max(65535).optional(),
  private: z.boolean().optional(),
  /**
   * §38.5 — the proxy adds it. Its shape is checked here; what it may say is
   * checked by `entryAuth`, and an entry that fails that keeps its host and
   * loses its key, rather than the whole file granting nothing.
   */
  auth: z.strictObject({ header: z.string().min(1), value: z.string().min(1) }).optional(),
});

export const WorkspaceRecordSchema = z.strictObject({
  name: z.string().min(1),
  files: z.boolean().optional(),
  granted_at: z.string().optional(),
  reason: z.string().optional(),
  network: z.array(NetworkEntrySchema),
});

export const WorkspacesYamlSchema = z
  .strictObject({ workspaces: z.array(WorkspaceRecordSchema) })
  .refine(
    (doc) => new Set(doc.workspaces.map((w) => w.name)).size === doc.workspaces.length,
    'one record per workspace',
  );

export type NetworkEntry = z.infer<typeof NetworkEntrySchema>;
export type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;
export type WorkspacesYaml = z.infer<typeof WorkspacesYamlSchema>;

export interface WorkspacesUnreadable {
  error: 'workspaces_unreadable';
  message: string;
}

const HEADER = `# Network granted to code workspaces (§38.4, App. G.15).
# Written only by code.request_network's form; carved out of config.write,
# because a host an agent can grant itself is not one the user approved.
`;

/* ── §38.5: a key for a granted host ───────────────────────────────────── */

/** `auth.header` and `auth.prefix` when the agent names none (F.24). */
export const DEFAULT_AUTH_HEADER = 'Authorization';
export const DEFAULT_AUTH_PREFIX = 'Bearer ';

/** What a key in the secret store may be called (G.6, the form's own check). */
const STORE_KEY = /^[A-Za-z0-9_.-]+$/;
/** RFC 9110 `token`. */
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/**
 * Printable ASCII and spaces without `$`, at most 40 characters (§38.5): a
 * prefix can never hold a second `${secret:…}` reference.
 */
const AUTH_PREFIX = /^[\x20-\x23\x25-\x7e]{0,40}$/;
/** Headers the proxy writes itself, or that describe the connection (§38.5). */
const NOT_A_KEY_HEADER = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'cookie',
]);

/**
 * The key's name (§38.5): `CODE_<workspace>__<host>`, and `_<port>` when the
 * entry names one — both as written. Neither a workspace name nor a host may
 * hold `_`, so two different combinations never share a name; `null` for a
 * host that cannot carry a key (an `_` in it, or a name the store does not
 * take, such as an IPv6 address).
 */
export function authKeyName(workspace: string, host: string, port?: number): string | null {
  if (host.includes('_') || workspace.includes('_')) return null;
  const name = `CODE_${workspace}__${host}${port !== undefined ? `_${port}` : ''}`;
  return STORE_KEY.test(name) ? name : null;
}

export interface InvalidAuth {
  error: 'invalid_auth';
  message: string;
}

/**
 * What `auth` may say (§38.5) — for one host, its header and its prefix.
 * Null when it may say it.
 */
export function checkAuth(
  workspace: string,
  at: { host: string; port?: number },
  header: string,
  prefix: string,
): InvalidAuth | null {
  const shown = formatHostSpec(at);
  const bad = (message: string): InvalidAuth => ({ error: 'invalid_auth', message });
  if (!HTTP_TOKEN.test(header)) {
    return bad(`the auth header for ${shown} is not an HTTP header name, e.g. Authorization`);
  }
  const lower = header.toLowerCase();
  if (NOT_A_KEY_HEADER.has(lower) || lower.startsWith('proxy-')) {
    return bad(
      `the auth header for ${shown} may not be ${header}: the proxy writes it itself, or it is about the connection — name the header the API reads its key from`,
    );
  }
  if (!AUTH_PREFIX.test(prefix)) {
    return bad(
      `the auth prefix for ${shown} must be printable ASCII and spaces without $, at most 40 characters`,
    );
  }
  if (authKeyName(workspace, at.host, at.port) === null) {
    return bad(
      `${shown} cannot carry a key: a key is stored under a name made from the host, and this host's name cannot be one`,
    );
  }
  return null;
}

/** An entry's key as the proxy uses it. */
export interface GrantAuth {
  header: string;
  /** Literal: a reference-looking text in it is never resolved. */
  prefix: string;
  /** The one `${secret:…}` reference — never resolved here. */
  ref: string;
}

/**
 * The entry's `auth`, if it may be used (§38.5, checked again when the file
 * is read): the rules above, and a value that is a prefix followed by the one
 * reference to this entry's own key. Anything else is ignored with its key —
 * the host stays granted without one.
 */
export function entryAuth(workspace: string, entry: NetworkEntry): GrantAuth | null {
  if (!entry.auth) return null;
  // The reference is the value's end; everything before it is the prefix,
  // taken literally — only this entry's own key is ever resolved for it.
  const m = entry.auth.value.match(/^(.*)(\$\{secret:([A-Za-z0-9_.-]+)\})$/);
  if (!m) return null;
  const prefix = m[1]!;
  if (checkAuth(workspace, entry, entry.auth.header, prefix)) return null;
  if (m[3] !== authKeyName(workspace, entry.host, entry.port)) return null;
  return { header: entry.auth.header, prefix, ref: m[2]! };
}

/** The value the grant entry records for a key (G.15). */
export function authValue(
  workspace: string,
  at: { host: string; port?: number },
  prefix: string,
): string {
  return `${prefix}\${secret:${authKeyName(workspace, at.host, at.port)}}`;
}

/** Whether `/files` is mounted for a workspace with this record (§38.4). */
export function filesMounted(record: WorkspaceRecord | null): boolean {
  return !record || record.network.length === 0 || record.files === true;
}

/**
 * The workspace grant as an egress policy (§38.4 step 1): the host must equal
 * an entry's host, and the port that entry's port — 443 for `CONNECT` and 80
 * for plain HTTP when the entry names none. A private address passes only for
 * an entry recorded `private: true`.
 */
export function grantPolicy(
  entries: readonly NetworkEntry[],
  keys?: {
    workspace: string;
    /** The config loader's resolver (G.6), called per request. */
    resolve: (value: string) => KeyResolution;
  },
): EgressPolicy {
  return (req) => {
    const host = req.host.toLowerCase();
    const entry = entries.find(
      (e) => e.host === host && (e.port ?? (req.kind === 'connect' ? 443 : 80)) === req.port,
    );
    if (!entry) return { allow: false };
    const allowPrivate = entry.private === true;
    // A key rides only on plain HTTP, which leaves as TLS; a tunnel carries
    // none (§38.5).
    const auth = keys && req.kind === 'http' ? entryAuth(keys.workspace, entry) : null;
    if (!auth || !keys) return { allow: true, allowPrivate };
    const upstream: UpstreamAuth = {
      header: auth.header,
      value: () => {
        const key = keys.resolve(auth.ref);
        return 'error' in key ? key : { value: `${auth.prefix}${key.value}` };
      },
      tlsPort: entry.port ?? 443,
      entry: formatHostSpec(entry),
    };
    return { allow: true, allowPrivate, auth: upstream };
  };
}

/**
 * `config/workspaces.yaml` (G.15): read at the start of every run, written
 * only by `code.request_network`. A file that does not parse grants nothing
 * and is never overwritten (§35.1.2).
 */
export class WorkspaceGrants {
  constructor(private readonly home: DataHome) {}

  private get file(): string {
    return this.home.path('config', 'workspaces.yaml');
  }

  read(): WorkspacesYaml | WorkspacesUnreadable {
    try {
      return (
        loadYamlFile(this.file, WORKSPACES_FILE, WorkspacesYamlSchema) ?? { workspaces: [] }
      );
    } catch (e) {
      const reason =
        e instanceof UserFacingError && e.detail ? `${e.message}: ${e.detail}` : errMessage(e);
      return {
        error: 'workspaces_unreadable',
        message: `${WORKSPACES_FILE} exists but cannot be read (${reason}). Nothing was recorded: fix or revert that file first, then ask again.`,
      };
    }
  }

  /** One workspace's record; none when the file does not parse (it grants nothing). */
  recordFor(name: string): WorkspaceRecord | null {
    const doc = this.read();
    if ('error' in doc) {
      l.warn('config/workspaces.yaml is unusable; no workspace has network until it is fixed');
      return null;
    }
    return doc.workspaces.find((w) => w.name === name) ?? null;
  }

  /**
   * Replace one workspace's record, or remove it when its host list is empty
   * (G.15), and commit. Re-read first: the form may have been open a while.
   */
  replace(
    name: string,
    record: WorkspaceRecord | null,
    message: string,
  ): null | WorkspacesUnreadable {
    const doc = this.read();
    if ('error' in doc) {
      l.error('config/workspaces.yaml is unusable; refusing to overwrite it');
      return doc;
    }
    const others = doc.workspaces.filter((w) => w.name !== name);
    const next: WorkspacesYaml = {
      workspaces: record && record.network.length ? [...others, record] : others,
    };
    fs.writeFileSync(this.file, `${HEADER}${YAML.stringify(next)}`, 'utf8');
    this.home.git.commit(message, [WORKSPACES_FILE]);
    l.info(
      { workspace: name, hosts: record?.network.length ?? 0 },
      'workspace network written',
    );
    return null;
  }
}
