import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { PagedDispatcher } from '../src/tools/paged.js';
import { NOOP_MARKERS, isNoop, type ToolHandle } from '../src/tools/types.js';
import { bootService, TestClient, type ServiceHarness } from './service-harness.js';
import { write } from './helpers.js';

/**
 * §35.4.3–5 and §35.2.5: nothing-happened is not success, settings are read
 * when a tool is called, `config.read` pages, and an external tool's result
 * names its server.
 */

const ctx = { runId: null, eventId: null };

const handle = (over: Partial<ToolHandle> & Pick<ToolHandle, 'name'>): ToolHandle => ({
  description: over.name,
  tier: 'se',
  inputSchema: { type: 'object' },
  source: over.name.split('.')[0]!,
  call: async () => ({ ok: true, output: { path: 'a.md' } }),
  ...over,
});

const dispatch = (h: ToolHandle, args: unknown = { path: 'a.md', content: 'x' }) =>
  new GrantedDispatcher([h], { tools: ['*', 'srv.*'] }, ctx).dispatch({
    toolCallId: 'c1',
    name: h.name,
    args,
  });

describe('a declined form leaves bulkArgs and effect unreported (§35.4.3, §35.7)', () => {
  it('lists the three markers', () => {
    expect([...NOOP_MARKERS]).toEqual(['submitted', 'approved', 'deleted']);
  });

  it.each(NOOP_MARKERS)('a result with %s: false reports neither', async (marker) => {
    const r = await dispatch(
      handle({
        name: 'notes.put',
        bulkArgs: ['content'],
        effect: () => 'put a note',
        call: async () => ({ ok: true, output: { [marker]: false, reason: 'cancelled' } }),
      }),
    );
    expect(r.bulkArgs).toBeUndefined();
    expect(r.effect).toBeUndefined();
  });

  it('also withholds the fallback effect of a tool with no phrase of its own', async () => {
    const r = await dispatch(
      handle({
        name: 'notes.put',
        call: async () => ({ ok: true, output: { submitted: false, reason: 'cancelled' } }),
      }),
    );
    expect(r.effect).toBeUndefined();
  });

  it('reads the marker off the real result when the transcript form was capped', async () => {
    const r = await dispatch(
      handle({
        name: 'notes.put',
        bulkArgs: ['content'],
        call: async () => ({
          ok: true,
          output: { _truncated: true, excerpt: '…' },
          traceOutput: { approved: false },
        }),
      }),
    );
    expect(r.bulkArgs).toBeUndefined();
    expect(r.effect).toBeUndefined();
  });

  it('a successful write still stubs and records exactly as before', async () => {
    const r = await dispatch(
      handle({
        name: 'notes.put',
        bulkArgs: ['content'],
        effect: () => 'put a note',
        call: async () => ({ ok: true, output: { path: 'a.md', committed: true } }),
      }),
    );
    expect(r.bulkArgs).toEqual(['content']);
    expect(r.effect).toBe('put a note');
  });

  it('a bundled {activated: true, granted: false} keeps its effect (a real sign-in)', async () => {
    const r = await dispatch(
      handle({
        name: 'setup.activate',
        effect: () => 'activated a service',
        call: async () => ({ ok: true, output: { activated: true, granted: false } }),
      }),
    );
    expect(isNoop({ activated: true, granted: false })).toBe(false);
    expect(r.effect).toBe('activated a service');
  });

  it('a bundled {deleted: false} is a no-op', async () => {
    const r = await dispatch(
      handle({
        name: 'memory.forget',
        effect: () => 'forgot it',
        call: async () => ({ ok: true, output: { name: 'x', deleted: false } }),
      }),
    );
    expect(r.effect).toBeUndefined();
  });

  it("an external tool's own deleted/approved: false is data; only its error return is a no-op", async () => {
    for (const marker of ['deleted', 'approved']) {
      const kept = await dispatch(
        handle({
          name: 'remove_thing',
          source: 'srv',
          external: true,
          bulkArgs: ['content'],
          call: async () => ({ ok: true, output: { [marker]: false } }),
        }),
      );
      expect(kept.effect, marker).toBe('remove_thing {"path":"a.md"}');
      expect(kept.bulkArgs, marker).toEqual(['content']);
    }
    const failed = await dispatch(
      handle({
        name: 'remove_thing',
        source: 'srv',
        external: true,
        bulkArgs: ['content'],
        call: async () => ({ ok: true, output: { error: 'nope', message: 'no' } }),
      }),
    );
    expect(failed.effect).toBeUndefined();
    expect(failed.bulkArgs).toBeUndefined();
  });

  it('a write that landed uncommitted (committed: false) still stubs and records', async () => {
    const r = await dispatch(
      handle({
        name: 'files.write',
        bulkArgs: ['content'],
        effect: () => 'wrote a.md',
        call: async () => ({ ok: true, output: { path: 'a.md', committed: false } }),
      }),
    );
    expect(isNoop({ committed: false })).toBe(false);
    expect(r.bulkArgs).toEqual(['content']);
    expect(r.effect).toBe('wrote a.md');
  });

  it('isNoop: true values, other keys and non-objects are not no-ops', () => {
    expect(isNoop({ error: 'x', message: 'm' })).toBe(true);
    expect(isNoop({ deleted: true })).toBe(false);
    expect(isNoop({ other: false })).toBe(false);
    expect(isNoop('text')).toBe(false);
    expect(isNoop(null)).toBe(false);
  });
});

describe('no-ops through the real tools (§35.4.3)', () => {
  let h: ServiceHarness;
  afterEach(async () => {
    await h?.cleanup();
  });

  const NUDGE = '---\nname: nudge\ndescription: d\ntools: []\n---\n\n';

  it('a cancelled routing form on config.write leaves the content unstubbed and records no effect', async () => {
    h = await bootService({ onboarded: true });
    // A second chat endpoint, so there is a real choice and the form is raised.
    const modelsPath = path.join(h.dataDir, 'config', 'models.yaml');
    const doc = YAML.parse(fs.readFileSync(modelsPath, 'utf8')) as {
      endpoints: Record<string, unknown>[];
    };
    const base = { ...doc.endpoints[0] };
    delete base.cost;
    delete base.efforts;
    doc.endpoints.push({ ...base, name: 'plain' });
    write(modelsPath, YAML.stringify(doc));
    h.app.config.reload();
    h.service.loadModels();
    write(path.join(h.dataDir, 'handlers', 'nudge.md'), NUDGE + 'Old body.\n');

    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    const body = 'q'.repeat(6000);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'config.write',
              args: {
                path: 'handlers/nudge.md',
                content: NUDGE + body,
                message: 'update nudge',
              },
            },
          ],
        };
      }
      return { text: 'Done.' };
    });
    const sent = h.service.chat.send({ text: 'update the nudge handler' });
    const form = await client.next('form.request', 15000);
    client.send('form.cancel', { form_id: form.payload.form_id });
    await client.next('form.accepted');
    await h.service.queue.drain();
    client.close();

    const chats = h.fake.requests.filter((r) => Array.isArray(r.body.messages));
    // The system prompt explains the marker; only the transcript matters here.
    const wire = JSON.stringify(
      (chats.at(-1)!.body.messages as { role: string }[]).filter((m) => m.role !== 'system'),
    );
    expect(wire).toContain('qqqqqqqqqq');
    expect(wire).not.toContain('[[stored:');
    const record = h.service.repos.conversations.history(sent.conversationId).at(-1)!.record;
    expect(record?.effects ?? []).toEqual([]);
  });

  it('a declined handler.create approval leaves the body unstubbed and records no effect', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    const body = 'w'.repeat(6000);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'handler.create',
              args: {
                name: 'parcel-watch',
                description: 'Use for parcel notifications.',
                event_types: ['email.*'],
                requested_tools: ['memory.save'],
                reason: 'to note tracking numbers',
                body,
              },
            },
          ],
        };
      }
      return { text: 'Done.' };
    });
    const sent = h.service.chat.send({ text: 'watch for parcels' });
    const form = await client.next('form.request', 15000);
    client.send('form.cancel', { form_id: form.payload.form_id });
    await client.next('form.accepted');
    await h.service.queue.drain();
    client.close();

    const chats = h.fake.requests.filter((r) => Array.isArray(r.body.messages));
    const wire = JSON.stringify(
      (chats.at(-1)!.body.messages as { role: string }[]).filter((m) => m.role !== 'system'),
    );
    expect(wire).toContain('wwwwwwwwww');
    expect(wire).not.toContain('[[stored:');
    expect(fs.existsSync(path.join(h.dataDir, 'handlers', 'parcel-watch.md'))).toBe(false);
    const record = h.service.repos.conversations.history(sent.conversationId).at(-1)!.record;
    expect(record?.effects ?? []).toEqual([]);
  });

  it('memory.forget of an unknown name records no effect', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const forget = h.service.tools.handles().find((t) => t.name === 'memory.forget')!;
    const r = await new GrantedDispatcher([forget], { tools: ['*'] }, ctx).dispatch({
      toolCallId: 'c1',
      name: 'memory.forget',
      args: { name: 'no-such-memory', reason: 'tidying' },
    });
    expect((r.output as { deleted: boolean }).deleted).toBe(false);
    expect(r.effect).toBeUndefined();
  });

  it('a 9 000-char skill file is readable to its last line in two reads', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(30)}`);
    const text = lines.join('\n');
    expect(text.length).toBeGreaterThanOrEqual(9000);
    write(path.join(h.dataDir, 'skills', 'long-skill.md'), text);
    const read = h.service.tools.handles().find((t) => t.name === 'config.read')!;
    expect(read.maxResultChars).toBe(20_000);
    const first = (await read.call({ path: 'skills/long-skill.md', limit_lines: 150 }, ctx))
      .output as any;
    expect(first).toMatchObject({
      path: 'skills/long-skill.md',
      total_lines: 300,
      offset_lines: 0,
      truncated: true,
    });
    const second = (
      await read.call(
        { path: 'skills/long-skill.md', offset_lines: 150, limit_lines: 150 },
        ctx,
      )
    ).output as any;
    expect(second.offset_lines).toBe(150);
    expect(`${first.content}\n${second.content}`).toBe(text);
    expect(second.content.endsWith(lines.at(-1)!)).toBe(true);
    const whole = (await read.call({ path: 'skills/long-skill.md' }, ctx)).output as any;
    expect(whole).toMatchObject({ total_lines: 300, offset_lines: 0, truncated: false });
  });

  it('config.read of a directory and a rejected path are unchanged', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const read = h.service.tools.handles().find((t) => t.name === 'config.read')!;
    expect(((await read.call({ path: 'skills' }, ctx)).output as any).error).toBe(
      'is_directory',
    );
    expect(((await read.call({ path: '../outside' }, ctx)).output as any).error).toBe(
      'path_rejected',
    );
  });
});

describe('settings are read at call time (§35.4.4, §35.7)', () => {
  let h: ServiceHarness;
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.cleanup();
  });

  const rewrite = (extra: Record<string, unknown>) => {
    write(
      path.join(h.dataDir, 'config', 'turminder.yaml'),
      YAML.stringify({
        bind: '127.0.0.1:0',
        data_defaults: {
          retry_backoff_s: [0, 0, 0],
          conversation_idle_min: 30,
          ...((extra.data_defaults as object | undefined) ?? {}),
        },
        ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'data_defaults')),
      }),
    );
    h.app.config.reload();
  };

  const tool = (name: string) => h.service.tools.handles().find((t) => t.name === name)!;

  it('a reloaded web timeout and result count apply to the next web.search', async () => {
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(
        JSON.stringify({
          results: Array.from({ length: 12 }, (_, i) => ({
            title: `t${i}`,
            url: `http://example.test/${i}`,
            content: 'c',
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    h = await bootService({ onboarded: true, watchFiles: false, fetch });
    const timeouts = vi.spyOn(AbortSignal, 'timeout');

    const before = (await tool('web.search').call({ query: 'q' }, ctx)).output as any;
    expect(before.results).toHaveLength(5);
    expect(timeouts).toHaveBeenLastCalledWith(10_000);

    rewrite({
      search: { searxng_url: 'http://search.example.test:9', max_results: 8, timeout_s: 3 },
    });
    const after = (await tool('web.search').call({ query: 'q' }, ctx)).output as any;
    expect(after.results).toHaveLength(8);
    expect(timeouts).toHaveBeenLastCalledWith(3_000);
    expect(urls.at(-1)).toContain('search.example.test:9');
  });

  it('a reloaded web.fetch timeout applies to the next fetch', async () => {
    const fetch: typeof globalThis.fetch = async () =>
      new Response('<html><body>hello</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    h = await bootService({ onboarded: true, watchFiles: false, fetch });
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    await tool('web.fetch').call({ url: 'https://example.test/' }, ctx);
    expect(timeouts).toHaveBeenLastCalledWith(20_000);
    rewrite({ web: { fetch_timeout_s: 4 } });
    // Another URL: the same one would be answered from the page cache.
    await tool('web.fetch').call({ url: 'https://example.test/other' }, ctx);
    expect(timeouts).toHaveBeenLastCalledWith(4_000);
  });

  it('a reloaded fetch timeout reaches web.query, and a download timeout reaches web.download', async () => {
    const fetch: typeof globalThis.fetch = async () =>
      new Response('<html><body><p>hello</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    h = await bootService({ onboarded: true, watchFiles: false, fetch });
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    await tool('web.query').call({ url: 'https://example.test/q1', selector: 'p' }, ctx);
    expect(timeouts).toHaveBeenLastCalledWith(20_000);
    await tool('web.download').call({ url: 'https://example.test/d1.html' }, ctx);
    const before = timeouts.mock.calls.at(-1)![0];
    expect(before).toBe(h.app.config.settings.downloadTimeoutS * 1000);

    rewrite({ web: { fetch_timeout_s: 6, download_timeout_s: 9 } });
    await tool('web.query').call({ url: 'https://example.test/q2', selector: 'p' }, ctx);
    expect(timeouts).toHaveBeenLastCalledWith(6_000);
    await tool('web.download').call({ url: 'https://example.test/d2.html' }, ctx);
    expect(timeouts).toHaveBeenLastCalledWith(9_000);
  });

  it("a reloaded schedule grace is the next schedule.create's default", async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const fireAt = new Date(Date.now() + 86_400_000).toISOString();
    const create = async () =>
      (await tool('schedule.create').call({ fire_at: fireAt, note: 'n' }, ctx)).output as any;
    const first = await create();
    expect(first.grace_s).toBe(3600);
    rewrite({ data_defaults: { schedule_grace_s: 120 } });
    const second = await create();
    expect(second.grace_s).toBe(120);
  });

  it("deliver.notify's spoken cap is checked at call time, and the schema carries no number", async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const notify = tool('deliver.notify');
    expect(JSON.stringify(notify.inputSchema)).not.toContain('maxLength');
    const long = 's'.repeat(400);
    const args = (spoken: string) => ({ title: 't', body: 'b', spoken });
    const refused = (await notify.call(args(long), ctx)).output as any;
    expect(refused).toMatchObject({ error: 'invalid_arguments', fields: ['spoken'] });
    expect(refused.message).toContain('300');

    rewrite({ voice: { spoken_max_chars: 500 } });
    const ok = (await notify.call(args(long), ctx)).output as any;
    expect(ok.delivery_id).toBeTruthy();
  });
});

describe('an external tool reports its server (§35.2.5)', () => {
  const external = handle({
    name: 'create_issue',
    source: 'github',
    external: true,
    call: async () => ({ ok: true, output: { id: 1 } }),
  });
  const bundled = handle({ name: 'notes.get', tier: 'ro' });
  const grants = { tools: ['github.*', 'notes.*'] };

  it('carries the server name on an external result and nothing on a bundled one', async () => {
    const d = new GrantedDispatcher([external, bundled], grants, ctx);
    const ext = await d.dispatch({ toolCallId: 'c1', name: 'create_issue', args: {} });
    expect(ext.source).toBe('github');
    const bun = await d.dispatch({ toolCallId: 'c2', name: 'notes.get', args: {} });
    expect('source' in bun).toBe(false);
  });

  it('is also carried by a thrown error and by a confirm denial', async () => {
    const boom = handle({
      name: 'explode',
      tier: 'ro',
      source: 'github',
      external: true,
      call: async () => {
        throw new Error('down');
      },
    });
    const thrown = await new GrantedDispatcher([boom], { tools: ['github.*'] }, ctx).dispatch({
      toolCallId: 'c1',
      name: 'explode',
      args: {},
    });
    expect(thrown.output).toMatchObject({ error: 'tool_failed' });
    expect(thrown.source).toBe('github');
    const denied = await new GrantedDispatcher(
      [external],
      { confirm: ['github.*'] },
      ctx,
      async () => 'denied' as const,
    ).dispatch({ toolCallId: 'c2', name: 'create_issue', args: {} });
    expect(denied.denied).toBe('confirm_denied');
    expect(denied.source).toBe('github');
  });

  it('survives the paged dispatcher', async () => {
    const inner = new GrantedDispatcher([external, bundled], grants, ctx);
    const paged = new PagedDispatcher(inner, {
      core: ['github', 'notes'],
      store: { opened: () => [], open: () => {} },
    });
    const ext = await paged.dispatch({ toolCallId: 'c1', name: 'create_issue', args: {} });
    expect(ext.source).toBe('github');
    const bun = await paged.dispatch({ toolCallId: 'c2', name: 'notes.get', args: {} });
    expect(bun.source).toBeUndefined();
  });
});
