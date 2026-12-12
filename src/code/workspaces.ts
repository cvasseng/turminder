import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACES_IGNORE, type DataHome } from '../core/datadir.js';
import { log } from '../core/logger.js';

const l = log('code');

/** App. A: a workspace's name. Lower-case, so it is safe in a path and a key. */
export const WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Linux's limits on one name and on a whole path, in bytes. */
const NAME_MAX = 255;
const PATH_MAX = 4096;

export function validWorkspaceName(name: string): boolean {
  return WORKSPACE_NAME_RE.test(name);
}

/** The refusal every service-side path into a workspace can come back with. */
export interface InvalidPath {
  error: 'invalid_path';
  path: string;
  message: string;
}

export interface WorkspacePath {
  abs: string;
  /** Posix, normalised, workspace-relative. */
  rel: string;
}

/**
 * The one door into a workspace from the service side (§38.1). A run can leave
 * `leak -> /data/secrets/…` behind: dead inside the sandbox, live out here. So
 * a path is walked component by component with `lstat`, and a symlink anywhere
 * along it — the last component included — is a refusal, never a follow.
 * Absolute paths and anything that climbs out are refused before the walk.
 *
 * Only safe while the caller holds the workspace's run lock: with no run
 * changing the tree underneath, what `lstat` saw is what the write meets.
 */
export function resolveWorkspacePath(
  workspaceAbs: string,
  rel: string,
): WorkspacePath | InvalidPath {
  const refuse = (message: string): InvalidPath => ({
    error: 'invalid_path',
    path: rel,
    message,
  });
  if (typeof rel !== 'string' || rel.length === 0) return refuse('a path is required');
  if (rel.includes('\0')) return refuse('the path contains a null byte');
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) {
    return refuse('the path must be relative to the workspace');
  }
  const segments = rel.split(/[/\\]/).filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..')) return refuse('the path may not contain ..');
  if (!segments.length) return refuse('the path must name something inside the workspace');

  // Longer than the filesystem takes is a refusal here, before anything is
  // created, rather than an ENAMETOOLONG thrown out of the write.
  if (segments.some((seg) => Buffer.byteLength(seg) > NAME_MAX)) {
    return refuse(`a path component is longer than ${NAME_MAX} bytes`);
  }
  if (Buffer.byteLength(path.join(workspaceAbs, ...segments)) >= PATH_MAX) {
    return refuse('the path is longer than the filesystem takes');
  }

  let cursor = workspaceAbs;
  for (const [i, seg] of segments.entries()) {
    cursor = path.join(cursor, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (e) {
      // Nothing there yet: the rest of the path is created by the caller, as
      // real directories, under the same lock. Anything else is a refusal.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') break;
      return refuse(`${segments.slice(0, i + 1).join('/')} cannot be checked`);
    }
    if (st.isSymbolicLink()) {
      return refuse(
        `${segments.slice(0, i + 1).join('/')} is a symlink, which is never followed`,
      );
    }
  }
  return { abs: path.join(workspaceAbs, ...segments), rel: segments.join('/') };
}

export interface Measurement {
  bytes: number;
  entries: number;
  /**
   * The walk could not see everything — a directory it could not list, or
   * more than the entry cap. Fails closed: the caller counts it over quota.
   */
  incomplete: boolean;
}

const gone = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Size of a workspace (§38.1) — the walk never follows a link: a symlink counts
 * as its own few bytes, whatever it points at, and is never descended. Nothing
 * is opened, only listed and `lstat`ed. It fails closed: a directory it cannot
 * list (other than one that vanished) or more than `maxEntries` entries makes
 * the measurement `incomplete`, and the walk stops at the cap so a run that
 * made a million files cannot stall the service on every run and `code.list`.
 */
export function measureWorkspace(workspaceAbs: string, maxEntries: number): Measurement {
  let bytes = 0;
  let entries = 0;
  let incomplete = false;
  const walk = (dirAbs: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dirAbs);
    } catch (e) {
      if (!gone(e)) incomplete = true;
      return;
    }
    for (const entry of names) {
      if (incomplete) return;
      entries += 1;
      if (entries > maxEntries) {
        incomplete = true;
        return;
      }
      const abs = path.join(dirAbs, entry);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch (e) {
        if (!gone(e)) incomplete = true;
        continue;
      }
      bytes += st.size;
      if (st.isDirectory()) walk(abs);
    }
  };
  walk(workspaceAbs);
  return { bytes, entries, incomplete };
}

/**
 * The workspaces directory (§38.1) and the two kinds of exclusion a run needs:
 * one run per workspace (the run lock), and at most `code_max_concurrent`
 * runs at once across all of them (the global slot).
 */
export class Workspaces {
  readonly root: string;
  private readonly locked = new Set<string>();
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly home: DataHome,
    private readonly maxConcurrent: number,
  ) {
    this.root = home.path('workspaces');
  }

  dir(name: string): string {
    return path.join(this.root, name);
  }

  /** Real directories with a valid name. A link in `workspaces/` is not one. */
  list(): string[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.root);
    } catch {
      return [];
    }
    return entries
      .filter((n) => validWorkspaceName(n))
      .filter((n) => {
        try {
          return fs.lstatSync(this.dir(n)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  }

  /**
   * What holds the name: a workspace, nothing, or something else (a link or a
   * file a person put there). Checked before anything looks beneath the name,
   * so a link named like a workspace never has its target probed.
   */
  kind(name: string): 'workspace' | 'absent' | 'other' {
    try {
      return fs.lstatSync(this.dir(name)).isDirectory() ? 'workspace' : 'other';
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'other';
    }
  }

  exists(name: string): boolean {
    try {
      return fs.lstatSync(this.dir(name)).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Create the workspace if it is new: true when it was, false when it
   * existed, null when something that is not a directory has the name (a link
   * is never used as a workspace). `workspaces/` is prepared first, every
   * time, which is when a data dir scaffolded before §38 gains its ignore line,
   * in one commit (§38.1, §12.2).
   */
  create(name: string): boolean | null {
    this.ensureRoot();
    if (this.exists(name)) return false;
    try {
      fs.mkdirSync(this.dir(name), { mode: 0o700 });
    } catch {
      return null;
    }
    return true;
  }

  /**
   * Prepare `workspaces/`. The data repo's ignore line is checked every time,
   * not only when the directory is new: without it a person's own `git add -A`
   * in the data dir would walk into a workspace (§38.1).
   */
  private ensureRoot(): void {
    this.ignoreInDataRepo();
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private ignoreInDataRepo(): void {
    const file = this.home.path('.gitignore');
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!current.split(/\r?\n/).some((line) => line.trim() === WORKSPACES_IGNORE)) {
      fs.writeFileSync(file, `${current.replace(/\n*$/, '\n')}${WORKSPACES_IGNORE}\n`, 'utf8');
      this.home.git.commit('keep code workspaces out of git', ['.gitignore']);
      l.info('added workspaces/ to the data repo ignore file');
    }
  }

  /** The run lock: a release function, or null when a run already holds it. */
  tryLock(name: string): (() => void) | null {
    if (this.locked.has(name)) return null;
    this.locked.add(name);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.locked.delete(name);
    };
  }

  isLocked(name: string): boolean {
    return this.locked.has(name);
  }

  /**
   * A global slot (§38.3): the call waits for one. Null when the signal fired
   * while waiting — the caller says `stopped`.
   */
  async acquireSlot(signal?: AbortSignal): Promise<(() => void) | null> {
    if (signal?.aborted) return null;
    if (this.running >= this.maxConcurrent) {
      const got = await new Promise<boolean>((resolve) => {
        const wake = (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve(true);
        };
        const onAbort = (): void => {
          const i = this.waiting.indexOf(wake);
          if (i >= 0) this.waiting.splice(i, 1);
          resolve(false);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiting.push(wake);
      });
      if (!got) return null;
    } else {
      this.running += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      // The slot passes straight to the next waiter: `running` stays put.
      if (next) next();
      else this.running -= 1;
    };
  }
}
