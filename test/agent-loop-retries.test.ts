import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeLlama } from './fake-llama.js';
import { gatewayFor, RecordingDispatcher } from './model-stack.js';
import { bootService, type ServiceHarness } from './service-harness.js';
import { ModelsYamlSchema } from '../src/core/config-schemas.js';
import { runAgent, runRecord } from '../src/model/agent-loop.js';
import { ModelGateway } from '../src/model/gateway.js';
import { ModelRouter } from '../src/model/router.js';
import { InferenceScheduler } from '../src/model/scheduler.js';
import type { DispatchCall, DispatchResult } from '../src/model/dispatcher.js';
import { MemoryTraceSink } from '../src/model/types.js';
import { suggestTitle } from '../src/chat/title.js';
import { readForward } from '../src/memory/distill.js';
import { cutNewestRound } from '../src/model/elide.js';
import type { ModelMessage } from 'ai';
import { harness as eventHarness } from './event-core.js';
import { IngressAgent } from '../src/ingress/agent.js';
import type { LoadedHandler } from '../src/exec/handlers.js';
import type { Turn } from '../src/db/repos/conversations.js';

/**
 * §35.6 — corrective retries do not spend the run's turns, a run with no
 * usable answer says why, and the loop's smaller honesty fixes around them.
 */

const base = {
  selector: { purpose: 'chat' as const },
  priority: 'event' as const,
  system: 'system prompt',
  messages: [{ role: 'user' as const, content: 'classify this' }],
};

const errors = (trace: MemoryTraceSink, message: string) =>
  (trace.ofKind('error') as any[]).filter((r) => r.message === message);

function windowGateway(baseUrl: string, contextSize: number): ModelGateway {
  const router = new ModelRouter(
    ModelsYamlSchema.parse({
      endpoints: [
        {
          name: 'fake',
          url: baseUrl,
          classes: ['fast', 'best'],
          caps: ['json', 'tools'],
          context_size: contextSize,
        },
      ],
    }),
  );
  return new ModelGateway(router, new InferenceScheduler(1));
}

describe('corrective retries do not spend the run (§35.6.1–2)', () => {
  let fake: FakeLlama;
  let url: string;

  beforeEach(async () => {
    fake = new FakeLlama();
    url = await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  it('gives a one-turn run whose first answer is cut off its second attempt', async () => {
    const gw = windowGateway(url, 32768);
    fake.script(
      {
        text: '{"summary": "an ev',
        finishReason: 'length',
        usage: { prompt: 10, completion: 900 },
      },
      { text: '{"summary": "an event"}' },
    );
    const trace = new MemoryTraceSink();
    const r = await runAgent(gw, {
      ...base,
      trace,
      budgets: { maxTurns: 1, maxTokens: 1_000_000 },
    });

    expect(r.stopReason).toBe('stop');
    expect(r.text).toBe('{"summary": "an event"}');
    expect(r.turns).toBe(1);
    expect(fake.requests.filter((q) => q.path.endsWith('/chat/completions'))).toHaveLength(2);
    expect(errors(trace, 'output_cut').map((e) => e.outcome)).toEqual(['retried']);
  });

  it('a one-turn run cut off twice ends output_cut, never max_turns', async () => {
    const gw = windowGateway(url, 32768);
    const cut = { text: '{"summ', finishReason: 'length' };
    fake.script(cut, cut);
    const r = await runAgent(gw, { ...base, budgets: { maxTurns: 1, maxTokens: 1_000_000 } });
    expect(r.stopReason).toBe('output_cut');
    expect(r.text).toBe('');
  });

  it('gives a one-turn run its marker retry', async () => {
    const gw = gatewayFor(url);
    fake.script({ text: '(used tools: files.append)' }, { text: 'Clean answer.' });
    const r = await runAgent(gw, { ...base, budgets: { maxTurns: 1 } });
    expect(r.stopReason).toBe('stop');
    expect(r.text).toBe('Clean answer.');
    expect(r.turns).toBe(1);
  });

  it('ends marker_rejected when the guard rejects the last allowed attempt and nothing is left', async () => {
    const gw = gatewayFor(url);
    fake.always({ text: '[[used tools: files.append]]' });
    const trace = new MemoryTraceSink();
    const r = await runAgent(gw, { ...base, trace, budgets: { maxTurns: 1 } });

    expect(r.stopReason).toBe('marker_rejected');
    expect(r.error).toBe('reserved marker rejected');
    expect(r.text).toBe('');
    expect(fake.requests.filter((q) => q.path.endsWith('/chat/completions'))).toHaveLength(2);
    expect(errors(trace, 'reserved_marker_in_output').map((e) => e.outcome)).toEqual([
      'retried',
      'stripped',
    ]);
    expect(runRecord(r)).toMatchObject({
      outcome: 'failed',
      reason: 'reserved marker rejected',
    });
  });

  it('still delivers a stripped repeat offence that has something left to say', async () => {
    const gw = gatewayFor(url);
    fake.always({ text: '[[used tools: files.append]] Added it.' });
    const r = await runAgent(gw, { ...base, budgets: { maxTurns: 1 } });
    expect(r.stopReason).toBe('stop');
    expect(r.text).toBe('Added it.');
  });

  it('gives a one-turn run its malformed-call retry', async () => {
    const gw = gatewayFor(url);
    fake.script(
      { toolCalls: [{ name: 'lookup', args: '{not json' }] },
      { text: 'Answered without it.' },
    );
    const disp = new RecordingDispatcher({ lookup: () => ({ v: 1 }) });
    const r = await runAgent(gw, { ...base, dispatcher: disp, budgets: { maxTurns: 1 } });
    expect(r.stopReason).toBe('stop');
    expect(r.text).toBe('Answered without it.');
    expect(r.turns).toBe(1);
    expect(disp.calls).toHaveLength(0);
  });

  it('ends malformed_call when the last allowed attempt is malformed too', async () => {
    const gw = gatewayFor(url);
    fake.always({ toolCalls: [{ name: 'lookup', args: '{not json' }] });
    const disp = new RecordingDispatcher({ lookup: () => ({ v: 1 }) });
    const r = await runAgent(gw, { ...base, dispatcher: disp, budgets: { maxTurns: 5 } });
    expect(r.stopReason).toBe('malformed_call');
    expect(r.error).toBe('malformed tool call');
    // One retry, then the stop — not five turns of the same note.
    expect(fake.requests.filter((q) => q.path.endsWith('/chat/completions'))).toHaveLength(2);
    expect(runRecord(r)).toMatchObject({ outcome: 'failed', reason: 'malformed tool call' });
  });

  it('restores the malformed-call budget after a clean response', async () => {
    const gw = gatewayFor(url);
    const broken = { toolCalls: [{ name: 'lookup', args: '{not json' }] };
    fake.script(broken, { toolCalls: [{ name: 'lookup', args: { q: 'a' } }] }, broken, {
      text: 'done',
    });
    const disp = new RecordingDispatcher({ lookup: () => ({ v: 1 }) });
    const r = await runAgent(gw, { ...base, dispatcher: disp, budgets: { maxTurns: 5 } });
    expect(r.stopReason).toBe('stop');
    expect(r.text).toBe('done');
    // Two retried calls refunded; the tool turn and the answer counted.
    expect(r.turns).toBe(2);
  });

  it('runs the valid calls of a mixed response, and that turn counts', async () => {
    const gw = gatewayFor(url);
    fake.script(
      {
        toolCalls: [
          { name: 'lookup', args: { q: 'a' } },
          { name: 'lookup', args: '{not json' },
        ],
      },
      { text: 'done' },
    );
    const disp = new RecordingDispatcher({ lookup: () => ({ v: 1 }) });
    const r = await runAgent(gw, { ...base, dispatcher: disp, budgets: { maxTurns: 1 } });
    expect(disp.calls).toHaveLength(1);
    // The first turn did real work, so a one-turn budget is spent by it.
    expect(r.stopReason).toBe('max_turns');
  });
});

describe('a cached repeat is still the same call (§35.6.3)', () => {
  let fake: FakeLlama;

  beforeEach(async () => {
    fake = new FakeLlama();
    await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  /** Redacts like `setup.*` does (App. F.9), and declares bulk content and emptiness. */
  class RedactingDispatcher extends RecordingDispatcher {
    override async dispatch(call: DispatchCall): Promise<DispatchResult> {
      const r = await super.dispatch(call);
      return {
        ...r,
        traceArgs: { ...(call.args as object), secret: '[redacted]' },
        bulkArgs: ['content'],
        empty: true,
      };
    }
  }

  it('writes redacted args to the trace all four times, and keeps bulk and emptiness', async () => {
    const gw = gatewayFor(fake.baseUrl + '/v1');
    const args = { q: 'same', secret: 'hunter2-sentinel', content: 'body text' };
    const call = { toolCalls: [{ name: 'store', args }] };
    fake.script(call, call, call, call, { text: 'done' });
    const disp = new RedactingDispatcher(
      { store: () => ({ stored: false }) },
      {
        schema: {
          store: {
            type: 'object',
            properties: {
              q: { type: 'string' },
              secret: { type: 'string' },
              content: { type: 'string' },
            },
          },
        },
      },
    );
    const trace = new MemoryTraceSink();
    const r = await runAgent(gw, {
      ...base,
      dispatcher: disp,
      trace,
      futileThreshold: 4,
      budgets: { maxTurns: 10 },
    });

    expect(r.stopReason).toBe('stop');
    // The fourth was answered from the cache.
    expect(disp.calls).toHaveLength(3);
    const rows = trace.ofKind('tool_call') as any[];
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row.args.secret).toBe('[redacted]');
    expect(JSON.stringify(trace.rows)).not.toContain('hunter2-sentinel');
    // `empty` rode along: the cached fourth extends the streak to 4.
    expect(rows[3].futile_streak).toBe(4);
    // `bulkArgs` rode along: the fourth call's content is stubbed too.
    const last = JSON.stringify(fake.requests.at(-1)!.body.messages);
    expect(last.split('body text').length - 1).toBe(0);
    // Nothing new happened on the cached call.
    expect(r.calls.every((c) => c.effect === undefined)).toBe(true);
  });
});

describe('a mid-stream endpoint error salvages (§35.6.6)', () => {
  let fake: FakeLlama;

  beforeEach(async () => {
    fake = new FakeLlama();
    await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  it('keeps the text already streamed when the endpoint drops mid-answer', async () => {
    const gw = gatewayFor(fake.baseUrl + '/v1');
    // Every attempt drops, the gateway's own transport retry included.
    fake.always({ text: 'The first half of the answer', dropAfterText: true });
    const r = await runAgent(gw, { ...base, onDelta: () => {} });
    expect(r.stopReason).toBe('error');
    expect(r.text).toBe('The first half of the answer');
    expect(r.assistantText).toBe('The first half of the answer');
  });

  it('salvages nothing twice: a failure after a settled turn adds no text', async () => {
    const gw = gatewayFor(fake.baseUrl + '/v1');
    fake.script({ text: 'Looking it up.', toolCalls: [{ name: 'lookup', args: { q: 'a' } }] });
    fake.always({ errorStatus: 500 });
    const disp = new RecordingDispatcher({ lookup: () => ({ v: 1 }) });
    const r = await runAgent(gw, { ...base, dispatcher: disp, onDelta: () => {} });
    expect(r.stopReason).toBe('error');
    expect(r.assistantText).toBe('Looking it up.');
  });
});

describe('a run already stopped makes no call (§35.6.5)', () => {
  let fake: FakeLlama;

  beforeEach(async () => {
    fake = new FakeLlama();
    await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  it('ends aborted before its first model call', async () => {
    const gw = gatewayFor(fake.baseUrl + '/v1');
    const stop = new AbortController();
    stop.abort(new Error('stopped_by_user'));
    const r = await runAgent(gw, { ...base, abortSignal: stop.signal });
    expect(r.stopReason).toBe('aborted');
    expect(r.turns).toBe(0);
    expect(fake.requests.filter((q) => q.path.endsWith('/chat/completions'))).toHaveLength(0);
  });
});

describe('callers that parse check before parsing (§35.6.2)', () => {
  let h: ServiceHarness;
  afterEach(async () => {
    await h?.cleanup();
  });

  it('distill with empty output fails no_output, never "Unexpected end of JSON input"', async () => {
    h = await bootService({ onboarded: true });
    h.fake.always({ text: 'Understood.' });
    const first = h.service.chat.send({ text: 'I only drink espresso' });
    await h.service.queue.drain();

    h.fake.always({ text: '' });
    h.service.chat.close(first.conversationId);
    await h.service.queue.drain();

    const closed = h.service.repos.events
      .recent({ limit: 10 })
      .find((e) => e.type === 'system.conversation_closed')!;
    const run = h.service.repos.runs.forEvent(closed.id).find((r) => r.kind === 'distill')!;
    expect(run.status).toBe('failed');
    expect(run.error).toBe('no_output: stop');
    const rows = JSON.stringify(h.service.repos.trace.forRun(run.id));
    expect(rows).not.toContain('Unexpected end of JSON input');
  });

  it('a title call with no usable answer returns no title and does not throw', async () => {
    const fake = new FakeLlama();
    const gw = gatewayFor(await fake.startV1());
    try {
      // Empty twice: the silent-turn nudge (§20.10) gets nothing either.
      fake.always({ text: '' });
      const r = await suggestTitle(gw, { userText: 'hi', assistantText: 'hello' });
      expect(r.title).toBeNull();
      // The run itself happened and is accounted for — it is not a thrown parse.
      expect(r.turns).toBe(1);
    } finally {
      await fake.stop();
    }
  });
});

describe('distillation reads forward (§35.5.3)', () => {
  const turn = (i: number, chars: number): Turn => ({
    seq: i + 1,
    conversation_id: 'c',
    role: 'user',
    text: 'x'.repeat(chars),
    contextText: 'x'.repeat(chars),
    toolsUsed: [],
    attachments: [],
    event_id: null,
    run_id: null,
    created_at: '2026-11-27T10:00:00.000Z',
  });

  it('counts the display text distillation sends, not the context text', () => {
    const t = { ...turn(0, 10), text: 'x'.repeat(5994), contextText: 'short' };
    // 6000 chars = 2000 tokens against a budget of 1500: alone, so still read…
    expect(readForward([t, turn(1, 10)], 3000)).toHaveLength(1);
  });

  it('sends a turn larger than the whole budget as a marked excerpt cut to it', () => {
    const huge = turn(0, 90_000);
    const [read] = readForward([huge, turn(1, 10)], 8000);
    expect(read!.created_at).toBe(huge.created_at);
    expect(read!.text).toMatch(/\n…\[truncated, \d+ more chars\]$/);
    // Within the budget: 4000 tokens at 3 chars, line prefix included.
    expect(`user: ${read!.text}`.length).toBeLessThanOrEqual(12_000);
  });

  it('takes the oldest turns first, at most 200', () => {
    const pending = Array.from({ length: 250 }, (_, i) => turn(i, 10));
    const read = readForward(pending, undefined);
    expect(read).toHaveLength(200);
    expect(read[0]).toBe(pending[0]);
    expect(read.at(-1)).toBe(pending[199]);
  });

  it('stops at the token budget, floor(W × 0.5), and always reads one', () => {
    // Counted over what distillation sends, `user: <text>`: 6 + 2994 chars =
    // 1000 tokens a row; W 8000 → budget 4000 → four rows.
    const pending = Array.from({ length: 10 }, (_, i) => turn(i, 2994));
    expect(readForward(pending, 8000)).toHaveLength(4);
    // One character more a row and the fourth no longer fits.
    expect(
      readForward(
        Array.from({ length: 10 }, (_, i) => turn(i, 2995)),
        8000,
      ),
    ).toHaveLength(3);
    // One enormous first row is still read, so the pass moves forward.
    expect(readForward([turn(0, 90_000), turn(1, 10)], 8000)).toHaveLength(1);
  });
});

describe('a stopped run leaves its mark (§35.6.5)', () => {
  let h: ServiceHarness;
  afterEach(async () => {
    await h?.cleanup();
  });

  /**
   * Holds the run in memory recall — its first `await`, before any model
   * call — until the test lets it go.
   */
  function holdRecall(harness: ServiceHarness): {
    entered: Promise<void>;
    release: () => void;
  } {
    const rag = harness.service.rag;
    const original = rag.retrieve.bind(rag);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    rag.retrieve = async (...args: Parameters<typeof rag.retrieve>) => {
      enter();
      await gate;
      return original(...args);
    };
    return { entered, release };
  }

  it('a Stop during recall ends the run before its first model call', async () => {
    h = await bootService({ onboarded: true });
    h.fake.always({ text: 'too late to matter' });
    const hold = holdRecall(h);
    const sent = h.service.chat.send({ text: 'hello?' });
    await hold.entered;

    // Registered before the first await: the Stop finds the run.
    const stopped = h.service.chatStops.stop(sent.conversationId);
    expect(stopped?.runId).toBeTruthy();
    hold.release();
    await h.service.queue.drain();

    expect(h.fake.requests.filter((r) => r.path.endsWith('/chat/completions'))).toHaveLength(0);
    const run = h.service.repos.runs.get(stopped!.runId)!;
    expect(run.status).toBe('failed');
    expect(run.error).toBe('stopped_by_user');
    const turns = h.service.repos.conversations.history(sent.conversationId);
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(turns[1]!.text).toBe('');
    expect(turns[1]!.record).toMatchObject({ outcome: 'stopped', effects: [], used: [] });
  });

  it('Stop before any output, then a new message: the second run sees the stopped record', async () => {
    h = await bootService({ onboarded: true });
    h.fake.always({ text: 'too late to matter' });
    const hold = holdRecall(h);
    const sent = h.service.chat.send({ text: 'what is the weather?' });
    await hold.entered;
    h.service.chatStops.stop(sent.conversationId);
    hold.release();
    await h.service.queue.drain();

    h.fake.always({ text: 'Never mind that — here is the news.' });
    h.service.chat.send({ conversationId: sent.conversationId, text: 'actually, the news' });
    await h.service.queue.drain();

    const messages = h.fake.requests.at(-1)!.body.messages as {
      role: string;
      content: string;
    }[];
    const assistant = messages.filter((m) => m.role === 'assistant').map((m) => m.content);
    expect(assistant).toEqual(['[[run: stopped by the user]]']);
    // The abandoned question is followed by its record, not left open.
    const texts = messages.map((m) => m.content);
    expect(texts.indexOf('[[run: stopped by the user]]')).toBe(
      texts.indexOf('what is the weather?') + 1,
    );
  });
});

describe('an external tool streaks under its server (§35.2.5)', () => {
  let fake: FakeLlama;

  beforeEach(async () => {
    fake = new FakeLlama();
    await fake.startV1();
  });
  afterEach(async () => {
    await fake.stop();
  });

  /** Three differently named bare tools, all empty; `source` as the dispatcher would set it. */
  function emptyTools(source?: string): RecordingDispatcher {
    const disp = new RecordingDispatcher({
      find_prices: () => ({ results: [] }),
      search_areas: () => ({ results: [] }),
      list_zones: () => ({ results: [] }),
    });
    const inner = disp.dispatch.bind(disp);
    disp.dispatch = async (call) => ({
      ...(await inner(call)),
      empty: true,
      ...(source ? { source } : {}),
    });
    return disp;
  }

  const script = () =>
    fake.script(
      { toolCalls: [{ name: 'find_prices', args: { q: 'a' } }] },
      { toolCalls: [{ name: 'search_areas', args: { q: 'b' } }] },
      { toolCalls: [{ name: 'list_zones', args: { q: 'c' } }] },
      { text: 'Nothing found.' },
    );

  it('three empty results from three tools of one server form one streak named for it', async () => {
    script();
    const trace = new MemoryTraceSink();
    await runAgent(gatewayFor(fake.baseUrl + '/v1'), {
      ...base,
      dispatcher: emptyTools('pricefeed'),
      trace,
      budgets: { maxTurns: 10 },
    });
    const rows = trace.ofKind('tool_call') as any[];
    expect(rows.map((r) => r.futile_streak)).toEqual([undefined, undefined, 3]);
    const third = JSON.stringify(fake.requests.at(-1)!.body.messages);
    expect(third).toContain('3 pricefeed.* calls in a row have returned nothing');
  });

  it('without a source, each bare name is its own namespace, as before', async () => {
    script();
    const trace = new MemoryTraceSink();
    await runAgent(gatewayFor(fake.baseUrl + '/v1'), {
      ...base,
      dispatcher: emptyTools(),
      trace,
      budgets: { maxTurns: 10 },
    });
    const rows = trace.ofKind('tool_call') as any[];
    expect(rows.every((r) => r.futile_streak === undefined)).toBe(true);
  });
});

describe('distillation passes read forward and keep their place (§35.5.3)', () => {
  let h: ServiceHarness;
  afterEach(async () => {
    await h?.cleanup();
  });

  const DISTILLED = JSON.stringify({ title: 'Long talk', memories: [] });
  const isDistill = (r: { body: Record<string, any> }) =>
    JSON.stringify(r.body.messages ?? []).includes('A conversation has come to a rest');
  /** Which seeded turns a distillation request carried, by their `turn N ` tags. */
  const tagsIn = (r: { body: Record<string, any> }) =>
    [...JSON.stringify(r.body.messages).matchAll(/turn (\d+) /g)].map((m) => Number(m[1]));

  /**
   * Twelve ~3000-token turns: against the harness's 32768-token window the
   * budget is 16384, so a batch holds five. Spaced a few ms apart so every
   * turn has its own `created_at`, the mark's unit.
   */
  async function seed(harness: ServiceHarness): Promise<string> {
    const c = harness.service.repos.conversations.create({});
    for (let i = 0; i < 12; i++) {
      harness.service.repos.conversations.addTurn({
        conversationId: c.id,
        role: 'user',
        text: `turn ${i} ${'x'.repeat(9000)}`,
      });
      await new Promise((r) => setTimeout(r, 3));
    }
    return c.id;
  }

  /** What `distillIdle` does for one conversation, without the idle clock. */
  function sweep(harness: ServiceHarness, id: string): void {
    const c = harness.service.repos.conversations.get(id)!;
    harness.service.repos.conversations.markDistilled(id);
    harness.service.intake.submit({
      type: 'system.conversation_idle',
      source: 'system',
      // `distillIdle`'s key, exactly (§35.5.3, App. B).
      serialization_key: `distill:${id}`,
      payload: { conversation_id: id, turn_count: 12, since: c.distilled_at },
    });
  }

  it('reads an open conversation oldest-first across sweeps, skipping nothing, twice nothing', async () => {
    h = await bootService({ onboarded: true });
    h.fake.always({ text: DISTILLED });
    const id = await seed(h);
    const turns = h.service.repos.conversations.allTurns(id);

    sweep(h, id);
    await h.service.queue.drain();
    expect(h.service.repos.conversations.get(id)!.distilled_at).toBe(turns[4]!.created_at);
    sweep(h, id);
    await h.service.queue.drain();
    expect(h.service.repos.conversations.get(id)!.distilled_at).toBe(turns[9]!.created_at);
    sweep(h, id);
    await h.service.queue.drain();

    const read = h.fake.requests.filter(isDistill).map(tagsIn);
    expect(read).toEqual([
      [0, 1, 2, 3, 4],
      [5, 6, 7, 8, 9],
      [10, 11],
    ]);
    // Read to the end: the last sweep leaves the claim it made.
    const c = h.service.repos.conversations.get(id)!;
    expect(c.distilled_at).toBe(c.last_activity_at);
  });

  it('finishes a closed conversation in one pass, batch after batch', async () => {
    h = await bootService({ onboarded: true });
    h.fake.always({ text: DISTILLED });
    const id = await seed(h);
    h.service.chat.close(id);
    await h.service.queue.drain();

    expect(h.fake.requests.filter(isDistill).map(tagsIn)).toEqual([
      [0, 1, 2, 3, 4],
      [5, 6, 7, 8, 9],
      [10, 11],
    ]);
    const c = h.service.repos.conversations.get(id)!;
    expect(c.distilled_at).toBe(c.last_activity_at);
    const runs = h.service.repos.runs.forEvent(
      h.service.repos.events
        .recent({ limit: 10 })
        .find((e) => e.type === 'system.conversation_closed')!.id,
    );
    expect(runs.filter((r) => r.kind === 'distill').map((r) => r.status)).toEqual([
      'done',
      'done',
      'done',
    ]);
  });

  it('a turn written during a closed single-batch pass is read by the next pass', async () => {
    h = await bootService({ onboarded: true });
    const c = h.service.repos.conversations.create({});
    h.service.repos.conversations.addTurn({
      conversationId: c.id,
      role: 'user',
      text: 'turn 0 hi',
    });
    let wrote = false;
    h.fake.always((req) => {
      if (!isDistill(req)) return { text: 'ok' };
      if (!wrote) {
        wrote = true;
        // The user writes while the model is distilling: this reopens it.
        h.service.chat.send({ conversationId: c.id, text: 'turn 1 a late thought' });
      }
      return { text: DISTILLED };
    });
    h.service.chat.close(c.id);
    await h.service.queue.drain();

    const late = h.service.repos.conversations
      .allTurns(c.id)
      .find((t) => t.text.startsWith('turn 1 '))!;
    expect(h.service.repos.conversations.get(c.id)!.distilled_at! < late.created_at).toBe(true);
    sweep(h, c.id);
    await h.service.queue.drain();
    const read = h.fake.requests.filter(isDistill).map(tagsIn);
    expect(read).toEqual([[0], [1]]);
  });

  it('a batched closed pass marks the start-of-pass snapshot, not the live column', async () => {
    h = await bootService({ onboarded: true });
    let distills = 0;
    const id = await seed(h);
    h.fake.always((req) => {
      if (!isDistill(req)) return { text: 'ok' };
      distills += 1;
      if (distills === 2) h.service.chat.send({ conversationId: id, text: 'turn 12 late' });
      return { text: DISTILLED };
    });
    h.service.chat.close(id);
    await h.service.queue.drain();
    const late = h.service.repos.conversations
      .allTurns(id)
      .find((t) => t.text.startsWith('turn 12 '))!;
    expect(h.service.repos.conversations.get(id)!.distilled_at! < late.created_at).toBe(true);
  });

  it('a conversation closed under an idle batch is read on from the mark, nothing skipped or twice', async () => {
    h = await bootService({ onboarded: true });
    const id = await seed(h);
    let closedIt = false;
    h.fake.always((req) => {
      if (!isDistill(req)) return { text: 'ok' };
      if (!closedIt) {
        closedIt = true;
        // Closed while the idle sweep's first batch is in flight: the close
        // trigger's `since` is the sweep's claim, past everything unread.
        // The reply is held long enough that the close pass would certainly
        // start under it if the two passes could overlap; the shared
        // `distill:<id>` key is what makes it wait instead.
        h.service.chat.close(id);
        return { text: DISTILLED, delayMs: 300 };
      }
      return { text: DISTILLED };
    });
    sweep(h, id);
    await h.service.queue.drain();

    expect(h.fake.requests.filter(isDistill).map(tagsIn)).toEqual([
      [0, 1, 2, 3, 4],
      [5, 6, 7, 8, 9],
      [10, 11],
    ]);
  });

  it('distils past a turn larger than the whole budget', async () => {
    h = await bootService({ onboarded: true });
    h.fake.always({ text: DISTILLED });
    const c = h.service.repos.conversations.create({});
    h.service.repos.conversations.addTurn({
      conversationId: c.id,
      role: 'user',
      text: `turn 0 ${'y'.repeat(120_000)}`,
    });
    await new Promise((r) => setTimeout(r, 3));
    h.service.repos.conversations.addTurn({
      conversationId: c.id,
      role: 'user',
      text: 'turn 1 small',
    });
    h.service.chat.close(c.id);
    await h.service.queue.drain();

    const runs = h.service.repos.runs.forEvent(
      h.service.repos.events
        .recent({ limit: 10 })
        .find((e) => e.type === 'system.conversation_closed')!.id,
    );
    expect(runs.filter((r) => r.kind === 'distill').map((r) => r.status)).toEqual([
      'done',
      'done',
    ]);
    const read = h.fake.requests.filter(isDistill);
    expect(read.map(tagsIn)).toEqual([[0], [1]]);
    expect(JSON.stringify(read[0]!.body.messages)).toContain('[truncated, ');
  });

  it("a chat message does not queue behind its conversation's distillation", async () => {
    // The distill key is its own (§35.5.3): the chat event, keyed by the
    // conversation id, starts while the distill pass is still in its model
    // call. (The one-slot endpoint then serves them in turn — that is the
    // model scheduler, not the event queue.)
    h = await bootService({ onboarded: true });
    const id = await seed(h);
    h.fake.always((req) => {
      if (!isDistill(req)) return { text: 'Here you go.' };
      return { text: DISTILLED, delayMs: 1500 };
    });
    sweep(h, id);
    while (!h.fake.requests.some(isDistill)) await new Promise((r) => setTimeout(r, 5));
    const sweepEvent = h.service.repos.events
      .recent({ limit: 10 })
      .find((e) => e.type === 'system.conversation_idle')!;

    h.service.chat.send({ conversationId: id, text: 'quick question' });
    const asked = () =>
      h.service.repos.conversations.allTurns(id).some((t) => t.text === 'quick question');
    // The chat run has begun — its user turn is stored — before the distill
    // pass has finished.
    for (let i = 0; i < 200 && !asked(); i++) await new Promise((r) => setTimeout(r, 5));
    const distillDone = h.service.repos.runs
      .forEvent(sweepEvent.id)
      .some((r) => r.kind === 'distill' && r.status !== 'running');
    expect(asked()).toBe(true);
    expect(distillDone).toBe(false);
    await h.service.queue.drain();
  });

  it('a batch that fails leaves the mark at the last successful batch, and retries resume there', async () => {
    h = await bootService({ onboarded: true });
    let distills = 0;
    h.fake.always((req) => {
      if (!isDistill(req)) return { text: 'ok' };
      distills += 1;
      // The first batch lands; everything after it fails, retries included.
      return distills === 1 ? { text: DISTILLED } : { errorStatus: 500 };
    });
    const id = await seed(h);
    const turns = h.service.repos.conversations.allTurns(id);
    h.service.chat.close(id);
    await h.service.queue.drain();

    expect(h.service.repos.conversations.get(id)!.distilled_at).toBe(turns[4]!.created_at);
    // Every retry started after the batch that succeeded: turn 0 was read once.
    const read = h.fake.requests.filter(isDistill).map(tagsIn);
    expect(read.filter((tags) => tags.includes(0))).toHaveLength(1);
    expect(read.slice(1).every((tags) => tags[0] === 5)).toBe(true);
  });
});

describe('rung 4 in the newest round (§35.6.4)', () => {
  const round = (...parts: [string, unknown][]): ModelMessage[] => [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: parts.map(([name], i) => ({
        type: 'tool-call' as const,
        toolCallId: `c${i}`,
        toolName: name,
        input: {},
      })),
    },
    {
      role: 'tool',
      content: parts.map(([name, value], i) => ({
        type: 'tool-result' as const,
        toolCallId: `c${i}`,
        toolName: name,
        output: { type: 'json' as const, value: value as never },
      })),
    },
  ];
  const valueOf = (m: ModelMessage[], i: number) => (m[2]!.content as any[])[i].output.value;

  it('cuts the result inside a loop wrapper, so the note survives', () => {
    const wrapped = {
      futile_streak: 3,
      note: '3 web.* calls in a row have returned nothing.',
      result: { items: Array.from({ length: 300 }, (_, i) => ({ n: i, t: 'row text' })) },
    };
    const m = round(['web.query', wrapped]);
    expect(cutNewestRound(m, 100_000, 2000)).toBe(1);
    const v = valueOf(m, 0);
    expect(v.futile_streak).toBe(3);
    expect(v.note).toBe(wrapped.note);
    expect(v.result._truncated).toMatchObject({ field: 'items', total: 300 });
    expect(JSON.stringify(v).length).toBeLessThanOrEqual(2000);
  });

  it("keeps the tool's own total when re-cutting a list the hub already capped", () => {
    const kept = Array.from({ length: 40 }, (_, i) => ({ n: i, t: 'event text '.repeat(8) }));
    const hubCut = {
      events: kept,
      _truncated: {
        field: 'events',
        kept: 40,
        total: 230,
        hint: '40 of 230 events shown; narrow the call (a smaller window, max_results, a filter) to see the rest',
      },
    };
    const m = round(['calendar.list_events', hubCut]);
    expect(cutNewestRound(m, 100_000, 2000)).toBe(1);
    const t = valueOf(m, 0)._truncated;
    expect(t.field).toBe('events');
    expect(t.kept).toBeLessThan(40);
    expect(t.total).toBe(230);
    expect(t.hint).toBe(
      `${t.kept} of 230 events shown; narrow the call (a smaller window, max_results, a filter) to see the rest`,
    );
  });

  it("keeps a nested cut's dropped count through the re-cut", () => {
    const tasks = Array.from({ length: 40 }, (_, i) => ({ n: i, t: 'task text '.repeat(8) }));
    const hubCut = {
      sections: [{ name: 'Inbox', tasks }],
      _truncated: {
        field: 'sections.0.tasks',
        kept: 40,
        total: 90,
        hint: '40 of 90 tasks shown; narrow the call (a smaller window, max_results, a filter) to see the rest; 3 more sections not shown',
        dropped: { field: 'sections', count: 3 },
      },
    };
    const m = round(['asana.list', hubCut]);
    expect(cutNewestRound(m, 100_000, 2000)).toBe(1);
    const t = valueOf(m, 0)._truncated;
    expect(t).toMatchObject({
      field: 'sections.0.tasks',
      total: 90,
      dropped: { field: 'sections', count: 3 },
    });
    expect(t.hint).toBe(
      `${t.kept} of 90 tasks shown; narrow the call (a smaller window, max_results, a filter) to see the rest; 3 more sections not shown`,
    );
  });

  it('cuts a bare string result as an excerpt', () => {
    const m = round(['mcp_tool', 'plain text answer '.repeat(1000)]);
    expect(cutNewestRound(m, 100_000, 2000)).toBe(1);
    const v = valueOf(m, 0);
    expect(v).toMatchObject({ _truncated: true, total_chars: 18_000 });
    expect(v.excerpt.startsWith('plain text answer')).toBe(true);
    expect(v.hint).toMatch(/refine the call/);
  });

  it('never cuts a marker string', () => {
    const m = round(['web.fetch', '[[elided: web.fetch result, 9000 chars — keys: text]]']);
    expect(cutNewestRound(m, 100_000, 10)).toBe(0);
  });

  it('leaves a skill body alone, so the once-per-run dedupe still sees it', () => {
    const skill = { name: 'embeds', description: 'd', content: 'S'.repeat(15_000) };
    const opened = {
      opened: 'asana',
      tools: ['asana.create'],
      skill: { name: 'asana', content: 'A'.repeat(15_000) },
    };
    const data = { text: 'D'.repeat(15_000) };
    const m = round(['skills.fetch', skill], ['tools.open', opened], ['web.fetch', data]);
    expect(cutNewestRound(m, 100_000, 2000, new Set(['skills.fetch']))).toBe(1);
    expect(valueOf(m, 0)).toEqual(skill);
    expect(valueOf(m, 1)).toEqual(opened);
    expect(valueOf(m, 2)._truncated).toBe(true);
  });
});

describe("ingress keeps an endpoint failure's cause (§35.6.2)", () => {
  let fake: FakeLlama;
  let ev: ReturnType<typeof eventHarness>;
  const handler = { name: 'daily', description: 'the daily digest' } as LoadedHandler;

  beforeEach(async () => {
    fake = new FakeLlama();
    await fake.startV1();
    ev = eventHarness();
  });
  afterEach(async () => {
    await fake.stop();
    await ev.cleanup();
  });

  const classify = async () => {
    const agent = new IngressAgent({
      repos: ev.repos,
      config: ev.config,
      gateway: gatewayFor(fake.baseUrl + '/v1'),
    });
    const { event } = ev.intake.submit({ type: 'test.thing', source: 'test', payload: {} });
    return agent.classify(event, [handler]).then(
      () => null,
      (e: Error) => e.message,
    );
  };

  it("an endpoint failure is reported with the endpoint's own message", async () => {
    fake.always({ errorStatus: 500 });
    const message = await classify();
    expect(message).toMatch(
      /^ingress classification failed: ingress run stopped early: error \S/,
    );
    expect(message).not.toContain('no_output');
  });

  it('an empty answer is no_output with its stop reason', async () => {
    fake.always({ text: '' });
    expect(await classify()).toBe('ingress classification failed: no_output: stop');
  });
});
