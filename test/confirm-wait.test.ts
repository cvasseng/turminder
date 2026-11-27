import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bootService,
  postJson,
  TestClient,
  type Frame,
  type ServiceHarness,
} from './service-harness.js';
import type { DeliveryFrame, RenderOutcome, Renderer } from '../daemon/lib.js';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { Service } from '../src/service.js';
import type { RecordedRequest } from './fake-llama.js';
import { write } from './helpers.js';

/**
 * Confirmations wait like forms do (§35.3): the answer is applied at the
 * session as the frame arrives, only a frame naming the card's own delivery
 * settles it, and every ending nobody clicked retracts the card.
 */

let h: ServiceHarness;
afterEach(async () => {
  await h?.cleanup();
});

const SENDER =
  '---\nname: sender\ndescription: Use for anything that needs sending.\n' +
  'match:\n  types: ["webhook.send"]\nconfirm: [deliver.notify]\n---\n\nSend it.\n';

/**
 * Classify everything as the sender's, and have every handler run ask for one
 * gated notify and then answer in words once a tool result is back.
 */
function scriptSender(harness: ServiceHarness): void {
  harness.fake.always((req: RecordedRequest) => {
    if (req.body.response_format) {
      return {
        text: JSON.stringify({
          summary: 'something to send',
          verdicts: [{ handler: 'sender', matched: true, reason: 'needs sending' }],
        }),
      };
    }
    const last = (req.body.messages as { role: string }[]).at(-1);
    if (req.body.tools && last?.role !== 'tool') {
      return { toolCalls: [{ name: 'deliver.notify', args: { title: 'Sent', body: 'it' } }] };
    }
    return { text: 'Done.' };
  });
}

async function bootSender(opts: Parameters<typeof bootService>[0] = {}): Promise<TestClient> {
  h = await bootService({ onboarded: true, ...opts });
  write(path.join(h.dataDir, 'handlers', 'sender.md'), SENDER);
  scriptSender(h);
  const client = await TestClient.connect(h.baseUrl, h.token);
  await client.hello(['notify.actions']);
  return client;
}

async function nextConfirm(client: TestClient): Promise<Frame> {
  for (;;) {
    const frame = await client.next('delivery', 15000);
    if (frame.payload.intent === 'confirm') return frame;
  }
}

const toolCalls = (harness: ServiceHarness, eventId: string) =>
  harness.service.repos.trace
    .forEvent(eventId)
    .filter((t) => t.kind === 'tool_call')
    .map((t) => t.data as any);

const notifies = (harness: ServiceHarness) =>
  harness.service.repos.deliveries.recent(50).filter((d) => d.intent === 'notify');

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const settledRows = (harness: ServiceHarness, eventId: string) =>
  harness.service.repos.trace
    .forEvent(eventId)
    .filter((t) => t.kind === 'state' && (t.data as any).to === 'confirmation_settled');

describe('the answer is applied at the session (§35.3.1)', () => {
  it('four runs waiting on confirms with a 4-slot queue are all approvable', async () => {
    const client = await bootSender({ maxConcurrent: 4 });
    const submitted = [1, 2, 3, 4].map((i) =>
      h.service.intake.submit({ type: 'webhook.send', source: 'http', payload: { i } }),
    );
    const confirms: Frame[] = [];
    for (let i = 0; i < 4; i++) confirms.push(await nextConfirm(client));
    // Every slot is held by a run waiting on a person.
    expect(h.service.confirm.waiting).toBe(4);
    expect(h.service.queue.inFlight).toBe(4);

    for (const frame of confirms) {
      client.send('event', {
        type: 'notification.action',
        payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
      });
    }
    await h.service.queue.drain(20_000);

    expect(h.service.confirm.waiting).toBe(0);
    for (const s of submitted) {
      expect(h.service.repos.events.get(s.event.id)?.status).toBe('done');
    }
    expect(notifies(h)).toHaveLength(4);
    for (const frame of confirms) {
      const row = h.service.repos.deliveries.get(frame.payload.delivery_id)!;
      expect(row.status).toBe('acked');
      // The device that answered, from the token, not from the frame (§35.3.2).
      expect(row.acked_by).toBe('ui');
    }
    // The pipeline still records each answer on its event's trace.
    const actions = h.service.repos.events
      .recent({ limit: 50 })
      .filter((e) => e.type === 'notification.action');
    expect(actions).toHaveLength(4);
    for (const action of actions) expect(settledRows(h, action.id)).toHaveLength(1);
    client.close();
  });
});

describe('who may answer (§35.3.2)', () => {
  it('a frame naming only the run settles nothing; one naming the card does', async () => {
    const client = await bootSender();
    const submitted = h.service.intake.submit({
      type: 'webhook.send',
      source: 'http',
      payload: {},
    });
    const frame = await nextConfirm(client);
    const runId = frame.payload.payload.run_id as string;

    client.send('event', {
      type: 'notification.action',
      payload: { action: 'approve', run_id: runId },
    });
    client.send('event', {
      type: 'notification.action',
      payload: { delivery_id: 'not-this-card', action: 'approve', run_id: runId },
    });
    await client.next('event.accepted');
    await client.next('event.accepted');
    await new Promise((r) => setTimeout(r, 100));
    expect(h.service.confirm.waiting).toBe(1);
    expect(notifies(h)).toHaveLength(0);
    const unanswered = h.service.repos.events
      .recent({ limit: 20 })
      .filter((e) => e.type === 'notification.action');
    for (const e of unanswered) expect(settledRows(h, e.id)).toHaveLength(0);

    // The right card over HTTP is still not the session's frame.
    const res = await postJson(
      `${h.baseUrl}/api/events`,
      {
        type: 'notification.action',
        payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
      },
      h.token,
    );
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(h.service.confirm.waiting).toBe(1);

    client.send('event', {
      type: 'notification.action',
      payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
    });
    await h.service.queue.drain(20_000);
    expect(h.service.confirm.waiting).toBe(0);
    expect(notifies(h)).toHaveLength(1);
    expect(h.service.repos.events.get(submitted.event.id)?.status).toBe('done');
    client.close();
  });

  it('events.emit and schedule.create refuse the notification namespace', async () => {
    h = await bootService({ onboarded: true });
    const run = h.service.repos.runs.create({ kind: 'handler', handlerName: 'test' });
    const d = new GrantedDispatcher(
      h.service.tools.handles(),
      { tools: ['events.*', 'schedule.*'] },
      { runId: run, eventId: null },
    );
    const before = h.service.repos.events.recent({ limit: 50 }).length;

    const emitted = await d.dispatch({
      toolCallId: '1',
      name: 'events.emit',
      args: { type: 'notification.action', payload: { delivery_id: 'x', action: 'approve' } },
    });
    expect(emitted.output).toMatchObject({
      error: 'reserved_event_type',
      prefix: 'notification.',
      message: expect.any(String),
    });
    // The other reserved namespaces too: it is the one shared list.
    const system = await d.dispatch({
      toolCallId: '2',
      name: 'events.emit',
      args: { type: 'system.onboarding_ready', payload: {} },
    });
    expect(system.output).toMatchObject({ error: 'reserved_event_type', prefix: 'system.' });
    expect(h.service.repos.events.recent({ limit: 50 })).toHaveLength(before);

    const scheduled = await d.dispatch({
      toolCallId: '3',
      name: 'schedule.create',
      args: {
        fire_at: new Date(Date.now() + 3600_000).toISOString(),
        note: 'forge a click',
        event_type: 'notification.action',
      },
    });
    expect(scheduled.output).toMatchObject({
      error: 'reserved_event_type',
      prefix: 'notification.',
    });

    // An ordinary type still goes through.
    const fine = await d.dispatch({
      toolCallId: '4',
      name: 'events.emit',
      args: { type: 'digest.due', payload: {} },
    });
    expect(fine.output).toMatchObject({ event_id: expect.any(String) });
  });
});

describe('how a wait ends (§35.3.3–4)', () => {
  it('Stop ends the wait at once, the tool does not run, and the next message is answered', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'notify.actions']);
    write(
      path.join(h.dataDir, 'config', 'turminder.yaml'),
      'bind: 127.0.0.1:0\nchat:\n  tools: [memory.*]\n  confirm: [memory.forget]\n',
    );
    h.app.config.reload();
    h.fake.always((req: RecordedRequest) => {
      const last = (req.body.messages as { role: string; content: unknown }[]).at(-1);
      if (req.body.tools && JSON.stringify(last?.content ?? '').includes('forget the thing')) {
        // The gated call, then a write: Stop at the confirm stops both (§35.3.3).
        return {
          toolCalls: [
            { name: 'memory.forget', args: { name: 'x', reason: 'tidying' } },
            {
              name: 'memory.save',
              args: { type: 'note', description: 'after the stop', content: 'must not land' },
            },
          ],
        };
      }
      return { text: 'Here now.' };
    });

    const sent = h.service.chat.send({ text: 'forget the thing' });
    const frame = await nextConfirm(client);
    expect(h.service.confirm.waiting).toBe(1);

    const started = Date.now();
    client.send('chat.stop', { conversation_id: sent.conversationId });
    await until(() => h.service.confirm.waiting === 0);
    // The card is retracted: no surface keeps a live button (§35.3.4).
    expect(h.service.repos.deliveries.get(frame.payload.delivery_id)?.status).toBe('expired');
    await h.service.queue.drain(10_000);

    const first = h.service.repos.events
      .recent({ limit: 10 })
      .find((e) => e.type === 'chat.message')!;
    const calls = toolCalls(h, first.id);
    const call = calls[0];
    expect(call.denied).toBeUndefined();
    expect(JSON.stringify(call)).toContain('stopped');
    expect(JSON.stringify(call)).not.toContain('denied_by_user');
    // The write after it was never dispatched.
    expect(calls.map((c) => c.tool)).toEqual(['memory.forget']);
    expect(JSON.stringify(h.service.memoryStore.list())).not.toContain('after the stop');

    // The exit criterion: the next message is answered now, not in an hour.
    client.frames.length = 0;
    h.service.chat.send({ text: 'are you there?', conversationId: sent.conversationId });
    await client.next('chat.done', 10_000);
    expect(Date.now() - started).toBeLessThan(10_000);

    // A click on the retracted card settles nothing.
    client.send('event', {
      type: 'notification.action',
      payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
    });
    await h.service.queue.drain(10_000);
    expect(h.service.confirm.waiting).toBe(0);
    client.close();
  });

  it('the run timeout does not count while the confirm waits (§35.3.3)', async () => {
    const client = await bootSender();
    write(
      path.join(h.dataDir, 'handlers', 'sender.md'),
      SENDER.replace(
        'confirm: [deliver.notify]\n',
        'confirm: [deliver.notify]\nbudgets:\n  timeout_s: 1\n',
      ),
    );
    const submitted = h.service.intake.submit({
      type: 'webhook.send',
      source: 'http',
      payload: {},
    });
    const frame = await nextConfirm(client);
    // Twice the run's whole budget, spent waiting on a person.
    await new Promise((r) => setTimeout(r, 2000));
    expect(h.service.confirm.waiting).toBe(1);
    expect(h.service.repos.deliveries.get(frame.payload.delivery_id)?.status).not.toBe(
      'expired',
    );
    client.send('event', {
      type: 'notification.action',
      payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
    });
    await h.service.queue.drain(20_000);
    expect(notifies(h)).toHaveLength(1);
    expect(h.service.repos.events.get(submitted.event.id)?.status).toBe('done');
    client.close();
  });

  it('a second frame for the same card records one settled row (§35.3.1)', async () => {
    const client = await bootSender();
    h.service.intake.submit({ type: 'webhook.send', source: 'http', payload: {} });
    const frame = await nextConfirm(client);
    const click = {
      type: 'notification.action',
      payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
    };
    client.send('event', click);
    client.send('event', click);
    await client.next('event.accepted');
    await client.next('event.accepted');
    await h.service.queue.drain(20_000);
    const clicks = h.service.repos.events
      .recent({ limit: 50 })
      .filter((e) => e.type === 'notification.action');
    expect(clicks).toHaveLength(2);
    expect(clicks.flatMap((e) => settledRows(h, e.id))).toHaveLength(1);
    expect(notifies(h)).toHaveLength(1);
    client.close();
  });

  it('after shutdown has begun, nobody is asked (§35.3.3)', async () => {
    h = await bootService({ onboarded: true });
    h.service.confirm.interruptAll();
    const run = h.service.repos.runs.create({ kind: 'handler', handlerName: 'test' });
    const handle = h.service.tools.handles().find((t) => t.name === 'deliver.notify')!;
    const before = h.service.repos.deliveries.recent(50).length;
    const outcome = await h.service.confirm.request(
      { toolCallId: '1', name: 'deliver.notify', args: { title: 'a', body: 'b' } },
      handle,
      { runId: run, eventId: null },
    );
    expect(outcome).toBe('interrupted');
    expect(h.service.repos.deliveries.recent(50)).toHaveLength(before);
    expect(h.service.confirm.waiting).toBe(0);
  });

  it('expiry is confirm_timeout, not a denial, and a click after it does nothing', async () => {
    // The retired key is ignored: confirm_ttl_s alone is the deadline (§35.1.3).
    const client = await bootSender({
      dataDefaults: { confirm_ttl_s: 1, confirm_timeout_s: 3600 },
    });
    const submitted = h.service.intake.submit({
      type: 'webhook.send',
      source: 'http',
      payload: {},
    });
    const frame = await nextConfirm(client);
    await h.service.queue.drain(30_000);

    const call = toolCalls(h, submitted.event.id)[0];
    expect(call.denied).toBe('confirm_timeout');
    expect(JSON.stringify(call)).toContain('confirm_timeout');
    expect(h.service.repos.deliveries.get(frame.payload.delivery_id)?.status).toBe('expired');
    // The run continues and may explain itself (F.7 item 5).
    expect(h.service.repos.events.get(submitted.event.id)?.status).toBe('done');

    client.send('event', {
      type: 'notification.action',
      payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
    });
    await client.next('event.accepted');
    await h.service.queue.drain(10_000);
    expect(notifies(h)).toHaveLength(0);
    expect(h.service.repos.deliveries.get(frame.payload.delivery_id)?.status).toBe('expired');
    const late = h.service.repos.events
      .recent({ limit: 20 })
      .find((e) => e.type === 'notification.action')!;
    expect(settledRows(h, late.id)).toHaveLength(0);
    client.close();
  });

  it('a grant revoked while the card is up yields unknown_tool after approval', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'notify.actions']);
    const yaml = (confirm: string) =>
      `bind: 127.0.0.1:0\nchat:\n  tools: [memory.query]\n  confirm: [${confirm}]\n`;
    write(path.join(h.dataDir, 'config', 'turminder.yaml'), yaml('memory.forget'));
    h.app.config.reload();
    h.fake.always((req: RecordedRequest) => {
      const last = (req.body.messages as { role: string }[]).at(-1);
      if (req.body.tools && last?.role !== 'tool') {
        return {
          toolCalls: [{ name: 'memory.forget', args: { name: 'x', reason: 'tidying' } }],
        };
      }
      return { text: 'ok' };
    });

    h.service.chat.send({ text: 'forget the thing' });
    const frame = await nextConfirm(client);
    write(path.join(h.dataDir, 'config', 'turminder.yaml'), yaml(''));
    h.app.config.reload();
    client.send('event', {
      type: 'notification.action',
      payload: { delivery_id: frame.payload.delivery_id, action: 'approve' },
    });
    await client.next('chat.done', 15_000);
    await h.service.queue.drain(10_000);

    const message = h.service.repos.events
      .recent({ limit: 10 })
      .find((e) => e.type === 'chat.message')!;
    const call = toolCalls(h, message.id)[0];
    expect(call.denied).toBe('not_granted');
    expect(JSON.stringify(call)).toContain('unknown_tool');
    client.close();
  });

  it('shutdown fails a handler run with confirm_interrupted and retracts the card (D.3)', async () => {
    const client = await bootSender();
    const submitted = h.service.intake.submit({
      type: 'webhook.send',
      source: 'http',
      payload: {},
    });
    const frame = await nextConfirm(client);
    const asked = h.fake.requests.length;
    client.close();
    await h.service.stop();

    const call = toolCalls(h, submitted.event.id)[0];
    expect(JSON.stringify(call)).toContain('confirm_interrupted');
    expect(JSON.stringify(call)).not.toContain('denied_by_user');
    expect(call.denied).toBeUndefined();
    expect(h.service.repos.deliveries.get(frame.payload.delivery_id)?.status).toBe('expired');
    expect(notifies(h)).toHaveLength(0);
    // The run failed rather than carrying on: no model call after the result.
    expect(h.fake.requests).toHaveLength(asked);
    const runId = frame.payload.payload.run_id as string;
    expect(h.service.repos.runs.get(runId)).toMatchObject({
      status: 'failed',
      error: 'confirm_interrupted',
    });
    // The event fails like any failed handler run (at-least-once, §4.2).
    const event = h.service.repos.events.get(submitted.event.id)!;
    expect(event.status).toBe('failed');
    expect(event.last_error).toContain('confirm_interrupted');
  });

  it('shutdown fails a chat run with confirm_interrupted and makes no further model call', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'notify.actions']);
    write(
      path.join(h.dataDir, 'config', 'turminder.yaml'),
      'bind: 127.0.0.1:0\nchat:\n  tools: [memory.*]\n  confirm: [memory.forget]\n',
    );
    h.app.config.reload();
    h.fake.always((req: RecordedRequest) => {
      const last = (req.body.messages as { role: string }[]).at(-1);
      if (req.body.tools && last?.role !== 'tool') {
        return {
          toolCalls: [{ name: 'memory.forget', args: { name: 'x', reason: 'tidying' } }],
        };
      }
      return { text: 'must never be asked for' };
    });

    h.service.chat.send({ text: 'forget the thing' });
    const frame = await nextConfirm(client);
    const asked = h.fake.requests.length;
    client.close();
    await h.service.stop();

    expect(h.fake.requests).toHaveLength(asked);
    const runId = frame.payload.payload.run_id as string;
    expect(h.service.repos.runs.get(runId)).toMatchObject({
      status: 'failed',
      error: 'confirm_interrupted',
    });
    expect(h.service.repos.deliveries.get(frame.payload.delivery_id)?.status).toBe('expired');
  });
});

/** A renderer that answers (or does not) the way it is told. */
class ScriptedRenderer implements Renderer {
  readonly shown: DeliveryFrame[] = [];
  constructor(private readonly click: string | null) {}
  async show(delivery: DeliveryFrame): Promise<RenderOutcome> {
    this.shown.push(delivery);
    return { shown: true, action: this.click };
  }
}

describe('seen is not answered (§35.3.5)', () => {
  async function askThroughDaemon(click: string | null) {
    const renderer = new ScriptedRenderer(click);
    h = await bootService({
      onboarded: true,
      bundledDaemon: { enabled: true, renderer, device: 'local' },
    });
    const run = h.service.repos.runs.create({ kind: 'handler', handlerName: 'test' });
    const handle = h.service.tools.handles().find((t) => t.name === 'deliver.notify')!;
    const outcome = h.service.confirm.request(
      { toolCallId: '1', name: 'deliver.notify', args: { title: 'a', body: 'b' } },
      handle,
      { runId: run, eventId: null },
    );
    await until(() => renderer.shown.length === 1);
    return { renderer, outcome, deliveryId: renderer.shown[0]!.delivery_id };
  }

  it('the daemon leaves a confirm closed without a choice un-acked', async () => {
    const { deliveryId } = await askThroughDaemon(null);
    await new Promise((r) => setTimeout(r, 150));
    const row = h.service.repos.deliveries.get(deliveryId)!;
    expect(row.status).toBe('delivered');
    expect(row.acked_by).toBeNull();
    expect(h.service.repos.deliveries.pending().map((d) => d.id)).toContain(deliveryId);
    expect(h.service.confirm.waiting).toBe(1);
  });

  it('the daemon acks a confirm the user answered, as the answering device', async () => {
    const { outcome, deliveryId } = await askThroughDaemon('approve');
    expect(await outcome).toBe('approved');
    await until(() => h.service.repos.deliveries.get(deliveryId)?.status === 'acked');
    expect(h.service.repos.deliveries.get(deliveryId)?.acked_by).toBe('local');
  });
});

describe('a confirm cut off by shutdown, as the chat sees it (§35.3.3, §20.2)', () => {
  it('banners the restart, and the next run reads the record of what was done', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'notify.actions']);
    write(
      path.join(h.dataDir, 'config', 'turminder.yaml'),
      'bind: 127.0.0.1:0\nchat:\n  tools: [memory.*]\n  confirm: [memory.forget]\n',
    );
    h.app.config.reload();
    let batched = false;
    h.fake.always((req: RecordedRequest) => {
      if (req.body.tools && !batched) {
        batched = true;
        // One batch: a save that lands, then a gated forget that waits.
        return {
          toolCalls: [
            {
              name: 'memory.save',
              args: { type: 'note', description: 'kept thing', content: 'something kept' },
            },
            { name: 'memory.forget', args: { name: 'x', reason: 'tidying' } },
          ],
        };
      }
      return { text: 'Back again.' };
    });

    const sent = h.service.chat.send({ text: 'keep this and forget that' });
    const frame = await nextConfirm(client);
    await h.service.stop();

    // The banner names the restart, never the endpoint.
    const banner = await client.next('chat.error', 5000);
    expect(banner.payload.message).toBe(
      'The service restarted while waiting for your approval; nothing was done.',
    );
    expect(JSON.stringify(banner.payload)).not.toContain('not answering');
    const runId = frame.payload.payload.run_id as string;
    expect(h.service.repos.runs.get(runId)).toMatchObject({
      status: 'failed',
      error: 'confirm_interrupted',
    });
    client.close();

    // A fresh process on the same data: the next run's context carries the
    // record — what was done, and why the run ended.
    const next = new Service(h.app, {
      pollMs: 20,
      sweepMs: 0,
      greetOnStart: false,
      recoverOrphans: true,
    });
    await next.start();
    try {
      const before = h.fake.requests.length;
      next.chat.send({ text: 'did it work?', conversationId: sent.conversationId });
      await next.queue.drain(15_000);
      // The chat turn itself, not an embedding or title request.
      const turn = h.fake.requests.slice(before).find((r) => r.body.tools);
      const context = JSON.stringify(turn?.body.messages ?? null);
      expect(context).toContain('[[run: failed (interrupted by restart)');
      // With what it had already done before the confirm.
      expect(context).toMatch(/\[\[run: failed \(interrupted by restart\)[^\]]*saved/);
      expect(context).not.toContain('endpoint error');
    } finally {
      await next.stop();
    }
  });
});

describe('only the serving process recovers orphans (§35.3.7)', () => {
  it('a service started with recovery off leaves running runs and their cards alone', async () => {
    h = await bootService({ onboarded: true });
    const repos = h.service.repos;
    // The live service's run, waiting on a person.
    const live = repos.runs.create({ kind: 'handler', handlerName: 'sender' });
    const card = repos.deliveries.create({
      intent: 'confirm',
      payload: { title: 'x', run_id: live },
      ttlS: 3600,
      createdByRun: live,
    });
    // An event the live service is in the middle of.
    const inFlight = h.service.intake.submit({
      type: 'probe.thing',
      source: 'http',
      payload: {},
    });
    await h.service.stop();
    repos.events.setStatus(inFlight.event.id, 'processing', { attempts: 1 });
    // A one-shot CLI command boots against the same data dir.
    const oneShot = new Service(h.app, {
      pollMs: 20,
      sweepMs: 0,
      greetOnStart: false,
      runScheduler: false,
      runSources: false,
    });
    await oneShot.start();
    try {
      // Recovery is off unless asked for (§35.3.7).
      expect(repos.runs.get(live)?.status).toBe('running');
      expect(repos.deliveries.get(card.id)?.status).toBe('queued');
      await new Promise((r) => setTimeout(r, 100));
      expect(repos.events.get(inFlight.event.id)?.status).toBe('processing');
    } finally {
      await oneShot.stop();
    }
  });
});

describe('the restart banner stands alone (§35.3.3)', () => {
  it('even when the run had already spoken', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'notify.actions']);
    write(
      path.join(h.dataDir, 'config', 'turminder.yaml'),
      'bind: 127.0.0.1:0\nchat:\n  tools: [memory.*]\n  confirm: [memory.forget]\n',
    );
    h.app.config.reload();
    let asked = false;
    h.fake.always((req: RecordedRequest) => {
      if (req.body.tools && !asked) {
        asked = true;
        return {
          text: 'Let me tidy that up.',
          toolCalls: [{ name: 'memory.forget', args: { name: 'x', reason: 'tidying' } }],
        };
      }
      return { text: 'unused' };
    });
    h.service.chat.send({ text: 'tidy up' });
    await nextConfirm(client);
    await h.service.stop();
    const banner = await client.next('chat.error', 5000);
    expect(banner.payload.message).toBe(
      'The service restarted while waiting for your approval; nothing was done.',
    );
    client.close();
  });
});

describe('after a crash (App. D.3)', () => {
  it('fails the orphaned run and retracts its live confirm; nothing else', async () => {
    h = await bootService({ onboarded: true });
    await h.service.stop();
    const repos = h.service.repos;
    // What a crash leaves: a run still `running`, its card still live.
    const orphan = repos.runs.create({ kind: 'handler', handlerName: 'sender' });
    const card = repos.deliveries.create({
      intent: 'confirm',
      payload: { title: 'x', run_id: orphan, actions: [{ id: 'approve', label: 'Approve' }] },
      ttlS: 3600,
      createdByRun: orphan,
    });
    repos.deliveries.markDelivered(card.id);
    const orphanNotify = repos.deliveries.create({
      intent: 'notify',
      payload: { title: 'a notice from the same run' },
      ttlS: 3600,
      createdByRun: orphan,
    });
    // A live confirm whose run is not running: possible on an install whose
    // older build did not retract cards; startup is not where it is settled.
    const finished = repos.runs.create({ kind: 'handler', handlerName: 'sender' });
    repos.runs.finish(finished, { status: 'failed', error: 'earlier' });
    const unrelated = repos.deliveries.create({
      intent: 'confirm',
      payload: { title: 'y', run_id: finished },
      ttlS: 3600,
      createdByRun: finished,
    });

    const leftProcessing = repos.events.get(
      h.service.intake.submit({ type: 'probe.thing', source: 'http', payload: {} }).event.id,
    )!;
    repos.events.setStatus(leftProcessing.id, 'processing', { attempts: 1 });

    // `serve`: the one process that asks for recovery.
    const next = new Service(h.app, {
      pollMs: 20,
      sweepMs: 0,
      greetOnStart: false,
      recoverOrphans: true,
    });
    await next.start();
    try {
      // The orphaned event is requeued and runs again, as before.
      await next.queue.drain(10_000);
      expect(repos.events.get(leftProcessing.id)?.status).toBe('done');
      expect(repos.runs.get(orphan)).toMatchObject({
        status: 'failed',
        error: 'interrupted by restart',
      });
      expect(repos.deliveries.get(card.id)?.status).toBe('expired');
      // Gone from what a reconnecting surface is sent, and from the pending list.
      expect(repos.deliveries.replayFor(0).replay.map((d) => d.id)).not.toContain(card.id);
      expect(repos.deliveries.pending().map((d) => d.id)).not.toContain(card.id);
      // A click on it settles nothing.
      expect(next.confirm.settle({ delivery_id: card.id, action: 'approve' }, 'ui')).toBe(
        false,
      );
      expect(repos.deliveries.get(card.id)?.status).toBe('expired');
      // Only confirms are retracted, and only the orphan's.
      expect(repos.deliveries.get(orphanNotify.id)?.status).toBe('queued');
      expect(repos.deliveries.get(unrelated.id)?.status).toBe('queued');
    } finally {
      await next.stop();
    }
  });
});
