import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { FormBroker, type FormSink } from '../src/chat/forms.js';
import { configureTool } from '../src/tools/integrations/setup/configure.js';
import { webTools } from '../src/tools/integrations/web.js';
import type { ToolContext } from '../src/tools/types.js';
import { bootService, TestClient, type ServiceHarness } from './service-harness.js';
import { tmpDir, write } from './helpers.js';
import { NAMES_ONLY } from '../src/tools/integrations/web-door.js';

/**
 * A stand-in for a SearXNG instance: 200 with `results`, 403 (json format off),
 * or whatever `mode` says. Loopback only; no network.
 */
class FakeSearx {
  private server: http.Server | null = null;
  mode: 'ok' | 'forbidden' | 'no_results_key' = 'ok';
  readonly queries: string[] = [];
  url = '';
  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      this.queries.push(u.searchParams.get('q') ?? '');
      if (this.mode === 'forbidden') {
        res.writeHead(403).end('no');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          this.mode === 'ok'
            ? {
                results: [
                  { title: 'T', url: 'http://example.test/a', content: 'c', engine: 'e' },
                ],
              }
            : { other: 1 },
        ),
      );
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

/** An address nothing listens on: a server bound, then closed. */
async function deadUrl(): Promise<string> {
  const s = await new FakeSearx().start();
  const url = s.url;
  await s.stop();
  return url;
}

let searx: FakeSearx;
let cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

function env(initial?: string) {
  const t = tmpDir('turminder-configure-');
  const { home } = openDataHome(path.join(t.dir, 'home'));
  if (initial !== undefined) write(home.path('config', 'turminder.yaml'), initial);
  const config = new Config(home);
  const broker = new FormBroker(home, config);
  const sent: { type: string; payload: any }[] = [];
  const sink: FormSink = { send: (type, payload) => sent.push({ type, payload }) };
  broker.attach(sink);
  cleanups.push(() => t.cleanup());
  const tool = configureTool({ forms: broker, home, config });
  const ctx: ToolContext = { runId: 'run-1', eventId: 'e', conversationId: 'conv-1' };
  const forms = () => sent.filter((s) => s.type === 'form.request');
  const text = () => fs.readFileSync(home.path('config', 'turminder.yaml'), 'utf8');
  /** Wait for the nth form frame, then answer it. */
  async function answer(n: number, values: Record<string, unknown>) {
    for (let i = 0; i < 200 && forms().length < n; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(forms().length).toBeGreaterThanOrEqual(n);
    const form = forms()[n - 1]!;
    return { form, result: broker.submit(form.payload.form_id, values) };
  }
  return { home, config, broker, tool, ctx, forms, text, answer };
}

const KEY = 'search.searxng_url';

describe('setup.configure (§19.6, F.9)', () => {
  it('prefills effective values: the file, else the default', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const e = env('search:\n  max_results: 9\n');
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    const { form } = await e.answer(1, { [KEY]: searx.url, 'search.max_results': '9' });
    const byName = Object.fromEntries(form.payload.fields.map((f: any) => [f.name, f]));
    expect(byName[KEY].value).toBe('http://127.0.0.1:8080');
    expect(byName['search.max_results'].value).toBe(9);
    expect(byName['search.timeout_s'].value).toBe(10);
    expect(byName[KEY].type).toBe('url');
    await run;
  });

  it('writes a checked address, commits, reloads, and keeps comments, other keys and pinned keys', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const e = env(
      '# my settings\nbind: 127.0.0.1:9\nsearch:\n  # where search lives\n  searxng_url: http://old.example.test\nfiles:\n  quiescence_s: 3\nchat:\n  tools: [time.*]\n',
    );
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    await e.answer(1, { [KEY]: searx.url, 'search.max_results': '7' });
    const result: any = await run;

    expect(result).toEqual({
      submitted: true,
      integration: 'web',
      changed: [KEY, 'search.max_results'],
      committed: true,
    });
    const text = e.text();
    expect(text).toContain('# my settings');
    expect(text).toContain('# where search lives');
    const doc = YAML.parse(text);
    expect(doc.bind).toBe('127.0.0.1:9');
    expect(doc.files).toEqual({ quiescence_s: 3 });
    expect(doc.chat).toEqual({ tools: ['time.*'] });
    expect(doc.search).toEqual({ searxng_url: searx.url, max_results: 7 });
    expect(e.config.settings.searxngUrl).toBe(searx.url);
    expect(e.config.settings.searchMaxResults).toBe(7);
    expect(searx.queries).toEqual(['turminder']);
  });

  it('a wrong address then a corrected one on the retry writes with attempts: 2', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const dead = await deadUrl();
    const e = env();
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    await e.answer(1, { [KEY]: dead });
    const second = await e.answer(2, { [KEY]: searx.url });
    // The failure is the retry's description, and the form keeps what was typed.
    expect(second.form.payload.description).toMatch(/did not work/);
    expect(second.form.payload.fields.find((f: any) => f.name === KEY).value).toBe(dead);
    const result: any = await run;
    expect(result.attempts).toBe(2);
    expect(result.changed).toEqual([KEY]);
    expect(YAML.parse(e.text()).search.searxng_url).toBe(searx.url);
  });

  it('three failed checks end in check_failed with the file byte-identical', async () => {
    searx = await new FakeSearx().start();
    searx.mode = 'forbidden';
    cleanups.push(() => searx.stop());
    const before = '# keep\nsearch:\n  max_results: 4\n';
    const e = env(before);
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    await e.answer(1, { [KEY]: searx.url });
    const second = await e.answer(2, { [KEY]: searx.url });
    // A 403 carries the json-format hint web.search gives.
    expect(second.form.payload.description).toMatch(/json format/);
    await e.answer(3, { [KEY]: searx.url });
    const result: any = await run;
    expect(result).toMatchObject({
      submitted: true,
      integration: 'web',
      committed: false,
      error: 'check_failed',
    });
    expect(e.forms()).toHaveLength(3);
    expect(e.text()).toBe(before);
  });

  it('a body without a results array fails the check', async () => {
    searx = await new FakeSearx().start();
    searx.mode = 'no_results_key';
    cleanups.push(() => searx.stop());
    const e = env();
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    for (let n = 1; n <= 3; n++) await e.answer(n, { [KEY]: searx.url });
    expect(await run).toMatchObject({ error: 'check_failed' });
    expect(
      fs.existsSync(e.home.path('config', 'turminder.yaml')) ? e.text() : '',
    ).not.toContain(searx.url);
  });

  it('a blank max_results removes the key, and an emptied block with it', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const e = env(`search:\n  max_results: 4\n  searxng_url: ${searx.url}\n`);
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    await e.answer(1, { [KEY]: searx.url });
    const result: any = await run;
    expect(result.changed).toEqual(['search.max_results']);
    expect(YAML.parse(e.text()).search).toEqual({ searxng_url: searx.url });
  });

  it('changed: [] writes and commits nothing', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const before = `search:\n  searxng_url: ${searx.url}\n`;
    const e = env(before);
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    await e.answer(1, { [KEY]: searx.url });
    const result: any = await run;
    expect(result).toEqual({
      submitted: true,
      integration: 'web',
      changed: [],
      committed: false,
    });
    expect(e.text()).toBe(before);
  });

  it('a value the schema refuses keeps the same form open and costs no attempt', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const e = env();
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    const first = await e.answer(1, { [KEY]: searx.url, 'search.max_results': '2.5' });
    expect(first.result).toMatchObject({ ok: false });
    expect((first.result as any).error).toMatch(/max_results/);
    // Still the one form: it was refused in place, not re-presented.
    expect(e.forms()).toHaveLength(1);
    await e.answer(1, { [KEY]: searx.url, 'search.max_results': '6' });
    const result: any = await run;
    expect(result.attempts).toBeUndefined();
    expect(YAML.parse(e.text()).search.max_results).toBe(6);
  });

  it('cancelling writes nothing', async () => {
    const e = env('search:\n  max_results: 4\n');
    const before = e.text();
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    for (let i = 0; i < 200 && !e.forms().length; i++)
      await new Promise((r) => setTimeout(r, 5));
    e.broker.cancel(e.forms()[0]!.payload.form_id);
    expect(await run).toEqual({ submitted: false, reason: 'cancelled' });
    expect(e.text()).toBe(before);
  });

  it('an abandoned call writes nothing even when the answer lands', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const e = env();
    const before = fs.existsSync(e.home.path('config', 'turminder.yaml')) ? e.text() : null;
    const ac = new AbortController();
    const run = e.tool.execute({ integration: 'web' }, { ...e.ctx, signal: ac.signal });
    for (let i = 0; i < 200 && !e.forms().length; i++)
      await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    expect(await run).toEqual({ submitted: false, reason: 'abandoned' });
    expect(fs.existsSync(e.home.path('config', 'turminder.yaml')) ? e.text() : null).toBe(
      before,
    );
  });

  it('a file that is not a map is never overwritten', async () => {
    for (const bad of ['- a\n- b\n', 'search: nope\n', 'a: [unclosed\n']) {
      const e = env(bad);
      const result: any = await e.tool.execute({ integration: 'web' }, e.ctx);
      expect(result.error, bad).toBe('settings_unreadable');
      expect(e.forms()).toHaveLength(0);
      expect(e.text()).toBe(bad);
    }
  });

  it('refuses what it cannot configure, naming the way out', async () => {
    const e = env();
    const memory: any = await e.tool.execute({ integration: 'memory' }, e.ctx);
    expect(memory.error).toBe('nothing_to_configure');
    const nope: any = await e.tool.execute({ integration: 'nope' }, e.ctx);
    expect(nope.error).toBe('unknown_integration');
    expect(nope.available).toContain('web');
    const field: any = await e.tool.execute(
      { integration: 'web', prefill: { 'search.nope': 'x', [KEY]: 'http://a.test' } },
      e.ctx,
    );
    expect(field).toMatchObject({ error: 'unknown_field', fields: ['search.nope'] });
    expect(e.forms()).toHaveLength(0);
    const noConv: any = await e.tool.execute(
      { integration: 'web' },
      { ...e.ctx, conversationId: null },
    );
    expect(noConv.error).toBe('no_conversation');
    const noRun: any = await e.tool.execute({ integration: 'web' }, { ...e.ctx, runId: null });
    expect(noRun.error).toBe('no_run');
  });

  it('prefill overrides by name', async () => {
    const e = env();
    const run = e.tool.execute(
      { integration: 'web', prefill: { [KEY]: 'http://searx.test:1' } },
      e.ctx,
    );
    for (let i = 0; i < 200 && !e.forms().length; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(e.forms()[0]!.payload.fields.find((f: any) => f.name === KEY).value).toBe(
      'http://searx.test:1',
    );
    e.broker.cancel(e.forms()[0]!.payload.form_id);
    await run;
  });

  it('declares awaitsHuman and the dispatcher effect only for a change', () => {
    const e = env();
    expect(e.tool.awaitsHuman?.()).toBe(e.config.settings.formTimeoutS);
    expect(e.tool.effect?.({}, { submitted: false, reason: 'cancelled' })).toBeNull();
    expect(e.tool.effect?.({}, { submitted: true, changed: [] })).toBeNull();
    expect(e.tool.effect?.({}, { error: 'check_failed' })).toBeNull();
    expect(e.tool.effect?.({ integration: 'web' }, { submitted: true, changed: [KEY] })).toBe(
      `configured web: ${KEY}`,
    );
  });
});

describe('setup.configure: effective values and the URL policy', () => {
  it('submitting every prefilled field, as the UI does, writes only what changed', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const e = env();
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    // Every field carries its prefilled default; only the address is edited.
    await e.answer(1, {
      [KEY]: searx.url,
      'search.max_results': '5',
      'search.timeout_s': '10',
    });
    const result: any = await run;
    expect(result.changed).toEqual([KEY]);
    expect(YAML.parse(e.text()).search).toEqual({ [KEY.slice(7)]: searx.url });
  });

  it('a dead address already in the file is not re-checked when only max_results changes', async () => {
    const dead = await deadUrl();
    const before = `search:\n  searxng_url: ${dead}\n`;
    const e = env(before);
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    await e.answer(1, { [KEY]: dead, 'search.max_results': '8' });
    const result: any = await run;
    expect(result).toMatchObject({ submitted: true, changed: ['search.max_results'] });
    expect(result.attempts).toBeUndefined();
    expect(YAML.parse(e.text()).search).toEqual({ searxng_url: dead, max_results: 8 });
  });

  it('does not fold a long scalar', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const e = env();
    const long = `${searx.url}/${'a'.repeat(150)}`;
    const run = e.tool.execute({ integration: 'web' }, e.ctx);
    await e.answer(1, { [KEY]: long });
    await run;
    expect(e.text()).toContain(`searxng_url: ${long}`);
  });

  it('refuses file:, a credentialed address and a metadata address as failed checks', async () => {
    const SENTINEL = 'hunter2-sentinel';
    for (const bad of [
      'file:///etc/passwd',
      `http://admin:${SENTINEL}@127.0.0.1:9`,
      'http://169.254.169.254/latest',
    ]) {
      const calls: string[] = [];
      const e = env();
      const tool = configureTool({
        forms: e.broker,
        home: e.home,
        config: e.config,
        fetch: (async (u: any) => {
          calls.push(String(u));
          return new Response('{}');
        }) as typeof fetch,
        webResolve: NAMES_ONLY,
      });
      const run = tool.execute({ integration: 'web' }, e.ctx);
      for (let n = 1; n <= 3; n++) {
        const { form } = await e.answer(n, { [KEY]: bad });
        // Not a URL the form layer rejects, so it reaches the check and retries (K3).
        void form;
      }
      const result: any = await run;
      expect(result.error, bad).toBe('check_failed');
      expect(calls, bad).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
    }
  });

  it('never lets a password into a check message or web.search result', async () => {
    const SENTINEL = 'hunter2-sentinel';
    const calls: string[] = [];
    const dead = await deadUrl();
    const cred = dead.replace('http://', `http://admin:${SENTINEL}@`);
    const e = env();
    const throwing = (async (u: any) => {
      calls.push(String(u));
      throw new TypeError(
        `Request cannot be constructed from a URL that includes credentials: ${String(u)}`,
      );
    }) as typeof fetch;
    // The check refuses credentials before any request.
    const checked: any = await (
      await import('../src/tools/integrations/web.js')
    ).checkSearxng(cred, 2, throwing, { resolve: NAMES_ONLY });
    expect(checked.ok).toBe(false);
    expect(JSON.stringify(checked)).not.toContain(SENTINEL);
    expect(calls).toEqual([]);
    // web.search runs whatever is configured, so its own fields are scrubbed.
    const [tool] = webTools({
      settings: () => ({ ...e.config.settings, searxngUrl: cred }),
      fetch: throwing,
      resolve: NAMES_ONLY,
    });
    const out: any = await tool!.execute({ query: 'x' }, {} as ToolContext);
    expect(out.error).toBe('search_failed');
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(out.instance).toBe(dead);
  });
});

describe('web.search failures point at setup.configure (F.5)', () => {
  const SUFFIX =
    ' — if the search address is wrong, setup.configure {integration: "web"} changes it';
  it('on an HTTP failure and on a network failure', async () => {
    const t = tmpDir('turminder-websearch-');
    cleanups.push(() => t.cleanup());
    const { home } = openDataHome(path.join(t.dir, 'home'));
    const config = new Config(home);
    const [tool] = webTools({
      settings: () => config.settings,
      fetch: (async () => new Response('no', { status: 403 })) as typeof fetch,
      resolve: NAMES_ONLY,
    });
    const http403: any = await tool!.execute({ query: 'x' }, {} as ToolContext);
    expect(http403.error).toBe('search_failed');
    expect(http403.message).toMatch(
      /HTTP 403 — this instance has probably not enabled the json format/,
    );
    expect(http403.message.endsWith(SUFFIX)).toBe(true);

    const [down] = webTools({
      settings: () => config.settings,
      fetch: (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as typeof fetch,
      resolve: NAMES_ONLY,
    });
    const netFail: any = await down!.execute({ query: 'x' }, {} as ToolContext);
    expect(netFail.message).toBe('connect ECONNREFUSED' + SUFFIX);
    expect(netFail.instance).toBe(config.settings.searxngUrl);
  });
});

describe('scenario: a default search address fails, setup.configure fixes it', () => {
  it('web.search names setup.configure; after the form, web.search returns the fake results', async () => {
    searx = await new FakeSearx().start();
    cleanups.push(() => searx.stop());
    const dead = await deadUrl();
    const h: ServiceHarness = await bootService({
      onboarded: true,
      config: { search: { searxng_url: dead, timeout_s: 2 } },
    });
    cleanups.push(() => h.cleanup());
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    const ctx: ToolContext = { runId: 'run-s', eventId: 'e', conversationId: 'conv-s' };

    const search = () => h.service.tools.get('web.search')!.call({ query: 'cats' }, ctx);
    const first: any = (await search()).output;
    expect(first.error).toBe('search_failed');
    expect(first.message).toContain('setup.configure {integration: "web"}');

    const configure = h.service.tools.get('setup.configure');
    expect(configure).not.toBeNull();
    const pending = configure!.call({ integration: 'web' }, ctx);
    const form = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { [KEY]: searx.url, 'search.timeout_s': '2' },
    });
    await client.next('form.accepted');
    const outcome: any = (await pending).output;
    expect(outcome).toMatchObject({ submitted: true, integration: 'web', changed: [KEY] });

    const second: any = (await search()).output;
    expect(second.results).toEqual([
      { title: 'T', url: 'http://example.test/a', snippet: 'c', engine: 'e' },
    ]);
  });
});
