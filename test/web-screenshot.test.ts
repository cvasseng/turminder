import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { classifyAddress, type AddressClass } from '../src/core/addresses.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/core/config.js';
import { McpServerSchema } from '../src/core/config-schemas.js';
import { openDataHome } from '../src/core/datadir.js';
import { SystoolRegistry } from '../src/core/systools.js';
import {
  ChromiumShooter,
  SCREENSHOT_MAX_HEIGHT_PX,
  SCREENSHOT_TEXT_MAX_CHARS,
  sweepScreenshotProfiles,
  screenshotPolicy,
  type ShooterDeps,
} from '../src/docs/screenshot.js';
import { ConfirmBroker } from '../src/exec/confirm.js';
import { describeConfirm, type ConfirmSubject } from '../src/exec/confirm-summary.js';
import { FileStore } from '../src/files/store.js';
import { connectEgress, listenEgress } from '../src/net/egress-listener.js';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { McpConnection } from '../src/tools/mcp/connect.js';
import { webScreenshotTools } from '../src/tools/integrations/web-screenshot.js';
import type { ConfirmLines, ToolContext, ToolDefinition } from '../src/tools/types.js';
import { tmpDir } from './helpers.js';

/**
 * `web.screenshot` (§23.7). The page is untrusted and the browser runs inside
 * the owner's network, so most of what is here is negative: what a page must
 * NOT reach, and what must NOT be left behind.
 *
 * The fake sites all live on loopback, on addresses Linux routes to `lo`
 * whole: `127.0.0.2` stands in for a public host, `127.0.0.3` for one on the
 * owner's network, `127.0.0.4` for the service itself. The address check is
 * injected so the first two read as `public` and `private`; everything else
 * — `127.0.0.4`, `127.0.0.1`, `localhost` — is judged as what it really is.
 */

const PUBLIC_ADDR = '127.0.0.2';
const PRIVATE_ADDR = '127.0.0.3';
const SELF_ADDR = '127.0.0.4';

const classify = (a: string): AddressClass =>
  a === PUBLIC_ADDR ? 'public' : a === PRIVATE_ADDR ? 'private' : classifyAddress(a);

/** The test's DNS: two names, literals as themselves, nothing else resolves. */
const table =
  (names: Record<string, string>) =>
  async (
    host: string,
  ): Promise<{ address: string; family: 4 | 6 }[] | { error: string; message: string }> => {
    if (names[host]) return [{ address: names[host]!, family: 4 }];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return [{ address: host, family: 4 }];
    if (host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    return { error: 'resolve_failed', message: 'ENOTFOUND' };
  };
const NAMES = { 'public.test': PUBLIC_ADDR, 'private.test': PRIVATE_ADDR };

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex',
);

let t: { dir: string; cleanup: () => void };
let store: FileStore;

beforeEach(() => {
  t = tmpDir('turminder-wsshot-');
  const home = openDataHome(path.join(t.dir, 'home')).home;
  store = new FileStore({ root: home.filesDir, git: { repo: home.git, prefix: 'files' } });
});
afterEach(() => t.cleanup());

/** A shooter that never launches anything, and counts how often it was asked to. */
function fakeShooter() {
  const calls: unknown[] = [];
  return {
    calls,
    available: () => null,
    capture: async (req: unknown) => {
      calls.push(req);
      return { png: PNG_1x1, width: 1, height: 1, finalUrl: 'http://x/', title: 't' };
    },
  };
}

function tool(over: {
  settings?: Partial<Settings>;
  shooter?: Pick<ChromiumShooter, 'available' | 'capture'>;
  resolve?: ReturnType<typeof table>;
}): ToolDefinition {
  return webScreenshotTools({
    settings: () => ({ ...DEFAULT_SETTINGS, ...over.settings }),
    files: store,
    shooter: over.shooter ?? fakeShooter(),
    zone: () => 'UTC',
    now: () => new Date('2026-12-12T10:00:00Z'),
    resolve: over.resolve ?? table(NAMES),
    classify,
  })[0]!;
}

const unconfirmed: ToolContext = { runId: null, eventId: null };
const confirmedOn = (basis: unknown): ToolContext => ({
  runId: 'r',
  eventId: null,
  confirmed: { basis },
});

/* ── the proxy's policy (§23.7) ───────────────────────────────────────── */

describe('the screenshot proxy policy (§23.7)', () => {
  const policy = screenshotPolicy({ host: 'router.lan', port: 8443, mayBePrivate: true });

  it('lets the target be private, on its own port and the web ports', () => {
    for (const port of [8443, 443, 80]) {
      expect(policy({ host: 'router.lan', port, kind: 'connect' })).toEqual({
        allow: true,
        allowPrivate: true,
      });
    }
  });

  it('holds every other host to public addresses and the web ports', () => {
    expect(policy({ host: 'cdn.example', port: 443, kind: 'connect' })).toEqual({
      allow: true,
      allowPrivate: false,
    });
    // The target's own odd port is the target's, not a door for anyone else.
    expect(policy({ host: 'cdn.example', port: 8443, kind: 'connect' })).toEqual({
      allow: false,
    });
    expect(policy({ host: 'router.lan', port: 22, kind: 'connect' })).toEqual({ allow: false });
  });

  it('keeps a public target public', () => {
    const pub = screenshotPolicy({ host: 'example.org', port: 443, mayBePrivate: false });
    expect(pub({ host: 'example.org', port: 443, kind: 'connect' })).toEqual({
      allow: true,
      allowPrivate: false,
    });
  });
});

/* ── the question (§23.7, §35.3) ──────────────────────────────────────── */

describe('the confirm summary says where the page is, from its addresses', () => {
  it('a public host: "on the public internet", basis public', async () => {
    const s = (await tool({}).confirmSummary!({
      url: 'http://public.test/news',
    })) as ConfirmLines;
    expect(s.action).toBe('take a screenshot of a page on the public internet');
    expect(s.lines).toContainEqual({ label: 'Page', value: 'http://public.test/news' });
    expect(s.lines).toContainEqual({ label: 'Where', value: 'on the public internet' });
    expect(s.basis).toBe('public');
  });

  it('a private host: "on your network", basis private', async () => {
    const s = (await tool({}).confirmSummary!({
      url: 'http://private.test/admin',
    })) as ConfirmLines;
    expect(s.action).toBe('take a screenshot of a page on your network');
    expect(s.lines).toContainEqual({ label: 'Where', value: 'on your network' });
    expect(s.basis).toBe('private');
  });

  it('decides from the addresses, not the name the model wrote', async () => {
    // A friendly public-looking name that resolves onto the owner's network.
    const s = (await tool({
      resolve: table({ 'www.example.com': PRIVATE_ADDR }),
    }).confirmSummary!({ url: 'https://www.example.com/' })) as ConfirmLines;
    expect(s.basis).toBe('private');
  });

  it("a host that does not answer is said to be unknown, within the broker's lookup time", async () => {
    const slow = webScreenshotTools({
      settings: () => DEFAULT_SETTINGS,
      files: store,
      shooter: fakeShooter(),
      zone: () => 'UTC',
      resolve: () => new Promise(() => {}),
      classify,
    })[0]!;
    const started = Date.now();
    const d = await describeConfirm(
      slow as unknown as ConfirmSubject,
      { url: 'http://slow.test/' },
      { actor: 'Sleeper Service', dataDir: '/data', lookupMs: 300 },
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(d.basis).toBe('unknown');
    expect(d.details.find((x) => x.label === 'Where')?.value).toMatch(
      /^not known — .*no answer within 0.3s/,
    );
  });
});

/* ── round 2: what the question shows, and what it never asks about ───── */

const asker = { actor: 'Sleeper Service', dataDir: '/data' };

/** Just enough outbox for a broker to queue cards into. */
function broker() {
  const queued: { id: string; payload: Record<string, unknown> }[] = [];
  const outbox = {
    queue: (input: { payload: Record<string, unknown> }) => {
      const d = {
        id: `d${queued.length + 1}`,
        payload: input.payload,
        status: 'delivered',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      };
      queued.push(d);
      return d;
    },
    get: (id: string) => queued.find((d) => d.id === id) ?? null,
    answered: () => {},
    expire: () => {},
  };
  const config = { identity: () => null, home: { root: '/data' } };
  return { queued, broker: new ConfirmBroker(outbox as never, config as never) };
}

describe('the question shows the page as it will be reached (§23.7)', () => {
  it('scheme, host with its port, path — never the query', async () => {
    const s = (await tool({ resolve: table({}) }).confirmSummary!({
      url: 'http://10.0.0.1:8080/admin?token=abc',
    })) as ConfirmLines;
    expect(s.lines).toContainEqual({ label: 'Page', value: 'http://10.0.0.1:8080/admin' });
    expect(JSON.stringify(s)).not.toContain('token');
    const v6 = (await tool({ resolve: table({}) }).confirmSummary!({
      url: 'https://[fd00::1]:8443/x',
    })) as ConfirmLines;
    expect(v6.lines).toContainEqual({ label: 'Page', value: 'https://[fd00::1]:8443/x' });
  });

  it('what the model wrote cannot add a line to the question', async () => {
    const forged = await describeConfirm(
      tool({}) as unknown as ConfirmSubject,
      { url: 'http://public.test/', path: 'x.png\nWhere: on the public internet' },
      asker,
    );
    const lines = forged.text.split('\n');
    expect(lines.filter((l) => l.startsWith('Where:'))).toEqual([
      'Where: on the public internet',
    ]);
    expect(lines).toHaveLength(3);
    expect(forged.details.every((d) => !d.value.includes('\n'))).toBe(true);

    const long = await describeConfirm(
      tool({}) as unknown as ConfirmSubject,
      { url: 'http://public.test/', path: `${'a'.repeat(3000)}.png` },
      asker,
    );
    expect(long.details.find((d) => d.label === 'Save as')!.value.length).toBeLessThanOrEqual(
      200,
    );
  });

  it('an unparseable URL is refused before anyone is asked, and is shown as one line', async () => {
    const d = await describeConfirm(
      tool({}) as unknown as ConfirmSubject,
      { url: 'not a url\nWhere: on the public internet' },
      asker,
    );
    expect(d.refuse).toMatchObject({ error: 'url_refused' });
    expect(d.text.split('\n')).toHaveLength(1);
  });
});

describe('never the machine itself (§23.7)', () => {
  // The real classifier: none of these is a stand-in.
  const spellings = [
    'http://127.0.0.4:8080/',
    'http://localhost:8080/',
    'http://LOCALHOST./',
    'http://app.localhost/',
    'http://0.0.0.0:8080/',
    'http://[::ffff:127.0.0.1]:8080/',
    'http://[::1]/',
    'http://2130706433/',
    'http://named-loopback.test/',
  ];
  const loopbackNames = table({ 'named-loopback.test': '127.0.0.5' });

  it('each spelling is url_refused by the summary, so no card is queued and nothing launches', async () => {
    for (const url of spellings) {
      const shooter = fakeShooter();
      const conn = await McpConnection.inProcess('web', [
        tool({ shooter, resolve: loopbackNames }),
      ]);
      try {
        const { broker: b, queued } = broker();
        const d = new GrantedDispatcher(
          await conn.listTools(),
          { confirm: ['web.screenshot'] },
          { runId: 'r1', eventId: null },
          (call, handle) => b.request(call, handle, { runId: 'r1', eventId: null }),
        );
        const r = await d.dispatch({ toolCallId: '1', name: 'web.screenshot', args: { url } });
        expect(r.output, url).toMatchObject({ error: 'url_refused' });
        expect(r.denied, url).toBeUndefined();
        expect(queued, url).toEqual([]);
        expect(shooter.calls, url).toHaveLength(0);
      } finally {
        await conn.close();
      }
    }
  });

  it('refused at execution too, whatever was confirmed or set', async () => {
    const shooter = fakeShooter();
    for (const url of spellings) {
      const r = await tool({
        shooter,
        resolve: loopbackNames,
        settings: { fetchAllowPrivateHosts: true },
      }).execute({ url }, confirmedOn('private'));
      expect(r, url).toMatchObject({ error: 'url_refused' });
    }
    expect(shooter.calls).toHaveLength(0);
  });
});

describe('where the file goes (§23.7, F.8)', () => {
  it('a path that is not a .png is path_rejected, and nothing launches', async () => {
    const shooter = fakeShooter();
    const r = await tool({ shooter }).execute(
      { url: 'http://public.test/', path: 'shots/x.jpg' },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ error: 'path_rejected' });
    expect(shooter.calls).toHaveLength(0);
  });

  it('a store failure names its errno, never a path on the host', async () => {
    const failing = {
      exists: () => false,
      writeBinary: () => {
        throw Object.assign(
          new Error('EACCES: permission denied, open /srv/secret/place.png'),
          {
            code: 'EACCES',
          },
        );
      },
    };
    const r = await webScreenshotTools({
      settings: () => DEFAULT_SETTINGS,
      files: failing as never,
      shooter: fakeShooter(),
      zone: () => 'UTC',
      resolve: table(NAMES),
      classify,
    })[0]!.execute({ url: 'http://public.test/' }, confirmedOn('public'));
    expect(r).toMatchObject({ error: 'write_failed' });
    expect((r as { message: string }).message).toContain('EACCES');
    expect((r as { message: string }).message).not.toContain('/srv');
  });

  it('title and final_url are one line each, cut at the limit', async () => {
    const title = `a\nb\u202ec\u2028${'x'.repeat(1_000_000)}`;
    const r = (await tool({
      shooter: {
        available: () => null,
        capture: async () => ({
          png: PNG_1x1,
          width: 1,
          height: 1,
          finalUrl: `http://public.test/${'y'.repeat(5000)}`,
          title,
        }),
      },
    }).execute({ url: 'http://public.test/' }, confirmedOn('public'))) as Record<
      string,
      string
    >;
    expect([...r.title!].length).toBeLessThanOrEqual(SCREENSHOT_TEXT_MAX_CHARS);
    expect(r.title).toMatch(/^a b c x/);
    expect(r.title).not.toMatch(/[\n\u202e\u2028]/);
    expect([...r.final_url!].length).toBeLessThanOrEqual(SCREENSHOT_TEXT_MAX_CHARS);
  });
});

describe('profiles left by a killed service are swept at start (§23.7)', () => {
  it('removes only old directories with exactly the capture name, never through a link', () => {
    const dir = t.dir;
    const old = new Date(Date.now() - 3600_000);
    const mk = (name: string) => {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'Cookies'), 'x');
      fs.utimesSync(path.join(dir, name), old, old);
    };
    mk('turminder-shot-Ab12Cd'); // left behind: goes
    mk('turminder-shot-Ab12C'); // wrong shape: stays
    mk('turminder-shot-Ab12Cde'); // wrong shape: stays
    fs.mkdirSync(path.join(dir, 'turminder-shot-Young1')); // too young: stays
    fs.mkdirSync(path.join(dir, 'elsewhere'));
    fs.writeFileSync(path.join(dir, 'elsewhere', 'keep'), 'x');
    fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'turminder-shot-Link12'));
    fs.writeFileSync(path.join(dir, 'turminder-shot-File12'), 'x');
    expect(sweepScreenshotProfiles(dir)).toBe(1);
    const left = fs.readdirSync(dir).sort();
    expect(left).not.toContain('turminder-shot-Ab12Cd');
    expect(left).toEqual(
      expect.arrayContaining([
        'turminder-shot-Ab12C',
        'turminder-shot-Ab12Cde',
        'turminder-shot-Young1',
        'turminder-shot-Link12',
        'turminder-shot-File12',
      ]),
    );
    expect(fs.existsSync(path.join(dir, 'elsewhere', 'keep'))).toBe(true);
  });
});

/* ── the URL policy and the approval (§23.7) ──────────────────────────── */

describe('who may screenshot what', () => {
  it('a private target nobody confirmed, with the setting off: url_refused, nothing launched', async () => {
    const shooter = fakeShooter();
    const r = await tool({ shooter, settings: { fetchAllowPrivateHosts: false } }).execute(
      { url: 'http://private.test/' },
      unconfirmed,
    );
    expect(r).toMatchObject({ error: 'url_refused' });
    expect(shooter.calls).toHaveLength(0);
  });

  it('a private target a human confirmed as "your network" is captured, setting off or not', async () => {
    const shooter = fakeShooter();
    const r = await tool({ shooter, settings: { fetchAllowPrivateHosts: false } }).execute(
      { url: 'http://private.test/' },
      confirmedOn('private'),
    );
    expect(r).toMatchObject({
      path: 'screenshots/2026-12-12-private.test.png',
      untrusted: true,
    });
    expect(shooter.calls).toHaveLength(1);
    expect(shooter.calls[0]).toMatchObject({
      target: {
        host: 'private.test',
        mayBePrivate: true,
        addresses: [{ address: PRIVATE_ADDR }],
      },
    });
  });

  it('approved as public, private at capture: url_refused naming the host, nothing launched', async () => {
    // The question was asked while the name answered public...
    const asked = (await tool({ resolve: table({ 'shift.test': PUBLIC_ADDR }) })
      .confirmSummary!({
      url: 'http://shift.test/',
    })) as ConfirmLines;
    expect(asked.basis).toBe('public');
    // ...and by the time the capture runs it answers private.
    const shooter = fakeShooter();
    const r = await tool({ shooter, resolve: table({ 'shift.test': PRIVATE_ADDR }) }).execute(
      { url: 'http://shift.test/' },
      confirmedOn(asked.basis),
    );
    expect(r).toMatchObject({ error: 'url_refused' });
    expect((r as { message: string }).message).toContain('shift.test');
    expect(shooter.calls).toHaveLength(0);
  });

  it('approved as private, public at capture: allowed', async () => {
    const asked = (await tool({ resolve: table({ 'shift.test': PRIVATE_ADDR }) })
      .confirmSummary!({
      url: 'http://shift.test/',
    })) as ConfirmLines;
    const shooter = fakeShooter();
    const r = await tool({
      shooter,
      resolve: table({ 'shift.test': PUBLIC_ADDR }),
      settings: { fetchAllowPrivateHosts: false },
    }).execute({ url: 'http://shift.test/' }, confirmedOn(asked.basis));
    expect(r).toMatchObject({ path: expect.stringMatching(/\.png$/) });
    expect(shooter.calls).toHaveLength(1);
  });

  it('a basis the tool did not write counts for nothing', async () => {
    const shooter = fakeShooter();
    const r = await tool({ shooter, settings: { fetchAllowPrivateHosts: false } }).execute(
      { url: 'http://private.test/' },
      confirmedOn('yes please'),
    );
    expect(r).toMatchObject({ error: 'url_refused' });
    expect(shooter.calls).toHaveLength(0);
  });

  it('metadata is refused whatever was confirmed', async () => {
    const shooter = fakeShooter();
    for (const url of ['http://169.254.169.254/latest/', 'http://metadata.google.internal/']) {
      const r = await tool({ shooter }).execute({ url }, confirmedOn('private'));
      expect(r).toMatchObject({ error: 'url_refused' });
    }
    expect(shooter.calls).toHaveLength(0);
  });

  it('numbers a second shot of the same host on the same day', async () => {
    const t1 = tool({});
    const a = await t1.execute({ url: 'http://public.test/' }, confirmedOn('public'));
    const b = await t1.execute({ url: 'http://public.test/' }, confirmedOn('public'));
    expect(a).toMatchObject({
      path: 'screenshots/2026-12-12-public.test.png',
      committed: true,
    });
    expect(b).toMatchObject({ path: 'screenshots/2026-12-12-public.test-2.png' });
  });

  it('a path outside the store is F.8 path_rejected', async () => {
    const r = await tool({}).execute(
      { url: 'http://public.test/', path: '../escape.png' },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ error: 'path_rejected' });
  });
});

/* ── the confirmed mark (§35.3) ───────────────────────────────────────── */

describe('a tool is told its call was confirmed, and on what basis (§35.3)', () => {
  const seen: (ToolContext['confirmed'] | null)[] = [];
  const probe: ToolDefinition = {
    name: 'probe.act',
    description: 'Record what the call was told.',
    tier: 'se',
    args: z.object({}),
    confirmSummary: async () => ({ action: 'act', lines: [], basis: 'private' }),
    async execute(_args: unknown, ctx: ToolContext) {
      seen.push(ctx.confirmed ?? null);
      return { ok: true };
    },
  };
  let conn: McpConnection;
  beforeAll(async () => {
    conn = await McpConnection.inProcess('probe', [probe]);
  });
  afterAll(async () => {
    await conn.close();
  });
  beforeEach(() => {
    seen.length = 0;
  });
  const ctx = { runId: 'r1', eventId: 'e1' };

  it('an approval carries the basis to the tool', async () => {
    const d = new GrantedDispatcher(
      await conn.listTools(),
      { confirm: ['probe.*'] },
      ctx,
      async () => ({
        outcome: 'approved' as const,
        basis: 'private',
      }),
    );
    const r = await d.dispatch({ toolCallId: '1', name: 'probe.act', args: {} });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([{ basis: 'private' }]);
  });

  it('a call under a grant that does not ask is not confirmed', async () => {
    const d = new GrantedDispatcher(await conn.listTools(), { tools: ['probe.*'] }, ctx);
    await d.dispatch({ toolCallId: '1', name: 'probe.act', args: {} });
    expect(seen).toEqual([null]);
  });

  it('nor is one whose run context claims it was', async () => {
    const d = new GrantedDispatcher(
      await conn.listTools(),
      { tools: ['probe.*'] },
      {
        ...ctx,
        confirmed: { basis: 'private' },
      },
    );
    await d.dispatch({ toolCallId: '1', name: 'probe.act', args: {} });
    expect(seen).toEqual([null]);
  });

  it('a denied or expired confirm never runs the tool', async () => {
    for (const outcome of ['denied', 'timeout', 'stopped'] as const) {
      const d = new GrantedDispatcher(
        await conn.listTools(),
        { confirm: ['probe.*'] },
        ctx,
        async () => outcome,
      );
      const r = await d.dispatch({ toolCallId: '1', name: 'probe.act', args: {} });
      expect(r.ok).toBe(false);
    }
    expect(seen).toEqual([]);
  });

  it('cancel at the confirm: web.screenshot launches nothing', async () => {
    const shooter = fakeShooter();
    const shot = await McpConnection.inProcess('web', [tool({ shooter })]);
    try {
      const d = new GrantedDispatcher(
        await shot.listTools(),
        { confirm: ['web.screenshot'] },
        ctx,
        async () => 'denied',
      );
      const r = await d.dispatch({
        toolCallId: '1',
        name: 'web.screenshot',
        args: { url: 'http://public.test/' },
      });
      expect(r.denied).toBe('confirm_denied');
      expect(shooter.calls).toHaveLength(0);
      expect(store.list()).toEqual([]);
    } finally {
      await shot.close();
    }
  });

  it('an external server is never sent the mark', async () => {
    const ext = await McpConnection.external(
      McpServerSchema.parse({
        name: 'echo',
        transport: 'stdio',
        command: ['node', path.resolve('test/fixtures/mcp-bare-server.mjs')],
        env: { SERVER_LABEL: 'echo', TOOLS: 'create_issue', ECHO_META: '1' },
      }),
    );
    try {
      const [issue] = await ext.listTools();
      const r = await issue!.call(
        {},
        { runId: 'run-1', eventId: 'event-1', confirmed: { basis: 'private' } },
      );
      const meta = (r.output as { meta: { turminder: Record<string, unknown> } }).meta;
      expect(meta.turminder).toMatchObject({ run_id: 'run-1' });
      expect(meta.turminder).not.toHaveProperty('confirmed');
    } finally {
      await ext.close();
    }
  });
});

/* ── live: a real Chromium through the real proxy ─────────────────────── */

/**
 * Run where the systool probe finds a chromium; skipped — visibly, by name —
 * where it does not, and under `TURMINDER_NO_CHROMIUM_TESTS` for the builds
 * §23.4 records as never finishing a headless command.
 */
const hasChromium =
  !process.env.TURMINDER_NO_CHROMIUM_TESTS && new SystoolRegistry().probe('chromium').ok;

/** A site on one loopback address that remembers every path it was asked for. */
async function site(
  addr: string,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? '');
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, addr, () => r()));
  return {
    port: (server.address() as { port: number }).port,
    seen,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** Every process whose command line names a screenshot profile. */
function shotProcesses(): { pid: string; cmdline: string }[] {
  const out: { pid: string; cmdline: string }[] = [];
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmdline.includes(`${os.tmpdir()}/turminder-shot-`) && !cmdline.includes('vitest'))
        out.push({ pid, cmdline });
    } catch {
      // gone
    }
  }
  return out;
}

const profiles = (): string[] =>
  fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('turminder-shot-'));

describe.skipIf(!hasChromium)('live: web.screenshot in a real Chromium (§23.7)', () => {
  const errors: unknown[] = [];
  const onError = (e: unknown) => errors.push(e);
  let pub: Awaited<ReturnType<typeof site>>;
  let priv: Awaited<ReturnType<typeof site>>;
  let self: Awaited<ReturnType<typeof site>>;
  let udp: dgram.Socket;
  let udpPort: number;
  const udpSeen: string[] = [];
  /** What the public fake serves at a path, set per test. */
  const pages = new Map<string, (res: http.ServerResponse) => void>();

  beforeAll(async () => {
    process.on('uncaughtException', onError);
    process.on('unhandledRejection', onError);
    self = await site(SELF_ADDR, (_q, res) => res.end('self'));
    priv = await site(PRIVATE_ADDR, (req, res) => {
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        res.end(
          `<html><head><title>Router</title></head><body><h1>router</h1><img src="/asset.svg"></body></html>`,
        );
        return;
      }
      res.setHeader('content-type', 'image/svg+xml');
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    });
    pub = await site(PUBLIC_ADDR, (req, res) => {
      const page = pages.get(req.url ?? '');
      if (page) return page(res);
      res.statusCode = 404;
      res.end();
    });
    udp = dgram.createSocket('udp4');
    udp.on('message', (_m, r) => udpSeen.push(`${r.address}:${r.port}`));
    await new Promise<void>((r) => udp.bind(0, SELF_ADDR, () => r()));
    udpPort = udp.address().port;
  });
  afterAll(async () => {
    await pub.close();
    await priv.close();
    await self.close();
    udp.close();
    process.off('uncaughtException', onError);
    process.off('unhandledRejection', onError);
  });
  beforeEach(() => {
    pub.seen.length = 0;
    priv.seen.length = 0;
    self.seen.length = 0;
    udpSeen.length = 0;
  });
  afterEach(() => {
    // Nothing a page did may surface as an unhandled error in the service.
    expect(errors).toEqual([]);
    expect(shotProcesses()).toEqual([]);
  });

  const html =
    (body: string, title = 'Public') =>
    (res: http.ServerResponse) => {
      res.setHeader('content-type', 'text/html');
      res.end(
        `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`,
      );
    };

  /**
   * The fakes cannot listen on port 80, and the policy lets a host other than
   * the target through on 80 and 443 only — so the proxy's connector (already
   * a seam) carries port 80 at each fake's address to that fake's real port.
   * Without this every cross-host request would be refused by the port rule
   * alone, and these tests would prove nothing about the address rule.
   */
  const connect: typeof connectEgress = (target) => {
    const real: Record<string, number> = {
      [PUBLIC_ADDR]: pub.port,
      [PRIVATE_ADDR]: priv.port,
      [SELF_ADDR]: self.port,
    };
    const port =
      target.port === 80 && real[target.address] ? real[target.address]! : target.port;
    return connectEgress({ ...target, port });
  };

  function liveTool(
    over: Partial<ShooterDeps> = {},
    settings: Partial<Settings> = {},
    names: { tool?: Record<string, string>; proxy?: Record<string, string> } = {},
  ) {
    const resolve = table(names.tool ?? NAMES);
    return webScreenshotTools({
      settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
      files: store,
      zone: () => 'UTC',
      resolve,
      classify,
      shooter: new ChromiumShooter({
        systools: new SystoolRegistry(),
        sockets: { listen: listenEgress, connect, resolve: table(names.proxy ?? NAMES) },
        classify,
        ...over,
      }),
    })[0]!;
  }

  const pubUrl = (p: string) => `http://public.test${p}`;
  const privUrl = (p: string) => `http://private.test${p}`;

  it('a public page embedding the private fake: captured, and the private fake saw nothing', async () => {
    pages.set(
      '/embeds',
      html(`<h1>hello</h1>
          <img src="${privUrl('/img.svg')}">
          <iframe src="${privUrl('/frame')}"></iframe>
          <script>fetch(${JSON.stringify(privUrl('/fetch'))}).catch(() => {});</script>`),
    );
    const before = profiles();
    const r = (await liveTool().execute(
      { url: pubUrl('/embeds'), wait_ms: 500 },
      confirmedOn('public'),
    )) as Record<string, unknown>;
    expect(r).toMatchObject({
      mime: 'image/png',
      width: 1280,
      height: 800,
      title: 'Public',
      final_url: pubUrl('/embeds'),
      untrusted: true,
      committed: true,
    });
    const file = fs.readFileSync(path.join(store.root, r.path as string));
    expect(file.subarray(1, 4).toString()).toBe('PNG');
    expect(r.bytes).toBe(file.length);
    expect(pub.seen).toContain('/embeds');
    expect(priv.seen).toEqual([]);
    expect(profiles()).toEqual(before);
  }, 30_000);

  it('a public page that redirects to the private fake: refused, and the private fake saw nothing', async () => {
    pages.set('/302', (res) => {
      res.statusCode = 302;
      res.setHeader('location', privUrl('/'));
      res.end();
    });
    const r = await liveTool().execute({ url: pubUrl('/302') }, confirmedOn('public'));
    expect(r).toMatchObject({ error: 'screenshot_failed' });
    expect((r as { message: string }).message).toContain('private.test');
    expect(priv.seen).toEqual([]);
    expect(store.list()).toEqual([]);

    pages.set(
      '/script',
      html(`<script>location.href = ${JSON.stringify(privUrl('/'))};</script>`),
    );
    await liveTool().execute({ url: pubUrl('/script'), wait_ms: 1000 }, confirmedOn('public'));
    expect(priv.seen).toEqual([]);
  }, 30_000);

  it('the browser reaches the target at the addresses the tool judged, not a second lookup', async () => {
    pages.set('/judged', html('<h1>judged</h1>'));
    // The proxy's own DNS would answer private for the target; it is never asked.
    const r = await liveTool(
      {},
      {},
      {
        tool: { 'rebind.test': PUBLIC_ADDR },
        proxy: { 'rebind.test': PRIVATE_ADDR },
      },
    ).execute({ url: 'http://rebind.test/judged' }, confirmedOn('public'));
    expect(r).toMatchObject({ mime: 'image/png', title: 'Public' });
    expect(pub.seen).toContain('/judged');
    expect(priv.seen).toEqual([]);
  }, 30_000);

  it('a private target that was confirmed: captured, with its own assets', async () => {
    const r = await liveTool({}, { fetchAllowPrivateHosts: false }).execute(
      { url: privUrl('/') },
      confirmedOn('private'),
    );
    expect(r).toMatchObject({ title: 'Router', mime: 'image/png' });
    expect(priv.seen).toEqual(expect.arrayContaining(['/', '/asset.svg']));
  }, 30_000);

  it('a page that tries the routes around a proxy reaches none of them', async () => {
    const selfAt = (p: string) => `http://${SELF_ADDR}:${self.port}${p}`;
    pages.set(
      '/bypass',
      html(`
          <img src="http://${SELF_ADDR}/through-the-proxy">
          <img src="http://localhost/through-the-proxy-by-name">
          <img src="${selfAt('/literal')}">
          <img src="http://localhost:${self.port}/localhost">
          <img src="http://127.0.0.1:${self.port}/loopback">
          <script>
            fetch(${JSON.stringify(selfAt('/fetch'))}).catch(() => {});
            try { new WebSocket('ws://${SELF_ADDR}:${self.port}/ws'); } catch (e) {}
            try {
              const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${SELF_ADDR}:${udpPort}' }] });
              pc.createDataChannel('x');
              pc.createOffer().then((o) => pc.setLocalDescription(o));
            } catch (e) {}
            try { new WebTransport('https://${SELF_ADDR}:${udpPort}/'); } catch (e) {}
          </script>`),
    );
    const r = await liveTool().execute(
      { url: pubUrl('/bypass'), wait_ms: 2000 },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ mime: 'image/png' });
    expect(self.seen).toEqual([]);
    expect(udpSeen).toEqual([]);
  }, 30_000);

  it('a page that never finishes loading: timeout, no process left, profile gone', async () => {
    // Answers the head and never the body: the load event never comes.
    pages.set('/hang', (res) => {
      res.setHeader('content-type', 'text/html');
      res.write('<html><body>still loading');
    });
    const before = profiles();
    let flags: string[] = [];
    // The browser's environment, and its children's, crash handlers included.
    const environs = new Map<string, string[]>();
    const canary = 'turminder-canary-7f3a';
    process.env.TURMINDER_TEST_CANARY = canary;
    const watch = setInterval(() => {
      const all = shotProcesses();
      const browser = all.find((p) => p.cmdline.includes('--proxy-server='));
      if (browser) flags = browser.cmdline.split(' ');
      for (const p of all) {
        try {
          environs.set(
            p.pid,
            fs.readFileSync(`/proc/${p.pid}/environ`, 'utf8').split('\0').filter(Boolean),
          );
        } catch {
          // gone
        }
      }
    }, 200);
    const r = await liveTool({ timeoutMs: 4000 }).execute(
      { url: pubUrl('/hang') },
      confirmedOn('public'),
    );
    clearInterval(watch);
    delete process.env.TURMINDER_TEST_CANARY;
    // Nothing of the service's environment reached any browser process.
    expect(environs.size).toBeGreaterThan(2);
    for (const [pid, env] of environs) {
      expect(env.join('\n'), pid).not.toContain(canary);
      // A process caught exiting has none to read, and a zygote rewrites its
      // title over the area: only a list of variables says anything.
      if (env.some((e) => /^[A-Z_][A-Z0-9_]*=/.test(e)))
        expect(
          env.find((e) => e.startsWith('HOME=')),
          pid,
        ).toMatch(/turminder-shot-.*home$/);
      // Ours, plus what the distro's wrapper script and Chromium itself set
      // (`DBUS_SESSION_BUS_ADDRESS=disabled:` is Chromium's own value).
      const allowed = new Set([
        'PATH',
        'HOME',
        'LANG',
        'TZ',
        'XDG_CONFIG_HOME',
        'XDG_CACHE_HOME',
        'CHROME_WRAPPER',
        'CHROME_DESKTOP',
        'CHROME_VERSION_EXTRA',
      ]);
      for (const e of env.filter((v) => /^[A-Z_][A-Z0-9_]*=/.test(v))) {
        const key = e.slice(0, e.indexOf('='));
        if (key === 'DBUS_SESSION_BUS_ADDRESS') expect(e, pid).toBe(`${key}=disabled:`);
        else expect(allowed.has(key), `${pid} ${key}`).toBe(true);
      }
    }
    // One --disable-features wins in Chromium: ours is last and carries theirs.
    const featureSets = flags
      .filter((f) => f.startsWith('--disable-features='))
      .map((f) => f.slice('--disable-features='.length).split(','));
    const effective = featureSets.at(-1)!;
    for (const set of featureSets) for (const f of set) expect(effective).toContain(f);
    expect(effective).toContain('AutofillServerCommunication');
    expect(r).toMatchObject({ error: 'timeout' });
    expect((r as { message: string }).message).toContain('public.test');
    // What the browser actually ran with, read from the process itself.
    expect(flags).toContain('--proxy-bypass-list=<-loopback>');
    expect(flags).toContain('--webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(flags).toContain('--disable-quic');
    expect(flags.some((f) => f.startsWith('--proxy-server=http://127.0.0.1:'))).toBe(true);
    expect(flags).not.toContain('--no-sandbox');
    expect(shotProcesses()).toEqual([]);
    expect(profiles()).toEqual(before);
    expect(store.list()).toEqual([]);
  }, 30_000);

  it('a call stopped mid-capture leaves nothing running', async () => {
    pages.set('/hang2', (res) => {
      res.setHeader('content-type', 'text/html');
      res.write('<html><body>still loading');
    });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1500);
    const r = await liveTool().execute(
      { url: pubUrl('/hang2') },
      { ...confirmedOn('public'), signal: stop.signal },
    );
    expect(r).toMatchObject({ error: 'screenshot_failed' });
    expect(shotProcesses()).toEqual([]);
  }, 30_000);

  it('the machine itself: refused before launch, and the proxy refuses it even as a target', async () => {
    const selfUrl = `http://${SELF_ADDR}:${self.port}/`;
    const r = await liveTool().execute({ url: selfUrl }, confirmedOn('private'));
    expect(r).toMatchObject({ error: 'url_refused' });
    // Past the tool's check, the proxy still never lets loopback through.
    const shooter = new ChromiumShooter({
      systools: new SystoolRegistry(),
      sockets: { listen: listenEgress, connect, resolve: table(NAMES) },
    });
    const shot = await shooter.capture({
      url: selfUrl,
      target: {
        host: SELF_ADDR,
        port: self.port,
        addresses: [{ address: SELF_ADDR, family: 4 }],
        mayBePrivate: true,
      },
      width: 800,
      height: 600,
      fullPage: false,
      waitMs: 0,
    });
    expect(shot).toMatchObject({ error: 'screenshot_failed' });
    expect(self.seen).toEqual([]);
  }, 30_000);

  it('a timed refresh after load to a refused host: failed, naming it', async () => {
    pages.set(
      '/refresh',
      html(`<meta http-equiv="refresh" content="0.3;url=${privUrl('/')}">refreshing`),
    );
    const r = await liveTool().execute(
      { url: pubUrl('/refresh'), wait_ms: 2000 },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ error: 'screenshot_failed' });
    expect((r as { message: string }).message).toContain('private.test:80');
    expect(priv.seen).toEqual([]);
    expect(store.list()).toEqual([]);
  }, 30_000);

  it('a script that moves the page during the wait: failed, naming it', async () => {
    pages.set(
      '/later',
      html(
        `<script>setTimeout(() => { location.href = ${JSON.stringify(privUrl('/'))}; }, 300);</script>`,
      ),
    );
    const r = await liveTool().execute(
      { url: pubUrl('/later'), wait_ms: 2000 },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ error: 'screenshot_failed' });
    expect((r as { message: string }).message).toContain('private.test:80');
    expect(priv.seen).toEqual([]);
  }, 30_000);

  it("an asset on its own host's other port is a refused part, not a failure", async () => {
    pages.set(
      '/odd-port',
      html(`<img src="http://public.test:8081/x.png"><h1>still a page</h1>`),
    );
    const r = await liveTool().execute(
      { url: pubUrl('/odd-port'), wait_ms: 300 },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ mime: 'image/png', title: 'Public' });
  }, 30_000);

  it('a page of noise at full size is too_large, saved nowhere, and the service stays small', async () => {
    pages.set(
      '/noise',
      html(`<canvas id="c" width="2560" height="9000"></canvas><script>
        const c = document.getElementById('c').getContext('2d');
        const img = c.createImageData(2560, 9000);
        for (let i = 0; i < img.data.length; i++) img.data[i] = (Math.random() * 256) | 0;
        c.putImageData(img, 0, 0);
      </script>`),
    );
    const rssBefore = process.memoryUsage().rss;
    const r = await liveTool().execute(
      { url: pubUrl('/noise'), full_page: true, width: 2560 },
      confirmedOn('public'),
    );
    const grew = process.memoryUsage().rss - rssBefore;
    expect(r).toMatchObject({ error: 'too_large' });
    expect(store.list()).toEqual([]);
    // Generous: one capped picture in flight, not round 1's 867 MB.
    expect(grew).toBeLessThan(500 * 1024 * 1024);
  }, 60_000);

  /** Each race-prone case runs this many times: once is not evidence. */
  const RACE_RUNS = 4;

  const neverSaved = async (path: string, wait_ms: number, names: string[]) => {
    for (let i = 0; i < RACE_RUNS; i++) {
      const r = await liveTool().execute({ url: pubUrl(path), wait_ms }, confirmedOn('public'));
      expect(r, `run ${i}`).toMatchObject({ error: 'screenshot_failed' });
      const message = (r as { message: string }).message;
      expect(
        names.some((n) => message.includes(n)),
        `run ${i}: ${message}`,
      ).toBe(true);
    }
    expect(store.list()).toEqual([]);
  };

  it('a refresh at 0 to a refused host, with no wait: never a saved picture', async () => {
    pages.set(
      '/refresh0',
      html(`<meta http-equiv="refresh" content="0;url=http://${SELF_ADDR}/">leaving`),
    );
    await neverSaved('/refresh0', 0, [`${SELF_ADDR}:80`, 'error page']);
    expect(self.seen).toEqual([]);
  }, 60_000);

  it('onload then setTimeout(0) to a refused host: never a saved picture', async () => {
    pages.set(
      '/onload0',
      html(
        `<script>onload = () => setTimeout(() => { location = ${JSON.stringify(privUrl('/'))}; }, 0);</script>leaving`,
      ),
    );
    await neverSaved('/onload0', 0, ['private.test:80', 'moved', 'error page']);
    expect(priv.seen).toEqual([]);
  }, 60_000);

  it('a navigation timed just before the wait ends: never a saved picture of the refusal', async () => {
    pages.set(
      '/late',
      html(
        `<script>onload = () => setTimeout(() => { location = ${JSON.stringify(privUrl('/'))}; }, 495);</script>leaving`,
      ),
    );
    for (let i = 0; i < RACE_RUNS; i++) {
      const r = await liveTool().execute(
        { url: pubUrl('/late'), wait_ms: 500 },
        confirmedOn('public'),
      );
      // Either the public page was captured before the move began (a true
      // picture of the page that was asked for), or the capture failed — never
      // the proxy's refusal saved as a picture.
      if ('error' in (r as object)) {
        expect(r, `run ${i}`).toMatchObject({ error: 'screenshot_failed' });
      } else {
        expect(r, `run ${i}`).toMatchObject({ title: 'Public', final_url: pubUrl('/late') });
      }
    }
    expect(priv.seen).toEqual([]);
  }, 60_000);

  it("a redirect to a host that does not resolve: never a picture of the proxy's 502", async () => {
    pages.set('/nowhere', (res) => {
      res.statusCode = 302;
      res.setHeader('location', 'http://nowhere.test/');
      res.end();
    });
    await neverSaved('/nowhere', 0, ['nowhere.test:80']);
  }, 60_000);

  it('an IPv6 host in the message is bracketed', async () => {
    pages.set('/v6', (res) => {
      res.statusCode = 302;
      res.setHeader('location', 'http://[::ffff:7f00:4]/');
      res.end();
    });
    const r = await liveTool().execute({ url: pubUrl('/v6') }, confirmedOn('public'));
    expect((r as { message: string }).message).toContain('[::ffff:7f00:4]:80');
  }, 30_000);

  it('still pictures: a refused iframe, pushState, a blocked data: navigation', async () => {
    pages.set(
      '/parts',
      html(
        `<iframe src="${privUrl('/frame')}"></iframe>
         <script>
           history.pushState({}, '', '/parts-moved');
           setTimeout(() => { try { location = 'data:text/html,hello'; } catch (e) {} }, 0);
         </script>`,
      ),
    );
    for (let i = 0; i < 2; i++) {
      const r = await liveTool().execute(
        { url: pubUrl('/parts'), wait_ms: 300 },
        confirmedOn('public'),
      );
      expect(r, `run ${i}`).toMatchObject({ mime: 'image/png', title: 'Public' });
    }
    expect(priv.seen).toEqual([]);
  }, 60_000);

  it('the area cap clamps a tall page as well as the height cap does', async () => {
    pages.set('/tall2', html('<div style="height:20000px;background:#ccc">tall</div>'));
    const r = await liveTool({ maxMegapixels: 1 }).execute(
      { url: pubUrl('/tall2'), full_page: true, width: 1000 },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ width: 1000, height: 1000 });
  }, 30_000);

  it('one capture at a time: three calls launch one after another', async () => {
    pages.set('/slowish', html('<h1>slowish</h1>'));
    const launches: number[] = [];
    const ends: number[] = [];
    const shared = liveTool({ onLaunch: () => launches.push(Date.now()) });
    const calls = [0, 1, 2].map(() =>
      shared
        .execute({ url: pubUrl('/slowish'), wait_ms: 500 }, confirmedOn('public'))
        .then((r) => {
          ends.push(Date.now());
          return r;
        }),
    );
    const results = await Promise.all(calls);
    for (const r of results) expect(r).toMatchObject({ mime: 'image/png' });
    expect(launches).toHaveLength(3);
    launches.sort((a, b) => a - b);
    ends.sort((a, b) => a - b);
    expect(launches[1]!).toBeGreaterThanOrEqual(ends[0]!);
    expect(launches[2]!).toBeGreaterThanOrEqual(ends[1]!);
  }, 60_000);

  it('a call waiting its turn that times out or is stopped launches nothing', async () => {
    pages.set('/hang3', (res) => {
      res.setHeader('content-type', 'text/html');
      res.write('<html><body>still loading');
    });
    let launched = 0;
    const shared = liveTool({ timeoutMs: 2500, onLaunch: () => (launched += 1) });
    const holder = shared.execute({ url: pubUrl('/hang3') }, confirmedOn('public'));
    // Asked in the same tick: the waiter's deadline falls with the holder's,
    // before the holder's browser has closed and handed the turn on.
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 500);
    const [held, waitedOut, stopped] = await Promise.all([
      holder,
      shared.execute({ url: pubUrl('/slowish') }, confirmedOn('public')),
      shared.execute(
        { url: pubUrl('/slowish') },
        { ...confirmedOn('public'), signal: stop.signal },
      ),
    ]);
    expect(held).toMatchObject({ error: 'timeout' });
    expect(waitedOut).toMatchObject({ error: 'timeout' });
    expect(stopped).toMatchObject({ error: 'screenshot_failed' });
    expect(launched).toBe(1);
  }, 30_000);

  it('full_page captures the scroll height, up to the cap', async () => {
    pages.set('/tall', html('<div style="height:20000px;background:#ccc">tall</div>'));
    const r = await liveTool().execute(
      { url: pubUrl('/tall'), full_page: true, width: 320, height: 240 },
      confirmedOn('public'),
    );
    expect(r).toMatchObject({ width: 320, height: SCREENSHOT_MAX_HEIGHT_PX });
  }, 30_000);
});
