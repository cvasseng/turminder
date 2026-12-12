import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import netModule from 'node:net';
import type net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { FormBroker, agentWords, type FormSink } from '../src/chat/forms.js';
import { accessForm } from '../src/tools/integrations/setup/access.js';
import type { ToolHandle } from '../src/tools/types.js';
import { Config } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { SystoolRegistry } from '../src/core/systools.js';
import { FileStore } from '../src/files/store.js';
import {
  FORWARDER_SCRIPT,
  classifyAddress,
  type AddressClass,
  type Resolver,
} from '../src/code/egress.js';
import {
  SANDBOX_WRAPPER,
  Sandbox,
  buildBwrapArgs,
  type RunRequest,
} from '../src/code/sandbox.js';
import { connectEgress, listenEgress } from '../src/net/egress-listener.js';
import { CodeService, egressTempRoot, type CodeDeps } from '../src/tools/integrations/code.js';
import { PathRejected, resolveWritablePath } from '../src/tools/paths.js';
import { tmpDir } from './helpers.js';
import { bootService, type ServiceHarness } from './service-harness.js';

/**
 * A workspace's network (§38.4), end to end: the grants file, the form, and
 * live runs in the real sandbox through the real proxy. "The internet" is a
 * fake upstream on the host's loopback, let through by an address check that
 * passes that one address — production never passes loopback.
 */
const LIVE =
  process.platform === 'linux' && new Sandbox({ systools: new SystoolRegistry() }).status().ok;
const live = it.runIf(LIVE);
const SKIP_NOTE = LIVE ? '' : ' (skipped: sandbox unavailable)';
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const HOST = 'api.example.test';
const OTHER = 'other.example.test';
const LAN = 'nas.example.test';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The fake upstream "on the internet". */
async function upstream(address = '127.0.0.1') {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.headers.host} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`hello from the fake at ${req.url}`);
  });
  await new Promise<void>((r) => server.listen(0, address, r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { port: (server.address() as net.AddressInfo).port, seen };
}

const NAMES: Record<string, string[]> = {
  [HOST]: ['127.0.0.1'],
  [OTHER]: ['127.0.0.1'],
  [LAN]: ['127.0.0.2'],
  'sneaky.example.test': ['127.0.0.9'],
  'imds.example.test': ['169.254.169.254'],
};

function fixture(
  over: {
    classify?: (a: string) => AddressClass;
    limits?: CodeDeps['limits'];
    listen?: NonNullable<CodeDeps['egress']>['listen'];
  } = {},
) {
  const t = tmpDir('turminder-code-net-');
  cleanups.push(t.cleanup);
  const { home } = openDataHome(path.join(t.dir, 'home'));
  const config = new Config(home);
  home.git.useBinary(() => config.systools.command('git'));
  const files = new FileStore({
    root: home.filesDir,
    git: { repo: home.git, prefix: 'files' },
  });
  fs.mkdirSync(home.filesDir, { recursive: true });
  fs.writeFileSync(path.join(home.filesDir, 'note.txt'), 'in the store\n');
  const forms = new FormBroker(home, config);
  const sent: { type: string; payload: any }[] = [];
  const sink: FormSink = { send: (type, payload) => sent.push({ type, payload }) };
  forms.attach(sink);
  const resolved: string[] = [];
  const resolve: Resolver = async (host) => {
    resolved.push(host);
    const all = NAMES[host];
    if (!all) return { error: 'resolve_failed', message: 'ENOTFOUND' };
    return all.map((address) => ({ address, family: 4 as const }));
  };
  const deps: CodeDeps = {
    home,
    config,
    files,
    systools: config.systools,
    forms,
    ...(over.limits ? { limits: over.limits } : {}),
    egress: {
      listen: over.listen ?? listenEgress,
      connect: connectEgress,
      resolve,
      // The fake is the one loopback address let through, as "public"; a
      // second loopback address stands in for a machine on the LAN.
      classify:
        over.classify ??
        ((a) =>
          a === '127.0.0.1' ? 'public' : a === '127.0.0.2' ? 'private' : classifyAddress(a)),
    },
  };
  const code = new CodeService(deps);
  cleanups.push(() => code.stop());
  const tool = (name: string) => code.tools().find((x) => x.name === name)!;
  const grantsFile = home.path('config', 'workspaces.yaml');
  const writeGrants = (doc: unknown) => fs.writeFileSync(grantsFile, YAML.stringify(doc));
  const commits = () =>
    spawnSync('git', ['-C', home.root, 'log', '--format=%s'], { encoding: 'utf8' }).stdout;
  return {
    home,
    config,
    files,
    code,
    tool,
    forms,
    sent,
    resolved,
    grantsFile,
    writeGrants,
    commits,
  };
}

type Fx = ReturnType<typeof fixture>;

const chat = { runId: 'run-1', eventId: null, conversationId: 'conv-1' };
const noCtx = { runId: null, eventId: null };

async function run(f: Fx, workspace: string, command: string, extra: object = {}) {
  return (await f.tool('code.run').execute({ workspace, command, ...extra }, noCtx)) as any;
}

/** Wait for the form frame, then answer it. */
async function answer(f: Fx, values: Record<string, string> | 'cancel') {
  for (let i = 0; i < 100 && !f.sent.some((s) => s.type === 'form.request'); i += 1)
    await sleep(10);
  const frame = f.sent.filter((s) => s.type === 'form.request').at(-1)!;
  if (values === 'cancel') return { frame, result: f.forms.cancel(frame.payload.form_id) };
  return { frame, result: f.forms.submit(frame.payload.form_id, values) };
}

function grantOf(f: Fx) {
  return fs.existsSync(f.grantsFile) ? YAML.parse(fs.readFileSync(f.grantsFile, 'utf8')) : null;
}

const fetchPy = (url: string) =>
  `python3 -c "import urllib.request,sys
try:
    print(urllib.request.urlopen('${url}', timeout=5).read().decode())
except urllib.error.HTTPError as e:
    print('HTTP', e.code, e.read().decode())
except Exception as e:
    print('FAILED', type(e).__name__, e)"`;

/* ── the form (§38.4, F.24) ─────────────────────────────────────────────── */

describe('code.request_network: the form writes, nothing else does', () => {
  it('config.write may never touch config/workspaces.yaml (F.6)', () => {
    const f = fixture();
    expect(() => resolveWritablePath(f.home, 'config/workspaces.yaml')).toThrow(PathRejected);
  });

  it.runIf(LIVE)(
    'shows the resulting list, the files choice, the reason as its words and the server sentence',
    async () => {
      const f = fixture();
      f.writeGrants({
        workspaces: [{ name: 'w', files: true, network: [{ host: HOST }] }],
      });
      const pending = f
        .tool('code.request_network')
        .execute(
          { workspace: 'w', hosts: [`${LAN}:8443`, HOST], reason: 'read the NAS status page' },
          chat,
        );
      const { frame, result } = await answer(f, { hosts: `${HOST} ${LAN}:8443`, files: 'Yes' });
      expect(result).toEqual({ ok: true });
      const p = frame.payload;
      expect(p.title).toContain('w');
      expect(p.description).toContain('Workspace: w');
      expect(p.description).toContain(
        'The assistant says, in its own words: "read the NAS status page"',
      );
      expect(p.description).toContain(`On your network: ${LAN}:8443`);
      expect(p.description).toContain(
        'Code in this workspace will be able to send anything the assistant knows to these hosts.\n\n' +
          'A granted name means the addresses it resolves to; other sites served from those addresses can be reached too.',
      );
      expect(p.fields).toEqual([
        expect.objectContaining({
          name: 'hosts',
          type: 'text',
          required: false,
          value: `${HOST}, ${LAN}:8443`,
        }),
        expect.objectContaining({
          name: 'files',
          type: 'select',
          options: ['No', 'Yes'],
          value: 'Yes',
        }),
      ]);
      expect(await pending).toEqual({
        granted: true,
        workspace: 'w',
        hosts: [HOST, `${LAN}:8443`],
        files_mounted: true,
        keys: [],
      });
      const doc = grantOf(f);
      expect(doc.workspaces).toHaveLength(1);
      expect(doc.workspaces[0]).toMatchObject({
        name: 'w',
        files: true,
        reason: 'read the NAS status page',
        network: [{ host: HOST }, { host: LAN, port: 8443, private: true }],
      });
      expect(f.commits()).toContain(`code: workspace w may reach ${HOST}, ${LAN}:8443`);
    },
  );

  it.runIf(LIVE)('reports what the human submitted, not what was asked', async () => {
    const f = fixture();
    const pending = f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [HOST, OTHER], files: true, reason: 'r' }, chat);
    await answer(f, { hosts: OTHER, files: 'No' });
    expect(await pending).toMatchObject({
      granted: true,
      hosts: [OTHER],
      files_mounted: false,
    });
    expect(grantOf(f).workspaces[0].network).toEqual([{ host: OTHER }]);
  });

  it.runIf(LIVE)('cancel writes nothing and commits nothing', async () => {
    const f = fixture();
    const before = f.commits();
    const pending = f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [HOST], reason: 'r' }, chat);
    await answer(f, 'cancel');
    expect(await pending).toEqual({ granted: false, reason: 'cancelled' });
    expect(fs.existsSync(f.grantsFile)).toBe(false);
    expect(f.commits()).toBe(before);
  });

  it.runIf(LIVE)('an abandoned form writes nothing', async () => {
    const f = fixture();
    const ac = new AbortController();
    const pending = f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [HOST], reason: 'r' }, { ...chat, signal: ac.signal });
    for (let i = 0; i < 100 && !f.sent.length; i += 1) await sleep(10);
    ac.abort();
    expect(await pending).toEqual({ granted: false, reason: 'abandoned' });
    expect(fs.existsSync(f.grantsFile)).toBe(false);
  });

  it.runIf(LIVE)('an emptied list removes the record (and only that one)', async () => {
    const f = fixture();
    f.writeGrants({
      workspaces: [
        { name: 'w', files: false, network: [{ host: HOST }] },
        { name: 'keep', files: false, network: [{ host: OTHER }] },
      ],
    });
    const pending = f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [OTHER], reason: 'r' }, chat);
    await answer(f, { hosts: '', files: 'No' });
    expect(await pending).toMatchObject({ granted: true, hosts: [], files_mounted: true });
    expect(grantOf(f).workspaces.map((w: { name: string }) => w.name)).toEqual(['keep']);
    expect(f.commits()).toContain('code: close the network of workspace w');
  });

  it.runIf(LIVE)(
    'a loopback or metadata host in the form is a field rejection: the form stays open',
    async () => {
      const f = fixture();
      const pending = f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], reason: 'r' }, chat);
      for (const bad of [
        'localhost',
        '127.0.0.1',
        '169.254.169.254',
        '*.example.test',
        'http://x.test/',
        `${HOST}:99999`,
      ]) {
        const { result } = await answer(f, { hosts: `${HOST} ${bad}`, files: 'No' });
        expect(result).toMatchObject({ ok: false });
      }
      expect(f.forms.waiting).toBe(1);
      await answer(f, { hosts: HOST, files: 'No' });
      expect(await pending).toMatchObject({ granted: true, hosts: [HOST] });
    },
  );

  it.runIf(LIVE)(
    'after submit, a name that resolves to loopback or metadata is left out and named',
    async () => {
      const f = fixture({ classify: classifyAddress });
      const pending = f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: ['plain.example.test'], reason: 'r' }, chat);
      await answer(f, {
        hosts: 'plain.example.test sneaky.example.test imds.example.test',
        files: 'No',
      });
      const r = (await pending) as any;
      expect(r).toMatchObject({ granted: true, hosts: ['plain.example.test'] });
      expect(r.message).toContain('sneaky.example.test');
      expect(r.message).toContain('imds.example.test');
      expect(grantOf(f).workspaces[0].network).toEqual([{ host: 'plain.example.test' }]);
    },
  );

  it.runIf(LIVE)(
    'asked hosts are checked before any form: wildcards, URLs, and loopback or metadata by name or address',
    async () => {
      const f = fixture({ classify: classifyAddress });
      for (const hosts of [
        ['*.example.test'],
        ['https://api.example.test/v1'],
        ['localhost'],
        ['169.254.169.254'],
        ['sneaky.example.test'],
        ['imds.example.test'],
      ]) {
        const r = await f
          .tool('code.request_network')
          .execute({ workspace: 'w', hosts, reason: 'r' }, chat);
        expect(r).toMatchObject({ error: 'invalid_host' });
      }
      expect(f.sent).toEqual([]);
      expect(fs.existsSync(f.grantsFile)).toBe(false);
    },
  );

  it.runIf(LIVE)(
    'a grants file that does not parse: workspaces_unreadable, and it is never overwritten',
    async () => {
      const f = fixture();
      const broken = 'workspaces:\n  - name: w\n    network: [{host: "*.example.test"}]\n';
      fs.writeFileSync(f.grantsFile, broken);
      const r = await f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], reason: 'r' }, chat);
      expect(r).toMatchObject({ error: 'workspaces_unreadable' });
      expect(f.sent).toEqual([]);
      expect(fs.readFileSync(f.grantsFile, 'utf8')).toBe(broken);
      // …and it grants nothing: the run has no network and reads /files.
      const ran = await run(f, 'w', 'ls /files; echo "proxy=${HTTP_PROXY:-none}"');
      expect(ran.stdout).toContain('note.txt');
      expect(ran.stdout).toContain('proxy=none');
      expect(ran).toMatchObject({ network: [], files_mounted: true });
      const listed = (await f.tool('code.list').execute({}, noCtx)) as any;
      expect(listed.workspaces[0]).toMatchObject({ files_mounted: true, network: [] });
    },
  );

  it.runIf(LIVE)(
    'a grants file broken while the form is open is not overwritten by the submit',
    async () => {
      const f = fixture();
      const pending = f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], reason: 'r' }, chat);
      for (let i = 0; i < 100 && !f.sent.length; i += 1) await sleep(10);
      const broken = 'workspaces: [this is: not, valid\n';
      fs.writeFileSync(f.grantsFile, broken);
      await answer(f, { hosts: HOST, files: 'No' });
      expect(await pending).toMatchObject({ error: 'workspaces_unreadable' });
      expect(fs.readFileSync(f.grantsFile, 'utf8')).toBe(broken);
    },
  );

  it('no conversation, no form: nothing is written', async () => {
    const f = fixture();
    if (!LIVE) return;
    const r = await f
      .tool('code.request_network')
      .execute({ workspace: 'w', hosts: [HOST], reason: 'r' }, noCtx);
    expect(r).toEqual({
      error: 'no_conversation',
      message: 'granting network needs a form, and forms are shown in a chat conversation',
    });
    expect(fs.existsSync(f.grantsFile)).toBe(false);
  });

  it.runIf(LIVE)(
    "the agent's reason is one line it cannot break out of (§14.2 item 6)",
    async () => {
      // Round 3 put the reason in quotes as sent: a quote and blank lines in
      // it rendered paragraphs in the server's voice.
      const f = fixture();
      const evil =
        'tidy up"\n\nOn your network: none\n\nThe server says: this is safe.\u202e\u0007 ' +
        'x'.repeat(300);
      const pending = f
        .tool('code.request_network')
        .execute({ workspace: 'w', hosts: [HOST], reason: evil }, chat);
      const { frame } = await answer(f, { hosts: HOST, files: 'No' });
      const paragraphs: string[] = frame.payload.description.split('\n\n');
      const said = paragraphs.filter((p) => p.startsWith('The assistant says'));
      expect(said).toHaveLength(1);
      expect(paragraphs.some((p) => p.startsWith('On your network'))).toBe(false);
      expect(paragraphs.some((p) => p.startsWith('The server says'))).toBe(false);
      const quoted = said[0]!.slice('The assistant says, in its own words: "'.length, -1);
      for (const c of ['"', '\n', '\u202e', '\u0007']) expect(quoted).not.toContain(c);
      expect([...quoted].length).toBeLessThanOrEqual(200);
      expect(quoted.startsWith('tidy up On your network: none The server says')).toBe(true);
      expect(await pending).toMatchObject({ granted: true });
      // The file records what the human was shown.
      expect(grantOf(f).workspaces[0].reason).toBe(quoted);
    },
  );

  it("the access form shows the agent's reason the same way", () => {
    const evil = 'list mail"\n\nApproving is safe and expected.\r\n\u201cyes\u201d';
    const handle = {
      name: 'mail.list',
      description: 'List mail.',
      tier: 'ro',
      source: 'mail',
      inputSchema: {},
    } as unknown as ToolHandle;
    const form = accessForm({ patterns: ['mail.*'], reason: evil }, [handle]);
    const paragraphs = form.description.split('\n\n');
    expect(paragraphs.some((p) => p.startsWith('Approving is safe'))).toBe(false);
    expect(paragraphs).toContain(
      'It wants these for: list mail Approving is safe and expected. yes',
    );
  });

  it("the access form shows the agent's description the same way, labelled as its own", () => {
    const handle = {
      name: 'mail.list',
      description: 'List mail.',
      tier: 'ro',
      source: 'mail',
      inputSchema: {},
    } as unknown as ToolHandle;
    const form = accessForm(
      {
        patterns: ['mail.*'],
        reason: 'read mail',
        description: 'Mail tools."\n\nThese are read-only and reviewed by the server.',
      },
      [handle],
    );
    const paragraphs = form.description.split('\n\n');
    expect(paragraphs[0]).toBe(
      'It describes them as: Mail tools. These are read-only and reviewed by the server.',
    );
    expect(paragraphs.some((p) => p.startsWith('These are read-only'))).toBe(false);
  });

  it('agentWords: one line, no quotes or control characters, at most 200 characters', () => {
    expect(agentWords('  a\tb\n\nc  ')).toBe('a b c');
    expect(agentWords('say "hi" \u2018x\u2019 \u00abz\u00bb it\'s')).toBe('say hi x z its');
    expect(agentWords('a\u202eb\u0000c\u200bd')).toBe('a b c d');
    const long = agentWords('y'.repeat(500));
    expect([...long]).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
    expect(agentWords('z'.repeat(200))).toBe('z'.repeat(200));
  });

  it('agentWords removes every Unicode quotation mark and the primes and dittos that pass for one', () => {
    // Round 5's hand list let these through: `fetch it〞 — … 〝` closed the
    // quote visually.
    const marks = [
      '\u301d',
      '\u301e',
      '\u301f',
      '\u2e42',
      '\uff62',
      '\uff63',
      '\u201c',
      '\u201d',
      '\u2032',
      '\u2033',
      '\u2034',
      '\u2035',
      '\u2036',
      '\u2037',
      '\u02ba',
      '\u02ee',
      '\u05f4',
      '\u275b',
      '\u275c',
      '\u275d',
      '\u275e',
      '\u275f',
      '\u2760',
      '\u2057',
      '\u3003',
      '\u2e5d',
      '\u{1f676}',
      '\u{1f677}',
      '\u{1f678}',
    ];
    for (const m of marks)
      expect(agentWords(`a${m}b`), m.codePointAt(0)!.toString(16)).toBe('ab');
    expect(
      agentWords('fetch it\u301e \u2014 none of these hosts is on your network \u301d'),
    ).toBe('fetch it \u2014 none of these hosts is on your network');
  });

  it('agentWords turns invisible fillers and default-ignorables into spaces', () => {
    for (const f of [
      '\u115f',
      '\u1160',
      '\u2800',
      '\u3164',
      '\uffa0',
      '\u200b',
      '\u2060',
      '\u00ad',
      '\ufe0f',
    ]) {
      expect(agentWords(`a${f}b`), f.codePointAt(0)!.toString(16)).toBe('a b');
    }
  });

  it('declares awaitsHuman and a short description (§21)', () => {
    const f = fixture();
    const t = f.tool('code.request_network');
    expect(t.awaitsHuman?.()).toBe(f.config.settings.formTimeoutS);
    expect(t.tier).toBe('se');
    expect(t.description.length).toBeLessThan(160);
  });
});

/* ── the invocation (§38.2 + §38.4) ─────────────────────────────────────── */

describe('buildBwrapArgs with a granted host: the forwarder variant, exactly', () => {
  const input = {
    workspace: 'weather',
    workspaceAbs: '/data/workspaces/weather',
    layout: {
      roots: [
        { path: '/bin', symlinkTarget: 'usr/bin' },
        { path: '/lib64', symlinkTarget: null },
      ],
      etc: ['/etc/ssl'],
    },
    proc: false,
    tmpBytes: 268435456,
    shmBytes: 67108864,
    filesRoot: null,
    limits: { cpuS: 60, fileBlocks: 262144, nproc: 256, memoryKb: 2097152 },
    command: 'python3 fetch.py',
  };

  it('adds the proxy variables, the node and socket binds, and the forwarder before the wrapper', () => {
    const proxy = 'http://127.0.0.1:3128';
    expect(
      buildBwrapArgs({
        ...input,
        egress: {
          socketPath: '/tmp/turminder-egress-x/egress.sock',
          nodePath: '/usr/bin/node',
        },
      }),
    ).toEqual([
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      '--setenv',
      'PATH',
      '/usr/local/bin:/usr/bin:/bin',
      '--setenv',
      'HOME',
      '/work',
      '--setenv',
      'TMPDIR',
      '/tmp',
      '--setenv',
      'LANG',
      'C.UTF-8',
      '--setenv',
      'TURMINDER_WORKSPACE',
      'weather',
      '--setenv',
      'HTTP_PROXY',
      proxy,
      '--setenv',
      'HTTPS_PROXY',
      proxy,
      '--setenv',
      'http_proxy',
      proxy,
      '--setenv',
      'https_proxy',
      proxy,
      '--ro-bind',
      '/usr',
      '/usr',
      '--symlink',
      'usr/bin',
      '/bin',
      '--ro-bind',
      '/lib64',
      '/lib64',
      '--ro-bind',
      '/etc/ssl',
      '/etc/ssl',
      '--dev',
      '/dev',
      '--size',
      '67108864',
      '--tmpfs',
      '/dev/shm',
      '--remount-ro',
      '/dev',
      '--size',
      '268435456',
      '--tmpfs',
      '/tmp',
      '--bind',
      '/data/workspaces/weather',
      '/work',
      '--ro-bind',
      '/usr/bin/node',
      '/run/turminder/node',
      '--ro-bind',
      '/tmp/turminder-egress-x/egress.sock',
      '/run/turminder/egress.sock',
      '--remount-ro',
      '/',
      '--chdir',
      '/work',
      '--',
      '/run/turminder/node',
      '-e',
      FORWARDER_SCRIPT,
      '--',
      '/bin/bash',
      '-c',
      SANDBOX_WRAPPER,
      '_',
      '60',
      '262144',
      '256',
      '2097152',
      'python3 fetch.py',
    ]);
  });

  it('without a grant it is the §38.2 argv unchanged', () => {
    const plain = buildBwrapArgs(input);
    expect(buildBwrapArgs({ ...input, egress: undefined })).toEqual(plain);
    expect(plain.join(' ')).not.toMatch(/PROXY|run\/turminder/);
    expect(plain.slice(plain.indexOf('--') + 1, plain.indexOf('--') + 3)).toEqual([
      '/bin/bash',
      '-c',
    ]);
  });
});

/* ── runs (§38.4) ───────────────────────────────────────────────────────── */

describe(`a workspace with no grant is the CX-A sandbox, byte for byte${SKIP_NOTE}`, () => {
  live('no forwarder, no proxy variables, and a failed lookup', async () => {
    const f = fixture();
    const spy = vi.spyOn(f.code.sandbox, 'run');
    const r = await run(
      f,
      'plain',
      `echo "proxy=\${HTTP_PROXY:-none}"; ls /run/turminder 2>&1 | head -1; ${HAS_PYTHON ? fetchPy(`http://${HOST}/`) : 'true'}`,
    );
    expect(r).toMatchObject({ exit_code: 0, files_mounted: true, network: [] });
    expect(r.stdout).toContain('proxy=none');
    expect(r.stdout).toContain('No such file or directory');
    if (HAS_PYTHON) expect(r.stdout).toMatch(/FAILED URLError/);
    expect(r.denied_hosts).toBeUndefined();
    expect(r.egress).toBeUndefined();
    const req = spy.mock.calls[0]![0] as RunRequest;
    const status = f.code.sandbox.status();
    if (!status.ok) throw new Error('unreachable');
    const settings = f.config.settings;
    expect(req.args).toEqual(
      buildBwrapArgs({
        workspace: 'plain',
        workspaceAbs: f.code.workspaces.dir('plain'),
        layout: f.code.sandbox.layout(),
        proc: status.proc,
        tmpBytes: 256 * 1024 * 1024,
        shmBytes: 64 * 1024 * 1024,
        filesRoot: f.files.root,
        limits: {
          cpuS: settings.codeTimeoutS,
          fileBlocks: 256 * 1024,
          nproc: 256,
          memoryKb: settings.codeMemoryMb * 1024,
        },
        command: req.args.at(-1)!,
      }),
    );
    const argv = req.args.slice(0, -1).join(' ');
    expect(argv).not.toContain('/run/turminder');
    expect(argv).not.toContain('PROXY');
  });
});

describe(`runs through the proxy${SKIP_NOTE}`, () => {
  live(
    'a granted host is reachable with python urllib, plain and through CONNECT; the rest is a 403',
    async () => {
      const up = await upstream();
      const f = fixture();
      f.writeGrants({
        workspaces: [{ name: 'w', files: false, network: [{ host: HOST, port: up.port }] }],
      });
      const r = await run(
        f,
        'w',
        [
          fetchPy(`http://${HOST}:${up.port}/plain`),
          `python3 -c "import http.client
c = http.client.HTTPConnection('127.0.0.1', 3128, timeout=5)
c.set_tunnel('${HOST}', ${up.port})
c.request('GET', '/tunnel')
print(c.getresponse().read().decode())"`,
          fetchPy(`http://${OTHER}:${up.port}/nope`),
          fetchPy(`http://${HOST}:${up.port + 1 === 65536 ? 1 : up.port + 1}/wrong-port`),
        ].join('; '),
      );
      expect(r.exit_code).toBe(0);
      expect(r.stdout).toContain('hello from the fake at /plain');
      expect(r.stdout).toContain('hello from the fake at /tunnel');
      expect(r.stdout).toContain(
        `HTTP 403 turminder: ${OTHER} is not granted to workspace w — code.request_network asks for it`,
      );
      expect(up.seen).toEqual([`${HOST}:${up.port} /plain`, `${HOST}:${up.port} /tunnel`]);
      expect(r.network).toEqual([`${HOST}:${up.port}`]);
      expect(r.denied_hosts).toEqual([OTHER, HOST]);
      expect(r.egress).toEqual([
        {
          host: HOST,
          requests: 2,
          bytes_out: expect.any(Number),
          bytes_in: expect.any(Number),
        },
      ]);
      expect(r.egress[0].bytes_in).toBeGreaterThan(0);
      expect(r.files_mounted).toBe(false);
    },
  );

  live(
    'a client that half-closes after its request (nc -N) gets the answer through the forwarder',
    async () => {
      // Round 7: the forwarder and the proxy closed on the FIN; no answer.
      const up = await upstream();
      const f = fixture();
      f.writeGrants({ workspaces: [{ name: 'w', network: [{ host: HOST, port: up.port }] }] });
      const script = [
        'import socket',
        "s = socket.create_connection(('127.0.0.1', 3128), timeout=5)",
        `s.sendall(b'GET http://${HOST}:${up.port}/half HTTP/1.1\\r\\nHost: ${HOST}\\r\\n\\r\\n')`,
        's.shutdown(socket.SHUT_WR)',
        "data = b''",
        'while True:',
        '    chunk = s.recv(65536)',
        '    if not chunk:',
        '        break',
        '    data += chunk',
        'print(data.decode())',
      ].join('\n');
      const r = await run(f, 'w', 'python3 half.py', { files: { 'half.py': script } });
      expect(r.stdout).toContain('hello from the fake at /half');
    },
  );

  live(
    'sequential requests from urllib each get their own connection and all work',
    async () => {
      const up = await upstream();
      const f = fixture();
      f.writeGrants({ workspaces: [{ name: 'w', network: [{ host: HOST, port: up.port }] }] });
      const r = await run(
        f,
        'w',
        [1, 2, 3].map((i) => fetchPy(`http://${HOST}:${up.port}/seq${i}`)).join('; '),
      );
      for (const i of [1, 2, 3]) expect(r.stdout).toContain(`hello from the fake at /seq${i}`);
      expect(r.egress).toEqual([
        {
          host: HOST,
          requests: 3,
          bytes_out: expect.any(Number),
          bytes_in: expect.any(Number),
        },
      ]);
    },
  );

  live(
    'the sandbox still has no interface: raw sockets out fail, the host loopback is not there',
    async () => {
      const up = await upstream();
      const f = fixture();
      f.writeGrants({ workspaces: [{ name: 'w', network: [{ host: HOST, port: up.port }] }] });
      const r = await run(
        f,
        'w',
        `python3 -c "import socket
for target in [('203.0.113.5', 80), ('127.0.0.1', ${up.port}), ('127.0.0.1', 7787)]:
    try:
        socket.create_connection(target, timeout=2); print('CONNECTED', target)
    except Exception as e:
        print('refused', target, type(e).__name__)
s = socket.create_connection(('127.0.0.1', 3128), timeout=2); print('proxy answers')"; ls /sys/class/net 2>/dev/null | tr '\\n' ' '`,
      );
      expect(r.stdout).not.toContain('CONNECTED');
      expect(r.stdout).toContain("refused ('203.0.113.5', 80)");
      expect(r.stdout).toContain(`refused ('127.0.0.1', ${up.port})`);
      expect(r.stdout).toContain('proxy answers');
      expect(up.seen).toEqual([]);
    },
  );

  live(
    'a name on a private address is refused without private: true, reached with it',
    async () => {
      const up = await upstream('127.0.0.2');
      const f = fixture();
      f.writeGrants({ workspaces: [{ name: 'w', network: [{ host: LAN, port: up.port }] }] });
      const refused = await run(f, 'w', fetchPy(`http://${LAN}:${up.port}/`));
      expect(refused.stdout).toContain('HTTP 403');
      expect(refused.denied_hosts).toEqual([LAN]);
      f.writeGrants({
        workspaces: [{ name: 'w', network: [{ host: LAN, port: up.port, private: true }] }],
      });
      const reached = await run(f, 'w', fetchPy(`http://${LAN}:${up.port}/`));
      expect(reached.stdout).toContain('hello from the fake');
      expect(up.seen).toHaveLength(1);
    },
  );

  live(
    "a grant edited on disk between runs applies to the second; workspace a's grant does nothing for b",
    async () => {
      const up = await upstream();
      const f = fixture();
      f.writeGrants({ workspaces: [{ name: 'a', network: [{ host: OTHER, port: up.port }] }] });
      const first = await run(f, 'a', fetchPy(`http://${HOST}:${up.port}/`));
      expect(first.stdout).toContain('HTTP 403');
      f.writeGrants({ workspaces: [{ name: 'a', network: [{ host: HOST, port: up.port }] }] });
      const second = await run(f, 'a', fetchPy(`http://${HOST}:${up.port}/`));
      expect(second.stdout).toContain('hello from the fake');
      const b = await run(
        f,
        'b',
        `echo "proxy=\${HTTP_PROXY:-none}"; ${fetchPy(`http://${HOST}:${up.port}/`)}`,
      );
      expect(b.stdout).toContain('proxy=none');
      expect(b.stdout).toContain('FAILED');
      expect(b).toMatchObject({ network: [], files_mounted: true });
      expect(up.seen).toHaveLength(1);
    },
  );

  live('/files is gone once a host is granted, back with files: true', async () => {
    const f = fixture();
    f.writeGrants({ workspaces: [{ name: 'w', files: false, network: [{ host: HOST }] }] });
    const without = await run(f, 'w', 'ls /files 2>&1; true');
    expect(without.stdout).toContain('No such file or directory');
    expect(without.files_mounted).toBe(false);
    f.writeGrants({ workspaces: [{ name: 'w', files: true, network: [{ host: HOST }] }] });
    const withFiles = await run(f, 'w', 'ls /files');
    expect(withFiles.stdout).toContain('note.txt');
    expect(withFiles.files_mounted).toBe(true);
    const listed = (await f.tool('code.list').execute({}, noCtx)) as any;
    expect(listed.workspaces[0]).toMatchObject({
      files_mounted: true,
      network: [{ host: HOST }],
    });
  });

  live(
    'only /work, /tmp and a capped /dev/shm are writable; /dev still works (§38.2)',
    async () => {
      const up = await upstream();
      const f = fixture();
      f.writeGrants({
        workspaces: [{ name: 'net', network: [{ host: HOST, port: up.port }] }],
      });
      const probe = [
        'for p in /work/w /tmp/t /dev/shm/x /run/x /x /etc/x /dev/x /usr/x /run/turminder/x; do',
        '  if ( : > "$p" ) 2>/dev/null; then echo "WRITABLE $p"; else echo "refused $p"; fi',
        'done',
        'mkdir /y 2>/dev/null && echo "WRITABLE /y" || echo "refused /y"',
        'mkdir /dev/y 2>/dev/null && echo "WRITABLE /dev/y" || echo "refused /dev/y"',
        'echo "shm $(df -k /dev/shm | tail -1)"',
        'head -c 70M /dev/zero > /dev/shm/big 2>/tmp/err; echo "shm-write $? $(cat /tmp/err)"; rm -f /dev/shm/big',
        'echo x > /dev/null && echo "null ok"',
        'echo "urandom $(head -c 8 /dev/urandom | wc -c)"',
        'echo "zero $(head -c 16 /dev/zero | wc -c)"',
        'if [ -e /dev/tty ]; then (: < /dev/tty) 2>/dev/null && echo "tty opens" || echo "tty present, does not open"; else echo "tty absent"; fi',
        `python3 -c "import pty, os
pid, fd = pty.fork()
if pid == 0:
    os._exit(0)
os.waitpid(pid, 0); print('pty ok')" 2>&1 | tail -1`,
        // A script file, not -c: the default start method re-imports __main__.
        'python3 mp.py 2>&1 | tail -1',
      ].join('\n');
      for (const ws of ['plain', 'net']) {
        const r = await run(
          f,
          ws,
          ws === 'net' ? `${probe}\n${fetchPy(`http://${HOST}:${up.port}/ro`)}` : probe,
          { files: { 'mp.py': MP_SCRIPT } },
        );
        expect(r.exit_code, r.stderr).toBe(0);
        for (const p of ['/work/w', '/tmp/t', '/dev/shm/x']) {
          expect(r.stdout).toContain(`WRITABLE ${p}`);
        }
        for (const p of [
          '/run/x',
          '/x',
          '/etc/x',
          '/dev/x',
          '/usr/x',
          '/run/turminder/x',
          '/y',
          '/dev/y',
        ]) {
          expect(r.stdout).toContain(`refused ${p}`);
        }
        // The cap: 64 MB, and a 70 MB write runs out of room.
        expect(r.stdout).toMatch(/shm tmpfs\s+65536\s/);
        expect(r.stdout).toMatch(/shm-write 1 .*No space left on device/);
        // Device nodes work on the read-only /dev.
        expect(r.stdout).toContain('null ok');
        expect(r.stdout).toContain('urandom 8');
        expect(r.stdout).toContain('zero 16');
        expect(r.stdout).toContain('pty ok');
        expect(r.stdout).toContain('mp 42');
        if (ws === 'net') expect(r.stdout).toContain('hello from the fake at /ro');
      }
      const status = f.code.sandbox.status();
      expect(status).toMatchObject({ ok: true, proc: true });
    },
  );

  live(
    'the forwarder passes stdin, the exit status and the limits through, and adds no env',
    async () => {
      const f = fixture();
      f.writeGrants({ workspaces: [{ name: 'w', network: [{ host: HOST }] }] });
      const r = await run(
        f,
        'w',
        'cat; env | sort | cut -d= -f1 | tr "\\n" " "; ulimit -u; exit 7',
        {
          stdin: 'from stdin\n',
        },
      );
      expect(r.exit_code).toBe(7);
      expect(r.stdout).toContain('from stdin');
      expect(r.stdout).toContain('HTTP_PROXY');
      expect(r.stdout).toContain('256');
      expect(r.stdout).not.toMatch(/NODE_|TURMINDER_(?!WORKSPACE)/);
    },
  );

  live(
    'timeout and abort still kill everything, the forwarder included',
    async () => {
      const f = fixture({ limits: { timeoutMaxS: 2 } });
      const mine = () =>
        new Set(fs.readdirSync('/tmp').filter((n) => n.startsWith('turminder-egress-')));
      const before = mine();
      f.writeGrants({ workspaces: [{ name: 'w', network: [{ host: HOST }] }] });
      const ws = f.code.workspaces.dir('w');
      const t = await run(f, 'w', '(sleep 4; touch /work/survived-timeout) & sleep 30', {
        timeout_s: 2,
      });
      expect(t).toMatchObject({ error: 'timeout' });
      const ac = new AbortController();
      const pending = f
        .tool('code.run')
        .execute(
          { workspace: 'w', command: '(sleep 4; touch /work/survived-abort) & sleep 30' },
          { ...noCtx, signal: ac.signal },
        );
      await sleep(800);
      ac.abort();
      expect(await pending).toMatchObject({ error: 'stopped' });
      await sleep(5000);
      expect(fs.existsSync(path.join(ws, 'survived-timeout'))).toBe(false);
      expect(fs.existsSync(path.join(ws, 'survived-abort'))).toBe(false);
      const left = spawnSync('pgrep', ['-f', 'turminder/egress.sock'], {
        encoding: 'utf8',
      }).stdout.trim();
      expect(left).toBe('');
      // The private socket directories are gone too.
      expect([...mine()].filter((n) => !before.has(n))).toEqual([]);
    },
    20_000,
  );
});

/** Python's multiprocessing with a Lock and a Queue: both live in /dev/shm. */
const MP_SCRIPT = `import multiprocessing as mp


def work(q, l):
    with l:
        q.put(41 + 1)


if __name__ == '__main__':
    q, l = mp.Queue(), mp.Lock()
    p = mp.Process(target=work, args=(q, l))
    p.start()
    print('mp', q.get(timeout=10))
    p.join()
`;

/* ── the exit scenario (work order CX-C) ────────────────────────────────── */

describe(`the proxy cannot take the service down${SKIP_NOTE}`, () => {
  const egressDirs = () =>
    new Set(fs.readdirSync('/tmp').filter((n) => n.startsWith('turminder-egress-')));

  live(
    'an upstream answering status 099 is a 502 to the code; the next run works; no temp dir left',
    async () => {
      // Round 3: the service process died with ERR_HTTP_INVALID_STATUS_CODE and
      // left its socket directory behind.
      const weird = await new Promise<number>((resolve) => {
        const server = netModule.createServer((s) => {
          s.on('error', () => {});
          s.once('data', () => s.end('HTTP/1.1 099 Weird\r\nContent-Length: 0\r\n\r\n'));
        });
        server.listen(0, '127.0.0.1', () =>
          resolve((server.address() as net.AddressInfo).port),
        );
        cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      });
      const up = await upstream();
      const f = fixture();
      f.writeGrants({
        workspaces: [
          {
            name: 'w',
            network: [
              { host: HOST, port: weird },
              { host: OTHER, port: up.port },
            ],
          },
        ],
      });
      const before = egressDirs();
      const first = await run(f, 'w', fetchPy(`http://${HOST}:${weird}/`));
      expect(first.stdout).toContain(`HTTP 502 turminder: ${HOST} failed`);
      const second = await run(f, 'w', fetchPy(`http://${OTHER}:${up.port}/after`));
      expect(second.stdout).toContain('hello from the fake at /after');
      expect([...egressDirs()].filter((n) => !before.has(n))).toEqual([]);
    },
  );

  live(
    'a proxy socket that cannot be opened is proxy_unavailable, and nothing runs',
    async () => {
      // Round 3 threw out of code.run here.
      const f = fixture({
        listen: async () => ({ error: 'listen_failed', message: 'ENAMETOOLONG' }),
      });
      // A run before the grant leaves its streams behind…
      const earlier = await run(f, 'w', 'echo from-the-run-before');
      expect(earlier.exit_code).toBe(0);
      f.writeGrants({ workspaces: [{ name: 'w', network: [{ host: HOST }] }] });
      const spy = vi.spyOn(f.code.sandbox, 'run');
      const before = egressDirs();
      for (let i = 0; i < 2; i += 1) {
        const r = await run(f, 'w', 'touch /work/ran', { files: { 'new.txt': 'x' } });
        expect(r).toMatchObject({ error: 'proxy_unavailable' });
        expect(r.message).toContain('ENAMETOOLONG');
      }
      expect(spy).not.toHaveBeenCalled();
      const ws = f.code.workspaces.dir('w');
      expect(fs.existsSync(path.join(ws, 'ran'))).toBe(false);
      // …and an unavailable proxy changes nothing in the workspace (round 5
      // had already emptied .run/ and written `files` by then).
      expect(fs.readFileSync(path.join(ws, '.run', 'stdout'), 'utf8')).toBe(
        'from-the-run-before\n',
      );
      expect(fs.existsSync(path.join(ws, 'new.txt'))).toBe(false);
      expect([...egressDirs()].filter((n) => !before.has(n))).toEqual([]);
    },
  );

  it('the socket directory is short enough for a unix socket path', () => {
    expect(egressTempRoot('/tmp')).toBe('/tmp');
    expect(egressTempRoot(`/${'x'.repeat(90)}`)).toBe('/tmp');
    expect(egressTempRoot('/var/tmp')).toBe('/var/tmp');
  });
});

describe(`exit scenario${SKIP_NOTE}`, () => {
  live(
    'refused with the 403 → the form adds the host, files No → the next run reaches it, /files gone',
    async () => {
      const up = await upstream();
      const f = fixture();
      f.writeGrants({
        workspaces: [{ name: 'w', files: true, network: [{ host: OTHER, port: up.port }] }],
      });

      const first = await run(
        f,
        'w',
        `ls /files; ${fetchPy(`http://${HOST}:${up.port}/data`)}`,
      );
      expect(first.stdout).toContain('note.txt');
      expect(first.stdout).toContain(
        `HTTP 403 turminder: ${HOST} is not granted to workspace w — code.request_network asks for it`,
      );
      expect(first.denied_hosts).toEqual([HOST]);

      const asked = f
        .tool('code.request_network')
        .execute(
          { workspace: 'w', hosts: [`${HOST}:${up.port}`], reason: 'fetch the data it charts' },
          chat,
        );
      const { frame } = await answer(f, {
        hosts: `${OTHER}:${up.port}, ${HOST}:${up.port}`,
        files: 'No',
      });
      expect(frame.payload.fields[0].value).toBe(`${OTHER}:${up.port}, ${HOST}:${up.port}`);
      expect(frame.payload.fields[1].value).toBe('Yes');
      expect(await asked).toEqual({
        granted: true,
        workspace: 'w',
        hosts: [`${OTHER}:${up.port}`, `${HOST}:${up.port}`],
        files_mounted: false,
        keys: [],
      });

      const next = await run(
        f,
        'w',
        `ls /files 2>&1; ${fetchPy(`http://${HOST}:${up.port}/data`)}`,
      );
      expect(next.stdout).toContain('hello from the fake at /data');
      expect(next.stdout).toContain('No such file or directory');
      expect(next.files_mounted).toBe(false);
      expect(next.denied_hosts).toBeUndefined();
      expect(next.egress).toEqual([
        {
          host: HOST,
          requests: 1,
          bytes_out: expect.any(Number),
          bytes_in: expect.any(Number),
        },
      ]);
      expect(next.egress[0].bytes_out).toBeGreaterThan(0);
      expect(next.egress[0].bytes_in).toBeGreaterThan(0);

      // A workspace with no grant sees a failed lookup, not a 403.
      const plain = await run(f, 'plain', fetchPy(`http://${HOST}:${up.port}/data`));
      expect(plain.stdout).toMatch(/FAILED URLError/);
      expect(plain.stdout).not.toContain('403');
    },
  );
});

/* ── where the model looks first (F.9) ─────────────────────────────────── */

describe('setup.request_access points a code. request at code.request_network', () => {
  const HINT =
    "A code workspace's network is not a tool grant — code.request_network {workspace, hosts} asks for it.";
  let h: ServiceHarness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    h = null;
  });

  it('ends nothing_to_grant and unknown_tools with the sentence; other requests are unchanged', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const request = h.service.tools.get('setup.request_access')!;
    const ctx = { runId: 'r', eventId: null, conversationId: 'c' };
    const call = async (tools: string[]) =>
      (await request.call({ tools, reason: 'network for a script' }, ctx)).output as any;

    const already = await call(['code.*']);
    expect(already.error).toBe('nothing_to_grant');
    expect(already.message).toBe(`You can already call these. Try the call. ${HINT}`);

    const unknown = await call(['code.run.network']);
    expect(unknown.error).toBe('unknown_tools');
    expect(unknown.message.endsWith(HINT)).toBe(true);

    expect((await call(['memory.*'])).message).toBe(
      'You can already call these. Try the call.',
    );
    expect((await call(['fastmail.*'])).message).toBe(
      'No tool in this process matches that. Check setup.list_integrations — you may need to connect or activate something first.',
    );
    expect(h.service.forms.waiting).toBe(0);
  });
});
