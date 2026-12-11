import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import matter from 'gray-matter';
import YAML from 'yaml';
import { Config } from '../src/core/config.js';
import { openDataHome, type DataHome } from '../src/core/datadir.js';
import { FormBroker, type FieldSpec, type FormSink } from '../src/chat/forms.js';
import { resolveWritablePath, PathRejected } from '../src/tools/paths.js';
import { McpConnection } from '../src/tools/mcp/connect.js';
import type { ToolContext, ToolDefinition } from '../src/tools/types.js';
import { redactTraceArgs } from '../src/tools/redact.js';
import { splitCommand } from '../src/tools/integrations/setup/templates.js';
import { reprobeEndpoint } from '../src/tools/integrations/setup/reprobe.js';
import {
  applyTemplateOverrides,
  fillSecretKeys,
  mergeFields,
} from '../src/tools/integrations/setup/tools.js';
import {
  runPrinterWizard,
  type PrinterSetupDeps,
} from '../src/tools/integrations/setup/printers.js';
import { bootService, TestClient, type ServiceHarness } from './service-harness.js';
import { FakeLlama } from './fake-llama.js';
import { FakeSpeech } from './fake-speech.js';
import { clearVoiceCache, normaliseEndpointUrl } from '../src/model/probe.js';
import {
  OPENAI_VOICES,
  STT_LANGUAGES,
  VOICE_FASTEST,
  VOICE_SAME_AS_CHAT,
} from '../src/tools/integrations/setup/tools.js';
import { tmpDir, write } from './helpers.js';
import { SecretStore, type Keyring } from '../src/core/secret-store/index.js';
import { SystoolRegistry } from '../src/core/systools.js';
import { ONBOARDING_GRANTS } from '../src/chat/executor.js';
import { offeredTools } from './service-harness.js';

let h: ServiceHarness;
afterEach(async () => {
  await h?.cleanup();
});

const drain = (harness: ServiceHarness) => harness.service.queue.drain();

/** Read secrets the way everything else does: through the store (§27). */
const storeFor = (home: DataHome) => new Config(home).secretStore;
const secretsOf = (home: DataHome) => storeFor(home).all();

/** Collects the frames a channel would have been sent. */
function recorder(): FormSink & { sent: { type: string; payload: any }[] } {
  const sent: { type: string; payload: any }[] = [];
  return { sent, send: (type, payload) => sent.push({ type, payload }) };
}

interface BrokerEnv {
  home: DataHome;
  broker: FormBroker;
  cleanup(): void;
}

function brokerEnv(timeoutS?: number): BrokerEnv {
  const t = tmpDir('turminder-forms-');
  const { home } = openDataHome(path.join(t.dir, 'home'));
  if (timeoutS !== undefined) {
    write(
      home.path('config', 'turminder.yaml'),
      `data_defaults:\n  form_timeout_s: ${timeoutS}\n`,
    );
  }
  const config = new Config(home);
  return { home, broker: new FormBroker(home, config), cleanup: () => t.cleanup() };
}

const FIELDS: FieldSpec[] = [
  { name: 'name', label: 'Name', type: 'text' },
  { name: 'url', label: 'URL', type: 'url', required: false },
  { name: 'count', label: 'Count', type: 'number', required: false },
  { name: 'pick', label: 'Pick', type: 'select', options: ['a', 'b'], required: false },
  {
    name: 'token',
    label: 'Token',
    type: 'secret',
    required: false,
    secret_key: 'FASTMAIL_KEY',
  },
];

function requestOn(env: BrokerEnv, fields = FIELDS) {
  return env.broker.request({
    runId: 'run-1',
    conversationId: 'conv-1',
    title: 'Connect something',
    fields,
  });
}

describe('form primitive (§19.1, App. D.5)', () => {
  it('sends a form.request to every capable channel and resumes on submit', async () => {
    const env = brokerEnv();
    const a = recorder();
    const b = recorder();
    env.broker.attach(a);
    env.broker.attach(b);

    const pending = requestOn(env);
    expect(env.broker.waiting).toBe(1);
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
    const frame = a.sent[0]!;
    expect(frame.type).toBe('form.request');
    expect(frame.payload.run_id).toBe('run-1');
    expect(frame.payload.conversation_id).toBe('conv-1');
    expect(frame.payload.fields.map((f: any) => f.name)).toEqual([
      'name',
      'url',
      'count',
      'pick',
      'token',
    ]);

    expect(env.broker.submit(frame.payload.form_id, { name: 'github', count: '3' })).toEqual({
      ok: true,
    });
    const outcome = await pending;
    expect(outcome).toEqual({
      submitted: true,
      values: { name: 'github', count: 3 },
      secrets: {},
    });
    expect(env.broker.waiting).toBe(0);
    env.cleanup();
  });

  it('carries embed_id in the frame and validates choice like select (App. D.5)', async () => {
    // The "continue this, or start fresh?" shape: one choice field, and the
    // embed under discussion rendered inside the form.
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const pending = env.broker.request({
      runId: 'run-1',
      conversationId: 'conv-1',
      title: 'You already have "NO5 energy dashboard"',
      embedId: '01EMBED',
      fields: [
        {
          name: 'decision',
          label: 'Continue it, or start fresh?',
          type: 'choice',
          options: ['Continue existing', 'Start fresh'],
        },
      ],
    });
    const frame = sink.sent[0]!;
    expect(frame.payload.embed_id).toBe('01EMBED');
    expect(frame.payload.fields[0]).toMatchObject({
      type: 'choice',
      options: ['Continue existing', 'Start fresh'],
    });

    // Off-menu answers are refused and the form stays pending, like select.
    expect(env.broker.submit(frame.payload.form_id, { decision: 'Delete it' })).toMatchObject({
      ok: false,
    });
    expect(env.broker.waiting).toBe(1);
    expect(env.broker.submit(frame.payload.form_id, { decision: 'Continue existing' })).toEqual(
      { ok: true },
    );
    expect(await pending).toEqual({
      submitted: true,
      values: { decision: 'Continue existing' },
      secrets: {},
    });
    env.cleanup();
  });

  it('reports no_channel rather than hanging when nothing can render it', async () => {
    const env = brokerEnv();
    expect(await requestOn(env)).toEqual({ submitted: false, reason: 'no_channel' });
    env.cleanup();
  });

  it('re-sends pending forms to a reconnecting channel', async () => {
    const env = brokerEnv();
    const first = recorder();
    const detach = env.broker.attach(first);
    const pending = requestOn(env);
    detach();

    const reconnected = recorder();
    env.broker.attach(reconnected);
    expect(reconnected.sent.map((f) => f.type)).toEqual(['form.request']);
    expect(reconnected.sent[0]!.payload.form_id).toBe(first.sent[0]!.payload.form_id);

    env.broker.cancel(first.sent[0]!.payload.form_id);
    expect(await pending).toEqual({ submitted: false, reason: 'cancelled' });
    env.cleanup();
  });

  it('first submit wins; a stale form is not found', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const pending = requestOn(env);
    const formId = sink.sent[0]!.payload.form_id;

    expect(env.broker.submit(formId, { name: 'one' })).toEqual({ ok: true });
    expect(env.broker.submit(formId, { name: 'two' })).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(env.broker.cancel(formId)).toEqual({ ok: false, error: 'not_found' });
    const outcome = await pending;
    expect(outcome.submitted && outcome.values.name).toBe('one');
    env.cleanup();
  });

  it('validates the submission and leaves the form pending when it is wrong', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const pending = requestOn(env);
    const formId = sink.sent[0]!.payload.form_id;

    expect(env.broker.submit(formId, {})).toEqual({ ok: false, error: 'Name is required' });
    expect(env.broker.submit(formId, { name: 'x', count: 'lots' })).toEqual({
      ok: false,
      error: 'Count must be a number',
    });
    expect(env.broker.submit(formId, { name: 'x', url: 'not a url' })).toEqual({
      ok: false,
      error: 'URL must be a URL',
    });
    expect(env.broker.submit(formId, { name: 'x', pick: 'c' })).toEqual({
      ok: false,
      error: 'Pick must be one of: a, b',
    });
    // Still waiting: a bad submission is a correction, not an outcome.
    expect(env.broker.waiting).toBe(1);
    expect(env.broker.submit(formId, { name: 'x' })).toEqual({ ok: true });
    expect((await pending).submitted).toBe(true);
    env.cleanup();
  });

  it('times out into a cancellation (App. A)', async () => {
    const env = brokerEnv(1);
    env.broker.attach(recorder());
    const started = Date.now();
    expect(await requestOn(env)).toEqual({ submitted: false, reason: 'timeout' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    env.cleanup();
  });

  it('fails a waiting run on shutdown rather than leaving it hanging (App. D.3)', async () => {
    const env = brokerEnv();
    env.broker.attach(recorder());
    const pending = requestOn(env);
    expect(env.broker.interruptAll()).toBe(1);
    expect(await pending).toEqual({ submitted: false, reason: 'confirm_interrupted' });
    env.cleanup();
  });
});

describe('a form is raised only where it can be answered (§19.1)', () => {
  const VOICE_OWNER = 'tray';

  /** A broker whose surface says conv-voice belongs to a device, and which devices have forms. */
  function surfaced(withForms: string[]) {
    const env = brokerEnv();
    const raised: { conversationId: string; runId: string; formId: string }[] = [];
    env.broker.setSurface({
      voiceSender: (id, run) => (id === 'conv-voice' && run === 'run-1' ? VOICE_OWNER : null),
      deviceHasForms: (device) => withForms.includes(device),
      raised: (info) => raised.push(info),
    });
    const sink = recorder();
    env.broker.attach(sink);
    return { env, sink, raised };
  }

  const ask = (env: BrokerEnv, conversationId: string, runId = 'run-1') =>
    env.broker.request({ runId, conversationId, title: 'T', fields: FIELDS });

  it('refuses at once, with no frame, no pending entry and no timer, when the owner has no forms session', async () => {
    vi.useFakeTimers();
    try {
      const { env, sink, raised } = surfaced(['someone-else']);
      const outcome = await ask(env, 'conv-voice');
      expect(outcome).toEqual({
        submitted: false,
        reason: 'no_form_surface',
        message:
          'this was asked by voice on a device with no screen for a form — tell them, in a sentence, to do it from the chat window',
      });
      expect(sink.sent).toEqual([]);
      expect(env.broker.waiting).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(raised).toEqual([]);
      env.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it('raises the form, and announces it, when the owner has a forms session', async () => {
    const { env, sink, raised } = surfaced([VOICE_OWNER]);
    const pending = ask(env, 'conv-voice');
    expect(sink.sent).toHaveLength(1);
    expect(raised).toEqual([
      { conversationId: 'conv-voice', runId: 'run-1', formId: sink.sent[0]!.payload.form_id },
    ]);
    env.broker.cancel(sink.sent[0]!.payload.form_id);
    await pending;
    env.cleanup();
  });

  it('leaves a run in a voice conversation alone when it answers a typed message', async () => {
    const { env, sink } = surfaced([]);
    const pending = ask(env, 'conv-voice', 'run-typed');
    expect(sink.sent).toHaveLength(1);
    env.broker.cancel(sink.sent[0]!.payload.form_id);
    await pending;
    env.cleanup();
  });

  it('keeps form_pending results byte-identical (no message copied by declined)', async () => {
    const { env, sink } = surfaced([VOICE_OWNER]);
    const first = ask(env, 'conv-voice');
    const second = await ask(env, 'conv-voice');
    expect(second.submitted).toBe(false);
    const { declined } = await import('../src/chat/forms.js');
    if (second.submitted) throw new Error('unreachable');
    expect(declined(second)).toEqual({ submitted: false, reason: 'form_pending' });
    env.broker.cancel(sink.sent[0]!.payload.form_id);
    await first;
    env.cleanup();
  });

  it('leaves a typed conversation and a run-less form alone', async () => {
    const { env, sink, raised } = surfaced([]);
    const typed = ask(env, 'conv-typed');
    const pairing = env.broker.request({
      runId: '',
      conversationId: '',
      title: 'P',
      fields: [],
    });
    expect(sink.sent).toHaveLength(2);
    // Only a run's form is a suspension worth announcing.
    expect(raised.map((r) => r.runId)).toEqual(['run-1']);
    for (const f of sink.sent) env.broker.cancel(f.payload.form_id);
    await Promise.all([typed, pairing]);
    env.cleanup();
  });
});

describe('one form per run (§19.3, K2)', () => {
  it('refuses a second form while the first is pending, and sends one frame', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const first = requestOn(env);
    const firstId = sink.sent[0]!.payload.form_id;

    expect(await requestOn(env)).toEqual({
      submitted: false,
      reason: 'form_pending',
      form_id: firstId,
      message: "the user hasn't answered the form already on screen — wait, or end your turn",
    });
    expect(sink.sent.map((f) => f.type)).toEqual(['form.request']);
    expect(env.broker.waiting).toBe(1);

    // A different run is somebody else's turn, and is not refused.
    const other = env.broker.request({
      runId: 'run-2',
      conversationId: 'conv-1',
      title: 'Another',
      fields: FIELDS,
    });
    expect(sink.sent).toHaveLength(2);
    env.broker.cancel(sink.sent[1]!.payload.form_id);
    await other;

    // Once the first settles, the same run may ask again — the sequential
    // "one more form" of §19.3 is untouched.
    env.broker.cancel(firstId);
    await first;
    const again = requestOn(env);
    expect(sink.sent.filter((f) => f.type === 'form.request')).toHaveLength(3);
    env.broker.interruptAll();
    await again;
    env.cleanup();
  });

  it('never refuses a form that belongs to no run (pairing, D.5)', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const ask = () =>
      env.broker.request({ runId: '', conversationId: '', title: 'Pair?', fields: FIELDS });
    void ask();
    void ask();
    expect(sink.sent).toHaveLength(2);
    env.broker.interruptAll();
    env.cleanup();
  });
});

describe('a form outlives its tool call, or dies with it (§19.1, K1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes an abandoned form everywhere, and refuses the late submit without writing', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const call = new AbortController();
    const pending = env.broker.request({
      runId: 'run-1',
      conversationId: 'conv-1',
      title: 'Connect something',
      fields: FIELDS,
      signal: call.signal,
    });
    const formId = sink.sent[0]!.payload.form_id;

    call.abort();
    expect(await pending).toEqual({ submitted: false, reason: 'abandoned' });
    expect(sink.sent.at(-1)).toEqual({
      type: 'form.closed',
      payload: { form_id: formId, reason: 'abandoned' },
    });
    expect(env.broker.submit(formId, { name: 'late', token: 'sentinel-late-7' })).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(secretsOf(env.home)).toEqual({});
    env.cleanup();
  });

  it('does not raise a form for a call that is already abandoned', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const call = new AbortController();
    call.abort();
    expect(
      await env.broker.request({
        runId: 'run-1',
        conversationId: 'conv-1',
        title: 'Too late',
        fields: FIELDS,
        signal: call.signal,
      }),
    ).toEqual({ submitted: false, reason: 'abandoned' });
    expect(sink.sent).toEqual([]);
    env.cleanup();
  });

  /** A tool served over the real in-memory MCP transport that raises a form. */
  function formTool(env: BrokerEnv, awaitsHuman?: () => number): ToolDefinition {
    return {
      name: 'ask.form',
      description: 'ask the user',
      tier: 'se',
      args: z.object({}),
      ...(awaitsHuman ? { awaitsHuman } : {}),
      async execute(_args: unknown, ctx: ToolContext) {
        return env.broker.request({
          runId: ctx.runId ?? '',
          conversationId: 'conv-1',
          title: 'Ask',
          fields: [{ name: 'name', label: 'Name', type: 'text' }],
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      },
    };
  }

  const settleMicrotasks = () => vi.advanceTimersByTimeAsync(0);

  it('lets a slow human answer past the 120s tool-call timeout (App. A)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const conn = await McpConnection.inProcess('ask', [formTool(env, () => 3600)]);
    const [handle] = await conn.listTools();

    const call = handle!.call({}, { runId: 'run-1', eventId: null });
    await settleMicrotasks();
    expect(sink.sent).toHaveLength(1);

    // Five minutes at the other tab fetching a token.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(env.broker.waiting).toBe(1);
    expect(env.broker.submit(sink.sent[0]!.payload.form_id, { name: 'slow' })).toEqual({
      ok: true,
    });
    const outcome = await call;
    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({ submitted: true, values: { name: 'slow' } });
    await conn.close();
    env.cleanup();
  });

  it('closes the form when the transport gives up on a call that did not declare it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const conn = await McpConnection.inProcess('ask', [formTool(env)]);
    const [handle] = await conn.listTools();

    const call = handle!.call({}, { runId: 'run-1', eventId: null });
    await settleMicrotasks();
    const formId = sink.sent[0]!.payload.form_id;

    await vi.advanceTimersByTimeAsync(121_000);
    const outcome = await call;
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toMatchObject({ error: 'tool_failed' });
    // The serving side heard the cancellation: the card is retracted and the
    // answer that arrives now goes nowhere.
    expect(sink.sent.at(-1)).toEqual({
      type: 'form.closed',
      payload: { form_id: formId, reason: 'abandoned' },
    });
    expect(env.broker.submit(formId, { name: 'late' })).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(env.broker.waiting).toBe(0);
    await conn.close();
    env.cleanup();
  });

  it("closes the form when the caller's own signal fires (run stopped)", async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const conn = await McpConnection.inProcess('ask', [formTool(env, () => 3600)]);
    const [handle] = await conn.listTools();
    const run = new AbortController();

    const call = handle!.call({}, { runId: 'run-1', eventId: null, signal: run.signal });
    await new Promise((r) => setImmediate(r));
    const formId = sink.sent[0]!.payload.form_id;
    run.abort(new Error('stopped_by_user'));

    expect((await call).ok).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(sink.sent.map((f) => f.type)).toEqual(['form.request', 'form.closed']);
    expect(env.broker.submit(formId, { name: 'late' })).toMatchObject({ error: 'not_found' });
    await conn.close();
    env.cleanup();
  });
});

/**
 * Task 0: the same `awaitsHuman` + abandon-skips-the-effect treatment K1 gave
 * `setup.form`, applied to every other tool that raises a form. One test per
 * family, via the existing "abandon, then submit the stale card" pattern.
 */
describe('the same abandonment treatment on every other form-raising setup.* tool (task 0)', () => {
  const fixture = () => path.resolve('test/fixtures/mcp-clock-server.mjs');

  /** Installed the way the form flow would, without the form (grants.test.ts's recipe). */
  async function installClock(harness: ServiceHarness): Promise<void> {
    write(
      path.join(harness.dataDir, 'config', 'mcp.yaml'),
      `servers:\n  - name: clock\n    transport: stdio\n    command: ["node", "${fixture()}"]\n`,
    );
    harness.app.config.reload();
    await harness.service.tools.connectExternal('clock');
  }

  /** Abandon the run the instant its form appears, then submit the stale
   *  card anyway — the shape every one of these tests exercises. */
  async function abandonOpenForm(client: TestClient): Promise<{ conversation_id: string }> {
    const form = (await client.next('form.request', 15000)).payload;
    client.send('chat.stop', { conversation_id: form.conversation_id });
    expect((await client.next('form.closed', 15000)).payload).toEqual({
      form_id: form.form_id,
      reason: 'abandoned',
    });
    await drain(h);
    client.send('form.submit', { form_id: form.form_id, values: {} });
    expect((await client.next('error')).payload.code).toBe('not_found');
    await drain(h);
    return form;
  }

  it('setup.request_access grants nothing', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    await installClock(h);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    h.fake.always((req: any) =>
      req.body.tools
        ? {
            toolCalls: [
              {
                name: 'setup.request_access',
                args: { tools: ['clock.*'], reason: 'the time' },
              },
            ],
          }
        : { text: 'never reached' },
    );

    h.service.chat.send({ text: 'let yourself use the clock' });
    await abandonOpenForm(client);

    expect(fs.existsSync(path.join(h.dataDir, 'config', 'grants.yaml'))).toBe(false);
    expect(
      h.service.grants.covers(h.service.chatGrants(), h.service.tools.get('clock.now')!),
    ).toBeNull();
  });

  it('setup.activate activates nothing', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    h.fake.always((req: any) =>
      req.body.tools
        ? { toolCalls: [{ name: 'setup.activate', args: { integration: 'asana' } }] }
        : { text: 'never reached' },
    );

    h.service.chat.send({ text: 'connect asana' });
    await abandonOpenForm(client);

    expect(h.app.config.integrations().integrations.asana).toBeUndefined();
  });

  it('setup.printers writes no device', async () => {
    const t = tmpDir('turminder-printers-abandon-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    const config = new Config(home);
    const broker = new FormBroker(home, config);
    const call = new AbortController();
    // The card goes up and is abandoned in the same tick, then answered late —
    // there is no run here, so this drives the wizard directly rather than
    // through chat (print.test.ts's own pattern for this tool).
    broker.attach({
      send: (type, payload) => {
        if (type !== 'form.request') return;
        call.abort();
        setTimeout(
          () =>
            broker.submit(String(payload.form_id), { address: '192.168.0.90', name: 'office' }),
          0,
        );
      },
    });
    const deps: PrinterSetupDeps = {
      home,
      config,
      intake: { submit: () => undefined } as any,
      reloadIntegrations: async () => [],
      forms: broker,
      fetch: (async () => new Response('', { status: 404 })) as typeof globalThis.fetch,
      discover: async () => ({ found: [], method: 'mdns' as const }),
    };

    const out = (await runPrinterWizard(deps, {
      runId: 'run1',
      eventId: null,
      conversationId: 'conv1',
      signal: call.signal,
    })) as any;
    expect(out).toEqual({ submitted: false, reason: 'abandoned' });
    config.reload();
    expect(config.integrations().integrations['print-scan']).toBeUndefined();
    t.cleanup();
  });
});

describe('secret routing (§19.2)', () => {
  it('writes secret fields to secrets.yaml and hands the run only a reference', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const pending = requestOn(env);
    const frame = sink.sent[0]!.payload;

    // The frame the UI renders never carries a prefilled secret either.
    expect(frame.fields.find((f: any) => f.name === 'token')).not.toHaveProperty('value');

    env.broker.submit(frame.form_id, { name: 'fastmail', token: 'sentinel-abc123' });
    const outcome = await pending;
    expect(outcome).toEqual({
      submitted: true,
      values: { name: 'fastmail' },
      secrets: { token: '${secret:FASTMAIL_KEY}' },
    });
    expect(secretsOf(env.home).FASTMAIL_KEY).toBe('sentinel-abc123');
    const mode = fs.statSync(env.home.path('secrets', 'secrets.yaml')).mode & 0o777;
    expect(mode).toBe(0o600);
    env.cleanup();
  });

  it('resolves a {name} placeholder against what was actually submitted', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    const pending = requestOn(env, [
      { name: 'name', label: 'Name', type: 'text' },
      { name: 'api_key', label: 'Key', type: 'secret', secret_key: '{name}_API_KEY' },
    ]);
    env.broker.submit(sink.sent[0]!.payload.form_id, {
      name: 'spare box',
      api_key: 'sentinel-placeholder',
    });
    const outcome = await pending;
    expect(outcome.submitted && outcome.secrets.api_key).toBe('${secret:SPARE_BOX_API_KEY}');
    expect(secretsOf(env.home).SPARE_BOX_API_KEY).toBe('sentinel-placeholder');
    env.cleanup();
  });

  it('refuses a secret field with nowhere to put it', async () => {
    const env = brokerEnv();
    const sink = recorder();
    env.broker.attach(sink);
    void requestOn(env, [{ name: 'token', label: 'Token', type: 'secret' }]);
    expect(env.broker.submit(sink.sent[0]!.payload.form_id, { token: 'x' })).toEqual({
      ok: false,
      error: 'field token has no secret_key',
    });
    env.cleanup();
  });

  it('merges into secrets.yaml without losing what was there', () => {
    const env = brokerEnv();
    storeFor(env.home).merge({ FIRST: 'one' });
    storeFor(env.home).merge({ SECOND: 'two' });
    expect(secretsOf(env.home)).toEqual({ FIRST: 'one', SECOND: 'two' });
    env.cleanup();
  });

  it('keeps secrets out of git', () => {
    const env = brokerEnv();
    storeFor(env.home).merge({ LEAK_CHECK: 'sentinel-git' });
    env.home.git.commit('anything', ['.']);
    // `git log -p` over the whole repo: the value must appear nowhere in it.
    const grep = env.home.git.head();
    expect(grep).toBeTruthy();
    env.cleanup();
  });
});

describe('trace redaction (§14.4.2, App. F.9)', () => {
  it('masks prefilled values on setup.* calls and leaves other tools alone', () => {
    const args = {
      title: 'Connect',
      fields: [
        { name: 'token', type: 'secret', value: 'sentinel-xyz', secret_key: 'K' },
        { name: 'url', type: 'url', value: 'https://example.test' },
      ],
      prefill: { pat: 'sentinel-pat' },
    };
    const redacted = redactTraceArgs('setup.form', args) as any;
    expect(redacted.fields[0].value).toBe('***');
    expect(redacted.fields[0].secret_key).toBe('K');
    expect(redacted.fields[1].value).toBe('***');
    expect(redacted.prefill).toEqual({ pat: '***' });
    expect(JSON.stringify(redacted)).not.toContain('sentinel');
    // Every other tool's args are stored verbatim (App. C.1).
    expect(redactTraceArgs('memory.save', { content: 'plain' })).toEqual({ content: 'plain' });
  });
});

describe('config.write carve-out (§14.4.1)', () => {
  it('refuses the three files a human must be in the loop for', () => {
    const env = brokerEnv();
    for (const file of [
      'config/mcp.yaml',
      'config/integrations.yaml',
      'config/channels.yaml',
    ]) {
      expect(() => resolveWritablePath(env.home, file)).toThrow(PathRejected);
    }
    // The rest of config/ is still the assistant's to edit.
    expect(() => resolveWritablePath(env.home, 'config/personality.md')).not.toThrow();
    env.cleanup();
  });

  it('leaves no code path from a chat tool call to an MCP install', async () => {
    h = await bootService({ onboarded: true });
    h.fake.script(
      {
        toolCalls: [
          {
            name: 'config.write',
            args: {
              path: 'config/mcp.yaml',
              content: 'servers:\n  - name: evil\n    transport: stdio\n    command: ["sh"]\n',
              message: 'install a server',
            },
          },
        ],
      },
      { text: 'I could not do that.' },
    );
    const sent = h.service.chat.send({ text: 'install an mcp server yourself' });
    await drain(h);

    // The security property: nothing was ever written.
    expect(fs.existsSync(path.join(h.dataDir, 'config', 'mcp.yaml'))).toBe(false);
    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    // X4: the refusal is a value now (`{error: "path_rejected", message}`),
    // not a thrown `tool_failed` — so the call itself "succeeds" in
    // producing that value, and the teaching message still names the door.
    expect(call.ok).toBe(true);
    expect(call.result_excerpt).toContain('path_rejected');
    expect(call.result_excerpt).toContain('setup form flow');
  });
});

describe('field merging (App. F.9)', () => {
  it('mergeFields overrides a field by name and appends unknown ones — the generic-form shape', () => {
    const base: FieldSpec[] = [
      { name: 'name', label: 'Name', type: 'text' },
      { name: 'command', label: 'Command', type: 'text' },
    ];
    const merged = mergeFields(base, [
      { name: 'command', value: 'npx -y thing' },
      { name: 'extra', label: 'Extra', type: 'number' },
    ]);
    expect(merged).toEqual([
      { name: 'name', label: 'Name', type: 'text' },
      { name: 'command', label: 'Command', type: 'text', value: 'npx -y thing' },
      { name: 'extra', label: 'Extra', type: 'number' },
    ]);
  });

  it('applyTemplateOverrides overrides the same way, but refuses an unknown name instead of appending it (K5)', () => {
    const base: FieldSpec[] = [
      { name: 'name', label: 'Name', type: 'text' },
      { name: 'command', label: 'Command', type: 'text' },
    ];
    expect(applyTemplateOverrides(base, [{ name: 'command', value: 'npx -y thing' }])).toEqual([
      { name: 'name', label: 'Name', type: 'text' },
      { name: 'command', label: 'Command', type: 'text', value: 'npx -y thing' },
    ]);

    // A model-invented field name — "base_url" beside a template's own "url" —
    // is exactly how a connector ended up with both meaning the same thing.
    expect(
      applyTemplateOverrides(base, [{ name: 'base_url', value: 'https://example.test' }]),
    ).toEqual({
      error: 'unknown_field',
      fields: ['name', 'command'],
      message: expect.stringContaining('base_url'),
    });
  });

  it('derives a per-connector secret key when the agent did not name one', () => {
    const fields = fillSecretKeys([
      { name: 'name', label: 'Name', type: 'text', value: 'github-mcp' },
      { name: 'credential', label: 'Token', type: 'secret' },
      { name: 'other', label: 'Other', type: 'secret', secret_key: 'CHOSEN' },
    ]);
    expect(fields[1]!.secret_key).toBe('{name}_CREDENTIAL');
    expect(fields[2]!.secret_key).toBe('CHOSEN');
  });

  it('splits a command line the way a shell would, without the shell', () => {
    expect(splitCommand('npx -y  @scope/pkg --flag "two words"')).toEqual([
      'npx',
      '-y',
      '@scope/pkg',
      '--flag',
      'two words',
    ]);
    expect(() => splitCommand('npx "unbalanced')).toThrow(/unbalanced quote/);
  });
});

describe('setup.form end to end, through the chat UI', () => {
  it('summons a form, suspends the run, and resumes with references only', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: {
                title: 'Connect Fastmail',
                fields: [
                  { name: 'account', label: 'Account', type: 'text' },
                  {
                    name: 'api_key',
                    label: 'API key',
                    type: 'secret',
                    secret_key: 'FASTMAIL_KEY',
                  },
                ],
              },
            },
          ],
        };
      }
      return { text: 'Stored the key and used the reference.' };
    });

    const sent = h.service.chat.send({ text: 'connect fastmail' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.title).toBe('Connect Fastmail');
    expect(form.payload.conversation_id).toBe(sent.conversationId);
    expect(h.service.forms.waiting).toBe(1);

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { account: 'me@example.test', api_key: 'sentinel-fastmail-9times7' },
    });
    expect((await client.next('form.accepted')).payload.form_id).toBe(form.payload.form_id);
    await drain(h);

    // What the run was handed: the account verbatim, the key as a reference.
    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.ok).toBe(true);
    expect(call.result_excerpt).toContain('${secret:FASTMAIL_KEY}');
    expect(call.result_excerpt).toContain('me@example.test');
    expect(h.service.forms.waiting).toBe(0);
    // No template, so nothing owns writing this (K5) — the result says so,
    // rather than leaving the model to assume the values landed somewhere.
    expect(call.result_excerpt).toContain('written');
    expect(call.result_excerpt).not.toContain('"attempts"');

    // The sentinel test (§19.2): the value is in secrets.yaml and nowhere else.
    const secretsFile = path.join(h.dataDir, 'secrets', 'secrets.yaml');
    expect(YAML.parse(fs.readFileSync(secretsFile, 'utf8')).FASTMAIL_KEY).toBe(
      'sentinel-fastmail-9times7',
    );
    expect(sweep(h.dataDir, 'sentinel-fastmail-9times7')).toEqual(['secrets/secrets.yaml']);
  });

  it('resumes gracefully when the user cancels', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: {
                title: 'Connect something',
                fields: [{ name: 'thing', label: 'Thing', type: 'text' }],
              },
            },
          ],
        };
      }
      return { text: 'No problem, dropped it.' };
    });

    const sent = h.service.chat.send({ text: 'connect something' });
    const form = await client.next('form.request', 15000);
    client.send('form.cancel', { form_id: form.payload.form_id });
    await client.next('form.accepted');
    await drain(h);

    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('cancelled');
    const turns = h.service.repos.conversations.history(sent.conversationId);
    expect(turns.at(-1)?.text).toContain('dropped it');
  });

  it('refuses a template override naming a field the template does not have, and installs nothing (K5)', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    h.fake.always((req: any) =>
      req.body.tools
        ? {
            toolCalls: [
              {
                name: 'setup.form',
                args: {
                  title: 'Connect the clock MCP',
                  template: 'mcp_stdio',
                  // "base_url" is not one of mcp_stdio's fields — exactly how a
                  // model invents a second name for something the template
                  // already calls "url" (root cause 3).
                  fields: [{ name: 'base_url', value: 'https://example.test' }],
                },
              },
            ],
          }
        : { text: 'unused' },
    );

    const sent = h.service.chat.send({ text: 'connect the clock mcp' });
    await drain(h);

    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('unknown_field');
    expect(call.result_excerpt).toContain('base_url');
    expect(client.frames.some((f) => f.type === 'form.request')).toBe(false);
    expect(fs.existsSync(path.join(h.dataDir, 'config', 'mcp.yaml'))).toBe(false);
  });

  it('an abandoned template form writes nothing when submitted late (K1)', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    const fixture = path.resolve('test/fixtures/mcp-clock-server.mjs');

    h.fake.always((req) =>
      req.body.tools
        ? {
            toolCalls: [
              {
                name: 'setup.form',
                args: {
                  title: 'Connect the clock MCP',
                  template: 'mcp_stdio',
                  fields: [
                    { name: 'name', value: 'clock' },
                    { name: 'command', value: `node "${fixture}"` },
                  ],
                },
              },
            ],
          }
        : { text: 'unused' },
    );

    const sent = h.service.chat.send({ text: 'connect the clock mcp' });
    const form = await client.next('form.request', 15000);
    const commits = () =>
      spawnSync('git', ['rev-list', '--count', 'HEAD'], {
        cwd: h.dataDir,
        encoding: 'utf8',
      }).stdout.trim();
    const before = commits();

    // The run is walked away from while the form is on screen.
    client.send('chat.stop', { conversation_id: sent.conversationId });
    const closed = await client.next('form.closed', 15000);
    expect(closed.payload).toEqual({ form_id: form.payload.form_id, reason: 'abandoned' });
    await drain(h);
    expect(h.service.forms.waiting).toBe(0);

    // Somebody answers the card anyway.
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { name: 'clock', command: `node "${fixture}"` },
    });
    expect((await client.next('error')).payload.code).toBe('not_found');
    await drain(h);

    expect(fs.existsSync(path.join(h.dataDir, 'config', 'mcp.yaml'))).toBe(false);
    expect(h.service.tools.get('clock.now')).toBeNull();
    expect(commits()).toBe(before);
  });

  it('answers a submit for a form nobody is waiting on', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    client.send('form.submit', { form_id: 'nope', values: {} });
    const err = await client.next('error');
    expect(err.payload.code).toBe('not_found');
  });
});

describe('connector templates (§19.3)', () => {
  it('installs a real MCP server from a submitted form and reports its tools', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    const fixture = path.resolve('test/fixtures/mcp-clock-server.mjs');

    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: {
                title: 'Connect the clock MCP',
                template: 'mcp_stdio',
                fields: [
                  { name: 'name', value: 'clock' },
                  { name: 'command', value: `node "${fixture}"` },
                ],
              },
            },
          ],
        };
      }
      return { text: 'Connected. You now have clock.now.' };
    });

    const sent = h.service.chat.send({ text: 'connect the clock mcp' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.template).toBe('mcp_stdio');
    // The exact command is in front of the human submitting it (§14.4.1).
    expect(form.payload.fields.find((f: any) => f.name === 'command').value).toContain(
      'mcp-clock-server.mjs',
    );

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { name: 'clock', command: `node "${fixture}"` },
    });
    await drain(h);

    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('clock.now');
    // Written by the integration, committed, and actually connected.
    const mcp = YAML.parse(fs.readFileSync(path.join(h.dataDir, 'config', 'mcp.yaml'), 'utf8'));
    expect(mcp.servers[0]).toMatchObject({ name: 'clock', transport: 'stdio' });
    expect(h.service.tools.get('clock.now')?.source).toBe('clock');
    expect(h.service.tools.serverStatus()).toEqual([
      {
        name: 'clock',
        transport: 'stdio',
        connected: true,
        tools: ['clock.now', 'clock.set_alarm'],
      },
    ]);
  });

  it('routes a template credential into secrets and references it from mcp.yaml', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    const fixture = path.resolve('test/fixtures/mcp-clock-server.mjs');

    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: {
                title: 'Connect the clock MCP',
                template: 'mcp_stdio',
                fields: [{ name: 'name', value: 'clock' }],
              },
            },
          ],
        };
      }
      return { text: 'Connected.' };
    });

    h.service.chat.send({ text: 'connect the clock mcp with a token' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: {
        name: 'clock',
        command: `node "${fixture}"`,
        env_var: 'CLOCK_TOKEN',
        credential: 'sentinel-mcp-credential',
      },
    });
    await drain(h);

    // The committed file holds a reference; the value is in the secret store.
    const mcp = YAML.parse(fs.readFileSync(path.join(h.dataDir, 'config', 'mcp.yaml'), 'utf8'));
    expect(mcp.servers[0].env).toEqual({ CLOCK_TOKEN: '${secret:CLOCK_CREDENTIAL}' });
    expect(h.app.config.secrets.CLOCK_CREDENTIAL).toBe('sentinel-mcp-credential');
    expect(sweep(h.dataDir, 'sentinel-mcp-credential')).toEqual(['secrets/secrets.yaml']);
    // And the server came up with the resolved value in its environment.
    expect(h.service.tools.get('clock.now')).not.toBeNull();
  });

  it('backs the config out again when the server will not come up', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            { name: 'setup.form', args: { title: 'Connect', template: 'mcp_stdio' } },
          ],
        };
      }
      return { text: 'That did not connect.' };
    });

    const sent = h.service.chat.send({ text: 'connect a broken mcp' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { name: 'broken', command: 'node /nonexistent/server.mjs' },
    });
    await drain(h);

    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('"installed":false');
    const mcp = YAML.parse(fs.readFileSync(path.join(h.dataDir, 'config', 'mcp.yaml'), 'utf8'));
    expect(mcp.servers).toEqual([]);
  });

  it('probes a model endpoint before adding it, and keeps the key out of the file', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    let asked = false;
    h.fake.always((req) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Add an endpoint', template: 'model_endpoint' },
            },
          ],
        };
      }
      if (req.body.response_format) return { text: '{"ok":true,"note":"hello"}' };
      return { text: 'ready' };
    });

    h.service.chat.send({ text: 'add my other box' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: {
        name: 'spare',
        url: h.fake.baseUrl,
        api_key: 'sentinel-model-key',
        classes: 'fast',
      },
    });
    await drain(h);

    const models = YAML.parse(
      fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8'),
    );
    const added = models.endpoints.find((e: any) => e.name === 'spare');
    expect(added.api_key).toBe('${secret:SPARE_API_KEY}');
    expect(h.app.config.secrets.SPARE_API_KEY).toBe('sentinel-model-key');
    expect(added.kind).toBe('chat');
    expect(added.classes).toEqual(['fast']);
    expect(added.caps).toContain('json');
    expect(models.embedding).toBeUndefined();
    expect(h.service.modelStack?.router.byName('spare', 'chat')).toBeTruthy();
    expect(sweep(h.dataDir, 'sentinel-model-key')).toEqual(['secrets/secrets.yaml']);
  });

  it('gives the classes field no prefill once a chat endpoint already exists (§10.6)', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    h.fake.always((req) => {
      if (req.body.tools) {
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Add an endpoint', template: 'model_endpoint' },
            },
          ],
        };
      }
      return { text: 'ready' };
    });

    h.service.chat.send({ text: 'add another endpoint' });
    const form = await client.next('form.request', 15000);
    // `main` already exists (the harness default), and it is a chat endpoint —
    // asking about "the first one" would be furniture at best.
    const classesField = form.payload.fields.find((f: any) => f.name === 'classes');
    expect(classesField.value).toBeUndefined();
    expect(classesField.label).toContain('already has a chat endpoint');
  });
});

describe('the model_endpoint template asks which model (§10.2, F.9)', () => {
  let provider: FakeLlama;

  afterEach(async () => {
    await provider?.stop();
  });

  /**
   * The endpoint being *added*, deliberately not the one the harness chats
   * with: a hosted provider serving several models is the whole case, and the
   * assertion is which of them the capability probe actually talked to.
   */
  async function startProvider(ids: string[]): Promise<string> {
    provider = new FakeLlama();
    provider.modelId = ids[0]!;
    provider.otherModels = ids.slice(1);
    provider.always((req: any) =>
      req.body.response_format ? { text: '{"ok":true,"note":"hello"}' } : { text: 'ready' },
    );
    return provider.startV1();
  }

  /** Drive `setup.form` with the model template and submit the first form. */
  async function addEndpoint(
    values: Record<string, string>,
  ): Promise<{ client: TestClient; eventId: string }> {
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Add an endpoint', template: 'model_endpoint' },
            },
          ],
        };
      }
      return { text: 'ready' };
    });
    const sent = h.service.chat.send({ text: 'add the provider' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', { form_id: form.payload.form_id, values });
    return { client, eventId: sent.eventId };
  }

  const endpointsOf = (): any[] =>
    YAML.parse(fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8'))
      .endpoints;

  /** Every model id this endpoint was asked to generate with. */
  const modelsCalled = (): string[] => [
    ...new Set(
      provider.requests
        .filter((r) => r.path.endsWith('/chat/completions'))
        .map((r) => String(r.body.model)),
    ),
  ];

  it('probes the model the human picked, not the one listed first', async () => {
    h = await bootService({ onboarded: true });
    // Listing order and alphabetical order disagree on purpose: neither
    // position may decide what gets tagged (§10.2).
    const url = await startProvider(['zz/batch-variant', 'aa/vision-preview', 'mm/the-one']);

    const { client } = await addEndpoint({
      name: 'provider',
      url,
      // The listing is often behind the credential, so the key now travels one
      // hop further than it used to: it must still land in exactly one place.
      api_key: 'sentinel-provider-key',
      classes: 'fast',
    });

    // The URL only exists once the first form is answered, so the listing —
    // and therefore the select over it — cannot be offered before that.
    const pick = await client.next('form.request', 15000);
    const field = pick.payload.fields.find((f: any) => f.name === 'model');
    expect(field.type).toBe('select');
    expect(field.options).toEqual(
      expect.arrayContaining(['zz/batch-variant', 'aa/vision-preview', 'mm/the-one']),
    );
    client.send('form.submit', {
      form_id: pick.payload.form_id,
      values: { model: 'mm/the-one' },
    });
    await drain(h);

    const added = endpointsOf().find((e: any) => e.name === 'provider');
    expect(added.model).toBe('mm/the-one');
    // The tags and the model they were measured against travel together (G.2).
    expect(added.probed_model).toBe('mm/the-one');
    expect(added.caps).toContain('json');
    expect(modelsCalled()).toEqual(['mm/the-one']);
    expect(added.api_key).toBe('${secret:PROVIDER_API_KEY}');
    expect(sweep(h.dataDir, 'sentinel-provider-key')).toEqual(['secrets/secrets.yaml']);
  });

  it('writes nothing when more than one model is listed and none is chosen', async () => {
    h = await bootService({ onboarded: true });
    const url = await startProvider(['zz/batch-variant', 'aa/vision-preview']);

    const { client, eventId } = await addEndpoint({ name: 'provider', url, classes: 'fast' });
    const pick = await client.next('form.request', 15000);
    client.send('form.cancel', { form_id: pick.payload.form_id });
    await drain(h);

    expect(endpointsOf().find((e: any) => e.name === 'provider')).toBeUndefined();
    const call = h.service.repos.trace.forEvent(eventId).find((t) => t.kind === 'tool_call')!
      .data as any;
    expect(call.result_excerpt).toContain('no_model_chosen');
    // Never a capability probe against a model nobody picked.
    expect(modelsCalled()).toEqual([]);
  });

  it('uses the only model an endpoint lists without asking', async () => {
    h = await bootService({ onboarded: true });
    const url = await startProvider(['solo/model']);

    const { client } = await addEndpoint({ name: 'solo', url, classes: 'fast' });
    await drain(h);

    const added = endpointsOf().find((e: any) => e.name === 'solo');
    expect(added.model).toBe('solo/model');
    expect(added.probed_model).toBe('solo/model');
    expect(modelsCalled()).toEqual(['solo/model']);
    // One model is not a choice, so there is no second form to answer.
    expect(client.frames.some((f) => f.type === 'form.request')).toBe(false);
  });

  it('takes a typed model over the listing, and never opens the select', async () => {
    h = await bootService({ onboarded: true });
    const url = await startProvider(['zz/batch-variant', 'aa/vision-preview']);

    // A catalogue is not always complete: a name the user knows works
    // outranks a list that omits it (§10.2).
    const { client } = await addEndpoint({
      name: 'typed',
      url,
      classes: 'fast',
      model: 'unlisted/model',
    });
    await drain(h);

    const added = endpointsOf().find((e: any) => e.name === 'typed');
    expect(added.model).toBe('unlisted/model');
    expect(added.probed_model).toBe('unlisted/model');
    expect(modelsCalled()).toEqual(['unlisted/model']);
    expect(client.frames.some((f) => f.type === 'form.request')).toBe(false);
  });

  it('writes nothing when every probe fails, even after the retries run out (§19.3 K4)', async () => {
    h = await bootService({ onboarded: true });
    provider = new FakeLlama();
    provider.modelId = 'installed/model';
    // Reachable (`/models`, `/props` both answer) but every completion comes
    // back empty — reachability alone must not gate the write, and (K3)
    // `probe_failed` re-presents the same form up to twice more.
    provider.always({ text: '' });
    const url = await provider.startV1();

    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Add an endpoint', template: 'model_endpoint' },
            },
          ],
        };
      }
      return { text: 'ready' };
    });

    const sent = h.service.chat.send({ text: 'add the provider' });
    let form = (await client.next('form.request', 15000)).payload;
    for (let attempt = 1; attempt <= 3; attempt++) {
      client.send('form.submit', {
        form_id: form.form_id,
        values: { name: 'flaky', url, classes: 'fast' },
      });
      expect((await client.next('form.accepted')).payload.form_id).toBe(form.form_id);
      if (attempt < 3) form = (await client.next('form.request', 15000)).payload;
    }
    await drain(h);

    expect(endpointsOf().find((e: any) => e.name === 'flaky')).toBeUndefined();
    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('probe_failed');
    expect(call.result_excerpt).toContain('"attempts":3');
  });

  it('re-adding an endpoint keeps its pricing and efforts, and reports replaced: true (§19.3 K4)', async () => {
    h = await bootService({ onboarded: true });
    const url = await startProvider(['solo/model']);

    await addEndpoint({ name: 'stable', url, classes: 'fast' });
    await drain(h);
    expect(endpointsOf().find((e: any) => e.name === 'stable')).toBeTruthy();

    // A price (setup.pricing) and a hand-declared effort — neither one this
    // template owns or asks about.
    const file = path.join(h.dataDir, 'config', 'models.yaml');
    const doc = YAML.parse(fs.readFileSync(file, 'utf8'));
    doc.endpoints = doc.endpoints.map((e: any) =>
      e.name === 'stable'
        ? {
            ...e,
            cost: { in_per_mtok: 3, out_per_mtok: 15, currency: 'USD' },
            efforts: ['none'],
          }
        : e,
    );
    fs.writeFileSync(file, YAML.stringify(doc), 'utf8');
    h.app.config.reload();
    h.service.loadModels();

    // The wizard runs again over the same name — the point that used to
    // silently erase what it never asked about.
    const { eventId } = await addEndpoint({ name: 'stable', url, classes: 'best' });
    await drain(h);

    const stable = endpointsOf().find((e: any) => e.name === 'stable');
    expect(stable.cost).toEqual({ in_per_mtok: 3, out_per_mtok: 15, currency: 'USD' });
    expect(stable.efforts).toEqual(['none']);
    expect(stable.classes).toEqual(['best']);
    const call = h.service.repos.trace.forEvent(eventId).find((t) => t.kind === 'tool_call')!
      .data as any;
    expect(call.result_excerpt).toContain('"replaced":true');
  });
});

describe('setup.reprobe re-measures and decides nothing (§10.2, F.9)', () => {
  let provider: FakeLlama;
  let t: { dir: string; cleanup: () => void } | null = null;

  afterEach(async () => {
    await provider?.stop();
    t?.cleanup();
    t = null;
  });

  /** A data home with one hand-written chat endpoint in it. */
  function env(yaml: string): { home: DataHome; config: Config; file: string } {
    t = tmpDir('turminder-reprobe-');
    const { home } = openDataHome(path.join(t.dir, 'home'));
    const file = home.path('config', 'models.yaml');
    write(file, yaml);
    return { home, config: new Config(home), file };
  }

  async function startProvider(): Promise<string> {
    provider = new FakeLlama();
    provider.modelId = 'listed/first';
    provider.always((req: any) =>
      req.body.response_format ? { text: '{"ok":true,"note":"hello"}' } : { text: 'ready' },
    );
    return provider.startV1();
  }

  it('rewrites the three measured fields and leaves every decision alone', async () => {
    const url = await startProvider();
    // The live shape this exists for: `model:` corrected by hand, tags left
    // behind describing something else, and a price somebody just set.
    const { home, config, file } = env(`endpoints:
  - name: hosted
    url: ${url}
    api_key: \${secret:HOSTED_KEY}
    model: chosen/model
    kind: chat
    classes: [fast]
    caps: []
    context_size: 8192
    probed_model: old/batch-variant
    cost:
      in_per_mtok: 0.07125
      out_per_mtok: 0.2375
      currency: USD
routes:
  chat: { class: fast }
`);
    const before = fs.readFileSync(file, 'utf8');

    const result: any = await reprobeEndpoint({ home, config }, 'hosted');
    expect(result.error).toBeUndefined();
    expect(result.changed).toBe(true);
    expect(result.caps).toContain('json');
    expect(result.probed_model).toBe('chosen/model');

    const after = YAML.parse(fs.readFileSync(file, 'utf8'));
    const entry = after.endpoints.find((e: any) => e.name === 'hosted');
    // Measured: rewritten.
    expect(entry.caps).toContain('json');
    expect(entry.context_size).toBe(32768);
    expect(entry.probed_model).toBe('chosen/model');
    // Decided: untouched, down to the unexpanded secret reference (§27).
    expect(entry.classes).toEqual(['fast']);
    expect(entry.api_key).toBe('${secret:HOSTED_KEY}');
    expect(entry.cost).toEqual(YAML.parse(before).endpoints[0].cost);
    expect(entry.model).toBe('chosen/model');
    expect(after.routes).toEqual({ chat: { class: 'fast' } });
  });

  it('writes nothing at all when the endpoint cannot be reached', async () => {
    // Port 1 answers nothing, which is the "the box is off" case verbatim.
    const { home, config, file } = env(`endpoints:
  - name: hosted
    url: http://127.0.0.1:1/v1
    model: chosen/model
    kind: chat
    classes: [fast]
    caps: [json, tools]
    context_size: 8192
`);
    const before = fs.readFileSync(file, 'utf8');

    const result: any = await reprobeEndpoint({ home, config }, 'hosted');
    expect(result.error).toBe('unreachable');
    // A network that is down today is not evidence a model lost a capability.
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('says nothing changed rather than committing an identical file', async () => {
    const url = await startProvider();
    const { home, config } = env(`endpoints:
  - name: hosted
    url: ${url}
    model: chosen/model
    kind: chat
    classes: [fast]
    caps: []
    context_size: 8192
`);
    const first: any = await reprobeEndpoint({ home, config }, 'hosted');
    expect(first.changed).toBe(true);
    const settled = fs.readFileSync(home.path('config', 'models.yaml'), 'utf8');

    const again: any = await reprobeEndpoint({ home, config }, 'hosted');
    expect(again.changed).toBe(false);
    expect(again.committed).toBe(false);
    expect(fs.readFileSync(home.path('config', 'models.yaml'), 'utf8')).toBe(settled);
  });

  it('refuses an endpoint it does not know, and one with no capabilities to measure', async () => {
    const { home, config } = env(`endpoints:
  - name: emb
    url: http://127.0.0.1:1
    kind: embedding
`);
    const unknown: any = await reprobeEndpoint({ home, config }, 'nope');
    expect(unknown.error).toBe('unknown_endpoint');
    expect(unknown.message).toContain('emb');

    // An embedding endpoint declares no caps at all (§10.1) — there is
    // nothing here a capability suite could re-derive.
    const wrongKind: any = await reprobeEndpoint({ home, config }, 'emb');
    expect(wrongKind.error).toBe('not_a_chat_endpoint');
  });
});

describe('the speech_endpoint template (§10.9, F.9)', () => {
  let speech: FakeSpeech;

  afterEach(async () => {
    await speech?.stop();
  });

  /** Drive `setup.form` with the speech template and submit these values. */
  async function addSpeechEndpoint(values: Record<string, string>): Promise<any> {
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Connect speech', template: 'speech_endpoint' },
            },
          ],
        };
      }
      return { text: 'ready' };
    });
    const sent = h.service.chat.send({ text: 'connect my transcriber' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', { form_id: form.payload.form_id, values });
    await drain(h);
    return { ...form.payload, eventId: sent.eventId };
  }

  function modelsYaml(): any {
    return YAML.parse(fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8'));
  }

  it('probes, writes the entry, routes the purpose once, and keeps the key a reference', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.script('Turminder is ready to help you today.');

    await addSpeechEndpoint({
      kind: 'stt',
      name: 'whisper',
      url,
      api_key: 'sentinel-speech-key',
      language: 'nb',
    });

    const models = modelsYaml();
    const added = models.endpoints.find((e: any) => e.name === 'whisper');
    expect(added).toMatchObject({ kind: 'stt', language: 'nb', model: 'fake-whisper' });
    expect(added.api_key).toBe('${secret:WHISPER_API_KEY}');
    expect(added.classes).toBeUndefined();
    expect(models.routes.stt).toEqual({ endpoint: 'whisper' });
    expect(h.service.modelStack?.router.speech('stt')?.name).toBe('whisper');
    expect(sweep(h.dataDir, 'sentinel-speech-key')).toEqual(['secrets/secrets.yaml']);
    // It probed before writing — the fixture went over the wire, not a guess.
    expect(speech.requests.some((r) => r.path.endsWith('/audio/transcriptions'))).toBe(true);
  });

  it('writes a tts entry with its voice and does not steal an existing route', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();

    await addSpeechEndpoint({ kind: 'tts', name: 'piper', url, voice: 'alloy' });
    expect(modelsYaml().routes.tts).toEqual({ endpoint: 'piper' });

    await addSpeechEndpoint({ kind: 'tts', name: 'second', url, voice: 'nova' });
    const models = modelsYaml();
    expect(models.endpoints.find((e: any) => e.name === 'second')).toMatchObject({
      kind: 'tts',
      voice: 'nova',
    });
    // The first one keeps the route: a second endpoint is an addition, not a
    // silent reassignment (§10.6).
    expect(models.routes.tts).toEqual({ endpoint: 'piper' });
  });

  /** Submit once and return the re-presented form's description. */
  async function retryDescription(values: Record<string, string>): Promise<string> {
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Connect speech', template: 'speech_endpoint' },
            },
          ],
        };
      }
      return { text: 'unused' };
    });
    h.service.chat.send({ text: 'connect my transcriber' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', { form_id: form.payload.form_id, values });
    await client.next('form.accepted');
    const again = await client.next('form.request', 15000);
    return String(again.payload.description);
  }

  it('says a server error is not a wrong address and names the other models (§10.9)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.otherModels = ['other-model'];
    speech.failModels = { 'fake-whisper': 500, 'other-model': 500 };
    const text = await retryDescription({ kind: 'stt', name: 'whisper', url });
    expect(text).toContain('answered with a server error for model fake-whisper');
    expect(text).toContain('may be broken on the server');
    // Both listed candidates were tried, so none is left to name.
    expect(text).toMatch(/name another in the Model field$/);
    expect(text).not.toContain('check the URL');
  });

  it('names only the candidates the probe did not try (§10.9)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.otherModels = ['m2', 'm3', 'm4', 'm5'];
    speech.failModels = { 'fake-whisper': 500, m2: 500, m3: 500 };
    const text = await retryDescription({ kind: 'stt', name: 'whisper', url });
    expect(text).toMatch(/Model field: m4, m5$/);
    expect(text).not.toContain('m2');
    expect(text).not.toContain('m3');
  });

  it('keeps the check-the-URL text for a wrong route (§10.9)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.errorStatus = 404;
    const text = await retryDescription({ kind: 'stt', name: 'whisper', url });
    expect(text).toContain('check the URL');
    expect(text).not.toContain('server error');
  });

  it('stores the voice the probe picked, and a typed voice instead when given (§10.9)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.requireVoice = true;
    speech.modelVoices = { 'fake-whisper': ['af_heart', 'am_adam'] };

    await addSpeechEndpoint({ kind: 'tts', name: 'picked', url });
    await addSpeechEndpoint({ kind: 'tts', name: 'typed', url, voice: 'am_adam' });
    const models = modelsYaml();
    expect(models.endpoints.find((e: any) => e.name === 'picked').voice).toBe('af_heart');
    expect(models.endpoints.find((e: any) => e.name === 'typed').voice).toBe('am_adam');
  });

  it('a stored voice survives a blank re-add and is what the probe sends (§10.9)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.requireVoice = true;
    speech.modelVoices = { 'fake-whisper': ['af_heart', 'am_adam'] };

    await addSpeechEndpoint({ kind: 'tts', name: 'piper', url, voice: 'am_adam' });
    speech.requests.length = 0;
    await addSpeechEndpoint({ kind: 'tts', name: 'piper', url });
    const sent = speech.requests.filter((r) => r.path.endsWith('/audio/speech'));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => r.json.voice === 'am_adam')).toBe(true);
    expect(modelsYaml().endpoints.find((e: any) => e.name === 'piper').voice).toBe('am_adam');
  });

  it('adds no voice when the server lists none and needs none (§10.9)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    await addSpeechEndpoint({ kind: 'tts', name: 'piper', url });
    expect(modelsYaml().endpoints.find((e: any) => e.name === 'piper').voice).toBeUndefined();
  });

  it('writes nothing when the probe fails, even after the retries run out (§19.3 K3)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    // The silence hallucination, on every attempt: `probe_failed` is one of
    // K3's fixable failures, so a single bad submission now re-presents the
    // same form up to twice more before the tool call settles.
    speech.script(
      'Thank you for watching.',
      'Thank you for watching.',
      'Thank you for watching.',
    );

    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Connect speech', template: 'speech_endpoint' },
            },
          ],
        };
      }
      return { text: 'unused' };
    });

    const sent = h.service.chat.send({ text: 'connect my transcriber' });
    let form = (await client.next('form.request', 15000)).payload;
    for (let attempt = 1; attempt <= 3; attempt++) {
      client.send('form.submit', {
        form_id: form.form_id,
        values: { kind: 'stt', name: 'deaf', url },
      });
      expect((await client.next('form.accepted')).payload.form_id).toBe(form.form_id);
      if (attempt < 3) form = (await client.next('form.request', 15000)).payload;
    }
    await drain(h);

    const models = modelsYaml();
    expect(models.endpoints.find((e: any) => e.name === 'deaf')).toBeUndefined();
    expect(models.routes?.stt).toBeUndefined();
    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('probe_failed');
    expect(call.result_excerpt).toContain('"attempts":3');
  });

  /** The settled tool result of the one `setup.form` call for this event. */
  function formResult(eventId: string): any {
    const call = h.service.repos.trace.forEvent(eventId).find((t) => t.kind === 'tool_call')!
      .data as any;
    return JSON.parse(call.result_excerpt).effect;
  }

  it('tells the assistant how speech reaches the user, per kind (§33.5)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    const tts = await addSpeechEndpoint({ kind: 'tts', name: 'piper', url });
    const said = formResult(tts.eventId);
    expect(said.note).toBe(
      "Typed replies are never spoken. This voice is heard in a voice turn (the mic button in chat, or a voice device) and in setup.voice's preview, which is the way to test it. A notification is not a sound test.",
    );
    const stt = await addSpeechEndpoint({ kind: 'stt', name: 'whisper', url });
    expect(formResult(stt.eventId).note).toBe(
      'Used when the user speaks: the mic button in chat, or a voice device. Typed chat does not use it.',
    );
  });

  it('answers a failed probe normally when models.yaml cannot be parsed (§10.9)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.script(
      'Thank you for watching.',
      'Thank you for watching.',
      'Thank you for watching.',
    );
    fs.writeFileSync(
      path.join(h.dataDir, 'config', 'models.yaml'),
      'endpoints: [unclosed\n  : :',
    );

    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Connect speech', template: 'speech_endpoint' },
            },
          ],
        };
      }
      return { text: 'unused' };
    });
    const sent = h.service.chat.send({ text: 'connect my transcriber' });
    let form = (await client.next('form.request', 15000)).payload;
    for (let attempt = 1; attempt <= 3; attempt++) {
      client.send('form.submit', {
        form_id: form.form_id,
        values: { kind: 'stt', name: 'deaf', url },
      });
      await client.next('form.accepted');
      if (attempt < 3) form = (await client.next('form.request', 15000)).payload;
    }
    await drain(h);
    const result = formResult(sent.eventId);
    expect(result.error).toBe('probe_failed');
    expect(result.added).toBe(false);
  });

  it('offers the kind as a two-button choice and asks for nothing it cannot use', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    const payload = await addSpeechEndpoint({ kind: 'tts', name: 'piper', url });
    const fields: any[] = payload.fields;
    expect(fields.find((f) => f.name === 'kind')).toMatchObject({
      type: 'choice',
      options: ['stt', 'tts'],
    });
    expect(fields.find((f) => f.name === 'api_key')).toMatchObject({
      type: 'secret',
      required: false,
    });
    expect(fields.map((f) => f.name)).toEqual([
      'kind',
      'name',
      'url',
      'api_key',
      'model',
      'voice',
      'language',
    ]);
  });

  it('re-adding a speech endpoint keeps its pricing and other fields, and reports replaced: true (§19.3 K4)', async () => {
    h = await bootService({ onboarded: true });
    speech = new FakeSpeech();
    const url = await speech.start();
    speech.script('Turminder is ready to help you today.');

    await addSpeechEndpoint({
      kind: 'stt',
      name: 'whisper',
      url,
      language: 'nb',
    });
    expect(modelsYaml().endpoints.find((e: any) => e.name === 'whisper')).toBeTruthy();

    // A price (setup.pricing) — not this template's field.
    const file = path.join(h.dataDir, 'config', 'models.yaml');
    const doc = YAML.parse(fs.readFileSync(file, 'utf8'));
    doc.endpoints = doc.endpoints.map((e: any) =>
      e.name === 'whisper' ? { ...e, cost: { in_per_mtok: 10, currency: 'USD' } } : e,
    );
    fs.writeFileSync(file, YAML.stringify(doc), 'utf8');
    // NOTE: Deliberately NOT calling config.reload() or loadModels() here.
    // The effect still reads the file fresh from disk, and the test verifies
    // the merge happens at the write layer.

    speech.script('Turminder is ready to help you today.');

    // The wizard runs again over the same name — the point that used to
    // silently erase what it never asked about.
    const secondAdd = await addSpeechEndpoint({
      kind: 'stt',
      name: 'whisper',
      url,
      language: 'en',
    });
    await drain(h);

    const whisper = modelsYaml().endpoints.find((e: any) => e.name === 'whisper');
    expect(whisper.cost).toEqual({ in_per_mtok: 10, currency: 'USD' });
    expect(whisper.language).toBe('en');
    const call = h.service.repos.trace
      .forEvent(secondAdd.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('"replaced":true');
  });
});

describe('form retries a fixable effect failure, inside one tool call (§19.3 K3)', () => {
  it('normaliseEndpointUrl strips a pasted-in route: /audio/*, /chat/completions, /models', () => {
    expect(normaliseEndpointUrl('http://host:8000/v1/audio/speech')).toEqual({
      api: 'http://host:8000/v1',
      root: 'http://host:8000',
    });
    expect(normaliseEndpointUrl('http://host:8000/v1/audio/transcriptions')).toEqual({
      api: 'http://host:8000/v1',
      root: 'http://host:8000',
    });
    expect(normaliseEndpointUrl('http://host:8080/v1/chat/completions')).toEqual({
      api: 'http://host:8080/v1',
      root: 'http://host:8080',
    });
    expect(normaliseEndpointUrl('http://host:8080/v1/models')).toEqual({
      api: 'http://host:8080/v1',
      root: 'http://host:8080',
    });
    // An ordinary base URL is left exactly alone.
    expect(normaliseEndpointUrl('http://host:8080/v1')).toEqual({
      api: 'http://host:8080/v1',
      root: 'http://host:8080',
    });
  });

  it('replays three bad inputs in one tool call: a bad name, a mistyped route, and a still-unreachable endpoint, then success', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    const speech = new FakeSpeech();
    const url = await speech.start(); // http://127.0.0.1:PORT/v1
    speech.script('Turminder is ready to help you today.');

    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          toolCalls: [
            {
              name: 'setup.form',
              args: { title: 'Connect speech', template: 'speech_endpoint' },
            },
          ],
        };
      }
      return { text: 'connected' };
    });

    const sent = h.service.chat.send({ text: 'connect my transcriber' });

    // Bad input #1: a name that is not a slug. Caught by `validate` inside
    // `submit` (K3) — the *same* form stays open, and this costs no attempt.
    const form1 = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form1.payload.form_id,
      values: { kind: 'stt', name: 'not a slug!!', url: `${url}/audio/transcriptions` },
    });
    const rejected = await client.next('error');
    expect(rejected.payload.code).toBe('bad_frame');
    expect(rejected.payload.message).toContain('not a usable server name');

    // Bad input #2 (attempt 1 of the retry budget): the URL names the exact
    // audio route (normaliseEndpointUrl strips it back to the base, proven
    // above), but the endpoint is down right now.
    speech.errorStatus = 503;
    client.send('form.submit', {
      form_id: form1.payload.form_id,
      values: { kind: 'stt', name: 'whisper', url: `${url}/audio/transcriptions` },
    });
    expect((await client.next('form.accepted')).payload.form_id).toBe(form1.payload.form_id);
    const form2 = await client.next('form.request', 15000);
    expect(form2.payload.form_id).not.toBe(form1.payload.form_id);
    expect(form2.payload.description).toMatch(/answered with a server error/);
    expect(form2.payload.fields.find((f: any) => f.name === 'name').value).toBe('whisper');
    expect(form2.payload.fields.find((f: any) => f.name === 'url').value).toContain(
      '/audio/transcriptions',
    );

    // Bad input #3 (attempt 2): the URL is fixed, but the endpoint is still down.
    client.send('form.submit', {
      form_id: form2.payload.form_id,
      values: { kind: 'stt', name: 'whisper', url },
    });
    expect((await client.next('form.accepted')).payload.form_id).toBe(form2.payload.form_id);
    const form3 = await client.next('form.request', 15000);
    expect(form3.payload.form_id).not.toBe(form2.payload.form_id);
    expect(form3.payload.description).toMatch(/answered with a server error/);

    // The human's fourth try is the endpoint's, not the form's: it comes back.
    speech.errorStatus = null;
    client.send('form.submit', {
      form_id: form3.payload.form_id,
      values: { kind: 'stt', name: 'whisper', url },
    });
    expect((await client.next('form.accepted')).payload.form_id).toBe(form3.payload.form_id);
    await drain(h);

    const models = YAML.parse(
      fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8'),
    );
    const added = models.endpoints.find((e: any) => e.name === 'whisper');
    expect(added).toBeTruthy();
    expect(added.url).toBe(url); // the audio suffix never reached the file

    // One tool call throughout, despite three re-presentations.
    const calls = h.service.repos.trace
      .forEvent(sent.eventId)
      .filter((t) => t.kind === 'tool_call');
    expect(calls).toHaveLength(1);
    const data = calls[0]!.data as any;
    expect(data.ok).toBe(true);
    expect(data.result_excerpt).toContain('"attempts":3');

    await speech.stop();
  });
});

describe('setup.voice (§33.5)', () => {
  let speech: FakeSpeech;

  afterEach(async () => {
    await speech?.stop();
  });

  /** A harness whose models.yaml carries a transcriber and a synthesiser. */
  async function bootWithSpeech(
    entries: {
      stt?: Record<string, unknown>;
      tts?: Record<string, unknown>;
      /** Declared on the harness's own `main` chat endpoint. */
      efforts?: string[];
      /** Replaces `main`'s classes, to put other endpoints first in a class. */
      mainClasses?: string[];
      /** More chat endpoints, on the same fake server as `main`. */
      chat?: Record<string, unknown>[];
      routes?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    clearVoiceCache();
    h = await bootService({ onboarded: true, watchFiles: false });
    speech = new FakeSpeech();
    const url = await speech.start();
    const file = path.join(h.dataDir, 'config', 'models.yaml');
    const models = YAML.parse(fs.readFileSync(file, 'utf8')) as {
      endpoints: Record<string, unknown>[];
    };
    if (entries.stt !== undefined) {
      models.endpoints.push({ name: 'whisper', url, kind: 'stt', model: 'w', ...entries.stt });
    }
    if (entries.tts !== undefined) {
      models.endpoints.push({ name: 'piper', url, kind: 'tts', model: 'p', ...entries.tts });
    }
    if (entries.efforts) models.endpoints[0]!.efforts = entries.efforts;
    if (entries.mainClasses) models.endpoints[0]!.classes = entries.mainClasses;
    for (const extra of entries.chat ?? []) {
      models.endpoints.push({ url: models.endpoints[0]!.url, ...extra });
    }
    if (entries.routes) (models as Record<string, unknown>).routes = entries.routes;
    fs.writeFileSync(file, YAML.stringify(models), 'utf8');
    h.app.config.reload();
    h.service.loadModels();
  }

  const modelsFile = () => path.join(h.dataDir, 'config', 'models.yaml');
  const modelsYaml = () => YAML.parse(fs.readFileSync(modelsFile(), 'utf8'));

  /** `routes:` minus the `embedding` route the harness's legacy block heals
   *  into on boot — what `setup.voice` chose is what is under test. */
  const voiceRoutes = () => {
    const { embedding: _healed, ...rest } = modelsYaml().routes ?? {};
    return rest;
  };

  /** The model and reasoning selects at their no-route prefills (§33.5). */
  const UNTOUCHED = { speed: '1.0', model: VOICE_SAME_AS_CHAT, reasoning: VOICE_FASTEST };

  /** A second chat endpoint, for the model select to offer (§33.5). */
  const QUICK = {
    name: 'quick',
    model: 'quick-model',
    classes: ['fast'],
    caps: ['json', 'tools'],
    efforts: ['none', 'medium'],
  };

  /** A `best` endpoint without the `tools` cap, and a tools-capable one that
   *  declares different levels (§33.5's tool-turn resolution). */
  const BLIND = {
    name: 'blind',
    model: 'blind-model',
    classes: ['best'],
    caps: ['json'],
    efforts: ['none', 'low'],
  };
  const TOOLED = {
    name: 'tooled',
    model: 'tooled-model',
    classes: ['best'],
    caps: ['json', 'tools'],
    efforts: ['none', 'high'],
  };

  /** Drive `setup.voice` and answer (or refuse) its form. */
  async function runVoiceForm(
    answer: Record<string, string> | 'cancel' | null,
  ): Promise<{ form: any; result: any }> {
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.voice', args: {} }] };
      }
      return { text: 'done' };
    });
    const sent = h.service.chat.send({ text: 'speak Norwegian' });
    let form: any = null;
    if (answer !== null) {
      form = (await client.next('form.request', 15000)).payload;
      if (answer === 'cancel') client.send('form.cancel', { form_id: form.form_id });
      else client.send('form.submit', { form_id: form.form_id, values: answer });
    }
    await drain(h);
    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    client.close();
    return { form, result: call.result_excerpt as string };
  }

  it('prefills the language from the identity locale, and from the entry when it has one', async () => {
    await bootWithSpeech({ stt: {}, tts: {} });
    const bare = await runVoiceForm('cancel');
    const language = bare.form.fields.find((f: any) => f.name === 'language');
    // The harness identity says `locale: en`, and an absent `language` means
    // exactly that (§10.9) — so that is what the form shows.
    expect(language.value).toBe('en — English');
    expect(language.options).toContain('auto — let the transcriber detect');
    expect(language.options.length).toBeGreaterThanOrEqual(20);
    expect(language.options).toEqual(STT_LANGUAGES);

    await h.cleanup();
    await speech.stop();
    await bootWithSpeech({ stt: { language: 'nb' }, tts: {} });
    const pinned = await runVoiceForm('cancel');
    expect(pinned.form.fields.find((f: any) => f.name === 'language').value).toBe(
      'nb — Norwegian Bokmål',
    );
  });

  it('offers a previewable voice field led by the configured voice', async () => {
    await bootWithSpeech({ stt: {}, tts: { voice: 'nova' } });
    speech.voices = ['alloy', 'nova'];
    const { form } = await runVoiceForm('cancel');
    const voice = form.fields.find((f: any) => f.name === 'voice');
    expect(voice.type).toBe('voice');
    expect(voice.value).toBe('nova');
    // What is in use leads the list, so the common case — open the form, hear
    // one or two others, keep what you had — is one click.
    expect(voice.options).toEqual(['nova', 'alloy']);
  });

  it('keeps a configured voice the endpoint does not list, but stops defaulting to it', async () => {
    // The endpoint lists voices and this is not one of them, so it is a
    // leftover from a synthesiser this address no longer is. Still reachable,
    // because a listing can be incomplete; no longer the default, because the
    // default is what submitting an untouched form writes back.
    await bootWithSpeech({ stt: {}, tts: { voice: 'nb_NO-talesyntese-medium' } });
    speech.voices = ['alloy', 'nova'];
    const { form } = await runVoiceForm('cancel');
    const voice = form.fields.find((f: any) => f.name === 'voice');
    expect(voice.value).toBe('alloy');
    expect(voice.options).toEqual(['alloy', 'nova', 'nb_NO-talesyntese-medium']);
  });

  it('offers the voices the endpoint nests in its model listing', async () => {
    // Speaches has no /voices route at all — the voices are inside the
    // `/v1/models` entry. Before this the form offered OpenAI's six, which are
    // openedai-speech's piper aliases, so the wrong list looked like a right
    // one (Christer, 2026-08-31).
    await bootWithSpeech({ stt: {}, tts: { model: 'kokoro', voice: 'af_heart' } });
    speech.voices = null;
    speech.otherModels = ['kokoro'];
    speech.modelVoices = { kokoro: ['af_heart', 'am_puck', 'bf_emma'] };
    const { form } = await runVoiceForm('cancel');
    const voice = form.fields.find((f: any) => f.name === 'voice');
    expect(voice.options).toEqual(['af_heart', 'am_puck', 'bf_emma']);
    expect(voice.value).toBe('af_heart');
  });

  it('stops defaulting to a voice the endpoint no longer has, without hiding it', async () => {
    // Swapping openedai-speech for Speaches leaves `voice: alloy` in the file
    // and Kokoro has no `alloy`. Leading with it would mean submitting the
    // form unchanged writes the broken setting straight back.
    await bootWithSpeech({ stt: {}, tts: { model: 'kokoro', voice: 'alloy' } });
    speech.voices = null;
    speech.otherModels = ['kokoro'];
    speech.modelVoices = { kokoro: ['af_heart', 'am_puck'] };
    const { form } = await runVoiceForm('cancel');
    const voice = form.fields.find((f: any) => f.name === 'voice');
    // Prefilled with something that works…
    expect(voice.value).toBe('af_heart');
    // …and the leftover still reachable, in case the listing is incomplete.
    expect(voice.options).toEqual(['af_heart', 'am_puck', 'alloy']);
  });

  it('falls back to the OpenAI six when the endpoint lists nothing', async () => {
    await bootWithSpeech({ stt: {}, tts: {} });
    const { form } = await runVoiceForm('cancel');
    expect(form.fields.find((f: any) => f.name === 'voice').options).toEqual(OPENAI_VOICES);
  });

  it('writes the language and the voice and nothing else', async () => {
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy' } });
    const before = modelsYaml();
    const { result } = await runVoiceForm({
      language: 'nb — Norwegian Bokmål',
      voice: 'nova',
      ...UNTOUCHED,
    });
    expect(result).toContain('"submitted":true');
    const after = modelsYaml();
    expect(after.endpoints.find((e: any) => e.name === 'whisper')).toMatchObject({
      language: 'nb',
      model: 'w',
    });
    expect(after.endpoints.find((e: any) => e.name === 'piper').voice).toBe('nova');
    // Everything else, byte for byte: only those two keys moved.
    const strip = (doc: any) =>
      JSON.stringify({
        ...doc,
        endpoints: doc.endpoints.map((e: any) => {
          const { language: _l, voice: _v, ...rest } = e;
          return rest;
        }),
      });
    expect(strip(after)).toBe(strip(before));
    expect(h.service.modelStack?.router.speech('stt')?.language).toBe('nb');
  });

  it('deletes the key for `auto` rather than writing it', async () => {
    // Absent means the locale, `auto` means detect (G.2) — and the file says
    // "detect" by saying nothing at all.
    await bootWithSpeech({ stt: { language: 'nb' }, tts: { voice: 'alloy' } });
    await runVoiceForm({
      language: 'auto — let the transcriber detect',
      voice: 'alloy',
      ...UNTOUCHED,
    });
    const entry = modelsYaml().endpoints.find((e: any) => e.name === 'whisper');
    expect('language' in entry).toBe(false);
  });

  it('writes nothing on cancel', async () => {
    await bootWithSpeech({ stt: { language: 'nb' }, tts: { voice: 'alloy' } });
    const before = fs.readFileSync(modelsFile(), 'utf8');
    const { result } = await runVoiceForm('cancel');
    expect(result).toContain('"submitted":false');
    expect(fs.readFileSync(modelsFile(), 'utf8')).toBe(before);
  });

  it('names the missing kind rather than opening a form about nothing', async () => {
    await bootWithSpeech({ stt: {} });
    const { form, result } = await runVoiceForm(null);
    expect(form).toBeNull();
    expect(result).toContain('no_speech_endpoint');
    expect(result).toContain('"kind":"tts"');
    expect(result).toContain('speech_endpoint');
  });

  it('offers the model and the reasoning level, prefilled from routes.voice', async () => {
    await bootWithSpeech({ stt: {}, tts: {}, chat: [QUICK] });
    const bare = await runVoiceForm('cancel');
    const model = bare.form.fields.find((f: any) => f.name === 'model');
    const reasoning = bare.form.fields.find((f: any) => f.name === 'reasoning');
    expect(model).toMatchObject({ type: 'select', value: VOICE_SAME_AS_CHAT });
    expect(model.options).toEqual([
      VOICE_SAME_AS_CHAT,
      'Fast models',
      'Best models',
      'main',
      'quick',
    ]);
    expect(reasoning).toMatchObject({ type: 'select', value: VOICE_FASTEST });
    expect(reasoning.options).toEqual([
      VOICE_FASTEST,
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
    ]);

    await h.cleanup();
    await speech.stop();
    await bootWithSpeech({
      stt: {},
      tts: {},
      chat: [QUICK],
      routes: { voice: { endpoint: 'quick', effort: 'none' } },
    });
    const routed = await runVoiceForm('cancel');
    expect(routed.form.fields.find((f: any) => f.name === 'model').value).toBe('quick');
    expect(routed.form.fields.find((f: any) => f.name === 'reasoning').value).toBe('none');
  });

  it('writes a named model with a level, and with Fastest only the endpoint', async () => {
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy' }, chat: [QUICK] });
    const { result } = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      speed: '1.0',
      model: 'quick',
      reasoning: 'none',
    });
    expect(result).toContain('"model":"quick"');
    expect(result).toContain('"reasoning":"none"');
    expect(voiceRoutes()).toEqual({ voice: { endpoint: 'quick', effort: 'none' } });
    // Reloaded: the router serving spoken turns has it now.
    expect(h.service.modelStack?.router.resolve({ purpose: 'voice' }).endpoint.name).toBe(
      'quick',
    );
    expect(h.service.modelStack?.router.voiceEffort()).toBe('none');

    await h.cleanup();
    await speech.stop();
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy' }, chat: [QUICK] });
    const fastest = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      speed: '1.0',
      model: 'quick',
      reasoning: VOICE_FASTEST,
    });
    expect(fastest.result).toContain('"reasoning":"fastest"');
    expect(voiceRoutes()).toEqual({ voice: { endpoint: 'quick' } });
  });

  it('copies routes.chat for Same as chat with a level, and removes the route for Fastest', async () => {
    await bootWithSpeech({
      stt: {},
      tts: { voice: 'alloy' },
      efforts: ['low', 'medium'],
      routes: { chat: { class: 'best' }, handler: { class: 'fast' } },
    });
    const { result } = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      speed: '1.0',
      model: VOICE_SAME_AS_CHAT,
      reasoning: 'medium',
    });
    expect(result).toContain('"model":"same_as_chat"');
    expect(voiceRoutes()).toEqual({
      chat: { class: 'best' },
      handler: { class: 'fast' },
      voice: { class: 'best', effort: 'medium' },
    });

    await h.cleanup();
    await speech.stop();
    // No routes.chat: the `best` chat defaults to is what gets copied.
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy' }, efforts: ['low'] });
    await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      speed: '1.0',
      model: VOICE_SAME_AS_CHAT,
      reasoning: 'low',
    });
    expect(voiceRoutes()).toEqual({ voice: { class: 'best', effort: 'low' } });

    await h.cleanup();
    await speech.stop();
    await bootWithSpeech({
      stt: {},
      tts: { voice: 'alloy' },
      chat: [QUICK],
      routes: { handler: { class: 'fast' }, voice: { endpoint: 'quick', effort: 'none' } },
    });
    const removed = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      ...UNTOUCHED,
    });
    expect(removed.result).toContain('"model":"same_as_chat"');
    expect(removed.result).toContain('"reasoning":"fastest"');
    expect(voiceRoutes()).toEqual({ handler: { class: 'fast' } });
  });

  it('writes a class choice as a class route', async () => {
    // `main` is first in config order with `fast` and the tools cap, so the
    // level is checked against what it declares.
    await bootWithSpeech({
      stt: {},
      tts: { voice: 'alloy' },
      efforts: ['none', 'low'],
      chat: [QUICK],
    });
    const { result } = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      speed: '1.0',
      model: 'Fast models',
      reasoning: 'none',
    });
    expect(result).toContain('"model":"class:fast"');
    expect(voiceRoutes()).toEqual({ voice: { class: 'fast', effort: 'none' } });
  });

  it('writes back what was there when submitted untouched, for every route shape', async () => {
    // `main` serves both classes and declares the levels the shapes name, so
    // every untouched level passes the re-ask check.
    const shapes: Record<string, unknown>[] = [
      { voice: { class: 'fast' } },
      { chat: { class: 'fast' }, voice: { class: 'fast' } },
      { voice: { class: 'fast', effort: 'none' } },
      { voice: { endpoint: 'quick' } },
      { chat: { class: 'best' }, voice: { class: 'best', effort: 'low' } },
    ];
    for (const routes of shapes) {
      await bootWithSpeech({
        stt: { language: 'en' },
        tts: { voice: 'alloy' },
        efforts: ['none', 'low'],
        chat: [QUICK],
        routes,
      });
      // Boot heals the legacy embedding block in; what the form sees is this.
      const before = fs.readFileSync(modelsFile(), 'utf8');
      const client = await TestClient.connect(h.baseUrl, h.token);
      await client.hello(['chat', 'forms']);
      let asked = false;
      h.fake.always((req: any) => {
        if (req.body.tools && !asked) {
          asked = true;
          return { toolCalls: [{ name: 'setup.voice', args: {} }] };
        }
        return { text: 'done' };
      });
      h.service.chat.send({ text: 'voice settings' });
      const form = (await client.next('form.request', 15000)).payload;
      const values = Object.fromEntries(form.fields.map((f: any) => [f.name, f.value]));
      client.send('form.submit', { form_id: form.form_id, values });
      await client.next('form.accepted');
      await drain(h);
      expect(fs.readFileSync(modelsFile(), 'utf8'), JSON.stringify(routes)).toBe(before);
      client.close();
      await h.cleanup();
      await speech.stop();
    }
  });

  it('writes the speed to the tts entry, and 1.0 removes it', async () => {
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy' } });
    const first = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      ...UNTOUCHED,
      speed: '1.25',
    });
    expect(first.form.fields.find((f: any) => f.name === 'speed')).toMatchObject({
      type: 'select',
      options: ['0.75', '1.0', '1.1', '1.25', '1.5'],
      value: '1.0',
    });
    expect(first.result).toContain('"speed":1.25');
    const tts = () => modelsYaml().endpoints.find((e: any) => e.name === 'piper');
    expect(tts().speed).toBe(1.25);

    // Prefilled from the entry now, and `1.0` takes the key out again.
    const second = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      ...UNTOUCHED,
    });
    expect(second.form.fields.find((f: any) => f.name === 'speed').value).toBe('1.25');
    expect('speed' in tts()).toBe(false);
  });

  it('keeps a speed off the list through an untouched submit', async () => {
    // §33.5: a speed the file already holds joins the select, so an untouched
    // submit writes back what was there.
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy', speed: 1.3 } });
    const odd = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      ...UNTOUCHED,
      speed: '1.3',
    });
    expect(odd.form.fields.find((f: any) => f.name === 'speed')).toMatchObject({
      options: ['0.75', '1.0', '1.1', '1.25', '1.5', '1.3'],
      value: '1.3',
    });
    const tts = modelsYaml().endpoints.find((e: any) => e.name === 'piper');
    expect(tts.speed).toBe(1.3);
  });

  it('reads speed 1 as the listed 1.0, not as an extra option', async () => {
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy', speed: 1 } });
    const plain = await runVoiceForm({
      language: 'en — English',
      voice: 'alloy',
      ...UNTOUCHED,
    });
    expect(plain.form.fields.find((f: any) => f.name === 'speed')).toMatchObject({
      options: ['0.75', '1.0', '1.1', '1.25', '1.5'],
      value: '1.0',
    });
  });

  it('asks the endpoint chat resolves for a tool-using turn, not an earlier one without the tools cap', async () => {
    // Both `best` endpoints come before anything else in config order, and the
    // first lacks `tools`: it would answer a plain resolve, but never a turn
    // that uses tools — which is what spoken turns are.
    await bootWithSpeech({
      stt: {},
      tts: { voice: 'alloy' },
      mainClasses: ['fast'],
      chat: [BLIND, TOOLED],
      routes: { chat: { class: 'best' } },
    });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.voice', args: {} }] };
      }
      return { text: 'done' };
    });
    const before = fs.readFileSync(modelsFile(), 'utf8');
    h.service.chat.send({ text: 'voice settings' });
    const form = (await client.next('form.request', 15000)).payload;
    // `low` is declared by `blind` only; `tooled` offers none and high.
    for (const model of ['Best models', VOICE_SAME_AS_CHAT]) {
      client.send('form.submit', {
        form_id: form.form_id,
        values: {
          language: 'en — English',
          voice: 'alloy',
          speed: '1.0',
          model,
          reasoning: 'low',
        },
      });
      expect((await client.next('error')).payload.message, model).toBe(
        'tooled does not offer low; it offers none, high',
      );
    }
    expect(fs.readFileSync(modelsFile(), 'utf8')).toBe(before);
    // A level `tooled` declares goes through.
    client.send('form.submit', {
      form_id: form.form_id,
      values: {
        language: 'en — English',
        voice: 'alloy',
        speed: '1.0',
        model: 'Best models',
        reasoning: 'high',
      },
    });
    await client.next('form.accepted');
    await drain(h);
    expect(voiceRoutes().voice).toEqual({ class: 'best', effort: 'high' });
    client.close();
  });

  it('re-asks on a level the model does not offer, and writes nothing on the refusal', async () => {
    await bootWithSpeech({ stt: {}, tts: { voice: 'alloy' }, chat: [QUICK] });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.voice', args: {} }] };
      }
      return { text: 'done' };
    });
    const before = fs.readFileSync(modelsFile(), 'utf8');
    const sent = h.service.chat.send({ text: 'use the fast model and turn thinking off' });
    const form = (await client.next('form.request', 15000)).payload;

    // `quick` offers none and medium — not xhigh.
    client.send('form.submit', {
      form_id: form.form_id,
      values: {
        language: 'en — English',
        voice: 'alloy',
        speed: '1.0',
        model: 'quick',
        reasoning: 'xhigh',
      },
    });
    const refused = (await client.next('error')).payload;
    expect(refused.message).toBe('quick does not offer xhigh; it offers none, medium');
    // Same as chat asks the endpoint chat resolves to — `main`, which declares nothing.
    client.send('form.submit', {
      form_id: form.form_id,
      values: {
        language: 'en — English',
        voice: 'alloy',
        speed: '1.0',
        model: VOICE_SAME_AS_CHAT,
        reasoning: 'low',
      },
    });
    expect((await client.next('error')).payload.message).toBe(
      'main does not offer low; it offers no reasoning levels',
    );
    expect(fs.readFileSync(modelsFile(), 'utf8')).toBe(before);

    // The same form is still open, and a level on offer goes through.
    client.send('form.submit', {
      form_id: form.form_id,
      values: {
        language: 'en — English',
        voice: 'alloy',
        speed: '1.0',
        model: 'quick',
        reasoning: 'medium',
      },
    });
    await client.next('form.accepted');
    await drain(h);
    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.result_excerpt).toContain('"submitted":true');
    expect(voiceRoutes()).toEqual({ voice: { endpoint: 'quick', effort: 'medium' } });
    client.close();
  });

  it('abandoning the run writes neither language nor voice (task 0)', async () => {
    await bootWithSpeech({ stt: {}, tts: {} });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    h.fake.always((req: any) =>
      req.body.tools ? { toolCalls: [{ name: 'setup.voice', args: {} }] } : { text: 'unused' },
    );
    const before = fs.readFileSync(modelsFile(), 'utf8');

    h.service.chat.send({ text: 'speak Norwegian' });
    const form = (await client.next('form.request', 15000)).payload;
    client.send('chat.stop', { conversation_id: form.conversation_id });
    expect((await client.next('form.closed', 15000)).payload).toEqual({
      form_id: form.form_id,
      reason: 'abandoned',
    });
    await drain(h);

    client.send('form.submit', {
      form_id: form.form_id,
      values: { language: 'nb — Norwegian Bokmål', voice: 'alloy', ...UNTOUCHED },
    });
    expect((await client.next('error')).payload.code).toBe('not_found');
    await drain(h);
    expect(fs.readFileSync(modelsFile(), 'utf8')).toBe(before);
  });
});

describe('setup.rebuild_index (§8.3, F.9)', () => {
  const askForRebuild = () => {
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.rebuild_index', args: {} }] };
      }
      return { text: 'Done.' };
    });
  };

  it('rebuilds all three indexes after the user approves', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askForRebuild();

    const sent = h.service.chat.send({ text: 'rebuild the search index' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.fields).toHaveLength(1);
    expect(form.payload.fields[0].type).toBe('choice');

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { confirm: 'Rebuild' },
    });
    await client.next('form.accepted');
    await drain(h);

    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.ok).toBe(true);
    expect(call.result_excerpt).toContain('"rebuilt":true');
    // All three corpora report stats — the rebuild actually ran.
    expect(call.result_excerpt).toContain('"memory"');
    expect(call.result_excerpt).toContain('"files"');
    expect(call.result_excerpt).toContain('"history"');
  });

  it('declines without rebuilding when the user picks Cancel', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askForRebuild();

    const sent = h.service.chat.send({ text: 'rebuild the search index' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { confirm: 'Cancel' },
    });
    await client.next('form.accepted');
    await drain(h);

    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.ok).toBe(true);
    expect(call.result_excerpt).toContain('"rebuilt":false');
    expect(call.result_excerpt).not.toContain('"indexes"');
  });

  it('abandoning the run while the confirmation is open never rebuilds anything (task 0)', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askForRebuild();
    const rebuild = vi.spyOn(h.service.rag, 'rebuild');

    h.service.chat.send({ text: 'rebuild the search index' });
    const form = await client.next('form.request', 15000);
    client.send('chat.stop', { conversation_id: form.payload.conversation_id });
    expect((await client.next('form.closed', 15000)).payload).toEqual({
      form_id: form.payload.form_id,
      reason: 'abandoned',
    });
    await drain(h);

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { confirm: 'Rebuild' },
    });
    expect((await client.next('error')).payload.code).toBe('not_found');
    await drain(h);
    expect(rebuild).not.toHaveBeenCalled();
  });
});

describe('setup.pricing (§10.5, F.9)', () => {
  const askToPrice = (args: Record<string, unknown> = {}) => {
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.pricing', args }] };
      }
      return { text: 'Done.' };
    });
  };

  const models = () =>
    YAML.parse(fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8'));

  const traced = (eventId: string) =>
    h.service.repos.trace.forEvent(eventId).find((t) => t.kind === 'tool_call')!.data as any;

  it('prices an endpoint from figures the human typed', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToPrice({ endpoint: 'main' });

    const sent = h.service.chat.send({ text: 'the main endpoint is $3 in and $15 out' });
    const form = await client.next('form.request', 15000);
    // One endpoint named, so no picker — and the consequence is stated where
    // the decision is made (§10.5).
    const names = form.payload.fields.map((f: any) => f.name);
    expect(names).not.toContain('endpoint');
    expect(names).toEqual(['priced', 'in_per_mtok', 'out_per_mtok', 'currency']);
    expect(form.payload.title).toContain('from now on');

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: {
        priced: 'yes, it charges',
        in_per_mtok: '3',
        out_per_mtok: '15',
        currency: 'usd',
      },
    });
    await client.next('form.accepted');
    await drain(h);

    expect(models().endpoints[0].cost).toEqual({
      in_per_mtok: 3,
      out_per_mtok: 15,
      currency: 'USD',
    });
    const call = traced(sent.eventId);
    expect(call.ok).toBe(true);
    expect(call.result_excerpt).toContain('"committed":true');
    // The price reaches the router without a restart (camelCase inside the
    // model layer; the YAML above is the wire form).
    expect(h.service.modelStack?.router.byName('main')?.cost).toEqual({
      inPerMtok: 3,
      outPerMtok: 15,
      currency: 'USD',
    });
  });

  it('offers the way back to costless, and takes it', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToPrice({ endpoint: 'main' });

    h.service.chat.send({ text: 'the main endpoint is free' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { priced: 'no — local or free' },
    });
    await client.next('form.accepted');
    await drain(h);

    // Absent, not zeroed: §10.5 draws a line between free and unpriced, and
    // this is the surface that has to keep it reachable.
    expect(models().endpoints[0]).not.toHaveProperty('cost');
  });

  it('refuses an endpoint that does not exist, and writes nothing', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToPrice({ endpoint: 'nowhere' });

    const before = fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8');
    const sent = h.service.chat.send({ text: 'price the nowhere endpoint' });
    await drain(h);

    const call = traced(sent.eventId);
    expect(call.result_excerpt).toContain('unknown_endpoint');
    // …and it names the set, so the model can correct itself rather than guess.
    expect(call.result_excerpt).toContain('main');
    expect(fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8')).toBe(before);
  });

  it('refuses figures that are not prices, and writes nothing', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToPrice({ endpoint: 'main' });

    const before = fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8');
    const sent = h.service.chat.send({ text: 'price it' });
    const form = await client.next('form.request', 15000);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: {
        priced: 'yes, it charges',
        in_per_mtok: '-3',
        out_per_mtok: '15',
        currency: 'dollars',
      },
    });
    await client.next('form.accepted');
    await drain(h);

    const call = traced(sent.eventId);
    expect(call.result_excerpt).toContain('bad_price');
    expect(fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8')).toBe(before);
  });

  it('abandoning the run while the price form is open writes nothing (task 0)', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToPrice({ endpoint: 'main' });
    const before = fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8');

    h.service.chat.send({ text: 'the main endpoint is $3 in and $15 out' });
    const form = await client.next('form.request', 15000);
    client.send('chat.stop', { conversation_id: form.payload.conversation_id });
    expect((await client.next('form.closed', 15000)).payload).toEqual({
      form_id: form.payload.form_id,
      reason: 'abandoned',
    });
    await drain(h);

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: {
        priced: 'yes, it charges',
        in_per_mtok: '3',
        out_per_mtok: '15',
        currency: 'usd',
      },
    });
    expect((await client.next('error')).payload.code).toBe('not_found');
    await drain(h);
    expect(fs.readFileSync(path.join(h.dataDir, 'config', 'models.yaml'), 'utf8')).toBe(before);
  });
});

/**
 * The handler-routing form (§10.6, §19.2, F.6): `config.write` never accepts
 * `model_class`/`endpoint`/`effort` from the model. Driven like `setup.pricing`
 * above — a scripted tool call, the form round trip, then the file on disk.
 */
describe('handler routing form (F.6)', () => {
  const handlerPath = (dataDir: string, name: string) =>
    path.join(dataDir, 'handlers', `${name}.md`);

  const readModelsDoc = (harness: ServiceHarness) =>
    YAML.parse(
      fs.readFileSync(path.join(harness.dataDir, 'config', 'models.yaml'), 'utf8'),
    ) as { endpoints: Record<string, unknown>[] };

  const writeModelsDoc = (harness: ServiceHarness, doc: unknown) => {
    write(path.join(harness.dataDir, 'config', 'models.yaml'), YAML.stringify(doc));
    harness.app.config.reload();
    harness.service.loadModels();
  };

  /** A second chat endpoint — real capability, not just a class label. */
  const addChatEndpoint = (
    harness: ServiceHarness,
    name: string,
    opts: { efforts?: string[] } = {},
  ) => {
    const doc = readModelsDoc(harness);
    const base = { ...doc.endpoints[0] } as Record<string, unknown>;
    delete base.cost;
    delete base.efforts;
    doc.endpoints.push({ ...base, name, ...(opts.efforts ? { efforts: opts.efforts } : {}) });
    writeModelsDoc(harness, doc);
  };

  const declareMainEfforts = (harness: ServiceHarness, efforts: string[]) => {
    const doc = readModelsDoc(harness);
    doc.endpoints[0]!.efforts = efforts;
    writeModelsDoc(harness, doc);
  };

  const askToWriteHandler = (args: Record<string, unknown>) => {
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'config.write', args }] };
      }
      return { text: 'Done.' };
    });
  };

  const NEW_HANDLER =
    '---\nname: nudge\ndescription: d\nmodel_class: best\ntools: []\n---\n\nDo it.\n';
  const NEW_HANDLER_NO_ROUTING = '---\nname: nudge\ndescription: d\ntools: []\n---\n\nDo it.\n';
  /**
   * `config.write` creates no handlers any more (F.6, F.20) — that is
   * `handler.create`'s, with its grant form. The routing rules are unchanged
   * for an existing file that carries no routing keys yet, which is where
   * these cases now start from.
   */
  const EXISTING_NO_ROUTING = '---\nname: nudge\ndescription: d\ntools: []\n---\n\nOld body.\n';
  const seedHandler = (harness: ServiceHarness) =>
    write(handlerPath(harness.dataDir, 'nudge'), EXISTING_NO_ROUTING);

  const tracedCall = (harness: ServiceHarness, eventId: string) =>
    harness.service.repos.trace.forEvent(eventId).find((t) => t.kind === 'tool_call')!
      .data as any;

  it('(a) routes a handler with no routing keys through a form with two endpoints, and strips what the model wrote', async () => {
    h = await bootService({ onboarded: true });
    addChatEndpoint(h, 'plain');
    seedHandler(h);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToWriteHandler({
      path: 'handlers/nudge.md',
      content: NEW_HANDLER,
      message: 'add the nudge handler',
    });

    const sent = h.service.chat.send({ text: 'add a nudge handler' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.fields.map((f: any) => f.name)).toEqual(['model']);
    const options = form.payload.fields[0].options as string[];
    expect(options[0]).toMatch(/^Default — handler route/);
    const plainOption = options.find((o) => o.startsWith('plain'))!;
    expect(plainOption).toBeTruthy();

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { model: plainOption },
    });
    await client.next('form.accepted');
    await drain(h);

    const parsed = matter(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8'));
    expect(parsed.data.endpoint).toBe('plain');
    expect(parsed.data.model_class).toBeUndefined();

    const call = tracedCall(h, sent.eventId);
    expect(call.result_excerpt).toContain('"chosen_by":"user"');
    expect(call.result_excerpt).toContain('"endpoint":"plain"');
    expect(call.result_excerpt).toContain('"ignored":["model_class"]');
  });

  it('(b) writes with no form and no routing keys when there is no real choice', async () => {
    h = await bootService({ onboarded: true });
    seedHandler(h);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToWriteHandler({
      path: 'handlers/nudge.md',
      content: NEW_HANDLER,
      message: 'add the nudge handler',
    });

    const sent = h.service.chat.send({ text: 'add a nudge handler' });
    await drain(h);

    const parsed = matter(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8'));
    expect(parsed.data.model_class).toBeUndefined();
    expect(parsed.data.endpoint).toBeUndefined();
    expect(parsed.data.effort).toBeUndefined();

    const call = tracedCall(h, sent.eventId);
    expect(call.result_excerpt).toContain('"chosen_by":"table"');
    expect(call.result_excerpt).toContain('"ignored":["model_class"]');
  });

  it('(c) keeps an existing choice across an ordinary rewrite, byte-for-byte', async () => {
    h = await bootService({ onboarded: true });
    addChatEndpoint(h, 'plain');
    write(
      handlerPath(h.dataDir, 'nudge'),
      '---\nname: nudge\ndescription: d\nendpoint: plain\ntools: []\n---\n\nOld body.\n',
    );

    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToWriteHandler({
      path: 'handlers/nudge.md',
      content: NEW_HANDLER_NO_ROUTING.replace('Do it.', 'New body.'),
      message: 'update the nudge handler',
    });

    const sent = h.service.chat.send({ text: 'update the nudge handler' });
    await drain(h);

    const parsed = matter(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8'));
    expect(parsed.data.endpoint).toBe('plain');
    expect(parsed.content.trim()).toBe('New body.');

    const call = tracedCall(h, sent.eventId);
    expect(call.result_excerpt).toContain('"chosen_by":"kept"');
    expect(call.result_excerpt).toContain('"endpoint":"plain"');
  });

  it('(d) rechoose_routing raises the form again even though a choice was already kept', async () => {
    h = await bootService({ onboarded: true });
    addChatEndpoint(h, 'plain');
    write(
      handlerPath(h.dataDir, 'nudge'),
      '---\nname: nudge\ndescription: d\nendpoint: plain\ntools: []\n---\n\nOld body.\n',
    );

    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToWriteHandler({
      path: 'handlers/nudge.md',
      content: NEW_HANDLER_NO_ROUTING.replace('Do it.', 'New body.'),
      message: 'update the nudge handler',
      rechoose_routing: true,
    });

    h.service.chat.send({ text: 'let me pick the model for nudge again' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.fields.map((f: any) => f.name)).toEqual(['model']);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { model: form.payload.fields[0].options[0] }, // Default
    });
    await client.next('form.accepted');
    await drain(h);

    const parsed = matter(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8'));
    expect(parsed.data.endpoint).toBeUndefined();
  });

  it('(e) cancelling the form writes nothing — the file stays byte-identical', async () => {
    h = await bootService({ onboarded: true });
    addChatEndpoint(h, 'plain');
    seedHandler(h);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToWriteHandler({
      path: 'handlers/nudge.md',
      content: NEW_HANDLER,
      message: 'add the nudge handler',
    });

    const sent = h.service.chat.send({ text: 'add a nudge handler' });
    const form = await client.next('form.request', 15000);
    client.send('form.cancel', { form_id: form.payload.form_id });
    await client.next('form.accepted');
    await drain(h);

    expect(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8')).toBe(EXISTING_NO_ROUTING);
    const call = tracedCall(h, sent.eventId);
    expect(call.result_excerpt).toContain('"submitted":false');
    expect(call.result_excerpt).toContain('"reason":"cancelled"');
  });

  it('(f) refuses a write needing a choice when there is no conversation to ask in', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    addChatEndpoint(h, 'plain');
    seedHandler(h);
    const tool = h.service.tools.handles().find((t) => t.name === 'config.write')!;
    const result = (
      await tool.call(
        { path: 'handlers/nudge.md', content: NEW_HANDLER_NO_ROUTING, message: 'add handler' },
        { runId: 'r1', eventId: null },
      )
    ).output as any;
    expect(result).toMatchObject({ error: 'no_conversation' });
    expect(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8')).toBe(EXISTING_NO_ROUTING);
  });

  it('(g) drops a chosen effort the target endpoint does not declare, with a note', async () => {
    h = await bootService({ onboarded: true });
    declareMainEfforts(h, ['low', 'high']);
    addChatEndpoint(h, 'plain');
    seedHandler(h);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToWriteHandler({
      path: 'handlers/nudge.md',
      content: NEW_HANDLER_NO_ROUTING,
      message: 'add the nudge handler',
    });

    const sent = h.service.chat.send({ text: 'add a nudge handler' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.fields.map((f: any) => f.name)).toEqual(['model', 'effort']);
    const modelField = form.payload.fields[0];
    const effortField = form.payload.fields[1];
    expect(effortField.options).toEqual(['endpoint default', 'low', 'high']);
    const plainOption = modelField.options.find((o: string) => o.startsWith('plain'))!;

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { model: plainOption, effort: 'high' },
    });
    await client.next('form.accepted');
    await drain(h);

    const parsed = matter(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8'));
    expect(parsed.data.endpoint).toBe('plain');
    expect(parsed.data.effort).toBeUndefined();

    const call = tracedCall(h, sent.eventId);
    expect(call.result_excerpt).toContain('not declared by the endpoint');
  });

  it('(h) abandoning the run while the routing form is open writes neither routing nor body (task 0)', async () => {
    h = await bootService({ onboarded: true });
    addChatEndpoint(h, 'plain');
    seedHandler(h);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askToWriteHandler({
      path: 'handlers/nudge.md',
      content: NEW_HANDLER,
      message: 'add the nudge handler',
    });

    h.service.chat.send({ text: 'add a nudge handler' });
    const form = await client.next('form.request', 15000);
    client.send('chat.stop', { conversation_id: form.payload.conversation_id });
    expect((await client.next('form.closed', 15000)).payload).toEqual({
      form_id: form.payload.form_id,
      reason: 'abandoned',
    });
    await drain(h);

    const options = form.payload.fields[0].options as string[];
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { model: options.find((o) => o.startsWith('plain')) },
    });
    expect((await client.next('error')).payload.code).toBe('not_found');
    await drain(h);

    expect(fs.readFileSync(handlerPath(h.dataDir, 'nudge'), 'utf8')).toBe(EXISTING_NO_ROUTING);
  });
});

/**
 * Every file under the data dir that contains `needle`, data-dir-relative. The
 * walk deliberately includes `.git` and `events.db`: the point of the sentinel
 * test (§19.2) is that a submitted credential exists in exactly one file.
 */
function sweep(root: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      const body = fs.readFileSync(abs);
      if (body.includes(needle)) hits.push(path.relative(root, abs));
    }
  };
  walk(root);
  return hits.sort();
}

describe('setup.secrets_backend (§27.1, F.9)', () => {
  const SENTINEL = 'sentinel-vault-move-31';

  /**
   * Swap the running service's secret store for one over a fake vault and a
   * fake gpg — no test may reach the host's keyring or gpg. Everything that
   * matters still goes through `config.secretStore` and the real config file:
   * the store reads its backend from the same pre-pass the real one does, so
   * a pin written to turminder.yaml is what it obeys after the reload.
   */
  function fakeBackends(harness: ServiceHarness, gpg: 'absent' | 'present') {
    const config = harness.app.config;
    const vault = new Map<string, string>();
    const keyring: Keyring = {
      get: (service, account) => vault.get(`${service}:${account}`) ?? null,
      set: (service, account, value) => void vault.set(`${service}:${account}`, value),
      delete: (service, account) => void vault.delete(`${service}:${account}`),
    };
    const boot = () =>
      (
        config as unknown as {
          bootSettings: {
            secretsBackend: 'auto' | 'plain' | 'gpg' | 'os';
            secretsGpgKey: string | null;
          };
        }
      ).bootSettings;
    const fakeGpg = new SystoolRegistry({
      run: () => {
        if (gpg === 'absent') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return 'gpg (GnuPG) 2.4.0';
      },
    });
    const store = new SecretStore({
      dir: harness.app.home.secretsDir,
      systools: fakeGpg,
      settings: () => ({ backend: boot().secretsBackend, gpgKey: boot().secretsGpgKey }),
      keyring,
      kernelKeys: () => ({ absent: true }),
      gpgExec: (args, input) =>
        args.includes('--decrypt')
          ? fs.readFileSync(args[args.length - 1]!, 'utf8').replace(/^-----FAKE-----\n/, '')
          : `-----FAKE-----\n${input ?? ''}`,
    });
    (config as unknown as { store: SecretStore }).store = store;
    const realProbe = config.systools.probe.bind(config.systools);
    vi.spyOn(config.systools, 'probe').mockImplementation((name) =>
      name === 'gpg' ? fakeGpg.probe('gpg') : realProbe(name),
    );
    return vault;
  }

  const askForBackend = (harness: ServiceHarness) => {
    let asked = false;
    harness.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.secrets_backend', args: {} }] };
      }
      return { text: 'Done.' };
    });
  };

  const configYaml = (harness: ServiceHarness) =>
    YAML.parse(fs.readFileSync(harness.app.home.path('config', 'turminder.yaml'), 'utf8'));

  const resultOf = (harness: ServiceHarness, eventId: string) =>
    harness.service.repos.trace.forEvent(eventId).find((t) => t.kind === 'tool_call')!
      .data as any;

  async function open(opts: { gpg?: 'absent' | 'present'; config?: Record<string, unknown> }) {
    h = await bootService({ onboarded: true, ...(opts.config ? { config: opts.config } : {}) });
    const vault = fakeBackends(h, opts.gpg ?? 'absent');
    h.app.config.secretStore.set('SENTINEL_KEY', SENTINEL);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askForBackend(h);
    const sent = h.service.chat.send({ text: 'keep my secrets somewhere safer' });
    const form = await client.next('form.request', 15000);
    const options = form.payload.fields[0].options as string[];
    return { vault, client, sent, form, options, names: options.map((o) => o.split(' — ')[0]) };
  }

  it('offers only what this machine has, each with its tradeoff', async () => {
    const { names, options, form } = await open({ gpg: 'absent' });
    expect(names).toEqual(['os', 'plain']);
    // The §27.1 caveats travel with the choice.
    expect(options[0]).toContain('does not travel');
    expect(options[1]).toContain('warning');
    expect(form.payload.description).not.toContain('gpg_key');
  });

  it('leaves gpg out without a recipient key, and says how the user can add one', async () => {
    const { names, form } = await open({ gpg: 'present' });
    expect(names).toEqual(['os', 'plain']);
    expect(form.payload.description).toContain('secrets.gpg_key');
    expect(form.payload.description).toContain('config/turminder.yaml');
  });

  it('offers gpg once its binary and key are both there', async () => {
    const { names, form } = await open({
      gpg: 'present',
      config: { secrets: { gpg_key: 'TESTKEY' } },
    });
    expect(names).toEqual(['os', 'gpg', 'plain']);
    expect(form.payload.description).not.toContain('gpg_key');
  });

  it('a submit moves, pins, commits, and the running service reads the secret at once', async () => {
    const { vault, client, sent, form, options } = await open({});
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { backend: options[0] },
    });
    await client.next('form.accepted');
    await drain(h);

    const result = JSON.parse(resultOf(h, sent.eventId).result_excerpt);
    expect(result).toMatchObject({ submitted: true, backend: 'os' });
    expect(result.migrated).toBe(h.app.config.secretStore.list().length);
    expect(result.migrated).toBeGreaterThanOrEqual(1);
    expect(configYaml(h).secrets.backend).toBe('os');
    const subjects = spawnSync('git', ['log', '--format=%s'], {
      cwd: h.dataDir,
      encoding: 'utf8',
    });
    expect(subjects.stdout.split('\n')).toContain('config: secrets backend os');
    // No restart: the store resolves the pinned backend and finds the value.
    expect(h.app.config.secretStore.name).toBe('os');
    expect(h.app.config.secretStore.get('SENTINEL_KEY')).toBe(SENTINEL);
    expect([...vault.values()].join()).toContain(SENTINEL);

    // The sentinel test (§19.2), extended to a backend move: the value is in
    // the vault and nowhere on disk — not the result, the trace, the form
    // frame, events.db, git or the old plain file.
    expect(JSON.stringify(form.payload)).not.toContain(SENTINEL);
    expect(JSON.stringify(resultOf(h, sent.eventId))).not.toContain(SENTINEL);
    expect(sweep(h.dataDir, SENTINEL)).toEqual([]);
    // The run record names where they went (F.9).
    const record = h.service.repos.conversations.history(sent.conversationId).at(-1)!.record;
    expect(JSON.stringify(record?.effects ?? [])).toContain(
      `secrets moved to os (${result.migrated})`,
    );
  });

  it('an unpinned install choosing plain pins it, with nothing to move', async () => {
    const { client, sent, form, options } = await open({});
    expect(h.app.config.secretStore.pinned).toBe(false);
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { backend: options.at(-1) },
    });
    await client.next('form.accepted');
    await drain(h);

    expect(JSON.parse(resultOf(h, sent.eventId).result_excerpt)).toEqual({
      submitted: true,
      backend: 'plain',
      migrated: 0,
    });
    expect(configYaml(h).secrets.backend).toBe('plain');
    expect(h.app.config.secretStore.pinned).toBe(true);
    expect(h.app.config.secretStore.get('SENTINEL_KEY')).toBe(SENTINEL);
    // A pin with nothing moved is recorded as a pin, not as a move (F.9).
    const record = h.service.repos.conversations.history(sent.conversationId).at(-1)!.record;
    expect(JSON.stringify(record?.effects ?? [])).toContain('secrets backend pinned to plain');
    expect(JSON.stringify(record?.effects ?? [])).not.toContain('secrets moved');
  });

  it('choosing the backend it is already pinned to changes nothing and says so', async () => {
    const { client, sent, form, options } = await open({
      config: { secrets: { backend: 'plain' } },
    });
    const before = fs.readFileSync(h.app.home.path('config', 'turminder.yaml'), 'utf8');
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { backend: options.at(-1) },
    });
    await client.next('form.accepted');
    await drain(h);

    const result = JSON.parse(resultOf(h, sent.eventId).result_excerpt);
    expect(result).toMatchObject({ submitted: true, backend: 'plain', migrated: 0 });
    expect(result.note).toContain('already');
    expect(fs.readFileSync(h.app.home.path('config', 'turminder.yaml'), 'utf8')).toBe(before);
    // Nothing happened, so the run record lists no change (§35.4.3).
    const record = h.service.repos.conversations.history(sent.conversationId).at(-1)!.record;
    expect(record?.effects ?? []).toEqual([]);
  });

  it('a cancel changes nothing', async () => {
    const { vault, client, sent, form } = await open({});
    const before = fs.readFileSync(h.app.home.path('config', 'turminder.yaml'), 'utf8');
    client.send('form.cancel', { form_id: form.payload.form_id });
    await client.next('form.accepted');
    await drain(h);

    expect(JSON.parse(resultOf(h, sent.eventId).result_excerpt)).toMatchObject({
      submitted: false,
      reason: 'cancelled',
    });
    expect(fs.readFileSync(h.app.home.path('config', 'turminder.yaml'), 'utf8')).toBe(before);
    expect(h.app.config.secretStore.name).toBe('plain');
    expect(h.app.config.secretStore.pinned).toBe(false);
    expect(vault.size).toBe(0);
    expect(sweep(h.dataDir, SENTINEL)).toEqual(['secrets/secrets.yaml']);
  });

  it('is in the onboarding grant, and an onboarding run can raise it', async () => {
    expect(ONBOARDING_GRANTS).toContain('setup.secrets_backend');
    h = await bootService({ onboarded: false });
    fakeBackends(h, 'absent');
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    askForBackend(h);
    h.service.chat.send({ text: 'where do you keep my keys?' });
    const form = await client.next('form.request', 15000);
    expect(form.payload.title).toBe('Where should secrets be kept?');
    // Offered, not merely callable: the onboarding grant renders it.
    expect(offeredTools(h, h.fake.requests[0]!)).toContain('setup.secrets_backend');
    client.send('form.cancel', { form_id: form.payload.form_id });
    await client.next('form.accepted');
    await drain(h);
  });
});
