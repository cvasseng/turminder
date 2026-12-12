import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { UserFacingError } from './errors.js';
import { GitRepo } from './git.js';
import { log } from './logger.js';
import { nowIso } from './time.js';
import { randomToken } from './ids.js';
import { tokenSha256 } from './tokens.js';

const l = log('datadir');

/** Data-dir layout version (App. G.10). Bumped only for on-disk layout changes. */
export const LAYOUT_VERSION = 5;

const ManifestSchema = z.strictObject({
  layout_version: z.number().int().positive(),
  created_at: z.string(),
  /**
   * What Turminder wrote, not what the user meant (§12.3, G.10): data-dir path
   * -> sha256 of the content we installed. A file that still hashes to its
   * recorded value is ours to keep current; one that does not is theirs, and
   * is never touched again.
   */
  shipped: z.record(z.string(), z.string()).default({}),
});
export type Manifest = z.infer<typeof ManifestSchema>;

/**
 * One asset `src/prompts/library/` ships, handed *down* to this module rather
 * than imported: `core` imports nothing above itself (App. I), and the layout-5
 * migration needs to know what the shipped bytes are.
 */
export interface ShippedAssetContent {
  path: string;
  content: string;
}

/** The hash the `shipped:` map records (§12.3), and the one App. B keys on. */
export function assetHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * A handler or skill in the data dir that failed to parse or validate. Both
 * loaders already collected these and both already logged them; what neither
 * did was tell anyone, which is how two weeks passed with a dead handler
 * (§12.3). The loaders are constructed below the intake in the module graph
 * (App. I), so the event is emitted through an injected reporter rather than
 * by importing upward.
 */
export interface AssetLoadFailure {
  category: 'handlers' | 'skills';
  /** Data-dir-relative, e.g. `handlers/watch-changed.md`. */
  file: string;
  message: string;
  /** Whether the path is in the MANIFEST `shipped:` map — ours, or theirs. */
  shipped: boolean;
}

export type AssetInvalidReporter = (failure: AssetLoadFailure) => void;

/**
 * Directories that are part of the git-tracked "source half" (§12.2). `files/`
 * is in it because every assistant write to the store is a commit (§18.2) —
 * "what did you change in my todo list" is answered by `git log -p`. `embeds/`
 * is in it for the same reason, minus `embeds/tmp/`: a promoted mini-app gets
 * history and rollback, while scratch dashboards must not spam the log (§22.1).
 */
const SOURCE_DIRS = ['config', 'memory', 'handlers', 'skills', 'files', 'embeds'] as const;
/** Directories excluded from git and from backup. */
const DERIVED_DIRS = ['secrets', 'cache', 'uploads'] as const;

const EMBEDS_TMP_IGNORE = 'embeds/tmp/';
const UPLOADS_IGNORE = 'uploads/';
/**
 * Code workspaces (§38.1): runs write large and numerous files that the data
 * repo must not track. Exported because the line is checked for each time the
 * code integration prepares `workspaces/`, not by a layout step — an older
 * data dir gains it then, in one commit.
 */
export const WORKSPACES_IGNORE = 'workspaces/';

const DATA_GITIGNORE = `# Machine data and secrets never enter git (spec §12.2).
events.db
events.db-wal
events.db-shm
secrets/
cache/
${EMBEDS_TMP_IGNORE}
${UPLOADS_IGNORE}
${WORKSPACES_IGNORE}
`;

const DEFAULT_TURMINDER_YAML = `# Turminder service settings (spec App. G.1).
# Everything here is optional; the values shown are the shipped defaults.
bind: 127.0.0.1:7787
data_defaults:
  max_depth: 5
  retry_attempts: 3
  conversation_idle_min: 30
  conversation_archive_days: 30 # §9 — 0 never archives
  futile_streak_threshold: 3   # §20.9
  futile_target_threshold: 3   # §37.2
  spa_text_floor_chars: 500    # §20.9, App. F.5
search:
  searxng_url: http://127.0.0.1:8080
scheduler:
  background_concurrency: 1
files:
  # dir: /home/you/vault   # point the store at an Obsidian vault instead (§18.2)
  quiescence_s: 30
  markers: ["@turminder"]
  watch_rate_limit_s: 600
  sync_max_mb: 50         # §18.6 desktop sync, per file
systools:                 # §23.1 — path overrides; default: probe $PATH
  chromium: null          # e.g. /usr/bin/chromium
  gpg: null               # §27.1 gpg secret backend
  git: null               # §12.2 data-repo versioning
  pdftoppm: null          # §34.4 PDF → JPEG pages for printers with no PDF interpreter
  bwrap: null             # §38.2 the code sandbox (Linux)
secrets:                  # §27.1
  backend: auto           # auto | os | gpg | plain — pinned at onboarding
  gpg_key: null           # recipient key id, gpg backend only
uploads:                  # §26.1
  max_mb: 20
  ttl_days: 30
  image_context_turns: 2  # §26.3
gateway:
  # public_url: https://turminder.example.net   # base URL for QR connect (§24.3)
  public_url: null
retention_days: 90
`;

/** Shipped `.turminderignore` (App. G.11): editor and sync detritus. */
const DEFAULT_TURMINDERIGNORE = `# Paths excluded from watching and indexing (spec §18.2, App. G.11).
# gitignore syntax. Edit freely; it is only created when missing.
.obsidian/
.trash/
*.tmp
*.swp
*~
*.sync-conflict-*
`;

/** Resolution order per §12.1: --data-dir flag -> env -> ~/.turminder. */
export function resolveDataDir(flag?: string): string {
  const raw = flag ?? process.env.TURMINDER_DATA_DIR ?? path.join(os.homedir(), '.turminder');
  const expanded = raw.startsWith('~')
    ? path.join(os.homedir(), raw.slice(1).replace(/^[/\\]/, ''))
    : raw;
  return path.resolve(expanded);
}

export interface OpenDataHomeResult {
  home: DataHome;
  created: boolean;
  /** Set only when a ui device token was generated on this run (App. E). */
  newUiToken?: string;
}

/**
 * The single directory that is the complete state of the assistant (§12.1).
 * Owns nothing but paths, the MANIFEST, and the scaffold.
 */
export class DataHome {
  readonly root: string;
  readonly git: GitRepo;

  constructor(root: string) {
    this.root = root;
    this.git = new GitRepo(root);
  }

  path(...rel: string[]): string {
    return path.join(this.root, ...rel);
  }

  get configDir(): string {
    return this.path('config');
  }
  get memoryDir(): string {
    return this.path('memory');
  }
  get handlersDir(): string {
    return this.path('handlers');
  }
  get skillsDir(): string {
    return this.path('skills');
  }
  /** The default file store root; `files.dir` may point elsewhere (§18.2). */
  get filesDir(): string {
    return this.path('files');
  }
  get secretsDir(): string {
    return this.path('secrets');
  }
  /** Persistent embeds (§22.1); the ephemeral ones live under `tmp/`. */
  get embedsDir(): string {
    return this.path('embeds');
  }
  get embedsTmpDir(): string {
    return this.path('embeds', 'tmp');
  }
  get cacheDir(): string {
    return this.path('cache');
  }
  /** Chat attachments (§26.1): content-addressed, gitignored, TTL-pruned. */
  get uploadsDir(): string {
    return this.path('uploads');
  }
  get dbPath(): string {
    return this.path('events.db');
  }
  get manifestPath(): string {
    return this.path('MANIFEST');
  }

  exists(): boolean {
    return fs.existsSync(this.manifestPath);
  }

  readManifest(): Manifest {
    let text: string;
    try {
      text = fs.readFileSync(this.manifestPath, 'utf8');
    } catch {
      throw new UserFacingError(
        'manifest_missing',
        `no MANIFEST in ${this.root} — is this a Turminder data dir?`,
      );
    }
    const parsed = ManifestSchema.safeParse(YAML.parse(text));
    if (!parsed.success) {
      throw new UserFacingError(
        'manifest_invalid',
        `MANIFEST in ${this.root} is not valid`,
        parsed.error.issues
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; '),
      );
    }
    return parsed.data;
  }

  writeManifest(m: Manifest): void {
    fs.writeFileSync(this.manifestPath, YAML.stringify(m), 'utf8');
  }

  /** The `shipped:` map (G.10): data-dir path -> sha256 of what we installed. */
  shippedHashes(): Record<string, string> {
    return this.readManifest().shipped;
  }

  /** Merge entries into `shipped:`. Only ever called after writing the bytes. */
  recordShipped(entries: Record<string, string>): void {
    if (!Object.keys(entries).length) return;
    const m = this.readManifest();
    this.writeManifest({ ...m, shipped: { ...m.shipped, ...entries } });
  }
}

function writeIfAbsent(file: string, contents: string, mode?: number): boolean {
  if (fs.existsSync(file)) return false;
  fs.writeFileSync(file, contents, mode === undefined ? 'utf8' : { encoding: 'utf8', mode });
  return true;
}

/**
 * Fold the interim `config/sources.yaml` into activation records (§19.5, G.12)
 * and delete it. Poller enablement is part of an integration's activation, so
 * two files saying whether Asana is on was one too many.
 *
 * Credentials already on disk imply an active integration: upgrading must not
 * silently switch off a setup that was working yesterday.
 */
function foldSourcesIntoIntegrations(home: DataHome): void {
  const sourcesFile = home.path('config', 'sources.yaml');
  const raw = fs.existsSync(sourcesFile)
    ? ((YAML.parse(fs.readFileSync(sourcesFile, 'utf8')) ?? {}) as Record<string, any>)
    : {};
  const secretsFile = home.path('secrets', 'secrets.yaml');
  const secrets = fs.existsSync(secretsFile)
    ? ((YAML.parse(fs.readFileSync(secretsFile, 'utf8')) ?? {}) as Record<string, unknown>)
    : {};
  const hasGoogleToken = fs.existsSync(home.path('secrets', 'google-token.json'));

  const records: Record<string, unknown> = {};
  const asana = raw.asana;
  const asanaCredentialled = Boolean(asana?.pat || secrets.ASANA_PAT);
  if (asanaCredentialled && (asana?.enabled ?? true)) {
    records.asana = {
      active: true,
      activated_at: nowIso(),
      settings: {
        ...(asana?.poll_seconds ? { poll_interval_s: asana.poll_seconds } : {}),
        ...(asana?.workspaces?.length ? { workspaces: asana.workspaces } : {}),
        ...(asana?.inbox_section ? { inbox_section: asana.inbox_section } : {}),
        ...(asana?.daily_section ? { daily_section: asana.daily_section } : {}),
        ...(asana?.include_comments !== undefined
          ? { include_comments: asana.include_comments }
          : {}),
        ...(asana?.max_per_poll ? { max_per_poll: asana.max_per_poll } : {}),
        ...(asana?.watch_daily !== undefined ? { watch_daily: asana.watch_daily } : {}),
      },
    };
  }

  const calendar = raw.google_calendar;
  if (hasGoogleToken && (calendar?.enabled ?? true)) {
    records['google-calendar'] = {
      active: true,
      activated_at: nowIso(),
      settings: {
        ...(calendar?.poll_seconds ? { poll_interval_s: calendar.poll_seconds } : {}),
        ...(calendar?.lead_minutes ? { upcoming_lead_min: calendar.lead_minutes } : {}),
        ...(calendar?.calendars?.length ? { calendars: calendar.calendars } : {}),
        ...(calendar?.watch_changes !== undefined
          ? { watch_changes: calendar.watch_changes }
          : {}),
      },
    };
  }

  const target = home.path('config', 'integrations.yaml');
  if (Object.keys(records).length && !fs.existsSync(target)) {
    fs.writeFileSync(target, YAML.stringify({ integrations: records }), 'utf8');
    l.info(
      { integrations: Object.keys(records) },
      'migrated sources.yaml into integrations.yaml',
    );
  }
  if (fs.existsSync(sourcesFile)) {
    fs.rmSync(sourcesFile);
    l.info('removed config/sources.yaml; activation records replace it');
  }
  home.git.commit('layout 2: fold sources.yaml into integrations.yaml', ['config']);
}

/**
 * Make room for embeds (§22.1). `openDataHome` creates the directories on every
 * start, so all this step has to add is the ignore line — an install scaffolded
 * before embeds existed has a `.gitignore` that would otherwise track every
 * scratch dashboard the assistant ever drew.
 */
function addEmbedsIgnore(home: DataHome): void {
  const file = home.path('.gitignore');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (current.split(/\r?\n/).some((line) => line.trim() === EMBEDS_TMP_IGNORE)) return;
  fs.writeFileSync(file, `${current.replace(/\n*$/, '\n')}${EMBEDS_TMP_IGNORE}\n`, 'utf8');
  home.git.commit('layout 3: keep ephemeral embeds out of git', ['.gitignore']);
}

/**
 * Make room for attachments (§26.1). Same shape as the embeds step: the
 * directory is created on every start, so the migration only has to stop git
 * from tracking screenshots — bytes that would bloat the data repo permanently
 * and can never be usefully diffed.
 */
function addUploadsIgnore(home: DataHome): void {
  const file = home.path('.gitignore');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (current.split(/\r?\n/).some((line) => line.trim() === UPLOADS_IGNORE)) return;
  fs.writeFileSync(file, `${current.replace(/\n*$/, '\n')}${UPLOADS_IGNORE}\n`, 'utf8');
  home.git.commit('layout 4: keep chat attachments out of git', ['.gitignore']);
}

/**
 * Rewrite the one dead frontmatter shape §10.6 left behind:
 *
 * ```yaml
 * model:
 *   class: fast
 * ```
 *
 * became `model_class: fast`, and a handler still carrying the old spelling
 * fails strict validation on every load — silently, which is how one install
 * went two weeks without the watcher notifications it was configured for.
 *
 * Deliberately a literal two-line rewrite rather than a YAML parse-and-re-emit:
 * re-emitting reflows quoting, key order and comments in *every* handler a user
 * ever wrote, to fix a key in one of them. Anything more exotic under `model:`
 * is left alone — it now raises `system.asset_invalid` instead of a log line.
 */
function repairHandlerFrontmatter(home: DataHome): string[] {
  const dir = home.handlersDir;
  if (!fs.existsSync(dir)) return [];
  const repaired: string[] = [];
  for (const entry of fs.readdirSync(dir).sort()) {
    if (!entry.endsWith('.md')) continue;
    const abs = path.join(dir, entry);
    const before = fs.readFileSync(abs, 'utf8');
    const after = rewriteModelClass(before);
    if (after === before) continue;
    fs.writeFileSync(abs, after, 'utf8');
    repaired.push(`handlers/${entry}`);
  }
  return repaired;
}

/** The frontmatter half of the repair, kept pure so a test can pin it. */
export function rewriteModelClass(source: string): string {
  const lines = source.split('\n');
  // Frontmatter only: a `model:` line in a handler's prose is prose.
  if (lines[0]?.trim() !== '---') return source;
  const end = lines.indexOf('---', 1);
  if (end < 0) return source;

  for (let i = 1; i < end - 1; i += 1) {
    if (lines[i]?.replace(/\r$/, '') !== 'model:') continue;
    const child = /^[ \t]+class:[ \t]*(["']?)([A-Za-z0-9_-]+)\1[ \t]*\r?$/.exec(
      lines[i + 1] ?? '',
    );
    if (!child) continue;
    // Exactly one child, or this is a shape we do not understand and must not
    // guess at: a third line still indented means more keys under `model:`.
    if (/^[ \t]/.test(lines[i + 2] ?? '') && i + 2 < end) continue;
    const rebuilt = [...lines];
    rebuilt.splice(i, 2, `model_class: ${child[2]}`);
    return rebuilt.join('\n');
  }
  return source;
}

/**
 * Layout 5 (§12.3, G.10): seed the `shipped:` map on an install that predates
 * it — repair first, adopt second, **in this order and no other**. Adopting
 * before repairing would record the broken content as the user's own and
 * freeze the breakage permanently, which is the exact failure this migration
 * exists to undo.
 *
 * Adoption is byte-for-byte only. Identical content proves nothing was edited;
 * different content is unreadable evidence — a stale copy and a careful
 * rewrite look the same — so the rest are left for `turminder doctor` and
 * `turminder assets refresh` to resolve with a human in the loop.
 */
function repairAndAdoptShipped(home: DataHome, shipped: readonly ShippedAssetContent[]): void {
  const repaired = repairHandlerFrontmatter(home);
  if (repaired.length) l.info({ repaired }, 'repaired handler frontmatter');

  const adopted: Record<string, string> = {};
  const already = home.shippedHashes();
  for (const asset of shipped) {
    if (already[asset.path] !== undefined) continue;
    const abs = home.path(asset.path);
    if (!fs.existsSync(abs)) continue;
    const hash = assetHash(fs.readFileSync(abs));
    if (hash !== assetHash(asset.content)) continue;
    adopted[asset.path] = hash;
  }
  home.recordShipped(adopted);
  if (Object.keys(adopted).length) {
    l.info({ adopted: Object.keys(adopted) }, 'adopted shipped assets that match');
  }
  home.git.commit('layout 5: repair handler frontmatter and record shipped assets', [
    'handlers',
    'skills',
    'MANIFEST',
  ]);
}

/** Layout migrations, keyed by the version they migrate *from*. */
const LAYOUT_MIGRATIONS: Record<
  number,
  (home: DataHome, shipped: readonly ShippedAssetContent[]) => void
> = {
  1: foldSourcesIntoIntegrations,
  2: addEmbedsIgnore,
  3: addUploadsIgnore,
  4: repairAndAdoptShipped,
};

function migrateLayout(
  home: DataHome,
  from: number,
  shipped: readonly ShippedAssetContent[],
): void {
  let v = from;
  while (v < LAYOUT_VERSION) {
    const step = LAYOUT_MIGRATIONS[v];
    if (!step) {
      throw new UserFacingError(
        'layout_migration_missing',
        `no layout migration from version ${v} to ${v + 1}`,
      );
    }
    l.info({ from: v, to: v + 1 }, 'running layout migration');
    step(home, shipped);
    v += 1;
  }
  const m = home.readManifest();
  home.writeManifest({ ...m, layout_version: LAYOUT_VERSION });
}

/**
 * Resolve, create-if-absent, and validate the data home. Idempotent: a second
 * call on an existing dir changes nothing. Refuses a MANIFEST from the future.
 */
export function openDataHome(
  flag?: string,
  shipped: readonly ShippedAssetContent[] = [],
): OpenDataHomeResult {
  const root = resolveDataDir(flag);
  const home = new DataHome(root);
  const fresh = !home.exists();

  fs.mkdirSync(root, { recursive: true });
  for (const d of [...SOURCE_DIRS, ...DERIVED_DIRS]) {
    fs.mkdirSync(home.path(d), { recursive: true });
  }
  fs.chmodSync(home.secretsDir, 0o700);
  fs.mkdirSync(home.embedsTmpDir, { recursive: true });

  // Keep otherwise-empty source dirs in git so a fresh clone has the layout.
  let wroteSomething = false;
  for (const d of ['memory', 'handlers', 'skills', 'embeds'] as const) {
    wroteSomething = writeIfAbsent(home.path(d, '.gitkeep'), '') || wroteSomething;
  }
  // The file store keeps the layout instead: the ignore list is its .gitkeep.
  wroteSomething =
    writeIfAbsent(home.path('files', '.turminderignore'), DEFAULT_TURMINDERIGNORE) ||
    wroteSomething;
  wroteSomething = writeIfAbsent(home.path('.gitignore'), DATA_GITIGNORE) || wroteSomething;
  wroteSomething =
    writeIfAbsent(home.path('config', 'turminder.yaml'), DEFAULT_TURMINDER_YAML) ||
    wroteSomething;

  // The `ui` token's one moment (§24): generated here, hashed into the file,
  // and handed back in memory for the single print the first run makes. After
  // this function returns there is no way to recover the value.
  let newUiToken: string | undefined;
  const channelsFile = home.path('config', 'channels.yaml');
  if (!fs.existsSync(channelsFile)) {
    newUiToken = randomToken(32);
    fs.writeFileSync(
      channelsFile,
      YAML.stringify({
        devices: [
          { device: 'ui', token_sha256: tokenSha256(newUiToken), created_at: nowIso() },
        ],
      }),
      'utf8',
    );
  }

  if (fresh) {
    home.writeManifest({ layout_version: LAYOUT_VERSION, created_at: nowIso(), shipped: {} });
    l.info({ root }, 'created data home');
  }

  const manifest = home.readManifest();
  if (manifest.layout_version > LAYOUT_VERSION) {
    throw new UserFacingError(
      'layout_from_the_future',
      `data dir ${root} has layout_version ${manifest.layout_version}, but this build knows ${LAYOUT_VERSION}`,
      'upgrade Turminder, or point --data-dir somewhere else.',
    );
  }
  if (manifest.layout_version < LAYOUT_VERSION) {
    migrateLayout(home, manifest.layout_version, shipped);
  }

  home.git.init();
  // Only commit when the scaffold actually laid something down: attempting a
  // commit on every start is pure churn.
  if (fresh || wroteSomething || newUiToken) {
    home.git.commit(fresh ? 'initial data home' : 'scaffold update', [
      '.gitignore',
      ...SOURCE_DIRS,
    ]);
  }

  return newUiToken ? { home, created: fresh, newUiToken } : { home, created: fresh };
}
