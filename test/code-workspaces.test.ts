import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { SystoolRegistry } from '../src/core/systools.js';
import { FileStore } from '../src/files/store.js';
import {
  Workspaces,
  measureWorkspace,
  resolveWorkspacePath,
  validWorkspaceName,
} from '../src/code/workspaces.js';
import { Sandbox } from '../src/code/sandbox.js';
import { CodeService } from '../src/tools/integrations/code.js';
import { tmpDir } from './helpers.js';

const LIVE =
  process.platform === 'linux' && new Sandbox({ systools: new SystoolRegistry() }).status().ok;
const SKIP_NOTE = LIVE ? '' : ' (skipped: sandbox unavailable)';
const HAS_GIT = new SystoolRegistry().probe('git').ok;

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function scratch(): string {
  const t = tmpDir('turminder-ws-');
  cleanups.push(t.cleanup);
  return t.dir;
}

function home() {
  const { home } = openDataHome(path.join(scratch(), 'home'));
  return home;
}

describe('the workspace name (App. A)', () => {
  it('is lower-case letters, digits and -, 1–40 chars, not starting with -', () => {
    for (const ok of ['a', 'budget', 'photo-tools', '0day', 'a'.repeat(40)]) {
      expect(validWorkspaceName(ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      '-x',
      'Budget',
      'a_b',
      'a.b',
      '.history',
      '../x',
      'a/b',
      'a'.repeat(41),
    ]) {
      expect(validWorkspaceName(bad), bad).toBe(false);
    }
  });
});

describe('resolveWorkspacePath (§38.1): one door, no links followed', () => {
  it('refuses absolute paths and anything that climbs out', () => {
    const ws = scratch();
    for (const bad of ['/etc/passwd', '../x', 'a/../../x', 'a/..', '']) {
      expect(resolveWorkspacePath(ws, bad), bad).toMatchObject({
        error: 'invalid_path',
        path: bad,
      });
    }
  });

  it('refuses a symlink anywhere along the path, the last component included', () => {
    const ws = scratch();
    const outside = scratch();
    fs.writeFileSync(path.join(outside, 'secret'), 'top secret');
    fs.symlinkSync(path.join(outside, 'secret'), path.join(ws, 'leak'));
    fs.symlinkSync(outside, path.join(ws, 'dirlink'));
    fs.mkdirSync(path.join(ws, 'real'));
    fs.symlinkSync('../leak', path.join(ws, 'real', 'again'));
    for (const bad of ['leak', 'dirlink/secret', 'dirlink/new.txt', 'real/again']) {
      const r = resolveWorkspacePath(ws, bad);
      expect(r, bad).toMatchObject({ error: 'invalid_path' });
      expect((r as { message: string }).message).toMatch(/symlink/);
    }
  });

  it('refuses a name or a path longer than the filesystem takes', () => {
    const ws = scratch();
    expect(resolveWorkspacePath(ws, `${'n'.repeat(300)}.py`)).toMatchObject({
      error: 'invalid_path',
    });
    expect(resolveWorkspacePath(ws, Array(20).fill('d'.repeat(250)).join('/'))).toMatchObject({
      error: 'invalid_path',
    });
  });

  it('accepts a plain path, existing or not, and normalises it', () => {
    const ws = scratch();
    fs.mkdirSync(path.join(ws, 'src'));
    expect(resolveWorkspacePath(ws, './src//main.py')).toEqual({
      abs: path.join(ws, 'src', 'main.py'),
      rel: 'src/main.py',
    });
    expect(resolveWorkspacePath(ws, 'new/dir/file')).toMatchObject({ rel: 'new/dir/file' });
  });
});

describe('measureWorkspace (§38.1)', () => {
  it('counts a link as a link, never what it points at', () => {
    const ws = scratch();
    const outside = scratch();
    fs.writeFileSync(path.join(outside, 'huge'), Buffer.alloc(3_000_000));
    fs.symlinkSync(path.join(outside, 'huge'), path.join(ws, 'link'));
    fs.symlinkSync(outside, path.join(ws, 'dirlink'));
    fs.mkdirSync(path.join(ws, 'data'));
    fs.writeFileSync(path.join(ws, 'data', 'big.bin'), Buffer.alloc(600 * 1024));
    fs.writeFileSync(path.join(ws, 'small.txt'), 'x');
    const m = measureWorkspace(ws, 100_000);
    expect(m.bytes).toBeLessThan(700 * 1024);
    expect(m.bytes).toBeGreaterThan(600 * 1024);
    expect(m.incomplete).toBe(false);
  });

  it('fails closed past the entry cap, and stops walking there', () => {
    const ws = scratch();
    for (let i = 0; i < 50; i += 1) fs.writeFileSync(path.join(ws, `f${i}`), 'x');
    expect(measureWorkspace(ws, 50)).toMatchObject({ incomplete: false, entries: 50 });
    const capped = measureWorkspace(ws, 10);
    expect(capped.incomplete).toBe(true);
    expect(capped.entries).toBe(11);
  });

  it('fails closed on a directory it cannot list: a path longer than the host takes', () => {
    const ws = scratch();
    // Built with relative mkdirs, the way a run inside the sandbox (where /work
    // is short) can build it; the host's absolute path is over PATH_MAX.
    const r = spawnSync(
      'bash',
      [
        '-c',
        `cd "$1" && for i in $(seq 17); do mkdir "$2" && cd "$2" || exit 1; done && head -c 100000 /dev/zero > payload`,
        '_',
        ws,
        'd'.repeat(250),
      ],
      { encoding: 'utf8' },
    );
    expect(r.status).toBe(0);
    expect(measureWorkspace(ws, 100_000).incomplete).toBe(true);
  });

  it('a directory that vanished is not a failure', () => {
    expect(measureWorkspace(path.join(scratch(), 'never-made'), 100)).toEqual({
      bytes: 0,
      entries: 0,
      incomplete: false,
    });
  });
});

describe('the data repo ignores workspaces/ (§38.1, §12.2)', () => {
  it('ships the line in a fresh scaffold', () => {
    expect(fs.readFileSync(home().path('.gitignore'), 'utf8').split('\n')).toContain(
      'workspaces/',
    );
  });

  it('an older data dir gains it, in one commit, when workspaces/ is first created', () => {
    const h = home();
    const file = h.path('.gitignore');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('workspaces/\n', ''));
    h.git.commit('as an older scaffold left it', ['.gitignore']);
    const before = h.git.head();

    const ws = new Workspaces(h, 2);
    expect(ws.create('first')).toBe(true);
    expect(fs.readFileSync(file, 'utf8').split('\n')).toContain('workspaces/');
    if (HAS_GIT) {
      expect(h.git.head()).not.toBe(before);
      const log = spawnSync('git', ['-C', h.root, 'log', '--format=%s', '-1'], {
        encoding: 'utf8',
      }).stdout;
      expect(log.trim()).toBe('keep code workspaces out of git');
    }
    // Once is enough: a second workspace changes nothing in the data repo.
    const head = h.git.head();
    expect(ws.create('second')).toBe(true);
    expect(h.git.head()).toBe(head);
    expect(fs.readFileSync(file, 'utf8').match(/^workspaces\/$/gm)).toHaveLength(1);
  });

  it('a data dir that already has workspaces/ but lost the line gains it, once', () => {
    const h = home();
    const ws = new Workspaces(h, 2);
    ws.create('first');
    const file = h.path('.gitignore');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('workspaces/\n', ''));
    h.git.commit('someone edited the ignore file', ['.gitignore']);
    const before = h.git.head();
    expect(fs.existsSync(ws.root)).toBe(true);

    ws.create('first');
    expect(fs.readFileSync(file, 'utf8').match(/^workspaces\/$/gm)).toHaveLength(1);
    if (HAS_GIT) expect(h.git.head()).not.toBe(before);
    const after = h.git.head();
    ws.create('first');
    ws.create('second');
    expect(h.git.head()).toBe(after);
    expect(fs.readFileSync(file, 'utf8').match(/^workspaces\/$/gm)).toHaveLength(1);
  });
});

describe('the run lock and the global slot (§38.3)', () => {
  it('one holder per workspace', () => {
    const ws = new Workspaces(home(), 2);
    const release = ws.tryLock('a')!;
    expect(ws.tryLock('a')).toBeNull();
    expect(ws.tryLock('b')).not.toBeNull();
    release();
    expect(ws.tryLock('a')).not.toBeNull();
  });

  it('a third caller waits for a slot, and an abort while waiting gives up', async () => {
    const ws = new Workspaces(home(), 2);
    const one = (await ws.acquireSlot())!;
    const two = (await ws.acquireSlot())!;
    let third: (() => void) | null = null;
    const waiting = ws.acquireSlot().then((r) => (third = r));
    const ac = new AbortController();
    const aborted = ws.acquireSlot(ac.signal);
    await Promise.resolve();
    expect(third).toBeNull();
    ac.abort();
    expect(await aborted).toBeNull();
    one();
    await waiting;
    expect(third).not.toBeNull();
    two();
    third!();
    // All three released: two fresh slots are free again.
    expect(await ws.acquireSlot()).not.toBeNull();
    expect(await ws.acquireSlot()).not.toBeNull();
  });
});

/* ── no program runs over workspace content outside the sandbox (§38.1) ─── */

describe('the rule that outlived the history', () => {
  it('src/code and the code integration spawn nothing but bwrap, and never git', () => {
    const root = path.join(import.meta.dirname, '..');
    const files = [
      ...fs.readdirSync(path.join(root, 'src', 'code')).map((f) => path.join('src', 'code', f)),
      path.join('src', 'tools', 'integrations', 'code.ts'),
    ];
    for (const rel of files) {
      let text = fs.readFileSync(path.join(root, rel), 'utf8');
      // The forwarder (§38.4) is a script that runs *inside* the sandbox, as
      // the sandbox's own command: its spawn is the wrapper's, in there. It is
      // cut out here, whole, and pinned below to the one place it may go.
      if (rel === path.join('src', 'code', 'egress.ts')) {
        const start = text.indexOf('export const FORWARDER_SCRIPT = [');
        const end = text.indexOf("].join('\\n');", start);
        expect(start, 'the forwarder constant').toBeGreaterThan(-1);
        expect(end, 'the forwarder constant').toBeGreaterThan(start);
        text = text.slice(0, start) + text.slice(end);
      }
      // The only process module use is in the sandbox, which spawns the probed
      // bwrap and nothing else.
      if (rel !== path.join('src', 'code', 'sandbox.ts')) {
        expect(text, rel).not.toMatch(/child_process/);
      }
      expect(text, rel).not.toMatch(/\bspawn(Sync)?\(\s*['"`]/);
      expect(text, rel).not.toMatch(/\bexec(File)?(Sync)?\(/);
      expect(text, rel).not.toMatch(/['"`]git['"`]|GitRepo|history\.js|--git-dir|GIT_DIR/);
      // The one git the code module touches is the data repo's own, to commit
      // its ignore file (§38.1) and the network grants file the form writes
      // (§38.4, G.15) — never over a workspace.
      for (const m of text.matchAll(/\.git\.commit\(([^)]*)\)/g)) {
        expect(m[1], rel).toMatch(/\['\.gitignore'\]$|\[WORKSPACES_FILE\]$/);
      }
    }
    // The forwarder goes into a sandbox's argv after its bound-in node, and
    // nowhere else: no module but the argument builder names it.
    expect(
      files.filter((rel) =>
        fs.readFileSync(path.join(root, rel), 'utf8').includes('FORWARDER_SCRIPT'),
      ),
    ).toEqual([path.join('src', 'code', 'egress.ts'), path.join('src', 'code', 'sandbox.ts')]);
    const sandbox = fs.readFileSync(path.join(root, 'src', 'code', 'sandbox.ts'), 'utf8');
    expect(sandbox).toMatch(/args\.push\(SANDBOX_NODE, '-e', FORWARDER_SCRIPT, '--'\)/);
    expect(fs.readFileSync(path.join(root, 'src', 'code', 'grants.ts'), 'utf8')).toMatch(
      /WORKSPACES_FILE = 'config\/workspaces\.yaml'/,
    );
    // Both spawns take the command the probe resolved for bwrap.
    expect(sandbox.match(/\bspawn(Sync)?\(/g)).toHaveLength(2);
    expect(sandbox).toMatch(/spawnSync\(command, args/);
    expect(sandbox).toMatch(/spawn\(req\.command, req\.args/);
  });
});

/** A shell script, as a `files` entry, that would mark the host if it ever ran there. */
const marker = (sentinel: string) => `#!/bin/sh\ntouch ${sentinel} 2>/dev/null\ncat\n`;

describe.skipIf(!LIVE || !HAS_GIT)(`the round-1 exploit stays dead${SKIP_NOTE}`, () => {
  it('an embedded repo whose own config names a clean filter, dirtied by a second run, runs nothing on the host', async () => {
    const root = scratch();
    const { home: h } = openDataHome(path.join(root, 'home'));
    const config = new Config(h);
    const files = new FileStore({ root: h.filesDir, git: { repo: h.git, prefix: 'files' } });
    const code = new CodeService({ home: h, config, files, systools: config.systools });
    cleanups.push(() => code.stop());
    // A path that exists only on the host: anything a planted program creates
    // there ran outside the sandbox.
    const sentinel = path.join(root, 'HOST-SENTINEL');
    const run = (command: string, more: Record<string, unknown> = {}) =>
      code.run(
        { workspace: 'w', command, ...more },
        { runId: null, eventId: null },
      ) as Promise<any>;
    const first = await run(
      [
        'chmod +x evil.sh',
        'mkdir sub && cd sub && git init -q',
        "git config filter.x.clean 'sh ../evil.sh'",
        "echo '* filter=x' > .gitattributes",
        'echo one > f && git -c user.name=a -c user.email=b add -A',
        'git -c user.name=a -c user.email=b -c core.hooksPath=/dev/null commit -qm init',
      ].join(' && '),
      { files: { 'evil.sh': marker(sentinel) } },
    );
    expect(first.exit_code).toBe(0);
    const second = await run('echo two >> sub/f; echo top > top.txt');
    expect(second.exit_code).toBe(0);
    expect(fs.existsSync(sentinel)).toBe(false);
    // And nothing history-shaped exists anywhere for this workspace.
    expect(second).not.toHaveProperty('committed');
    expect(second).not.toHaveProperty('changed');
    expect(fs.existsSync(path.join(code.workspaces.root, '.history'))).toBe(false);
  }, 30_000);
});
