import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelMessage, ToolSet } from 'ai';
import { FakeLlama, type RecordedRequest } from './fake-llama.js';
import { gatewayFor, RecordingDispatcher } from './model-stack.js';
import { bootService, type ServiceHarness } from './service-harness.js';
import { TurminderYamlSchema } from '../src/core/config-schemas.js';
import { DEFAULT_SETTINGS, resolveSettings } from '../src/core/config.js';
import {
  ELIDE_START_FRACTION,
  RESULT_SCALE_REFERENCE_TOKENS,
  TOOL_RESULT_MAX_CHARS_CEILING,
  TOOL_RESULT_OVERRIDE_CEILING,
  resultBudget,
} from '../src/core/result-budget.js';
import { runAgent } from '../src/model/agent-loop.js';
import type { DispatchCall, DispatchResult, ToolDispatcher } from '../src/model/dispatcher.js';
import type { ObservedContext, ObservedContextStore } from '../src/model/types.js';
import { budgeted } from '../src/tools/budget.js';
import type { ToolHandle } from '../src/tools/types.js';

/**
 * §20.12 — result budgets scale with the window. Each guard here names, in a
 * comment, the way it fails when the rule it guards is taken out.
 */

const defaults = {
  toolResultMaxChars: DEFAULT_SETTINGS.toolResultMaxChars,
  elideThresholdChars: DEFAULT_SETTINGS.elideThresholdChars,
};

/* ── the one pure function ──────────────────────────────────────────────── */

describe('resultBudget (§20.12)', () => {
  it('has App. A’s constants', () => {
    expect(RESULT_SCALE_REFERENCE_TOKENS).toBe(32_768);
    expect(TOOL_RESULT_MAX_CHARS_CEILING).toBe(32_000);
    expect(TOOL_RESULT_OVERRIDE_CEILING).toBe(120_000);
    expect(ELIDE_START_FRACTION).toBe(0.5);
  });

  // §20.12's table, plus the two windows it implies: a reference-sized one
  // and an absurd one, where only the ceilings hold the line.
  it.each([
    // W, k, cap, document tool (20k), stream, elision threshold, elision start
    [undefined, 1, 4000, 20_000, 1500, 2000, null],
    [32_768, 1, 4000, 20_000, 1500, 2000, 16_384],
    [65_536, 2, 8000, 40_000, 3500, 4000, 32_768],
    [192_000, 192_000 / 32_768, 23_400, 117_100, 11_200, 11_718, 96_000],
    [10_000_000, 10_000_000 / 32_768, 32_000, 120_000, 15_500, 610_351, 5_000_000],
  ])(
    'W = %s: k %s, cap %s, document tools %s, stream %s, threshold %s, start %s',
    (W, k, cap, doc, stream, threshold, start) => {
      const b = resultBudget(W, defaults);
      expect(b.k).toBe(k);
      expect(b.capChars).toBe(cap);
      expect(b.overrideChars(20_000)).toBe(doc);
      expect(b.codeStreamChars).toBe(stream);
      expect(b.elideThresholdChars).toBe(threshold);
      expect(b.elideStartTokens).toBe(start);
    },
  );

  it('rounds 5.86 the way the table does: 23,437.5 → 23,400 and 117,187.5 → 117,100', () => {
    const b = resultBudget(192_000, defaults);
    expect(b.k.toFixed(2)).toBe('5.86');
    expect(4000 * b.k).toBe(23_437.5);
    expect(b.capChars).toBe(23_400);
    expect(20_000 * b.k).toBe(117_187.5);
    expect(b.overrideChars(20_000)).toBe(117_100);
  });

  it('never scales below the reference: a small window is k = 1', () => {
    // Fails if `never below 1` goes: a 16k window would shrink the cap to 2000.
    expect(resultBudget(16_384, defaults).capChars).toBe(4000);
    expect(resultBudget(16_384, defaults).k).toBe(1);
  });

  it('is today’s behaviour to the character at k = 1, whatever the values', () => {
    // No rounding at k = 1: a configured 4050 and a declared 20,050 stay put.
    const b = resultBudget(undefined, { toolResultMaxChars: 4050, elideThresholdChars: 2010 });
    expect(b.capChars).toBe(4050);
    expect(b.overrideChars(20_050)).toBe(20_050);
    expect(b.elideThresholdChars).toBe(2010);
  });

  it('uses a hand-set cap and threshold as set, at every window', () => {
    // Fails if the hand-set flags are ignored: 192k would scale 4000 to 23,400.
    for (const W of [undefined, 32_768, 65_536, 192_000, 10_000_000]) {
      const b = resultBudget(W, {
        toolResultMaxChars: 4000,
        elideThresholdChars: 2000,
        toolResultMaxCharsSet: true,
        elideThresholdCharsSet: true,
      });
      expect(b.capChars).toBe(4000);
      expect(b.elideThresholdChars).toBe(2000);
      // The stream follows the cap it is given, hand-set or not.
      expect(b.codeStreamChars).toBe(1500);
    }
    // Overrides are a tool's declaration, not the person's: they still scale.
    expect(
      resultBudget(192_000, { ...defaults, toolResultMaxCharsSet: true }).overrideChars(20_000),
    ).toBe(117_100);
  });

  it('learns which values were set by hand from data_defaults', () => {
    const none = resolveSettings(TurminderYamlSchema.parse({ data_defaults: {} }));
    expect(none.toolResultMaxCharsSet).toBeUndefined();
    expect(none.elideThresholdCharsSet).toBeUndefined();
    // Set to the default value is still set by hand: someone chose it.
    const both = resolveSettings(
      TurminderYamlSchema.parse({
        data_defaults: { tool_result_max_chars: 4000, elide_threshold_chars: 2000 },
      }),
    );
    expect(both.toolResultMaxCharsSet).toBe(true);
    expect(both.elideThresholdCharsSet).toBe(true);
    expect(resultBudget(192_000, both).capChars).toBe(4000);
    expect(resultBudget(192_000, none).capChars).toBe(23_400);
  });

  it('holds the ceilings at an absurd window', () => {
    // Fails if either ceiling goes: 10M tokens would allow 1.2M-char results.
    const b = resultBudget(10_000_000, defaults);
    expect(b.capChars).toBe(32_000);
    expect(b.overrideChars(20_000)).toBe(120_000);
    expect(b.overrideChars(1_000_000)).toBe(120_000);
  });

  it('never sizes a stream below nothing, even for a tiny hand-set cap', () => {
    const b = resultBudget(192_000, {
      ...defaults,
      toolResultMaxChars: 500,
      toolResultMaxCharsSet: true,
    });
    expect(b.codeStreamChars).toBe(0);
  });
});

/* ── the hub's cap at the run's window ─────────────────────────────────── */

const listHandle = (output: unknown, opts: Partial<ToolHandle> = {}): ToolHandle => ({
  name: 'calendar.list_events',
  description: 'x',
  tier: 'ro',
  inputSchema: { type: 'object', properties: {} },
  source: 'calendar',
  call: async () => ({ ok: true, output }),
  ...opts,
});
const event = (i: number) => ({
  id: `evt-${i}`,
  summary: `Meeting number ${i} about the quarterly planning cycle`,
  start: '2026-12-12T09:00:00+01:00',
  end: '2026-12-12T10:00:00+01:00',
  location: 'Room 4',
});
const ctxAt = (runWindow?: number) => ({
  runId: null,
  eventId: null,
  ...(runWindow !== undefined ? { runWindow } : {}),
});

describe('the cap scales with the run (§20.3 at §20.12)', () => {
  const output = { events: Array.from({ length: 80 }, (_, i) => event(i)) };

  it('a list cut at k = 1 comes back whole at k = 5.86', async () => {
    const size = JSON.stringify(output).length;
    expect(size).toBeGreaterThan(4000);
    expect(size).toBeLessThan(23_400);

    const narrow = await budgeted(listHandle(output), 4000).call({}, ctxAt());
    const cut = narrow.output as { events: unknown[]; _truncated: Record<string, unknown> };
    expect(cut._truncated).toMatchObject({ field: 'events', total: 80 });
    expect(cut.events.length).toBeLessThan(80);
    expect(narrow.truncatedFrom).toBe(size);

    // Fails if the hub ignores `ctx.runWindow`: this would be cut like the above.
    const wide = await budgeted(listHandle(output), 4000).call({}, ctxAt(192_000));
    expect(wide.output).toBe(output);
    expect(wide.truncatedFrom).toBeUndefined();
    expect(wide.traceOutput).toBeUndefined();
  });

  it('a hand-set cap is used as set on a 192k run', async () => {
    const wrapped = budgeted(listHandle(output), {
      ...defaults,
      toolResultMaxCharsSet: true,
    });
    const r = await wrapped.call({}, ctxAt(192_000));
    expect((r.output as { _truncated?: unknown })._truncated).toBeTruthy();
    expect(JSON.stringify(r.output).length).toBeLessThanOrEqual(4000);
  });

  it('cuts at whole items, with the hint and truncated_from, at k > 1', async () => {
    const big = { events: Array.from({ length: 600 }, (_, i) => event(i)) };
    const r = await budgeted(listHandle(big), 4000).call({}, ctxAt(192_000));
    const out = r.output as { events: unknown[]; _truncated: Record<string, unknown> };
    const kept = out.events.length;
    expect(kept).toBeGreaterThan(80);
    expect(kept).toBeLessThan(600);
    expect(out._truncated).toEqual({
      field: 'events',
      kept,
      total: 600,
      hint: `${kept} of 600 events shown; narrow the call (a smaller window, max_results, a filter) to see the rest`,
    });
    // Whole items only, within the scaled cap, and one more would not fit.
    expect(out.events).toEqual(big.events.slice(0, kept));
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(23_400);
    expect(r.truncatedFrom).toBe(JSON.stringify(big).length);
    expect(r.traceOutput).toBe(big);
  });

  it('makes the nested cut, and says what it dropped, at k > 1', async () => {
    const sections = Array.from({ length: 4 }, (_, s) => ({
      name: `section ${s}`,
      tasks: Array.from({ length: 400 }, (_, i) => ({
        gid: `${s}-${i}`,
        name: `task ${i} `.repeat(4),
      })),
    }));
    const r = await budgeted(listHandle({ sections }), 4000).call({}, ctxAt(192_000));
    const out = r.output as {
      sections: { tasks: unknown[] }[];
      _truncated: { field: string; kept: number; dropped: unknown; hint: string };
    };
    expect(out.sections).toHaveLength(1);
    expect(out._truncated.field).toBe('sections.0.tasks');
    expect(out._truncated.dropped).toEqual({ field: 'sections', count: 3 });
    expect(out._truncated.hint).toMatch(/; 3 more sections not shown$/);
    expect(out._truncated.kept).toBe(out.sections[0]!.tasks.length);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(23_400);
  });

  it('gives an external tool the scaled cap and no override, even if one is claimed', async () => {
    const huge = { text: 'z'.repeat(200_000) };
    // An external handle never carries `maxResultChars` (connect.ts sets it on
    // bundled ones only); the cap it gets is the run's.
    const ext = listHandle(huge, { name: 'bulky.dump', source: 'bulky', external: true });
    const r = await budgeted(ext, 4000).call({}, ctxAt(192_000));
    expect((r.output as { excerpt: string }).excerpt).toHaveLength(23_400);
  });
});

/* ── the loop: one window per run ──────────────────────────────────────── */

function memoryStore(): ObservedContextStore & { entries: Map<string, ObservedContext> } {
  const entries = new Map<string, ObservedContext>();
  return {
    entries,
    get: (name) => entries.get(name) ?? null,
    set: (name, o) => void entries.set(name, o),
    delete: (name) => void entries.delete(name),
  };
}

/** The wire's request size in chars, divided the way §20.11's default ratio does. */
const honestUsage = (req: RecordedRequest) => ({
  usage: { prompt: Math.ceil(JSON.stringify(req.body).length / 3), completion: 5 },
});

/** Calls `t.read` `rounds` times, then answers. */
function readRounds(fake: FakeLlama, rounds: number, usage?: (r: RecordedRequest) => object) {
  let n = 0;
  fake.always((req) => {
    const u = usage ? usage(req) : {};
    if (req.body.tools && n < rounds) {
      n += 1;
      return { toolCalls: [{ name: 't.read', args: { q: String(n) } }], ...u };
    }
    return { text: 'done', ...u };
  });
}

/** Tool messages as the endpoint received them on the last call. */
const toolResults = (fake: FakeLlama) =>
  (fake.requests.at(-1)!.body.messages as { role: string; content: string }[])
    .filter((m) => m.role === 'tool')
    .map((m) => m.content);

describe('the run’s window is fixed when it starts (§20.12)', () => {
  let fake: FakeLlama;
  let url: string;
  beforeEach(async () => {
    fake = new FakeLlama();
    url = await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  it('every tool call carries the window the run started with', async () => {
    const observed = memoryStore();
    const gateway = gatewayFor(url, { contextSize: 192_000, observed });
    let n = 0;
    const dispatcher = new RecordingDispatcher({
      't.read': () => {
        n += 1;
        // The server says, mid-run, that its window is smaller. The budget
        // learns it (§20.11); the result budget must not move (§20.12).
        if (n === 1) observed.set('fake', { size: 65_536, configured: 192_000 });
        return { n };
      },
    });
    readRounds(fake, 3);
    const result = await runAgent(gateway, {
      selector: { purpose: 'chat' },
      priority: 'interactive',
      system: 's',
      messages: [{ role: 'user', content: 'go' }],
      dispatcher,
    });
    expect(result.stopReason).toBe('stop');
    expect(result.contextWindow).toBe(65_536);
    // Fails if the loop passes the per-turn window: the 2nd and 3rd say 65,536.
    expect(dispatcher.calls.map((c) => c.runWindow)).toEqual([192_000, 192_000, 192_000]);
  });

  it('an unknown window sends none, which is k = 1', async () => {
    const dispatcher = new RecordingDispatcher({ 't.read': () => ({}) });
    readRounds(fake, 1);
    await runAgent(gatewayFor(url), {
      selector: { purpose: 'chat' },
      priority: 'interactive',
      system: 's',
      messages: [{ role: 'user', content: 'go' }],
      dispatcher,
    });
    expect(dispatcher.calls).toHaveLength(1);
    expect(dispatcher.calls[0]!).not.toHaveProperty('runWindow');
  });
});

describe('elision waits for half the window (§20.4 at §20.12)', () => {
  let fake: FakeLlama;
  let url: string;
  beforeEach(async () => {
    fake = new FakeLlama();
    url = await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  const elision = { thresholdChars: 2000, afterTurns: 2 };
  const run = (
    contextSize: number | undefined,
    result: () => unknown,
    opening = 'go',
    rounds = 5,
    usage?: (r: RecordedRequest) => object,
  ) => {
    readRounds(fake, rounds, usage);
    return runAgent(gatewayFor(url, contextSize ? { contextSize } : {}), {
      selector: { purpose: 'chat' },
      priority: 'interactive',
      system: 's',
      messages: [{ role: 'user', content: opening }],
      dispatcher: new RecordingDispatcher({ 't.read': result }),
      elision,
      budgets: { maxTurns: 20, maxTokens: 10_000_000 },
    });
  };
  const big = (c: string, n: number) => ({ body: c.repeat(n) });

  it('elides nothing on a known window while the prompt is under half of it', async () => {
    // Fails if the gate goes: 15k-char results are over even the scaled threshold.
    await run(192_000, () => big('a', 15_000), 'go', 5, honestUsage);
    const results = toolResults(fake);
    expect(results).toHaveLength(5);
    expect(results.join('\n')).not.toContain('[[elided:');
  });

  it('elides, at the scaled threshold, once the prompt is past the line', async () => {
    // An opening message worth ~100k tokens: past 96,000 from the first call.
    const opening = 'u'.repeat(300_000);
    let n = 0;
    // Alternate a 15k result (over 11,718) and a 5k one (over 2000, under 11,718).
    await run(192_000, () => big('b', ++n % 2 ? 15_000 : 5_000), opening, 5, honestUsage);
    const results = toolResults(fake);
    const elided = results.filter((r) => r.includes('[[elided:'));
    expect(elided.length).toBeGreaterThan(0);
    // Fails if the threshold is not scaled: the 5k results would go too.
    for (const r of results) {
      if (r.includes('[[elided:')) expect(r).toMatch(/15\d{3} chars/);
    }
    const whole5k = results.filter(
      (r) => (JSON.parse(r) as { body?: string }).body?.length === 5000,
    );
    expect(whole5k).toHaveLength(2);
  });

  it('on an unknown window elides as it always did: no waiting, threshold 2000', async () => {
    await run(undefined, () => big('c', 3000));
    const results = toolResults(fake);
    expect(results.filter((r) => r.startsWith('"[[elided:')).length).toBe(3);
    expect(results.slice(-2).every((r) => r.includes('ccccc'))).toBe(true);
  });

  it('stays on once started, even when the estimate falls back under the line', async () => {
    // The first call's estimate is the whole request (~100k tokens): the line
    // is crossed. After it the fake reports 10-token prompts, so the estimate
    // falls far below. Fails without the latch: nothing would be elided,
    // because no result is old enough on the one turn that was over the line.
    await run(192_000, () => big('d', 15_000), 'u'.repeat(300_000), 5);
    const results = toolResults(fake);
    expect(results.filter((r) => r.startsWith('"[[elided:')).length).toBe(3);
  });
});

/* ── prefix stability at k > 1 ─────────────────────────────────────────── */

/** The real hub cap behind a dispatcher, so the run's window reaches it. */
class HubDispatcher implements ToolDispatcher {
  readonly inner: RecordingDispatcher;
  constructor(private readonly output: () => unknown) {
    this.inner = new RecordingDispatcher({ 't.read': output });
  }
  toolSet(): ToolSet {
    return this.inner.toolSet();
  }
  async dispatch(call: DispatchCall): Promise<DispatchResult> {
    const handle = budgeted(listHandle(this.output()), 4000);
    const r = await handle.call(call.args, {
      runId: null,
      eventId: null,
      ...(call.runWindow !== undefined ? { runWindow: call.runWindow } : {}),
    });
    return { ...r };
  }
}

describe('the prefix holds at k > 1 (§20.5, §20.12)', () => {
  let fake: FakeLlama;
  let url: string;
  beforeEach(async () => {
    fake = new FakeLlama();
    url = await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  const listing = () => ({ events: Array.from({ length: 80 }, (_, i) => event(i)) });
  const go = (contextSize?: number) => {
    readRounds(fake, 4, honestUsage);
    return runAgent(gatewayFor(url, contextSize ? { contextSize } : {}), {
      selector: { purpose: 'chat' },
      priority: 'interactive',
      system: 's',
      messages: [{ role: 'user', content: 'go' }],
      dispatcher: new HubDispatcher(listing),
      elision: { thresholdChars: 2000, afterTurns: 2 },
    });
  };

  it('every request only appends to the one before it, with whole results', async () => {
    await go(192_000);
    const sent = fake.requests
      .filter((r) => r.path.endsWith('/chat/completions'))
      .map((r) => r.body.messages as ModelMessage[]);
    expect(sent.length).toBe(5);
    // Fails if anything already in the transcript is re-cut or elided mid-run.
    for (let i = 1; i < sent.length; i += 1) {
      expect(sent[i]!.slice(0, sent[i - 1]!.length)).toEqual(sent[i - 1]);
    }
    const results = toolResults(fake);
    expect(results).toHaveLength(4);
    expect(results.every((r) => !r.includes('_truncated') && !r.includes('[[elided:'))).toBe(
      true,
    );
  });

  it('the same run with no window is cut and elided, as before', async () => {
    await go(undefined);
    const results = toolResults(fake);
    expect(results.filter((r) => r.startsWith('"[[elided:')).length).toBe(2);
    expect(results.slice(-2).every((r) => r.includes('"_truncated"'))).toBe(true);
  });
});

/* ── the exit scenario ─────────────────────────────────────────────────── */

describe('exit: a tool-heavy chat run at 192k, and the same at 32k (§20.12)', () => {
  let h: ServiceHarness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  /** Four large pages through `web.fetch`, the real hub and the real loop. */
  const scenario = async (
    window: number | null,
    pageChars: number,
    reported?: (req: RecordedRequest, n: number) => number,
  ) => {
    const page = 'p'.repeat(pageChars);
    const fetchImpl = (async (u: any) => {
      if (String(u).includes('example.test')) {
        return new Response(page, { headers: { 'content-type': 'text/plain' } });
      }
      return globalThis.fetch(u);
    }) as unknown as typeof globalThis.fetch;
    h = await bootService({
      onboarded: true,
      watchFiles: false,
      fetch: fetchImpl,
      contextSize: window,
    });
    let calls = 0;
    h.fake.always((req) => {
      const usage = reported ? { usage: { prompt: reported(req, calls), completion: 5 } } : {};
      if (req.body.tools && calls < 4) {
        calls += 1;
        return {
          toolCalls: [{ name: 'web.fetch', args: { url: `http://example.test/${calls}` } }],
          ...usage,
        };
      }
      return { text: 'Read them all.', ...usage };
    });
    h.service.chat.send({ text: 'read four pages' });
    await h.service.queue.drain();
    const chats = h.fake.requests.filter((r) => r.body.tools);
    return {
      chats,
      results: (chats.at(-1)!.body.messages as { role: string; content: string }[])
        .filter((m) => m.role === 'tool')
        .map((m) => m.content),
    };
  };

  it('at k = 1 the run shows _truncated results and elision markers', async () => {
    const { results } = await scenario(null, 30_000);
    expect(results).toHaveLength(4);
    expect(results.some((r) => r.includes('"_truncated":true'))).toBe(true);
    expect(results.some((r) => r.startsWith('"[[elided:'))).toBe(true);
  });

  it('at 192k it shows neither until the window is half used', async () => {
    const below = await scenario(192_000, 30_000, (req) =>
      Math.ceil(JSON.stringify(req.body).length / 3),
    );
    expect(below.results).toHaveLength(4);
    expect(below.results.join('\n')).not.toContain('_truncated');
    expect(below.results.join('\n')).not.toContain('[[elided:');
    await h!.cleanup();

    // The same run, with the endpoint reporting a prompt past 96,000 tokens
    // from the third call on: the older pages go, the newer stay.
    const past = await scenario(192_000, 30_000, (_req, n) => (n >= 2 ? 97_000 : 1000));
    expect(past.results.join('\n')).not.toContain('_truncated');
    expect(past.results.filter((r) => r.startsWith('"[[elided:')).length).toBeGreaterThan(0);
    expect(past.results.at(-1)).toContain('ppppp');
  });

  it('at 32k it is the unknown-window run, except that elision waits', async () => {
    const unknown = await scenario(null, 3000);
    await h!.cleanup();
    const small = await scenario(32_768, 3000);
    // Same calls, same results — the cap is 4000 at both — but no markers.
    expect(small.chats.length).toBe(unknown.chats.length);
    expect(unknown.results.some((r) => r.startsWith('"[[elided:'))).toBe(true);
    expect(small.results.some((r) => r.startsWith('"[[elided:'))).toBe(false);
    for (let i = 0; i < unknown.results.length; i += 1) {
      if (!unknown.results[i]!.startsWith('"[[elided:')) {
        expect(small.results[i]).toBe(unknown.results[i]);
      }
    }
    // And the first request is the same request, message for message.
    expect(small.chats[0]!.body.messages).toEqual(unknown.chats[0]!.body.messages);
  });
});
