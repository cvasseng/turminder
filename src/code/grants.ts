import fs from 'node:fs';
import YAML from 'yaml';
import { z } from 'zod';
import { loadYamlFile } from '../core/config.js';
import type { DataHome } from '../core/datadir.js';
import { UserFacingError, errMessage } from '../core/errors.js';
import { log } from '../core/logger.js';
import { parseHostSpec, type EgressPolicy } from './egress.js';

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
  /** §38.5 — recorded and kept; the proxy does nothing with it yet. */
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
export function grantPolicy(entries: readonly NetworkEntry[]): EgressPolicy {
  return (req) => {
    const host = req.host.toLowerCase();
    const entry = entries.find(
      (e) => e.host === host && (e.port ?? (req.kind === 'connect' ? 443 : 80)) === req.port,
    );
    return entry ? { allow: true, allowPrivate: entry.private === true } : { allow: false };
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
