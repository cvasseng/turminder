import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeLlama } from './fake-llama.js';
import { gatewayFor, RecordingDispatcher } from './model-stack.js';
import { bootService, type ServiceHarness } from './service-harness.js';
import { DEFAULT_SETTINGS, resolveSettings } from '../src/core/config.js';
import { runAgent } from '../src/model/agent-loop.js';
import { MemoryTraceSink } from '../src/model/types.js';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { McpConnection } from '../src/tools/mcp/connect.js';
import { webFetchTools } from '../src/tools/integrations/web-fetch.js';
import { webQueryTools } from '../src/tools/integrations/web-query.js';
import type { ToolDefinition } from '../src/tools/types.js';
import type { ModelGateway } from '../src/model/gateway.js';
import { NAMES_ONLY } from '../src/tools/integrations/web-door.js';

/**
 * The target backstop (§37.2) and the budget-stop hotspot (§37.3): a model
 * hunting for a moved page on one host interleaves calls that work, so the
 * consecutive streak (§20.9) never builds — misses are counted per target.
 */
describe('the target backstop and hotspot (§37)', () => {
  let fake: FakeLlama;
  let gw: ModelGateway;

  beforeEach(async () => {
    fake = new FakeLlama();
    gw = gatewayFor(await fake.startV1());
  });
  afterEach(async () => {
    await fake.stop();
  });

  const base = {
    selector: { purpose: 'chat' as const },
    priority: 'event' as const,
    system: 'system prompt',
    messages: [{ role: 'user' as const, content: 'find the feed' }],
  };

  interface Step {
    name?: string;
    output?: unknown;
    empty?: boolean;
    missed?: string;
  }

  /** The model makes one call per step, then answers. */
  function model(steps: Step[]): void {
    fake.always((req: any) => {
      const done = (req.body.messages ?? []).filter((m: any) => m.role === 'tool').length;
      if (done >= steps.length) return { text: 'done' };
      return {
        toolCalls: [{ name: steps[done]!.name ?? 'web.fetch', args: { q: String(done) } }],
      };
    });
  }

  /** A dispatcher whose declared facts are scripted per call, as the real one reports them. */
  function scripted(steps: Step[]): RecordingDispatcher {
    let i = 0;
    const disp = new RecordingDispatcher({});
    (disp as any).tools = { 'web.fetch': () => ({}), 'web.query': () => ({}) };
    disp.dispatch = async (call) => {
      const s = steps[Math.min(i, steps.length - 1)]!;
      i += 1;
      disp.calls.push({ toolCallId: call.toolCallId, name: call.name, args: call.args });
      return {
        ok: true,
        output: s.output ?? { url: 'x' },
        empty: s.empty ?? false,
        ...(s.missed ? { missed: s.missed } : {}),
      };
    };
    return disp;
  }

  const toolResults = (r: { messages: any[] }) =>
    r.messages.filter((m) => m.role === 'tool').map((m) => JSON.stringify(m.content));

  const miss = (target = 'example.test'): Step => ({ missed: target });
  const good: Step = {};

  it('wraps from the third miss on one target, not the first two, with the exact note', async () => {
    const steps = [miss(), miss(), miss()];
    model(steps);
    const r = await runAgent(gw, { ...base, dispatcher: scripted(steps) });
    const res = toolResults(r);
    expect(res[0]).not.toContain('futile_target');
    expect(res[1]).not.toContain('futile_target');
    expect(res[2]).toContain('"futile_target":"example.test"');
    expect(res[2]).toContain('"misses":3');
    expect(res[2]).toMatch(
      /3 calls this run to example\.test have not found what you asked for \(errors, redirects or empty pages\)\. It is not there — stop trying addresses on example\.test\. Answer with what you have and name what is missing\. \d+ of 10 turns remain\./,
    );
    // The data always arrives.
    expect(res[2]).toContain('"result":{"url":"x"}');
  });

  it('is not reset by a good call to the same host', async () => {
    const steps = [miss(), good, miss(), good, miss()];
    model(steps);
    const r = await runAgent(gw, { ...base, dispatcher: scripted(steps) });
    const res = toolResults(r);
    expect(res[3]).not.toContain('futile_target');
    expect(res[4]).toContain('"futile_target":"example.test"');
    expect(res[4]).toContain('"misses":3');
  });

  it('counts different hosts separately', async () => {
    const steps = [
      miss('a.test'),
      miss('b.test'),
      miss('a.test'),
      miss('b.test'),
      miss('c.test'),
    ];
    model(steps);
    const r = await runAgent(gw, { ...base, dispatcher: scripted(steps) });
    expect(JSON.stringify(toolResults(r))).not.toContain('futile_target');
  });

  it('shares one count between web.fetch and web.query on a host', async () => {
    const steps: Step[] = [
      { name: 'web.fetch', ...miss() },
      { name: 'web.query', ...miss() },
      { name: 'web.fetch', ...miss() },
    ];
    model(steps);
    const r = await runAgent(gw, { ...base, dispatcher: scripted(steps) });
    expect(toolResults(r)[2]).toContain('"futile_target":"example.test"');
  });

  it('puts only the target wrapper on a result both backstops claim, and traces both', async () => {
    const steps: Step[] = [
      { empty: true, ...miss() },
      { empty: true, ...miss() },
      { empty: true, ...miss() },
    ];
    model(steps);
    const trace = new MemoryTraceSink();
    const r = await runAgent(gw, { ...base, dispatcher: scripted(steps), trace });
    const third = toolResults(r)[2]!;
    expect(third).toContain('"futile_target"');
    expect(third).not.toContain('futile_streak');
    const rows = trace.ofKind('tool_call') as {
      futile_streak?: number;
      futile_target?: number;
    }[];
    expect(rows[2]).toMatchObject({ futile_streak: 3, futile_target: 3 });
    expect(rows[1]!.futile_target).toBeUndefined();
  });

  it('keeps the streak wrapper when no target is involved', async () => {
    const steps: Step[] = [{ empty: true }, { empty: true }, { empty: true }];
    model(steps);
    const r = await runAgent(gw, { ...base, dispatcher: scripted(steps) });
    expect(toolResults(r)[2]).toContain('futile_streak');
    expect(toolResults(r)[2]).not.toContain('futile_target');
  });

  it('honours a configured target threshold', async () => {
    const steps = [miss(), miss()];
    model(steps);
    const r = await runAgent(gw, {
      ...base,
      dispatcher: scripted(steps),
      futileTargetThreshold: 2,
    });
    expect(toolResults(r)[0]).not.toContain('futile_target');
    expect(toolResults(r)[1]).toContain('"misses":2');
  });

  it('reads futile_target_threshold from settings, defaulting to 3', () => {
    expect(DEFAULT_SETTINGS.futileTargetThreshold).toBe(3);
    const s = resolveSettings({ data_defaults: { futile_target_threshold: 5 } } as never);
    expect(s.futileTargetThreshold).toBe(5);
  });

  it('counts a cached repeat that re-misses (§20.7 meets §37.2)', async () => {
    // The same call four times: the fourth is the cached repeat, whose miss
    // must still count. Threshold 4 makes only that fourth call wrap.
    const same: Step = { name: 'web.fetch', ...miss() };
    fake.always((req: any) => {
      const done = (req.body.messages ?? []).filter((m: any) => m.role === 'tool').length;
      if (done >= 4) return { text: 'done' };
      return { toolCalls: [{ name: 'web.fetch', args: { q: 'same' } }] };
    });
    const r = await runAgent(gw, {
      ...base,
      dispatcher: scripted([same]),
      futileTargetThreshold: 4,
    });
    const res = toolResults(r);
    expect(res[2]).not.toContain('futile_target');
    expect(res[3]).toContain('"futile_target":"example.test"');
    expect(res[3]).toContain('"misses":4');
  });

  describe('hotspot (§37.3)', () => {
    it('names the most-called tool and the target, on a max_turns stop', async () => {
      // Every turn calls a tool, so the loop runs out of turns.
      const steps: Step[] = [
        { name: 'web.fetch', ...miss() },
        { name: 'memory.query' },
        { name: 'web.fetch', ...miss() },
        { name: 'web.fetch', ...miss() },
        { name: 'web.fetch', ...miss() },
      ];
      model([...steps, ...steps, ...steps]);
      const r = await runAgent(gw, {
        ...base,
        dispatcher: scripted(steps),
        budgets: { maxTurns: 5 },
      });
      expect(r.stopReason).toBe('max_turns');
      expect(r.hotspot).toBe('4 of 5 tool calls were web.fetch; 4 missed at example.test');
    });

    it('is absent on a normal stop and on a budget stop with no tool calls', async () => {
      model([good]);
      const ok = await runAgent(gw, { ...base, dispatcher: scripted([good]) });
      expect(ok.stopReason).toBe('stop');
      expect(ok.hotspot).toBeUndefined();

      fake.always(() => ({
        text: 'x'.repeat(200),
        usage: { prompt: 50, completion: 50 },
      }));
      const none = await runAgent(gw, { ...base, budgets: { maxTokens: 10 } });
      expect(none.toolCallCount).toBe(0);
      expect(none.hotspot).toBeUndefined();
    });

    it('breaks a tool tie by first called, and a target tie by whose final miss came first', async () => {
      const steps: Step[] = [
        { name: 'web.query', ...miss('b.test') },
        { name: 'web.fetch', ...miss('a.test') },
        { name: 'web.query', ...miss('b.test') },
        { name: 'web.fetch', ...miss('a.test') },
        { name: 'web.query', ...miss('b.test') },
        { name: 'web.fetch', ...miss('a.test') },
      ];
      model([...steps, ...steps]);
      const r = await runAgent(gw, {
        ...base,
        dispatcher: scripted(steps),
        budgets: { maxTurns: 6 },
      });
      expect(r.hotspot).toBe('3 of 6 tool calls were web.query; 3 missed at b.test');
    });

    it('breaks a target tie by whose final miss came first', async () => {
      // A reaches 3 first, then B reaches 4 before A does: B wins on count;
      // then A reaches 4 after B did, so the tie at 4 goes to B again.
      const a = (): Step => ({ name: 'web.fetch', ...miss('a.test') });
      const b = (): Step => ({ name: 'web.fetch', ...miss('b.test') });
      const steps = [a(), a(), a(), b(), b(), b(), b(), a()];
      model([...steps, ...steps]);
      const r = await runAgent(gw, {
        ...base,
        dispatcher: scripted(steps),
        budgets: { maxTurns: 8 },
      });
      expect(r.hotspot).toBe('8 of 8 tool calls were web.fetch; 4 missed at b.test');
    });

    it('omits the target clause when no target reached the threshold', async () => {
      const steps = [miss(), miss(), good];
      model([...steps, ...steps]);
      const r = await runAgent(gw, {
        ...base,
        dispatcher: scripted(steps),
        budgets: { maxTurns: 3 },
      });
      expect(r.hotspot).toBe('3 of 3 tool calls were web.fetch');
    });
  });
});

describe('missTarget through the real dispatcher (§37.2)', () => {
  const ctx = { runId: 'r1', eventId: 'e1' };
  const probe = (
    name: string,
    tier: 'ro' | 'se',
    missTarget: ToolDefinition['missTarget'],
  ): ToolDefinition => ({
    name,
    description: name,
    tier,
    args: z.object({ url: z.string() }),
    async execute() {
      return { ok: true };
    },
    ...(missTarget ? { missTarget } : {}),
  });

  it('asks only read tools, never a side-effecting one', async () => {
    let asked = 0;
    const conn = await McpConnection.inProcess('t', [
      probe('p.read', 'ro', () => (asked++, 'h')),
      probe('p.write', 'se', () => (asked++, 'h')),
    ]);
    const d = new GrantedDispatcher(await conn.listTools(), { tools: ['p.*'] }, ctx);
    const read = await d.dispatch({ toolCallId: '1', name: 'p.read', args: { url: 'x' } });
    const write = await d.dispatch({ toolCallId: '2', name: 'p.write', args: { url: 'x' } });
    expect(read.missed).toBe('h');
    expect(write.missed).toBeUndefined();
    expect(asked).toBe(1);
    await conn.close();
  });

  it('is fail-open: a throwing missTarget means no target', async () => {
    const conn = await McpConnection.inProcess('t', [
      probe('p.read', 'ro', () => {
        throw new Error('boom');
      }),
    ]);
    const d = new GrantedDispatcher(await conn.listTools(), { tools: ['p.*'] }, ctx);
    const r = await d.dispatch({ toolCallId: '1', name: 'p.read', args: { url: 'x' } });
    expect(r.ok).toBe(true);
    expect(r.missed).toBeUndefined();
    await conn.close();
  });

  it('counts a read that threw as a miss on its target (§37.2)', async () => {
    const handle = {
      name: 'p.read',
      description: 'p.read',
      tier: 'ro' as const,
      inputSchema: { type: 'object', properties: {} },
      source: 'p',
      missTarget: (_a: unknown, result: unknown) =>
        (result as { error?: string }).error === 'tool_failed' ? 'h.test' : null,
      call: async () => {
        throw new Error('boom');
      },
    };
    const d = new GrantedDispatcher([handle], { tools: ['p.*'] }, ctx);
    const r = await d.dispatch({ toolCallId: '1', name: 'p.read', args: {} });
    expect(r.ok).toBe(false);
    expect(r.missed).toBe('h.test');
  });

  it('never hands missTarget to an external MCP handle', async () => {
    const client = {
      listTools: async () => ({
        tools: [{ name: 'ext.read', inputSchema: { type: 'object', properties: {} } }],
      }),
    };
    // The constructor is private (real ones come from `external()`); the
    // point is what an external-flagged connection hands out.
    const Construct = McpConnection as unknown as new (...args: unknown[]) => McpConnection;
    const external = new Construct(
      'ext',
      client as never,
      ['ext.*'],
      'se',
      new Map(),
      new Map(),
      new Set(),
      new Map(),
      new Map(),
      new Map(),
      new Map(),
      new Map(),
      true,
    );
    const handles = await external.listTools();
    expect(handles).toHaveLength(1);
    expect(handles[0]!.external).toBe(true);
    expect(handles[0]!.missTarget).toBeUndefined();
  });

  describe('web.fetch and web.query declare it', () => {
    const OK = `<html><body><p id="a">${'readable words '.repeat(10)}</p></body></html>`;
    // A redirect is a 302 the tool follows itself (F.5 "Where a fetch may go").
    const answer = (status: number, body: string, answering?: string) =>
      (async (input: URL | string) => {
        if (answering && String(input) !== answering) {
          return new Response(null, { status: 302, headers: { location: answering } });
        }
        return new Response(body, { status, headers: { 'content-type': 'text/html' } });
      }) as unknown as typeof globalThis.fetch;

    const missOf = async (
      fetch: typeof globalThis.fetch,
      name: 'web.fetch' | 'web.query',
      args: Record<string, unknown>,
    ) => {
      const defs = [
        ...webFetchTools({ settings: () => DEFAULT_SETTINGS, fetch, resolve: NAMES_ONLY }),
        ...webQueryTools({ settings: () => DEFAULT_SETTINGS, fetch, resolve: NAMES_ONLY }),
      ];
      const conn = await McpConnection.inProcess('web', defs);
      const d = new GrantedDispatcher(await conn.listTools(), { tools: ['web.*'] }, ctx);
      const r = await d.dispatch({ toolCallId: '1', name, args });
      await conn.close();
      return r.missed;
    };

    it('counts an error, an empty page and a redirect — and not a good page', async () => {
      const url = 'https://WWW.Example.test/feed';
      expect(await missOf(answer(404, 'nope'), 'web.fetch', { url })).toBe('example.test');
      expect(await missOf(answer(200, '<p>hi</p>'), 'web.fetch', { url })).toBe('example.test');
      expect(await missOf(answer(200, OK, 'https://example.test/'), 'web.fetch', { url })).toBe(
        'example.test',
      );
      expect(await missOf(answer(200, OK), 'web.query', { url, selector: '#nothing' })).toBe(
        'example.test',
      );
      expect(await missOf(answer(200, OK), 'web.fetch', { url })).toBeUndefined();
      expect(
        await missOf(answer(200, OK), 'web.query', { url, selector: '#a' }),
      ).toBeUndefined();
    });

    it('has no target when the url does not parse', async () => {
      expect(await missOf(answer(200, OK), 'web.fetch', { url: 'not a url' })).toBeUndefined();
    });
  });

  it('replays the observed hunt: the third miss on one host is wrapped', async () => {
    const fake = new FakeLlama();
    const gw = gatewayFor(await fake.startV1());
    try {
      const HOME = `<html><body><p>${'the homepage has readable text '.repeat(5)}</p></body></html>`;
      const fetch = (async (input: URL | string) => {
        const u = new URL(String(input));
        const send = (status: number, body: string) =>
          new Response(body, { status, headers: { 'content-type': 'text/html' } });
        // A redirect is a 302 the tool follows itself (F.5 "Where a fetch may go").
        if (u.pathname === '/feed/' || u.pathname === '/rss')
          return new Response(null, {
            status: 302,
            headers: { location: 'https://example.test/' },
          });
        if (u.pathname === '/') return send(200, HOME);
        return send(404, 'not found');
      }) as unknown as typeof globalThis.fetch;
      const conn = await McpConnection.inProcess(
        'web',
        webFetchTools({ settings: () => DEFAULT_SETTINGS, fetch, resolve: NAMES_ONLY }),
      );
      const disp = new GrantedDispatcher(await conn.listTools(), { tools: ['web.*'] }, ctx);
      const paths = ['/feed/', '/', '/rss', '/rss.xml'];
      fake.always((req: any) => {
        const done = (req.body.messages ?? []).filter((m: any) => m.role === 'tool').length;
        if (done >= paths.length) return { text: 'The feed is gone.' };
        return {
          toolCalls: [
            { name: 'web.fetch', args: { url: `https://example.test${paths[done]}` } },
          ],
        };
      });
      const r = await runAgent(gw, {
        selector: { purpose: 'chat' },
        priority: 'event',
        system: 's',
        messages: [{ role: 'user', content: 'use the feed' }],
        dispatcher: disp,
      });
      const res = r.messages
        .filter((m) => m.role === 'tool')
        .map((m) => JSON.stringify(m.content));
      expect(res[0]).toContain('redirected_from');
      expect(res[0]).not.toContain('futile_target');
      expect(res[1]).not.toContain('redirected_from');
      expect(res[2]).not.toContain('futile_target');
      expect(res[3]).toContain('"futile_target":"example.test"');
      expect(res[3]).toContain('"misses":3');
      await conn.close();
    } finally {
      await fake.stop();
    }
  });
});

describe('the handler failure says where the run went (§37.3)', () => {
  let h: ServiceHarness;
  afterEach(async () => {
    await h?.cleanup();
  });

  /** Runs one handler to its end; the model's handler turns come from `turn`. */
  async function runHandler(budgets: string, turn: (calls: number) => unknown) {
    h = await bootService({ onboarded: true });
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.writeFileSync(
      path.join(h.dataDir, 'handlers', 'chatty.md'),
      `---\nname: chatty\ndescription: Everything.\ntools: [memory.query]\nbudgets:\n${budgets}---\n\nDo the thing.\n`,
    );
    h.fake.always((req) => {
      if (req.body.response_format) {
        return {
          text: JSON.stringify({
            summary: 'x',
            verdicts: [{ handler: 'chatty', matched: true, reason: 'sure' }],
          }),
        };
      }
      // Counted from the transcript, so a retried attempt starts over.
      const done = (req.body.messages ?? []).filter((m: any) => m.role === 'tool').length;
      return turn(done + 1) as never;
    });
    const submitted = h.service.intake.submit({
      type: 'webhook.x',
      source: 'http',
      payload: {},
    });
    await h.service.queue.drain(40_000);
    const run = h.service.repos.runs
      .forEvent(submitted.event.id)
      .find((r) => r.kind === 'handler')!;
    return { run, lastError: h.service.repos.events.get(submitted.event.id)?.last_error };
  }

  const call = { toolCalls: [{ name: 'memory.query', args: { query: 'again' } }] };

  it('appends the hotspot to the reported error; runs.error keeps the bare reason', async () => {
    const { run, lastError } = await runHandler('  max_turns: 2\n', () => call);
    expect(run.error).toBe('max_turns');
    expect(lastError).toContain(
      'chatty: stopped: max_turns — 2 of 2 tool calls were memory.query',
    );
  });

  it('reports a timeout as stopped: timeout, while runs.error keeps the loop text', async () => {
    const { run, lastError } = await runHandler('  timeout_s: 1\n', (n) =>
      n === 1 ? call : { text: 'late', delayMs: 1500 },
    );
    expect(run.error).toBe('timeout after 1s');
    expect(lastError).toContain(
      'chatty: stopped: timeout — 1 of 1 tool calls were memory.query',
    );
    expect(lastError).not.toContain('timeout after');
  }, 60_000);

  it('leaves a budget stop with no tool calls unchanged', async () => {
    const { run, lastError } = await runHandler('  timeout_s: 1\n', () => ({
      text: 'late',
      delayMs: 1500,
    }));
    expect(run.error).toBe('timeout after 1s');
    expect(lastError).toContain('chatty: timeout after 1s');
    expect(lastError).not.toContain('—');
  }, 60_000);
});
