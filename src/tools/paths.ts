import fs from 'node:fs';
import path from 'node:path';
import type { DataHome } from '../core/datadir.js';

/** Writable roots for `config.write` (App. F.6). Everything else is refused. */
export const CONFIG_WRITE_ROOTS = ['config', 'handlers', 'skills'] as const;

/**
 * Files inside `config/` that `config.write` may never touch, whatever the
 * grant says (§14.4.1, App. F.6). Each has a human in its only write path:
 *
 * - `mcp.yaml` — an MCP server definition is arbitrary code execution, so it is
 *   installed only through a form the user submits (§19.3).
 * - `integrations.yaml` — written by the activation flows alone (§19.5).
 * - `channels.yaml` — device tokens are CLI-managed (App. E).
 * - `grants.yaml` — a capability an agent can write itself is not one the user
 *   granted, so it goes through `setup.request_access` and a form.
 * - `workspaces.yaml` — the same, for a code workspace's network: a host is
 *   granted only through `code.request_network`'s form (§38.4).
 */
export const CONFIG_WRITE_DENIED: Record<string, string> = {
  'config/mcp.yaml':
    'MCP servers are installed only through the setup form flow — propose one with setup.form, never by writing this file',
  'config/integrations.yaml':
    'integration activation is written only by setup.activate / setup.deactivate',
  'config/channels.yaml': 'device tokens are managed with `turminder token`, not from here',
  'config/grants.yaml':
    'tool access is granted only through setup.request_access, where the user approves it',
  'config/workspaces.yaml':
    "a workspace's network is granted only through code.request_network, where the user approves it",
};

/** The settings file whose pinned half `config.write` keeps (§35.1.1). */
export const SETTINGS_FILE = 'config/turminder.yaml';

/**
 * The pinned half of `config/turminder.yaml` (§35.1.1), as dotted key paths.
 * The file stays writable through `config.write` — it holds ordinary settings
 * the user may ask chat to change — but these keys decide what the assistant
 * may do without asking, and a grant the model can write itself is not one the
 * user gave; `daemon.notify_command`, `files.dir` and `systools` name what
 * gets executed or where files land, and `code` is the sandbox's limits.
 * Every write keeps the values the file on disk already carries.
 */
export const SETTINGS_PINNED_KEYS = [
  'bind',
  'chat.tools',
  'chat.confirm',
  'secrets',
  'web.fetch_allow_private_hosts',
  'data_defaults.confirm_ttl_s',
  'data_defaults.form_timeout_s',
  'daemon.notify_command',
  'files.dir',
  'systools',
  // The sandbox's limits (§38): a model that could raise them could give its
  // own code a bigger box.
  'code',
] as const;

export class PathRejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'PathRejected';
  }
}

export interface ResolvedPath {
  abs: string;
  /** Path segments, normalised — `[]` for the root itself. */
  segments: string[];
  /** Posix-style relative path, which is what tools and events speak. */
  rel: string;
}

/**
 * Resolve a relative path underneath `root`: normalised, symlink-free, and
 * provably inside. Shared by `config.write` (App. F.6) and the file store
 * (App. F.8) so the two cannot drift — the containment argument is the same one
 * in both places, and one implementation is one thing to get right.
 */
export function resolveInside(root: string, rel: string): ResolvedPath {
  if (typeof rel !== 'string') throw new PathRejected('path is required');
  if (path.isAbsolute(rel)) throw new PathRejected('path must be relative');
  if (rel.includes('\0')) throw new PathRejected('path contains a null byte');

  const normalised = path.normalize(rel).replace(/^(\.\/)+/, '');
  if (normalised.startsWith('..')) throw new PathRejected('path escapes the root');
  const segments =
    normalised === '' || normalised === '.'
      ? []
      : normalised.split(/[/\\]/).filter((s) => s.length > 0 && s !== '.');

  const abs = path.join(root, ...segments);
  // No symlinks anywhere along the existing part of the path: following one is
  // how a path inside the root ends up writing outside it.
  let cursor = root;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) {
      throw new PathRejected(`path component is a symlink: ${seg}`);
    }
  }
  const resolvedRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  if (segments.length && !path.resolve(abs).startsWith(path.join(resolvedRoot, path.sep))) {
    throw new PathRejected('path escapes the root');
  }
  return { abs, segments, rel: segments.join('/') };
}

/**
 * Resolve a data-dir-relative path for the config integration. Inside one of
 * the allowed roots — `memory/` (the memory agent's), `files/` (the files
 * integration's), `secrets/` and `events.db` are refused regardless of grants.
 */
export function resolveWritablePath(home: DataHome, rel: string): string {
  if (!rel) throw new PathRejected('path is required');
  const { abs, segments } = resolveInside(home.root, rel);

  const root = segments[0];
  if (!root || !CONFIG_WRITE_ROOTS.includes(root as (typeof CONFIG_WRITE_ROOTS)[number])) {
    throw new PathRejected(
      `path must be under ${CONFIG_WRITE_ROOTS.map((r) => `${r}/`).join(', ')} (got "${rel}")`,
    );
  }
  if (segments.length < 2) throw new PathRejected('path must name a file, not a directory');

  const joined = segments.join('/');
  const denied = CONFIG_WRITE_DENIED[joined];
  if (denied) throw new PathRejected(`${joined} is not writable: ${denied}`);
  // On a case-insensitive filesystem `config/GRANTS.yaml` *is* the carved-out
  // file, so a protected path is matched lower-cased, on every platform
  // (§35.1.1). Only an exact-case path reaches its owner's rules.
  const lower = joined.toLowerCase();
  const collides = [...Object.keys(CONFIG_WRITE_DENIED), SETTINGS_FILE].find(
    (p) => p !== joined && p.toLowerCase() === lower,
  );
  if (collides) {
    throw new PathRejected(
      `${joined} differs from the protected file ${collides} only by case, and on a case-insensitive filesystem they are the same file — use ${collides} exactly`,
    );
  }
  return abs;
}

function basename(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}

function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/**
 * Plain Levenshtein distance over two strings. Small and dependency-free
 * (App. J) — exactly what "did you mean" needs, and nothing it doesn't.
 */
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= n; j += 1) {
      cur[j] =
        a[i - 1] === b[j - 1]
          ? prev[j - 1]!
          : 1 + Math.min(prev[j]!, cur[j - 1]!, prev[j - 1]!);
    }
    prev = cur;
  }
  return prev[n]!;
}

/**
 * Up to 3 existing store paths a `not_found` guess probably meant (App. F.8,
 * F.14, X3): ranked by basename edit distance, then by sharing the attempted
 * directory — a misspelled filename is common, a misremembered directory is
 * not. Computed from the store's own listing (`existing`), never a model
 * call, and empty when nothing is close enough to be worth suggesting.
 */
export function didYouMean(existing: string[], attempted: string): string[] {
  const attemptedBase = basename(attempted).toLowerCase();
  const attemptedDir = dirname(attempted);
  return existing
    .map((candidate) => {
      const candidateBase = basename(candidate).toLowerCase();
      return {
        candidate,
        distance: levenshtein(attemptedBase, candidateBase),
        sameDir: dirname(candidate) === attemptedDir,
        candidateLen: candidateBase.length,
      };
    })
    .filter(
      ({ distance, candidateLen }) =>
        distance <= Math.max(2, Math.ceil(Math.max(attemptedBase.length, candidateLen) / 2)),
    )
    .sort((a, b) => a.distance - b.distance || Number(b.sameDir) - Number(a.sameDir))
    .slice(0, 3)
    .map((m) => m.candidate);
}
