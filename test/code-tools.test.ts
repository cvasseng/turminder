import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Config, DEFAULT_SETTINGS } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { SystoolRegistry } from '../src/core/systools.js';
import { FileStore } from '../src/files/store.js';
import { Sandbox, StreamCapture } from '../src/code/sandbox.js';
import { resultBudget } from '../src/core/result-budget.js';
import { CODE_DENIED_HOSTS_MAX, CODE_EGRESS_HOSTS_MAX } from '../src/code/egress.js';
import { SETTINGS_PINNED_KEYS } from '../src/tools/paths.js';
import { manifestsFor } from '../src/tools/integrations/registry.js';
import {
  CodeService,
  codeServiceFor,
  fitStreams,
  type CodeDeps,
} from '../src/tools/integrations/code.js';
import { bootService, type ServiceHarness } from './service-harness.js';
import { runCli, tmpDir } from './helpers.js';

const LIVE =
  process.platform === 'linux' && new Sandbox({ systools: new SystoolRegistry() }).status().ok;
const live = describe.skipIf(!LIVE);
const SKIP_NOTE = LIVE ? '' : ' (skipped: sandbox unavailable)';
const HAS_GIT = new SystoolRegistry().probe('git').ok;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const ctx = { runId: null, eventId: null };

function fixture(
  sandbox?: CodeDeps['sandbox'],
  systools?: SystoolRegistry,
  limits?: CodeDeps['limits'],
) {
  const t = tmpDir('turminder-code-');
  cleanups.push(t.cleanup);
  const { home } = openDataHome(path.join(t.dir, 'home'));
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
    systools: systools ?? config.systools,
    ...(sandbox ? { sandbox } : {}),
    ...(limits ? { limits } : {}),
  });
  cleanups.push(() => code.stop());
  const tool = (name: string) => code.tools().find((t) => t.name === name)!;
  return { root: t.dir, home, config, files, code, tool };
}

describe('Linux only (§38)', () => {
  it('is not registered anywhere else: no manifest, no tools', () => {
    for (const platform of ['darwin', 'win32', 'freebsd'] as const) {
      expect(manifestsFor(platform).map((m) => m.name)).not.toContain('code');
      const f = fixture();
      expect(
        codeServiceFor(platform, {
          home: f.home,
          config: f.config,
          files: f.files,
          systools: f.config.systools,
        }),
      ).toBeNull();
    }
  });

  it('is registered on Linux, with its four tools', () => {
    const code = manifestsFor('linux').find((m) => m.name === 'code');
    expect(code).toMatchObject({ activation: 'none' });
    expect(code!.provides.tools).toEqual([
      'code.run',
      'code.list',
      'code.export',
      'code.request_network',
    ]);
  });
});

describe("a result fits the run's cap, network rows and all (§20.12)", () => {
  // The rest of a result is not only a few keys: a granted workspace's run
  // carries as many `denied_hosts` and `egress` rows as App. A allows, each
  // with a long name. The re-cut has to make room for those too.
  // Ordinary names (~30 chars). At the App. A maxima with names near 253
  // chars the rows alone exceed a 4000 cap, and no cut of the streams helps.
  const host = (i: number) => `api-${i}.service-mirror.example.test`;
  const network = {
    network: Array.from({ length: 5 }, (_, i) => host(100 + i)),
    denied_hosts: Array.from({ length: CODE_DENIED_HOSTS_MAX }, (_, i) => host(i)),
    denied_more: 37,
    egress: Array.from({ length: CODE_EGRESS_HOSTS_MAX }, (_, i) => ({
      host: host(50 + i),
      requests: 1234,
      bytes_out: 123_456_789,
      bytes_in: 987_654_321,
    })),
  };
  const kinds: [string, string][] = [
    ['newline-dense', 'row of the input\n'],
    ['quote-dense', '"q"\n'],
    ['control characters', '\u0001\u001b'],
    // Astral characters: two units each, so a cut can land inside a pair.
    ['astral characters', '😀a🚀'],
  ];
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const windows = [undefined, 32_768, 65_536, 192_000, 10_000_000];

  for (const [kind, unit] of kinds) {
    it.each(windows)(`a ${kind} run at window %s fits`, (w) => {
      const budget = resultBudget(w, DEFAULT_SETTINGS);
      const capture = () => {
        const c = new StreamCapture(budget.codeStreamChars);
        c.push(unit.repeat(Math.ceil(60_000 / unit.length)));
        return c;
      };
      const out = capture();
      const err = capture();
      const outcome = {
        stdout: out.result('stdout'),
        stderr: err.result('stderr'),
        held: { stdout: out.held(), stderr: err.held() },
      };
      const build = (stdout: { text: string; omitted: number }, stderr: typeof stdout) => ({
        workspace: 'w',
        exit_code: 0,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: { stdout: stdout.omitted, stderr: stderr.omitted },
        duration_ms: 12_345,
        files_mounted: true,
        ...network,
      });
      const r = fitStreams(outcome, budget.capChars, build);
      expect(JSON.stringify(r).length).toBeLessThanOrEqual(budget.capChars);
      expect(lone.test(r.stdout) || lone.test(r.stderr)).toBe(false);
      // Deterministic: the same held streams give the same result.
      expect(fitStreams(outcome, budget.capChars, build)).toEqual(r);
      // Cut by the same amount: both streams kept the same number of chars.
      const total = outcome.held.stdout.total;
      expect(total - r.truncated.stdout).toBe(total - r.truncated.stderr);
      expect(r.truncated.stdout).toBeGreaterThan(total - budget.codeStreamChars);
    });
  }
});

describe('the grant and the pin (F.7, §35.1.1)', () => {
  it('chat gets code.* by default; the code block is pinned against config.write', () => {
    expect(DEFAULT_SETTINGS.chatTools).toContain('code.*');
    expect(DEFAULT_SETTINGS.chatConfirm.filter((t) => t.startsWith('code.'))).toEqual([]);
    expect(SETTINGS_PINNED_KEYS).toContain('code');
    expect(SETTINGS_PINNED_KEYS).toContain('systools');
  });

  it('reads the code block and systools.bwrap from config/turminder.yaml', () => {
    const f = fixture();
    fs.appendFileSync(
      f.home.path('config', 'turminder.yaml'),
      'code:\n  timeout_s: 90\n  memory_mb: 1024\n  workspace_max_mb: 64\n',
    );
    const text = fs
      .readFileSync(f.home.path('config', 'turminder.yaml'), 'utf8')
      .replace('  bwrap: null', '  bwrap: /opt/bwrap');
    fs.writeFileSync(f.home.path('config', 'turminder.yaml'), text);
    const config = new Config(f.home);
    expect(config.settings).toMatchObject({
      codeTimeoutS: 90,
      codeMemoryMb: 1024,
      codeWorkspaceMaxMb: 64,
      systoolBwrap: '/opt/bwrap',
    });
    const probe = config.systools.probe('bwrap');
    expect(probe.ok).toBe(false);
    expect(probe.reason).toContain('/opt/bwrap');
  });
});

describe('no sandbox, no run: every tool says why (§38.2)', () => {
  const denied = { tryRun: () => false, layout: () => ({ roots: [], etc: [] }) };
  const systools = () => new SystoolRegistry({ run: () => 'bubblewrap 0.9.0\n' });

  it('code.run and code.export refuse with sandbox_unavailable and run nothing', async () => {
    const f = fixture(denied, systools());
    const run = await f
      .tool('code.run')
      .execute({ workspace: 'w', command: 'touch /work/ran', files: { 'a.txt': 'x' } }, ctx);
    expect(run).toMatchObject({ error: 'sandbox_unavailable', reason: 'namespaces_denied' });
    expect((run as { message: string }).message).toMatch(
      /seccomp profile from contrib\/docker/,
    );
    expect(fs.existsSync(f.code.workspaces.dir('w'))).toBe(false);
    const exp = await f
      .tool('code.export')
      .execute({ workspace: 'w', path: 'a', to: 'b', message: 'm' }, ctx);
    expect(exp).toMatchObject({ error: 'sandbox_unavailable', reason: 'namespaces_denied' });
  });

  it('code.list says available: false with the reason, and lists what exists', async () => {
    const f = fixture(denied, systools());
    f.code.workspaces.create('kept');
    fs.writeFileSync(path.join(f.code.workspaces.dir('kept'), 'x'), 'abc');
    const list = await f.tool('code.list').execute({}, ctx);
    expect(list).toMatchObject({
      available: false,
      reason: 'namespaces_denied',
      workspaces: [{ name: 'kept', over_quota: false, files_mounted: true, network: [] }],
    });
    expect((list as any).workspaces[0].bytes).toBeGreaterThan(0);
  });

  it('a missing binary is bwrap_missing', async () => {
    const missing = new SystoolRegistry({
      run: () => {
        throw Object.assign(new Error('nope'), { code: 'ENOENT' });
      },
    });
    const f = fixture({ tryRun: () => true }, missing);
    expect(
      await f.tool('code.run').execute({ workspace: 'w', command: 'true' }, ctx),
    ).toMatchObject({
      error: 'sandbox_unavailable',
      reason: 'bwrap_missing',
    });
  });
});

/* ── live ────────────────────────────────────────────────────────────────── */

live(`code.run, live${SKIP_NOTE}`, () => {
  it('refuses a bad name, a bad files key, and too much in files — before creating anything', async () => {
    const f = fixture();
    const run = (args: Record<string, unknown>) =>
      f.tool('code.run').execute({ workspace: 'w', command: 'true', ...args }, ctx);
    expect(await run({ workspace: 'Bad Name' })).toMatchObject({ error: 'invalid_workspace' });
    expect(await run({ workspace: '.history' })).toMatchObject({ error: 'invalid_workspace' });
    for (const key of [
      '/etc/x',
      '../x',
      'a/../../x',
      `${'n'.repeat(300)}.py`,
      `d/${'n'.repeat(300)}/x`,
    ]) {
      expect(await run({ files: { [key]: 'x' } }), key).toMatchObject({
        error: 'invalid_path',
        path: key,
      });
    }
    expect(await run({ files: { big: 'x'.repeat(256 * 1024 + 1) } })).toMatchObject({
      error: 'too_large',
      max_kb: 256,
    });
    expect(fs.existsSync(f.code.workspaces.dir('w'))).toBe(false);
  });

  it('returns a non-zero exit code as a result, and says a workspace is new once', async () => {
    const f = fixture();
    const first = (await f
      .tool('code.run')
      .execute({ workspace: 'w', command: 'echo out; echo err >&2; exit 3' }, ctx)) as any;
    expect(first).toMatchObject({
      workspace: 'w',
      created: true,
      exit_code: 3,
      stdout: 'out\n',
      stderr: 'err\n',
      files_mounted: true,
      network: [],
    });
    expect(first).not.toHaveProperty('error');
    expect(first).not.toHaveProperty('denied_hosts');
    const second = (await f
      .tool('code.run')
      .execute({ workspace: 'w', command: 'cat', stdin: 'from stdin' }, ctx)) as any;
    expect(second).not.toHaveProperty('created');
    expect(second.stdout).toBe('from stdin');
    // A run's facts live in its result, which the `tool_call` trace records.
    expect(typeof first.duration_ms).toBe('number');
    expect(first).not.toHaveProperty('over_quota');
    expect(first).not.toHaveProperty('egress');
  });

  it('caps each stream in the result and keeps the whole of it in .run/', async () => {
    const f = fixture();
    const r = (await f
      .tool('code.run')
      .execute({ workspace: 'loud', command: 'seq 1 20000; seq 1 5 >&2' }, ctx)) as any;
    const whole = Array.from({ length: 20000 }, (_, i) => `${i + 1}\n`).join('');
    expect(r.truncated).toEqual({ stdout: whole.length - 1500 });
    expect(r.stdout.startsWith(whole.slice(0, 500))).toBe(true);
    expect(r.stdout.endsWith(whole.slice(-1000))).toBe(true);
    expect(r.stdout).toContain(
      'chars omitted — the whole output is in .run/stdout: head, tail or rg it] …',
    );
    const dir = f.code.workspaces.dir('loud');
    expect(fs.readFileSync(path.join(dir, '.run', 'stdout'), 'utf8')).toBe(whole);
    expect(fs.readFileSync(path.join(dir, '.run', 'stderr'), 'utf8')).toBe('1\n2\n3\n4\n5\n');
  });

  /**
   * The streams follow the calling run's cap (§20.12, §38.3): `floor((cap −
   * 1000) / 2)` each, pinned at five windows. No window is the 1,500 above.
   */
  const STREAMS: [string, number | undefined, number, number][] = [
    // label, run window, the run's cap, chars per stream
    ['unknown', undefined, 4000, 1500],
    ['32,768', 32_768, 4000, 1500],
    ['65,536', 65_536, 8000, 3500],
    ['192,000', 192_000, 23_400, 11_200],
    ['10,000,000', 10_000_000, 32_000, 15_500],
  ];
  const ctxAt = (runWindow: number | undefined) => ({
    ...ctx,
    ...(runWindow !== undefined ? { runWindow } : {}),
  });

  it.each(STREAMS)(
    "at a %s window each stream is cut at the run's share of its cap",
    async (_l, w, _cap, stream) => {
      const f = fixture();
      const r = (await f
        .tool('code.run')
        .execute({ workspace: 'loud', command: 'seq 1 20000; seq 1 5 >&2' }, ctxAt(w))) as any;
      const whole = Array.from({ length: 20000 }, (_, i) => `${i + 1}\n`).join('');
      expect(r.truncated).toEqual({ stdout: whole.length - stream });
      const head = Math.floor(stream / 3);
      expect(r.stdout.startsWith(whole.slice(0, head))).toBe(true);
      expect(r.stdout.endsWith(whole.slice(-(stream - head)))).toBe(true);
      expect(r.stdout).toContain('the whole output is in .run/stdout: head, tail or rg it] …');
    },
  );

  /**
   * A result always arrives as itself (§20.12): a stream of output that
   * escapes to more characters than it has — newlines and quotes cost two,
   * control characters six — is cut further until the whole result fits the
   * run's cap. Fails without the re-cut: each of these overruns at some
   * window and the hub turns the result into an excerpt of itself.
   */
  const DENSE: [string, string][] = [
    [
      'newline-dense',
      'for i in $(seq 1 3000); do echo "processed row $i of the input"; echo "warning: row $i had an empty field" >&2; done',
    ],
    ['quote-dense', `yes '"q"' | head -c 60000; yes '"q"' | head -c 60000 >&2`],
    [
      'control characters',
      `head -c 60000 /dev/zero | tr '\\0' '\\1'; head -c 60000 /dev/zero | tr '\\0' '\\33' >&2`,
    ],
  ];
  const omittedIn = (text: string) => Number(/… \[(\d+) chars omitted/.exec(text)?.[1]);

  for (const [kind, command] of DENSE) {
    it.each(STREAMS)(
      `at a %s window a ${kind} result fits the run's cap, as itself`,
      async (_l, w, cap, stream) => {
        const f = fixture();
        const r = (await f
          .tool('code.run')
          .execute({ workspace: 'loud', command }, ctxAt(w))) as any;
        const size = JSON.stringify(r).length;
        expect(size, `serialised result is ${size} chars`).toBeLessThanOrEqual(cap);
        expect(r).not.toHaveProperty('_truncated');
        expect(r.exit_code).toBe(0);
        for (const name of ['stdout', 'stderr'] as const) {
          // The count in the marker and in `truncated` agree, and both say
          // at least as much as the formula alone would have left out.
          expect(r.truncated[name]).toBe(omittedIn(r[name]));
          expect(r.truncated[name]).toBeGreaterThanOrEqual(60_000 - stream);
          expect(r[name]).toContain(
            `the whole output is in .run/${name}: head, tail or rg it] …`,
          );
        }
      },
    );
  }

  it.each(STREAMS)(
    'at a %s window ordinary output is cut exactly as the formula says, no further',
    async (_l, w, cap, stream) => {
      const f = fixture();
      // Long lines: few escapes, so both streams at their size fit as they are.
      const line = 'x'.repeat(199);
      const r = (await f.tool('code.run').execute(
        {
          workspace: 'plain',
          command: `for i in $(seq 1 400); do echo ${line}; echo ${line} >&2; done`,
        },
        ctxAt(w),
      )) as any;
      expect(r.truncated).toEqual({ stdout: 80_000 - stream, stderr: 80_000 - stream });
      expect(JSON.stringify(r).length).toBeLessThanOrEqual(cap);
    },
  );

  it('a 10,000-character output is whole on a 192k run and cut on a 32k one', async () => {
    const f = fixture();
    // 2,000 lines of four digits and a newline: exactly 10,000 characters.
    const command = 'seq 1000 2999';
    const whole = Array.from({ length: 2000 }, (_, i) => `${i + 1000}\n`).join('');
    expect(whole).toHaveLength(10_000);
    const wide = (await f
      .tool('code.run')
      .execute({ workspace: 'w', command }, ctxAt(192_000))) as any;
    expect(wide.stdout).toBe(whole);
    expect(wide).not.toHaveProperty('truncated');
    const narrow = (await f
      .tool('code.run')
      .execute({ workspace: 'w', command }, ctxAt(32_768))) as any;
    expect(narrow.truncated).toEqual({ stdout: 10_000 - 1500 });
    expect(narrow.stdout).toContain('[8500 chars omitted');
  });

  it('refuses a timeout_s above the max at the edge', () => {
    const f = fixture();
    const args = f.tool('code.run').args;
    expect(args.safeParse({ workspace: 'w', command: 'x', timeout_s: 100 }).success).toBe(true);
    expect(args.safeParse({ workspace: 'w', command: 'x', timeout_s: 101 }).success).toBe(
      false,
    );
  });

  it('a result with both streams at the cap fits tool_result_max_chars', async () => {
    const f = fixture();
    const r = (await f.tool('code.run').execute(
      {
        workspace: 'loud',
        command:
          'for i in $(seq 1 400); do echo "processed row $i of the input"; echo "warning: row $i had an empty field" >&2; done',
      },
      ctx,
    )) as any;
    expect(r.truncated.stdout).toBeGreaterThan(0);
    expect(r.truncated.stderr).toBeGreaterThan(0);
    const size = JSON.stringify(r).length;
    expect(size, `serialised result is ${size} chars`).toBeLessThan(
      DEFAULT_SETTINGS.toolResultMaxChars,
    );
  });

  it('checks files keys against each other and against the disk before writing any', async () => {
    const f = fixture();
    const run = (files: Record<string, string>, workspace = 'w') =>
      f.tool('code.run').execute({ workspace, command: 'true', files }, ctx);
    // One key is a directory another key needs as a file: nothing is written.
    expect(await run({ a: 'x', 'a/b': 'y' })).toMatchObject({
      error: 'invalid_path',
      path: 'a/b',
    });
    expect(fs.existsSync(f.code.workspaces.dir('w'))).toBe(false);
    expect(await run({ 'a/b': 'y', a: 'x' })).toMatchObject({ error: 'invalid_path' });
    expect(fs.existsSync(f.code.workspaces.dir('w'))).toBe(false);
    // Against the disk: a parent that is a regular file, a target that is a directory.
    await f
      .tool('code.run')
      .execute({ workspace: 'w', command: 'echo f > plain; mkdir dir' }, ctx);
    const dir = f.code.workspaces.dir('w');
    const before = fs.readdirSync(dir).sort();
    expect(await run({ 'ok.txt': 'fine', 'plain/x': 'y' })).toMatchObject({
      error: 'invalid_path',
      path: 'plain/x',
    });
    expect(await run({ 'ok.txt': 'fine', dir: 'y' })).toMatchObject({
      error: 'invalid_path',
      path: 'dir',
    });
    expect(fs.readdirSync(dir).sort()).toEqual(before);
    expect(fs.existsSync(path.join(dir, 'ok.txt'))).toBe(false);
  });

  it('code_max_workspaces: a new name past the cap is refused and creates nothing; existing ones work', async () => {
    const f = fixture(undefined, undefined, { maxWorkspaces: 3 });
    for (const n of ['one', 'two']) {
      expect(
        await f.tool('code.run').execute({ workspace: n, command: 'true' }, ctx),
      ).toMatchObject({
        exit_code: 0,
      });
    }
    // A link named like a workspace is not one: it neither counts nor is used.
    fs.symlinkSync(f.root, path.join(f.code.workspaces.root, 'link'));
    // At the boundary: the third is allowed.
    expect(
      await f.tool('code.run').execute({ workspace: 'three', command: 'true' }, ctx),
    ).toMatchObject({
      exit_code: 0,
      created: true,
    });
    const refused = await f
      .tool('code.run')
      .execute({ workspace: 'four', command: 'true', files: { 'a.txt': 'x' } }, ctx);
    expect(refused).toMatchObject({ error: 'too_many_workspaces', max: 3 });
    expect(fs.existsSync(f.code.workspaces.dir('four'))).toBe(false);
    // Existing workspaces keep working.
    expect(
      await f.tool('code.run').execute({ workspace: 'one', command: 'echo ok' }, ctx),
    ).toMatchObject({
      stdout: 'ok\n',
    });
    // The link is never run in, and no workspace was made through it.
    expect(
      await f.tool('code.run').execute({ workspace: 'link', command: 'touch through' }, ctx),
    ).toMatchObject({
      error: 'invalid_workspace',
    });
    expect(fs.existsSync(path.join(f.root, 'through'))).toBe(false);
  });

  it('a link or a file holding the name is refused before anything looks beneath it', async () => {
    const f = fixture();
    fs.mkdirSync(f.code.workspaces.root, { recursive: true });
    // Two targets that differ in exactly what a probe would ask about.
    const withX = path.join(f.root, 'with-x');
    const withoutX = path.join(f.root, 'without-x');
    fs.mkdirSync(withX);
    fs.writeFileSync(path.join(withX, 'x'), 'a file');
    fs.mkdirSync(withoutX);
    const link = path.join(f.code.workspaces.root, 'evil');
    const answers: unknown[] = [];
    for (const target of [withX, withoutX]) {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(target, link);
      answers.push(
        await f
          .tool('code.run')
          .execute({ workspace: 'evil', command: 'true', files: { 'x/y': 'z', x: 'w' } }, ctx),
      );
      answers.push(
        await f
          .tool('code.export')
          .execute({ workspace: 'evil', path: 'x', to: 'out.txt', message: 'm' }, ctx),
      );
    }
    for (const a of answers) expect(a).toMatchObject({ error: 'invalid_workspace' });
    // The same answers whatever is behind the link: nothing was probed.
    expect(answers[0]).toEqual(answers[2]);
    expect(answers[1]).toEqual(answers[3]);
    expect(fs.readdirSync(withoutX)).toEqual([]);
    expect(fs.readFileSync(path.join(withX, 'x'), 'utf8')).toBe('a file');

    fs.writeFileSync(path.join(f.code.workspaces.root, 'plainfile'), 'not a dir');
    expect(
      await f
        .tool('code.run')
        .execute({ workspace: 'plainfile', command: 'true', files: { a: 'b' } }, ctx),
    ).toMatchObject({ error: 'invalid_workspace' });
    expect(
      await f
        .tool('code.export')
        .execute({ workspace: 'plainfile', path: 'a', to: 'b', message: 'm' }, ctx),
    ).toMatchObject({ error: 'invalid_workspace' });
    expect(fs.readFileSync(path.join(f.code.workspaces.root, 'plainfile'), 'utf8')).toBe(
      'not a dir',
    );
  });

  it('files: at most 100 keys and 1024 chars a key, checked before anything is resolved', async () => {
    const f = fixture();
    const run = (files: Record<string, string>, workspace: string) =>
      f
        .tool('code.run')
        .execute({ workspace, command: 'ls | wc -l', files }, ctx) as Promise<any>;
    const keys = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, '']));
    expect(await run(keys(100), 'hundred')).toMatchObject({ exit_code: 0, stdout: '100\n' });
    const many = await run(keys(101), 'many');
    expect(many).toMatchObject({ error: 'too_large', max_kb: 256 });
    expect(many.message).toMatch(/101 keys; at most 100/);
    expect(fs.existsSync(f.code.workspaces.dir('many'))).toBe(false);

    // 102 segments of nine chars and a slash, less the last slash, plus 4 = 1024.
    const exact = `${Array(102).fill('abcdefghi').join('/')}/abcd`.slice(0, 1024);
    expect(exact).toHaveLength(1024);
    expect(await run({ [exact]: 'x' }, 'deep')).toMatchObject({ exit_code: 0 });
    const tooLong = `${exact}e`;
    const long = await run({ [tooLong]: 'x' }, 'deeper');
    expect(long).toMatchObject({ error: 'too_large', max_kb: 256 });
    expect(long.message).toMatch(/1025 chars; a key may be at most 1024/);
    expect(fs.existsSync(f.code.workspaces.dir('deeper'))).toBe(false);
  });

  it('a link named like a workspace is never used as one, under the cap either', async () => {
    const f = fixture();
    fs.mkdirSync(f.code.workspaces.root, { recursive: true });
    fs.symlinkSync(f.root, path.join(f.code.workspaces.root, 'link'));
    expect(
      await f.tool('code.run').execute({ workspace: 'link', command: 'touch through' }, ctx),
    ).toMatchObject({
      error: 'invalid_workspace',
    });
    expect(fs.existsSync(path.join(f.root, 'through'))).toBe(false);
  });

  it('a .run/stdout a run replaced with a link is not followed', async () => {
    const f = fixture();
    const target = path.join(f.root, 'outside.txt');
    fs.writeFileSync(target, 'untouched');
    await f
      .tool('code.run')
      .execute({ workspace: 'w', command: `rm -rf .run; ln -s ${target} .run` }, ctx);
    const r = (await f
      .tool('code.run')
      .execute({ workspace: 'w', command: 'echo hi' }, ctx)) as any;
    expect(r.stdout).toBe('hi\n');
    expect(fs.readFileSync(target, 'utf8')).toBe('untouched');
    expect(fs.lstatSync(path.join(f.code.workspaces.dir('w'), '.run')).isDirectory()).toBe(
      true,
    );
  });

  it('a link left by a run is refused by files and by code.export; the target is untouched', async () => {
    const f = fixture();
    const secret = f.home.path('secrets', 'secrets.yaml');
    fs.writeFileSync(secret, 'SENTINEL: leak-sentinel-55\n', { mode: 0o600 });
    const before = fs.readFileSync(secret);
    await f.tool('code.run').execute(
      {
        workspace: 'w',
        command: `ln -s ${secret} leak; mkdir d; ln -s ${path.dirname(secret)} d/up`,
      },
      ctx,
    );
    for (const key of ['leak', 'd/up/secrets.yaml']) {
      expect(
        await f
          .tool('code.run')
          .execute({ workspace: 'w', command: 'true', files: { [key]: 'overwritten' } }, ctx),
        key,
      ).toMatchObject({ error: 'invalid_path', path: key });
    }
    for (const p of ['leak', 'd/up/secrets.yaml']) {
      const r = await f
        .tool('code.export')
        .execute({ workspace: 'w', path: p, to: 'stolen.yaml', message: 'export' }, ctx);
      expect(r, p).toMatchObject({ error: 'invalid_path' });
    }
    expect(fs.readFileSync(secret).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(f.files.root, 'stolen.yaml'))).toBe(false);
  });

  it('code.export copies a regular file into the store, committed; refuses the rest', async () => {
    const f = fixture();
    await f.tool('code.run').execute(
      {
        workspace: 'w',
        command:
          'printf "a,b\\n1,2\\n" > out.csv; head -c 300 /dev/urandom > blob.bin; printf "\\0" >> blob.bin; mkdir dir; truncate -s 21M huge',
      },
      ctx,
    );
    const exp = (args: Record<string, string>) =>
      f
        .tool('code.export')
        .execute({ workspace: 'w', message: 'from the workspace', ...args }, ctx);
    expect(await exp({ path: 'out.csv', to: 'reports/out.csv' })).toEqual({
      path: 'reports/out.csv',
      committed: HAS_GIT,
      action: 'created',
    });
    expect(fs.readFileSync(path.join(f.files.root, 'reports/out.csv'), 'utf8')).toBe(
      'a,b\n1,2\n',
    );
    expect(await exp({ path: 'out.csv', to: 'reports/out.csv' })).toMatchObject({
      action: 'overwritten',
    });
    expect(await exp({ path: 'blob.bin', to: 'blob.bin' })).toMatchObject({
      path: 'blob.bin',
      action: 'created',
    });
    expect(
      fs
        .readFileSync(path.join(f.files.root, 'blob.bin'))
        .equals(fs.readFileSync(path.join(f.code.workspaces.dir('w'), 'blob.bin'))),
    ).toBe(true);
    expect(await exp({ path: 'dir', to: 'x' })).toMatchObject({ error: 'not_a_file' });
    expect(await exp({ path: 'nope', to: 'x' })).toMatchObject({ error: 'not_found' });
    expect(await exp({ path: 'huge', to: 'x' })).toMatchObject({ error: 'too_large' });
    expect(await exp({ path: '../w/out.csv', to: 'x' })).toMatchObject({
      error: 'invalid_path',
    });
    expect(await exp({ path: 'out.csv', to: '../escape.csv' })).toMatchObject({
      error: 'path_rejected',
    });
    expect(
      await f
        .tool('code.export')
        .execute({ workspace: 'ghost', path: 'a', to: 'b', message: 'm' }, ctx),
    ).toMatchObject({ error: 'not_found' });
    if (HAS_GIT) {
      const log = spawnSync('git', ['-C', f.home.root, 'log', '--format=%s', '--', 'files'], {
        encoding: 'utf8',
      }).stdout;
      expect(log).toContain('from the workspace');
    }
  });

  it('code.list reports size, quota and the last run', async () => {
    const f = fixture();
    await f.tool('code.run').execute({ workspace: 'w', command: 'echo hi > a' }, ctx);
    const list = (await f.tool('code.list').execute({}, ctx)) as any;
    expect(list.available).toBe(true);
    expect(list.workspaces).toHaveLength(1);
    expect(list.workspaces[0]).toMatchObject({
      name: 'w',
      over_quota: false,
      files_mounted: true,
      network: [],
    });
    expect(list.workspaces[0].bytes).toBeGreaterThan(0);
    expect(list.workspaces[0].last_run_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

/* ── turminder code run (§38.3) ─────────────────────────────────────────── */

describe('turminder code run', () => {
  it('refuses with the error code and exits 1 where the sandbox cannot be built', async () => {
    const t = tmpDir('turminder-code-cli-');
    cleanups.push(t.cleanup);
    const dataDir = path.join(t.dir, 'home');
    fs.mkdirSync(path.join(dataDir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'config', 'turminder.yaml'),
      'systools:\n  bwrap: /nonexistent/bwrap\n',
    );
    const r = await runCli(['--data-dir', dataDir, 'code', 'run', 'smoke', 'touch /work/ran']);
    if (process.platform !== 'linux') {
      expect(r.code).toBe(1);
      return;
    }
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('sandbox_unavailable: ');
    expect(r.stderr).toContain('install bubblewrap');
    expect(fs.existsSync(path.join(dataDir, 'workspaces', 'smoke', 'ran'))).toBe(false);
  }, 30_000);

  it.skipIf(!LIVE)(
    `prints the streams and exits with the command's code${SKIP_NOTE}`,
    async () => {
      const t = tmpDir('turminder-code-cli-');
      cleanups.push(t.cleanup);
      const dataDir = path.join(t.dir, 'home');
      const first = await runCli([
        '--data-dir',
        dataDir,
        'code',
        'run',
        'smoke',
        'echo kept > kept.txt && echo made',
      ]);
      expect(first).toMatchObject({ code: 0, stdout: 'made\n' });
      const second = await runCli([
        '--data-dir',
        dataDir,
        'code',
        'run',
        'smoke',
        'cat kept.txt; ls /data; exit 4',
      ]);
      expect(second.code).toBe(4);
      expect(second.stdout).toBe('kept\n');
      expect(second.stderr).toContain('/data');
    },
    30_000,
  );
});

/* ── the exit scenario (work order CX-A) ────────────────────────────────── */

live(
  `the assistant keeps a script, runs it over the store, and hands a result back${SKIP_NOTE}`,
  () => {
    let h: ServiceHarness;
    afterEach(async () => {
      await h?.cleanup();
    });

    it('writes, runs, runs again later, exports; the store commit shows it', async () => {
      h = await bootService({ onboarded: true, watchFiles: false, runSources: false });
      fs.mkdirSync(path.join(h.dataDir, 'files', 'finance'), { recursive: true });
      fs.writeFileSync(
        path.join(h.dataDir, 'files', 'finance', 'spend.csv'),
        'item,amount\ncoffee,30\nbooks,120\n',
      );
      const script = [
        'import csv, sys',
        'rows = list(csv.DictReader(open(sys.argv[1])))',
        'total = sum(int(r["amount"]) for r in rows)',
        'open("total.txt", "w").write(f"{total}\\n")',
        'print(total)',
      ].join('\n');

      const steps: { name: string; args: unknown }[][] = [
        [
          {
            name: 'code.run',
            args: {
              workspace: 'budget',
              files: { 'sum.py': script },
              command: 'python3 sum.py /files/finance/spend.csv',
            },
          },
        ],
        [
          {
            name: 'code.run',
            args: { workspace: 'budget', command: 'python3 sum.py /files/finance/spend.csv' },
          },
        ],
        [
          {
            name: 'code.export',
            args: {
              workspace: 'budget',
              path: 'total.txt',
              to: 'finance/total.txt',
              message: 'spend total',
            },
          },
        ],
      ];
      let turn = 0;
      h.fake.always((req) => {
        // One step per user message: after a tool result, the run answers.
        const lastRole = req.body.messages?.at(-1)?.role;
        if (req.body.tools && lastRole === 'user' && turn < steps.length) {
          const calls = steps[turn]!.map((s) => ({ name: s.name, args: s.args }));
          turn += 1;
          return { toolCalls: calls };
        }
        return { text: 'Done.' };
      });

      const results: any[] = [];
      for (const text of ['add up my spending', 'run it again', 'save the total']) {
        const sent = h.service.chat.send({ text });
        await h.service.queue.drain();
        const rows = h.service.repos.trace.forEvent(sent.eventId);
        const call = rows.find((t) => t.kind === 'tool_call')?.data as any;
        if (!call)
          throw new Error(JSON.stringify(rows.map((r) => [r.kind, r.data])).slice(0, 3000));
        results.push(JSON.parse(call.result_excerpt));
      }

      expect(results[0]).toMatchObject({
        workspace: 'budget',
        created: true,
        exit_code: 0,
        stdout: '150\n',
      });
      expect(results[1]).toMatchObject({ exit_code: 0, stdout: '150\n' });
      expect(results[1]).not.toHaveProperty('created');
      expect(results[2]).toMatchObject({ path: 'finance/total.txt', action: 'created' });
      expect(
        fs.readFileSync(path.join(h.dataDir, 'files', 'finance', 'total.txt'), 'utf8'),
      ).toBe('150\n');
      if (HAS_GIT) {
        expect(results[2].committed).toBe(true);
        const store = spawnSync('git', ['-C', h.dataDir, 'log', '--format=%s', '-1'], {
          encoding: 'utf8',
        }).stdout;
        expect(store.trim()).toBe('spend total');
        // The workspace itself never enters the data repo.
        const tracked = spawnSync('git', ['-C', h.dataDir, 'ls-files', 'workspaces'], {
          encoding: 'utf8',
        }).stdout;
        expect(tracked).toBe('');
      }
    }, 30_000);
  },
);

/* ── the streams follow the run's window, end to end (§20.12) ─────────── */

live(`a chat run's window reaches the sandbox's streams${SKIP_NOTE}`, () => {
  let h: ServiceHarness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  // Loop → dispatcher → hub → the in-process MCP transport → code.run: the
  // window rides each hop. Fails if any one drops it — the run would get the
  // 1,500-char streams of an unknown window.
  it.each([
    [192_000, false],
    [32_768, true],
  ])('a 10,000-character output on a %s-token run is cut: %s', async (window, cut) => {
    h = await bootService({
      onboarded: true,
      watchFiles: false,
      runSources: false,
      contextSize: window,
    });
    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [{ name: 'code.run', args: { workspace: 'w', command: 'seq 1000 2999' } }],
        };
      }
      return { text: 'ran it' };
    });
    h.service.chat.send({ text: 'run it' });
    await h.service.queue.drain();
    const tool = (h.fake.requests.at(-1)!.body.messages as { role: string; content: string }[])
      .filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(m.content) as { stdout: string; truncated?: unknown })[0]!;
    const whole = Array.from({ length: 2000 }, (_, i) => `${i + 1000}\n`).join('');
    if (cut) {
      expect(tool.truncated).toEqual({ stdout: 8500 });
    } else {
      expect(tool.stdout).toBe(whole);
      expect(tool).not.toHaveProperty('truncated');
    }
  });
});
