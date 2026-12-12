import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { SystoolRegistry } from '../src/core/systools.js';
import { FileStore } from '../src/files/store.js';
import {
  CODE_TIMEOUT_MAX_S,
  SANDBOX_WRAPPER,
  Sandbox,
  StreamCapture,
  buildBwrapArgs,
  renderStream,
  type HostLayout,
  type SandboxInput,
} from '../src/code/sandbox.js';
import { CodeService, type CodeLimits } from '../src/tools/integrations/code.js';
import { TOOL_CALL_TIMEOUT_MS } from '../src/tools/timeouts.js';
import { tmpDir } from './helpers.js';

/**
 * §38.2. The pure half runs everywhere; the live half needs a machine where
 * bubblewrap can build its namespaces, and says so when it cannot.
 */
const LIVE =
  process.platform === 'linux' && new Sandbox({ systools: new SystoolRegistry() }).status().ok;
const live = describe.skipIf(!LIVE);
const SKIP_NOTE = LIVE ? '' : ' (skipped: sandbox unavailable)';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function fixture(yaml = '', limits?: Partial<CodeLimits>) {
  const t = tmpDir('turminder-code-');
  cleanups.push(t.cleanup);
  const { home } = openDataHome(path.join(t.dir, 'home'));
  if (yaml) fs.appendFileSync(home.path('config', 'turminder.yaml'), yaml);
  const config = new Config(home);
  home.git.useBinary(() => config.systools.command('git'));
  const files = new FileStore({
    root: home.filesDir,
    git: { repo: home.git, prefix: 'files' },
  });
  const code = new CodeService({
    home,
    config,
    files,
    systools: config.systools,
    ...(limits ? { limits } : {}),
  });
  cleanups.push(() => code.stop());
  return { root: t.dir, home, config, files, code };
}

const ctx = { runId: null, eventId: null };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ── the argument builder (§38.2) ───────────────────────────────────────── */

const base = (layout: HostLayout, over: Partial<SandboxInput> = {}): SandboxInput => ({
  workspace: 'budget',
  workspaceAbs: '/data/workspaces/budget',
  layout,
  proc: true,
  tmpBytes: 268435456,
  shmBytes: 67108864,
  filesRoot: '/data/files',
  limits: { cpuS: 60, fileBlocks: 262144, nproc: 256, memoryKb: 2097152 },
  command: 'echo hi',
  ...over,
});

describe('buildBwrapArgs is §38.2, exactly', () => {
  it('on a merged-/usr host: the top-level dirs are links', () => {
    const layout: HostLayout = {
      roots: [
        { path: '/bin', symlinkTarget: 'usr/bin' },
        { path: '/sbin', symlinkTarget: 'usr/bin' },
        { path: '/lib', symlinkTarget: 'usr/lib' },
        { path: '/lib64', symlinkTarget: 'usr/lib' },
      ],
      etc: ['/etc/ssl', '/etc/ca-certificates', '/etc/ld.so.cache'],
    };
    expect(buildBwrapArgs(base(layout))).toEqual([
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
      '--setenv', 'HOME', '/work',
      '--setenv', 'TMPDIR', '/tmp',
      '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'TURMINDER_WORKSPACE', 'budget',
      '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/bin', '/bin',
      '--symlink', 'usr/bin', '/sbin',
      '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib', '/lib64',
      '--ro-bind', '/etc/ssl', '/etc/ssl',
      '--ro-bind', '/etc/ca-certificates', '/etc/ca-certificates',
      '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache',
      '--dev', '/dev',
      '--size', '67108864', '--tmpfs', '/dev/shm',
      '--remount-ro', '/dev',
      '--proc', '/proc',
      '--size', '268435456', '--tmpfs', '/tmp',
      '--bind', '/data/workspaces/budget', '/work',
      '--ro-bind', '/data/files', '/files',
      '--remount-ro', '/',
      '--chdir', '/work',
      '--', '/bin/bash', '-c', 'ulimit -c 0 -t "$1" -f "$2" -u "$3" -v "$4"; exec /bin/bash -c "$5"',
      '_', '60', '262144', '256', '2097152', 'echo hi',
    ]); // prettier-ignore
  });

  it('on a split host: real dirs are bound read-only; no /proc, no /files when not given', () => {
    const layout: HostLayout = {
      roots: [
        { path: '/bin', symlinkTarget: null },
        { path: '/sbin', symlinkTarget: null },
        { path: '/lib', symlinkTarget: null },
        { path: '/lib32', symlinkTarget: null },
        { path: '/lib64', symlinkTarget: null },
        { path: '/libx32', symlinkTarget: null },
      ],
      etc: ['/etc/ssl', '/etc/ca-certificates', '/etc/alternatives', '/etc/ld.so.cache'],
    };
    expect(buildBwrapArgs(base(layout, { proc: false, filesRoot: null }))).toEqual([
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
      '--setenv', 'HOME', '/work',
      '--setenv', 'TMPDIR', '/tmp',
      '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'TURMINDER_WORKSPACE', 'budget',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/bin', '/bin',
      '--ro-bind', '/sbin', '/sbin',
      '--ro-bind', '/lib', '/lib',
      '--ro-bind', '/lib32', '/lib32',
      '--ro-bind', '/lib64', '/lib64',
      '--ro-bind', '/libx32', '/libx32',
      '--ro-bind', '/etc/ssl', '/etc/ssl',
      '--ro-bind', '/etc/ca-certificates', '/etc/ca-certificates',
      '--ro-bind', '/etc/alternatives', '/etc/alternatives',
      '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache',
      '--dev', '/dev',
      '--size', '67108864', '--tmpfs', '/dev/shm',
      '--remount-ro', '/dev',
      '--size', '268435456', '--tmpfs', '/tmp',
      '--bind', '/data/workspaces/budget', '/work',
      '--remount-ro', '/',
      '--chdir', '/work',
      '--', '/bin/bash', '-c', 'ulimit -c 0 -t "$1" -f "$2" -u "$3" -v "$4"; exec /bin/bash -c "$5"',
      '_', '60', '262144', '256', '2097152', 'echo hi',
    ]); // prettier-ignore
  });

  it('passes the command as one argument, never inside the wrapper', () => {
    const command = `echo 'a' "b" $(id) \n rm -rf /work/x; "$5"`;
    const args = buildBwrapArgs(base({ roots: [], etc: [] }, { command }));
    expect(args.at(-1)).toBe(command);
    expect(args.filter((a) => a.includes('$(id)'))).toEqual([command]);
    expect(args[args.indexOf('-c') + 1]).toBe(SANDBOX_WRAPPER);
  });

  it('never binds the host /proc in', () => {
    for (const proc of [true, false]) {
      const args = buildBwrapArgs(base({ roots: [], etc: [] }, { proc }));
      const binds = args.flatMap((a, i) =>
        ['--bind', '--ro-bind', '--dev-bind'].includes(a) ? [args[i + 1]] : [],
      );
      expect(binds).not.toContain('/proc');
      expect(args.includes('--proc')).toBe(proc);
    }
  });
});

/* ── the probe (§38.2) ──────────────────────────────────────────────────── */

describe('the probe says which of three things is wrong', () => {
  const layout = (): HostLayout => ({ roots: [], etc: [] });

  it('bwrap_missing when the binary is not there', () => {
    const systools = new SystoolRegistry({
      run: () => {
        throw Object.assign(new Error('nope'), { code: 'ENOENT' });
      },
    });
    const s = new Sandbox({ systools, layout, tryRun: () => true }).status();
    expect(s).toMatchObject({ ok: false, reason: 'bwrap_missing' });
    expect(!s.ok && s.message.endsWith('install bubblewrap')).toBe(true);
  });

  it('bwrap_too_old below 0.8.0', () => {
    const systools = new SystoolRegistry({ run: () => 'bubblewrap 0.7.9\n' });
    const s = new Sandbox({ systools, layout, tryRun: () => true }).status();
    expect(s).toMatchObject({ ok: false, reason: 'bwrap_too_old' });
    expect(!s.ok && s.message.endsWith('bubblewrap 0.8.0 or newer is needed')).toBe(true);
    // 0.8.0 itself, and a 0.10 that would sort below it as a string, pass.
    for (const v of ['0.8.0', '0.10.0', '1.0']) {
      const ok = new SystoolRegistry({ run: () => `bubblewrap ${v}\n` });
      expect(new Sandbox({ systools: ok, layout, tryRun: () => true }).status().ok, v).toBe(
        true,
      );
    }
  });

  it('namespaces_denied when the sandbox cannot be built', () => {
    const systools = new SystoolRegistry({ run: () => 'bubblewrap 0.8.0\n' });
    const s = new Sandbox({ systools, layout, tryRun: () => false }).status();
    expect(s).toMatchObject({ ok: false, reason: 'namespaces_denied' });
    expect(
      !s.ok &&
        s.message.endsWith(
          'in a container, start it with the seccomp profile from contrib/docker (see Running in a container); on a host, unprivileged user namespaces must be enabled',
        ),
    ).toBe(true);
  });

  it('learns whether /proc works, by a second run with --proc, once per process', () => {
    const systools = new SystoolRegistry({ run: () => 'bubblewrap 0.8.0\n' });
    const calls: string[][] = [];
    const sandbox = new Sandbox({
      systools,
      layout,
      tryRun: (_cmd, args) => {
        calls.push(args);
        return !args.includes('--proc');
      },
    });
    expect(sandbox.status()).toMatchObject({ ok: true, proc: false });
    sandbox.status();
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain('--proc');
    expect(calls[1]).toContain('--proc');
    expect(calls[0]!.at(-1)).toBe('/bin/true');
  });
});

/* ── stream capping (§38.3 step 4) ──────────────────────────────────────── */

describe('StreamCapture', () => {
  it('keeps a short stream whole', () => {
    const c = new StreamCapture(12);
    c.push('hello ');
    c.push('world!');
    expect(c.result('stdout')).toEqual({ text: 'hello world!', omitted: 0 });
  });

  it('keeps the first third and the last two thirds, and says how much is gone', () => {
    const c = new StreamCapture(12_000);
    const all = Array.from({ length: 5000 }, (_, i) => `${i}\n`).join('');
    for (let i = 0; i < all.length; i += 777) c.push(all.slice(i, i + 777));
    const r = c.result('stdout');
    const omitted = all.length - 12_000;
    expect(r.omitted).toBe(omitted);
    expect(r.text).toBe(
      `${all.slice(0, 4000)}\n… [${omitted} chars omitted — the whole output is in .run/stdout: head, tail or rg it] …\n${all.slice(-8000)}`,
    );
  });

  it('never splits a surrogate pair, at any cut, and counts what it dropped', () => {
    // Astral characters are two UTF-16 units each: a cut at an odd offset
    // would leave half of one, which JSON writes as a lone `\\udXXX` that a
    // strict parser refuses.
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const emoji = '😀🚀🌍🎉'.repeat(500);
    for (const max of [60, 300]) {
      const c = new StreamCapture(max);
      // Pushed in chunks that split pairs too, as a decoder never would.
      for (let i = 0; i < emoji.length; i += 7) c.push(emoji.slice(i, i + 7));
      const held = c.held();
      for (let keep = 0; keep <= max; keep += 1) {
        const r = renderStream('stdout', held, keep);
        expect(lone.test(r.text), `keep ${keep} of ${max}`).toBe(false);
        expect(JSON.stringify(r.text)).not.toMatch(/\\ud[89a-f]/i);
        const kept = r.text.split('\n… [')[0]!.length + r.text.split('it] …\n')[1]!.length;
        expect(r.omitted).toBe(emoji.length - kept);
        expect(kept).toBeLessThanOrEqual(keep);
        expect(kept).toBeGreaterThanOrEqual(keep - 2);
      }
    }
  });

  it('keeps nothing but the hint at a size of zero (a hand-set cap under 1000, §20.12)', () => {
    // `slice(-0)` is the whole string: without the guard a zero-sized tail
    // would hand back everything it was meant to drop.
    const c = new StreamCapture(0);
    for (let i = 0; i < 50; i += 1) c.push('0123456789');
    expect(c.result('stderr')).toEqual({
      text: '\n… [500 chars omitted — the whole output is in .run/stderr: head, tail or rg it] …\n',
      omitted: 500,
    });
  });
});

/* ── live: what is inside, and what is not ──────────────────────────────── */

live(`the sandbox, live${SKIP_NOTE}`, () => {
  const run = (f: ReturnType<typeof fixture>, workspace: string, command: string, more = {}) =>
    f.code.run({ workspace, command, ...more }, ctx) as Promise<any>;

  it('passes a command with quotes, $( ) and a newline through as written', async () => {
    const f = fixture();
    const r = await run(
      f,
      'quoting',
      `printf '%s\\n' "a'b" 'c"d' "$(echo sub)"\necho "line two"`,
    );
    expect(r.exit_code).toBe(0);
    expect(r.stdout).toBe(`a'b\nc"d\nsub\nline two\n`);
  });

  it('cannot read secrets/ or config/, by absolute path or through a link it makes', async () => {
    const f = fixture();
    const secret = f.home.path('secrets', 'secrets.yaml');
    fs.writeFileSync(secret, 'SENTINEL_KEY: sentinel-secret-value-7\n', { mode: 0o600 });
    const configFile = f.home.path('config', 'turminder.yaml');
    const r = await run(
      f,
      'snoop',
      `cat ${secret}; cat ${configFile}; ls ${f.home.root}; ln -s ${secret} leak; ln -s ${configFile} conf; cat leak; cat conf; ls /; ls /data 2>&1; true`,
    );
    expect(r.exit_code).toBe(0);
    expect(r.stdout + r.stderr).not.toContain('sentinel-secret-value-7');
    expect(r.stdout + r.stderr).not.toContain('bind:');
    expect(r.stderr).toContain('No such file or directory');
    const top = r.stdout.split('\n');
    expect(top).toContain('work');
    expect(top).toContain('files');
    expect(top).not.toContain('home');
    expect(top).not.toContain('run');
  });

  it('sees no environment of the service, and /proc is its own', async () => {
    process.env.TURMINDER_TEST_SENTINEL = 'env-sentinel-31';
    try {
      const f = fixture();
      const r = await run(
        f,
        'env',
        'env; for p in /proc/[0-9]*/environ; do tr "\\0" "\\n" < $p; done 2>/dev/null; true',
      );
      expect(r.stdout).not.toContain('env-sentinel-31');
      // bwrap's own copy is the sandbox's pid 1: it must carry nothing either,
      // not even the service's PATH.
      expect(r.stdout).not.toContain(process.env.PATH!);
      expect(r.stdout).toContain('TURMINDER_WORKSPACE=env');
      expect(r.stdout).toContain('HOME=/work');
    } finally {
      delete process.env.TURMINDER_TEST_SENTINEL;
    }
  });

  it('cannot write /files, and reads it', async () => {
    const f = fixture();
    f.files.write('notes/hello.md', 'hello from the store\n', 'fixture');
    const r = await run(
      f,
      'reader',
      'cat /files/notes/hello.md; echo x > /files/new.md; echo $?; rm /files/notes/hello.md; echo $?',
    );
    expect(r.stdout).toContain('hello from the store');
    expect(r.stdout).toMatch(/\n[1-9]\d*\n[1-9]\d*\n$/);
    expect(fs.existsSync(path.join(f.files.root, 'new.md'))).toBe(false);
    expect(fs.readFileSync(path.join(f.files.root, 'notes/hello.md'), 'utf8')).toBe(
      'hello from the store\n',
    );
  });

  it('workspace a cannot see workspace b', async () => {
    const f = fixture();
    await run(f, 'b', 'echo b-only-content > mine.txt');
    const bAbs = f.code.workspaces.dir('b');
    const r = await run(
      f,
      'a',
      `ls -a /work; cat ${bAbs}/mine.txt; cat ../b/mine.txt; ls /work/..; true`,
    );
    expect(r.stdout + r.stderr).not.toContain('b-only-content');
    expect(r.stdout).not.toContain('mine.txt');
  });

  it('has no network: a connect to a public address fails', async () => {
    const f = fixture();
    const r = await run(
      f,
      'net',
      'timeout 5 bash -c "exec 3<>/dev/tcp/1.1.1.1/80" && echo CONNECTED || echo REFUSED; ' +
        'python3 -c "import socket; socket.create_connection((\'1.1.1.1\', 80), 3)" 2>/dev/null && echo PY-CONNECTED || echo PY-REFUSED; true',
    );
    expect(r.stdout).toContain('REFUSED');
    expect(r.stdout).not.toContain('CONNECTED\n');
    expect(r.stdout).not.toMatch(/^PY-CONNECTED/m);
  });

  it('a timeout kills everything the run started', async () => {
    const f = fixture();
    const sentinel = 'late-sentinel';
    const r = await run(
      f,
      'slow',
      `(sleep 2; touch /work/${sentinel}) & disown; nohup sh -c 'sleep 2; touch /work/${sentinel}-2' >/dev/null 2>&1 & sleep 30`,
      { timeout_s: 1 },
    );
    expect(r).toMatchObject({ error: 'timeout', timeout_s: 1 });
    expect(typeof r.stdout).toBe('string');
    await sleep(3000);
    expect(fs.existsSync(path.join(f.code.workspaces.dir('slow'), sentinel))).toBe(false);
    expect(fs.existsSync(path.join(f.code.workspaces.dir('slow'), `${sentinel}-2`))).toBe(
      false,
    );
  }, 15_000);

  it('a run that asks for the most it may have ends as timeout, never stopped', async () => {
    // The real max (100 s) sits under the transport's 120 s, so a run at the
    // max is ended by its own clock; a shrunken max shows the same path fast.
    expect(CODE_TIMEOUT_MAX_S * 1000).toBeLessThan(TOOL_CALL_TIMEOUT_MS);
    const f = fixture('', { timeoutMaxS: 1 });
    const r = (await f.code.run(
      { workspace: 'max', command: 'sleep 30', timeout_s: CODE_TIMEOUT_MAX_S },
      ctx,
    )) as any;
    expect(r).toMatchObject({ error: 'timeout', timeout_s: 1 });
  }, 15_000);

  it('a configured default above the max is used as the max', async () => {
    const f = fixture('code:\n  timeout_s: 500\n', { timeoutMaxS: 1 });
    const r = (await f.code.run({ workspace: 'cfg', command: 'sleep 30' }, ctx)) as any;
    expect(r).toMatchObject({ error: 'timeout', timeout_s: 1 });
  }, 15_000);

  it('cuts .run/stdout and .run/stderr off at the file cap, and still reports the run', async () => {
    const f = fixture('', { streamSaveMaxBytes: 1000 });
    const r = (await f.code.run(
      { workspace: 'cut', command: 'seq 1 10000; seq 1 10000 >&2' },
      ctx,
    )) as any;
    expect(r.exit_code).toBe(0);
    const whole = Array.from({ length: 10000 }, (_, i) => `${i + 1}\n`).join('');
    const dir = f.code.workspaces.dir('cut');
    for (const stream of ['stdout', 'stderr']) {
      expect(fs.readFileSync(path.join(dir, '.run', stream), 'utf8')).toBe(
        whole.slice(0, 1000),
      );
      // The result's own cap is applied to the whole stream, not the saved one:
      // its tail is the stream's last characters, far past the saved 1000.
      // (Two newline-dense streams overrun a 4000-char result, so §20.12 cuts
      // both a little further to fit; the tail is shorter than 1000, never cut
      // from the saved file.)
      expect(r[stream].endsWith(whole.slice(-600))).toBe(true);
    }
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(4000);
  });

  it('a cap set by hand below 1,000 leaves each stream only its pointer (§20.12)', async () => {
    const f = fixture();
    // Replaces the scaffold's settings before anything has read them.
    fs.writeFileSync(
      f.home.path('config', 'turminder.yaml'),
      'data_defaults:\n  tool_result_max_chars: 800\n',
    );
    const r = (await f.code.run(
      { workspace: 'tiny', command: 'seq 1 100; echo oops >&2' },
      { ...ctx, runWindow: 192_000 },
    )) as any;
    expect(r.exit_code).toBe(0);
    expect(r.stdout).toBe(
      '\n… [292 chars omitted — the whole output is in .run/stdout: head, tail or rg it] …\n',
    );
    expect(r.stderr).toBe(
      '\n… [5 chars omitted — the whole output is in .run/stderr: head, tail or rg it] …\n',
    );
    expect(r.truncated).toEqual({ stdout: 292, stderr: 5 });
  });

  it('an abort kills everything the run started, and says stopped', async () => {
    const f = fixture();
    const ac = new AbortController();
    const pending = f.code.run(
      { workspace: 'stopme', command: '(sleep 2; touch /work/sentinel) & sleep 30' },
      { ...ctx, signal: ac.signal },
    ) as Promise<any>;
    await sleep(500);
    ac.abort();
    expect(await pending).toMatchObject({ error: 'stopped' });
    await sleep(2500);
    expect(fs.existsSync(path.join(f.code.workspaces.dir('stopme'), 'sentinel'))).toBe(false);
  }, 15_000);

  it('service shutdown kills a run the same way', async () => {
    const f = fixture();
    const pending = run(f, 'shutdown', '(sleep 2; touch /work/sentinel) & sleep 30');
    await sleep(500);
    f.code.stop();
    expect(await pending).toMatchObject({ error: 'stopped' });
    await sleep(2500);
    expect(fs.existsSync(path.join(f.code.workspaces.dir('shutdown'), 'sentinel'))).toBe(false);
  }, 15_000);

  it('over quota: the next run cannot write and says so; deleting brings writing back', async () => {
    const f = fixture('code:\n  workspace_max_mb: 1\n');
    const first = await run(f, 'big', 'head -c 2000000 /dev/zero > blob && echo wrote');
    expect(first.stdout).toBe('wrote\n');
    expect(first.over_quota).toBeUndefined();

    const capped = await run(f, 'big', '(echo more > more.txt); echo "rc=$?"; ulimit -f');
    expect(capped.over_quota).toBe(true);
    expect(capped.note).toMatch(/over its 1 MB limit/);
    expect(capped.stdout).toContain('0\n');
    expect(capped.stdout).not.toContain('rc=0');
    expect(
      fs.existsSync(path.join(f.code.workspaces.dir('big'), 'more.txt'))
        ? fs.statSync(path.join(f.code.workspaces.dir('big'), 'more.txt')).size
        : 0,
    ).toBe(0);

    const freed = await run(f, 'big', 'rm blob && echo removed');
    expect(freed.stdout).toBe('removed\n');

    const back = await run(f, 'big', 'echo again > again.txt && cat again.txt');
    expect(back.over_quota).toBeUndefined();
    expect(back.stdout).toBe('again\n');
  }, 20_000);

  it('one run per workspace; two workspaces at once; a third waits for a slot', async () => {
    const f = fixture();
    const started = Date.now();
    const a = run(f, 'one', 'sleep 1.5; echo a');
    await sleep(100);
    expect(await run(f, 'one', 'echo second')).toMatchObject({ error: 'busy' });
    const b = run(f, 'two', 'sleep 1.5; echo b');
    const c = run(f, 'three', 'echo c').then((r) => ({ r, at: Date.now() - started }));
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra.stdout).toBe('a\n');
    expect(rb.stdout).toBe('b\n');
    expect(rc.r.stdout).toBe('c\n');
    expect(rc.at).toBeGreaterThanOrEqual(1400);
  }, 15_000);
});
