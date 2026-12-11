import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWavHeader } from '../src/model/wav.js';
import { clearVoiceCache } from '../src/model/probe.js';
import { spokenForm } from '../src/egress/spoken.js';
import { ACKNOWLEDGEMENTS, isSilenceHallucination, speakable } from '../src/voice/adapter.js';
import { bootService, TestClient, type Frame, type ServiceHarness } from './service-harness.js';
import { tmpDir } from './helpers.js';
import { FakeSpeech, silenceWav } from './fake-speech.js';

/**
 * Every `warn` the service logs, by component — the §10.6 "warned once per
 * endpoint" promise is only testable by counting them. The real logger still
 * runs; this only listens.
 */
const warned = vi.hoisted(() => [] as { c: string; msg: unknown }[]);
const informed = vi.hoisted(() => [] as { msg: unknown; obj: unknown }[]);
vi.mock('../src/core/logger.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/logger.js')>();
  return {
    ...real,
    log: (component: string) => {
      const child = real.log(component);
      const info = child.info.bind(child);
      child.info = ((...args: unknown[]) => {
        informed.push({ obj: args[0], msg: args.find((a) => typeof a === 'string') });
        return (info as (...a: unknown[]) => void)(...args);
      }) as typeof child.info;
      const warn = child.warn.bind(child);
      child.warn = ((...args: unknown[]) => {
        warned.push({ c: component, msg: args.find((a) => typeof a === 'string') });
        return (warn as (...a: unknown[]) => void)(...args);
      }) as typeof child.warn;
      return child;
    },
  };
});

let h: ServiceHarness;
let speech: FakeSpeech;

afterEach(async () => {
  await h?.cleanup();
  await speech?.stop();
});

/** A WAV of `ms` at 16 kHz mono — what a device sends up (§33.2). */
function utterance(ms: number): Buffer {
  return silenceWav(ms, 16_000);
}

/**
 * A harness whose models.yaml also points at a speech endpoint, written after
 * boot the way `test/cost.test.ts` rewrites efforts — the boot fixture knows
 * nothing about voice and does not need to.
 */
async function bootVoice(
  opts: {
    efforts?: string[];
    noThink?: Record<string, unknown>;
    config?: Record<string, unknown>;
    /** More chat endpoints, on the same fake server as `main`. */
    chat?: Record<string, unknown>[];
    routes?: Record<string, unknown>;
    /** `speed` on the tts entry (G.2). */
    ttsSpeed?: number;
  } = {},
): Promise<void> {
  h = await bootService({
    onboarded: true,
    watchFiles: false,
    ...(opts.config ? { config: opts.config } : {}),
  });
  speech = new FakeSpeech();
  const url = await speech.start();
  const file = path.join(h.dataDir, 'config', 'models.yaml');
  const models = YAML.parse(fs.readFileSync(file, 'utf8')) as {
    endpoints: Record<string, unknown>[];
  };
  if (opts.efforts) models.endpoints[0]!.efforts = opts.efforts;
  if (opts.noThink) models.endpoints[0]!.no_think = opts.noThink;
  for (const extra of opts.chat ?? []) {
    models.endpoints.push({ url: models.endpoints[0]!.url, ...extra });
  }
  if (opts.routes) (models as Record<string, unknown>).routes = opts.routes;
  models.endpoints.push(
    { name: 'whisper', url, kind: 'stt', model: 'fake-whisper' },
    {
      name: 'piper',
      url,
      kind: 'tts',
      model: 'fake-piper',
      voice: 'alloy',
      ...(opts.ttsSpeed !== undefined ? { speed: opts.ttsSpeed } : {}),
    },
  );
  fs.writeFileSync(file, YAML.stringify(models), 'utf8');
  h.app.config.reload();
  h.service.loadModels();
}

interface VoiceResponse {
  status: number;
  headers: Headers;
  body: Buffer;
  json: any;
}

async function speak(ms = 1500, mime = 'audio/wav'): Promise<VoiceResponse> {
  const res = await fetch(`${h.baseUrl}/api/voice`, {
    method: 'POST',
    headers: { authorization: `Bearer ${h.token}`, 'content-type': mime },
    body: new Uint8Array(utterance(ms)),
  });
  const body = Buffer.from(await res.arrayBuffer());
  let parsed: any = null;
  if (res.headers.get('content-type')?.includes('json')) {
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      parsed = null;
    }
  }
  return { status: res.status, headers: res.headers, body, json: parsed };
}

/** The chat completions the fake model served, for prompt assertions. */
const completions = () => h.fake.requests.filter((r) => r.path.endsWith('/chat/completions'));

/** A second chat endpoint, for `routes.voice` to name (§10.6). */
const QUICK = {
  name: 'quick',
  model: 'quick-model',
  classes: ['fast'],
  caps: ['json', 'tools'],
  efforts: ['none', 'medium'],
};

/** Every `llm_call` row, oldest first. */
function llmRows(): Record<string, any>[] {
  return (
    h.app.db.prepare(`SELECT data FROM trace WHERE kind = 'llm_call' ORDER BY seq`).all() as {
      data: string;
    }[]
  ).map((r) => JSON.parse(r.data) as Record<string, any>);
}

/** The spoken turn's completion — it alone carries the voice fragment — and
 *  the endpoint it was sent to, by the model name the request names. */
function voiceCompletion(endpoint: 'main' | 'quick') {
  const spoken = completions().filter((r) =>
    String(r.body.messages[0].content).includes('You are being heard, not read'),
  );
  expect(spoken.length).toBeGreaterThan(0);
  const last = spoken.at(-1)!;
  if (endpoint === 'quick') expect(last.body.model).toBe('quick-model');
  else expect(last.body.model).not.toBe('quick-model');
  return last;
}

describe('POST /api/voice (§33.2, App. E)', () => {
  it('transcribes, answers, and streams one playable WAV of every sentence', async () => {
    await bootVoice();
    speech.script('What is on my calendar today?');
    speech.speechMs = 400;
    h.fake.always({ text: 'Nothing until four. Then a call with Sam.' });

    const res = await speak();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/wav');
    expect(res.headers.get('x-turminder-conversation')).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(res.headers.get('x-turminder-transcript')).toBe(
      "UTF-8''What%20is%20on%20my%20calendar%20today%3F",
    );

    // One header, then the samples of both sentences — not two RIFF files
    // glued together, which plays as the first 400ms and then silence.
    const info = readWavHeader(res.body)!;
    expect(info).toMatchObject({ sampleRate: 22_050, channels: 1, bitsPerSample: 16 });
    expect(info.dataOffset).toBe(44);
    const piece = silenceWav(400).length - 44;
    expect(speech.spoken).toEqual(['Nothing until four.', 'Then a call with Sam.']);
    expect(res.body.length).toBe(44 + piece * 2);
    // Exactly one RIFF marker in the whole body.
    expect(res.body.toString('latin1').split('RIFF').length - 1).toBe(1);
  });

  it('leaves an stt, a chat and a tts row in the request log (§10.9)', async () => {
    await bootVoice();
    speech.script('One question.');
    h.fake.always({ text: 'One answer to give. And a second sentence.' });
    await speak();

    const rows = (
      h.app.db.prepare(`SELECT data FROM trace WHERE kind = 'llm_call' ORDER BY seq`).all() as {
        data: string;
      }[]
    ).map((r) => JSON.parse(r.data) as Record<string, any>);
    // The background titling run (§9) interleaves; the utterance's own three
    // purposes are what this is about.
    const spokenRows = rows.filter((r) => r.purpose !== 'title');
    // The spoken turn routes as `voice` (§10.6), not `chat`.
    expect(spokenRows.map((r) => r.purpose)).toEqual(['stt', 'voice', 'tts', 'tts']);
    expect(rows[0]).toMatchObject({ endpoint: 'whisper', tokens_in: 0, tokens_out: 0 });
    expect(rows[0]!.audio_s).toBeCloseTo(1.5, 1);
    // One row per sentence spoken, charged by the characters that were said.
    expect(spokenRows.slice(2).map((r) => r.chars)).toEqual([
      'One answer to give.'.length,
      'And a second sentence.'.length,
    ]);
    // Every speech row hangs off a real run, so the log can be read per turn.
    for (const row of rows) expect(row.endpoint).toBeTruthy();
    const orphans = h.app.db
      .prepare(`SELECT COUNT(*) AS n FROM trace WHERE kind = 'llm_call' AND run_id IS NULL`)
      .get() as { n: number };
    expect(orphans.n).toBe(0);
  });

  it('keeps the conversation for a follow-up and opens a new one after the idle window', async () => {
    await bootVoice();
    h.fake.always({ text: 'Yes.' });

    speech.script('Are you there?');
    const first = await speak();
    const conversationId = first.headers.get('x-turminder-conversation')!;

    speech.script('And now?');
    const second = await speak();
    expect(second.headers.get('x-turminder-conversation')).toBe(conversationId);

    // Age the conversation past `voice_idle_min` (App. A: 10 minutes).
    const stale = new Date(Date.now() - 20 * 60_000).toISOString();
    h.app.db
      .prepare(`UPDATE conversations SET last_activity_at = ? WHERE id = ?`)
      .run(stale, conversationId);

    speech.script('Still there?');
    const third = await speak();
    expect(third.headers.get('x-turminder-conversation')).not.toBe(conversationId);
    expect(h.service.repos.conversations.list().length).toBe(2);
  });

  it('writes nothing when what came back is what silence sounds like', async () => {
    await bootVoice();
    speech.script('Thank you for watching.');
    const res = await speak();
    expect(res.status).toBe(422);
    expect(res.json).toMatchObject({ error: 'nothing_heard' });
    expect(h.service.repos.conversations.list()).toEqual([]);
    // The transcription itself is real work and is traced; what must not exist
    // is a conversation, a turn, or a chat run (§33.2).
    expect(runKinds()).toEqual(['maintenance']);
  });

  it('says which of the three it was, in words a person can act on (§33.2)', async () => {
    await bootVoice();
    const short = await speak(100);
    expect(short.json.message).toBe('that was only 100 ms of sound');

    speech.script('');
    const empty = await speak(1500);
    expect(empty.status).toBe(422);
    expect(empty.json.message).toBe(
      'the transcriber found no words in 1.5 s of audio — is the right microphone selected, and not muted?',
    );

    speech.script('Thank you for watching.');
    const phrase = await speak(1500);
    expect(phrase.json.message).toBe(empty.json.message);
    expect(phrase.json.message).not.toMatch(/thank you/i);
  });

  it('logs the reason and the length at info, never the audio (§33.2)', async () => {
    await bootVoice();
    informed.length = 0;
    await speak(100);
    speech.script('Thank you for watching.');
    await speak(1500);
    const heard = informed.filter((i) => i.msg === 'nothing heard');
    expect(heard.map((i) => (i.obj as any).reason)).toEqual(['too short', 'silence phrase']);
    expect((heard[0]!.obj as any).audio_s).toBe(0.1);
    for (const i of heard) {
      expect(JSON.stringify(i.obj).length).toBeLessThan(80);
      expect(Object.values(i.obj as object).some((v) => Buffer.isBuffer(v))).toBe(false);
    }
  });

  it('says `spoken` is for a voice device (F.3)', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const t = h.service.tools.get('deliver.notify')!;
    const spoken = (t.inputSchema as any).properties.spoken.description as string;
    expect(spoken).toBe('one sentence a voice device says instead of title and body');
  });

  it('refuses audio too short to be a sentence before it transcribes anything', async () => {
    await bootVoice();
    const res = await speak(100);
    expect(res.status).toBe(422);
    expect(res.json.error).toBe('nothing_heard');
    expect(speech.requests).toEqual([]);
    expect(runKinds()).toEqual([]);
  });

  it('refuses too much audio, the wrong media type, and an anonymous caller', async () => {
    await bootVoice();
    const long = await speak(31_000);
    expect(long.status).toBe(413);
    expect(long.json.error).toBe('too_long');

    const wrong = await speak(1500, 'audio/ogg');
    expect(wrong.status).toBe(415);
    expect(wrong.json.error).toBe('unsupported_media_type');

    const anon = await fetch(`${h.baseUrl}/api/voice`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(utterance(1500)),
    });
    expect(anon.status).toBe(401);
    expect(h.service.repos.conversations.list()).toEqual([]);
  });

  it('says which speech endpoint is missing rather than failing obscurely', async () => {
    // No stt/tts entries at all — the ordinary state of an install that has
    // not been given a transcriber.
    h = await bootService({ onboarded: true, watchFiles: false });
    const res = await speak();
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ error: 'no_speech_endpoint', kind: 'stt' });
  });

  it('says approval is needed on a screen rather than holding the line open', async () => {
    // A confirm suspends the run until a human answers or the App. A hour
    // runs out (§11.3). Nobody is going to hold an HTTP response for that, and
    // §33.1 rules out approving by voice — so the room is told where to look.
    // `files.delete` is confirm-tier in the shipped defaults (App. A).
    await bootVoice();
    speech.script('Delete the old invoices.');
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'files.delete', args: { path: 'invoices/old.md' } }] };
      }
      return { text: 'Done.' };
    });

    const res = await speak();
    expect(res.status).toBe(200);
    expect(speech.spoken).toEqual(['I need your approval on a screen for that.']);
    // The confirm itself is still queued for whatever *can* show it (§7.3).
    const deliveries = h.app.db.prepare(`SELECT intent FROM deliveries`).all() as {
      intent: string;
    }[];
    expect(deliveries.map((d) => d.intent)).toContain('confirm');
  });

  it('says it is working when the answer is slow, and stays quiet when it is not', async () => {
    // The complaint this exists for: a turn that takes a while is silence in a
    // room, and silence is indistinguishable from a machine that did not hear
    // you (Christer, 2026-08-30).
    // Margins wide enough that a loaded machine cannot turn the fast turn
    // slow: the threshold sits well above an instant answer's overhead, and
    // the slow answer well above the threshold.
    await bootVoice({ config: { voice: { acknowledge_after_ms: 500 } } });
    speech.script('What is the weather like?');
    // Slower than the threshold, so the wait is real.
    h.fake.always({ text: 'Sunny.', delayMs: 1200 });
    await speak();
    expect(speech.spoken[0]).toBeOneOf(ACKNOWLEDGEMENTS as string[]);
    expect(speech.spoken.at(-1)).toBe('Sunny.');

    // And a fast one gets no announcement in front of it — once the first
    // turn's background work (its titling call, as slow as its answer) has
    // left the model queue, or the fast turn waits behind it and is slow.
    await h.service.queue.drain();
    speech.reset();
    speech.script('And now?');
    h.fake.always({ text: 'Still sunny.' });
    await speak();
    expect(speech.spoken).toEqual(['Still sunny.']);
  });

  it('never acknowledges when the setting is off', async () => {
    await bootVoice({ config: { voice: { acknowledge_after_ms: 0 } } });
    speech.script('Take your time.');
    h.fake.always({ text: 'Done.', delayMs: 200 });
    await speak();
    expect(speech.spoken).toEqual(['Done.']);
  });

  it('speaks the failure sentence when the run fails', async () => {
    await bootVoice();
    speech.script('Do the thing.');
    // An endpoint that answers with nothing is a failed run (§20).
    h.fake.always({ text: '' });
    const res = await speak();
    expect(res.status).toBe(200);
    expect(speech.spoken).toEqual(['Sorry, that went wrong.']);
  });
});

describe('the voice conversation (§33.1)', () => {
  it('is labelled voice, carries the fragment, and a typed one does not', async () => {
    await bootVoice();
    speech.script('Say something short.');
    h.fake.always({ text: 'Right.' });
    await speak();
    // The answering call, not the last one: the conversation's titling call
    // can land after it, and it carries no tools.
    const answering = () => completions().find((c) => c.body.tools)!;
    const spokenPrompt = answering().body.messages[0].content as string;
    // Whitespace folded, so a re-wrapped fragment still matches its rules.
    const folded = spokenPrompt.replace(/\s+/g, ' ');
    expect(spokenPrompt).toContain('You are being heard, not read');
    // The brief-answer rules (§33.1) and the name rule (§28.6), with the
    // plain-speech bullet still there.
    expect(folded).toContain('Lead with the answer, in about twenty words');
    expect(folded).toContain('One sentence where one will do, two at most');
    expect(folded).toContain('a count of the rest, never the list');
    expect(folded).toContain('do not announce that you used a tool');
    expect(folded).toContain('do not close with an offer of more help');
    expect(folded).not.toContain('Say when you used a tool');
    expect(folded).toContain('Three things tomorrow');
    expect(spokenPrompt).toContain('Do not say your own name aloud');
    expect(spokenPrompt).toContain('No markdown, no headings');

    // A typed conversation through the ordinary path: same base prompt,
    // without the fragment — the prefix guard for §20.5.
    h.fake.requests.length = 0;
    h.service.chat.send({ text: 'and typed?' });
    await h.service.queue.drain();
    const typedPrompt = answering().body.messages[0].content as string;
    expect(typedPrompt).not.toContain('You are being heard, not read');
    // The fragment is appended to the same base prompt, not a different one.
    expect(spokenPrompt.startsWith(typedPrompt.split('\n\n---\n\n')[0]!)).toBe(true);

    const conversations = h.service.repos.conversations.list();
    const voice = conversations.find((c) => c.voice_device)!;
    expect(voice.mode).toBe('voice');
    expect(voice.voice_device).toBe('ui');
  });

  it('shows the transcript and the reply in history like any other conversation', async () => {
    await bootVoice();
    speech.script('What did I say?');
    h.fake.always({ text: 'You asked what you said.' });
    const res = await speak();
    const id = res.headers.get('x-turminder-conversation')!;

    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);
    client.send('chat.history', { conversation_id: id });
    const history = await client.next('chat.history.result');
    const turns = history.payload.turns as { role: string; text: string }[];
    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ['user', 'What did I say?'],
      ['assistant', 'You asked what you said.'],
    ]);
    // And the list labels it, with the device that spoke (D.1).
    client.send('conversation.list', {});
    const listed = await client.next('conversation.list.result');
    expect(listed.payload.conversations[0]).toMatchObject({
      mode: 'voice',
      voice_device: 'ui',
    });
    client.close();
  });

  it('pins `none` where the endpoint declares it', async () => {
    await bootVoice({ efforts: ['none', 'low'], noThink: { enable_thinking: false } });
    speech.script('Quickly now.');
    h.fake.always({ text: 'Quick.' });
    await speak();
    const body = completions()[0]!.body;
    expect(body.enable_thinking).toBe(false);
    expect(body.reasoning_effort).toBeUndefined();
  });

  it('pins the lowest declared level when `none` is not declared', async () => {
    await bootVoice({ efforts: ['low', 'medium', 'xhigh'] });
    speech.script('Quickly now.');
    h.fake.always({ text: 'Quick.' });
    await speak();
    expect(completions()[0]!.body.reasoning_effort).toBe('low');
  });

  it('sends nothing when the endpoint declares no levels', async () => {
    await bootVoice();
    speech.script('Quickly now.');
    h.fake.always({ text: 'Quick.' });
    await speak();
    // Every call, not the last: the titling call can land after the chat one.
    for (const { body } of completions()) {
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.enable_thinking).toBeUndefined();
    }
  });

  it('leaves a typed conversation without an effort parameter', async () => {
    await bootVoice({ efforts: ['low', 'medium', 'xhigh'] });
    h.fake.always({ text: 'Typed.' });
    h.service.chat.send({ text: 'hello there' });
    await h.service.queue.drain();
    expect(completions().length).toBeGreaterThan(0);
    // The chat call and the titling call: neither carries an effort.
    for (const r of completions()) expect(r.body.reasoning_effort).toBeUndefined();
  });

  it('speaks "Sure." plus the next sentence while the run is still open', async () => {
    await bootVoice();
    speech.script('When is my meeting?');
    h.fake.always({
      text: 'Sure. Your meeting is at three. After that you are free for the rest of the day.',
      chunkDelayMs: 120,
    });
    let settled = false;
    const reply = speak().then((r) => {
      settled = true;
      return r;
    });
    const until = Date.now() + 5000;
    while (speech.spoken.length === 0 && Date.now() < until)
      await new Promise((r) => setTimeout(r, 10));
    expect(speech.spoken).toEqual(['Sure. Your meeting is at three.']);
    expect(settled).toBe(false);
    await reply;
    expect(speech.spoken).toEqual([
      'Sure. Your meeting is at three.',
      'After that you are free for the rest of the day.',
    ]);
  });

  it('lets an explicit effort override win over the voice pin', async () => {
    await bootVoice({ efforts: ['low', 'medium', 'xhigh'] });
    speech.script('First.', 'Second.');
    h.fake.always({ text: 'Okay then.' });
    const first = await speak();
    const id = first.headers.get('x-turminder-conversation')!;
    h.service.repos.conversations.setEffortOverride(id, 'xhigh');
    const second = await speak();
    expect(second.headers.get('x-turminder-conversation')).toBe(id);
    const efforts = completions().map((r) => r.body.reasoning_effort);
    // First turn pinned `low`; the second, overridden, is `xhigh` — never `low`.
    expect(efforts).toContain('xhigh');
    expect(efforts.filter((e) => e === 'low')).toHaveLength(1);
  });

  it('goes wherever chat goes with no routes.voice, and the row says what decided', async () => {
    await bootVoice({ efforts: ['low', 'medium', 'xhigh'] });
    speech.script('Quickly now.');
    h.fake.always({ text: 'Quick.' });
    await speak();
    const row = llmRows().find((r) => r.purpose === 'voice')!;
    expect(row).toMatchObject({ endpoint: 'main', resolved_by: 'kind_default' });
    // …and still carries the pin (§10.6): the lowest declared level.
    expect(voiceCompletion('main').body.reasoning_effort).toBe('low');
    await h.cleanup();
    await speech.stop();

    // `routes.chat` names the endpoint, so a route decided — chat's.
    await bootVoice({
      chat: [QUICK],
      routes: { chat: { endpoint: 'quick' } },
    });
    speech.script('Quickly now.');
    h.fake.always({ text: 'Quick.' });
    await speak();
    expect(llmRows().find((r) => r.purpose === 'voice')).toMatchObject({
      endpoint: 'quick',
      resolved_by: 'route',
    });
  });

  it('serves a spoken turn from routes.voice at its level, and leaves typed chat alone', async () => {
    await bootVoice({
      efforts: ['low', 'medium', 'xhigh'],
      chat: [QUICK],
      routes: { voice: { endpoint: 'quick', effort: 'medium' } },
    });
    speech.script('Quickly now.');
    h.fake.always({ text: 'Quick.' });
    await speak();
    expect(llmRows().find((r) => r.purpose === 'voice')).toMatchObject({
      endpoint: 'quick',
      resolved_by: 'route',
    });
    expect(voiceCompletion('quick').body.reasoning_effort).toBe('medium');

    // Typed chat: `chat`'s model, and no effort at all (§10.6).
    h.fake.requests.length = 0;
    const sent = h.service.chat.send({ text: 'and typed?' });
    await h.service.queue.drain();
    const typed = h.service.repos.trace
      .forEvent(sent.eventId)
      .filter((t) => t.kind === 'llm_call')
      .map((t) => t.data as Record<string, any>)
      .find((r) => r.purpose === 'chat')!;
    expect(typed.endpoint).toBe('main');
    for (const r of completions()) expect(r.body.reasoning_effort).toBeUndefined();
  });

  it('turns thinking off when routes.voice asks for none on an endpoint that declares it', async () => {
    await bootVoice({
      chat: [{ ...QUICK, no_think: { enable_thinking: false } }],
      routes: { voice: { endpoint: 'quick', effort: 'none' } },
    });
    speech.script('Quickly now.');
    h.fake.always({ text: 'Quick.' });
    await speak();
    const body = voiceCompletion('quick').body;
    expect(body.enable_thinking).toBe(false);
    expect(body.reasoning_effort).toBeUndefined();
  });

  it('skips a configured level the endpoint does not declare, and warns once', async () => {
    warned.length = 0;
    await bootVoice({
      efforts: ['low', 'medium', 'xhigh'],
      routes: { voice: { class: 'best', effort: 'none' } },
    });
    speech.script('First.', 'Second.');
    h.fake.always({ text: 'Okay then.' });
    await speak();
    await speak();
    // Never sent unguessed: the pin rule applies instead — `low`, both turns.
    const efforts = completions()
      .filter((r) => r.body.messages[0].content.includes('You are being heard, not read'))
      .map((r) => r.body.reasoning_effort);
    expect(efforts).toEqual(['low', 'low']);
    const skips = warned.filter((w) => String(w.msg).includes('routes.voice.effort'));
    expect(skips).toHaveLength(1);
  });

  it('shows and checks the model selector against the voice endpoint (§10.6)', async () => {
    await bootVoice({
      efforts: ['low', 'medium', 'xhigh'],
      chat: [QUICK],
      routes: { voice: { endpoint: 'quick' } },
    });
    speech.script('Hello.');
    h.fake.always({ text: 'Hi.' });
    const id = (await speak()).headers.get('x-turminder-conversation')!;
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);

    client.send('models.list', { conversation_id: id });
    const listed = (await client.next('models.list.result')).payload.endpoints as {
      name: string;
      serves_this_conversation: boolean;
    }[];
    expect(listed.filter((e) => e.serves_this_conversation).map((e) => e.name)).toEqual([
      'quick',
    ]);

    // `quick` offers none, `main` does not: the level is checked against the
    // model that actually answers this conversation.
    client.send('conversation.model', { conversation_id: id, effort: 'none' });
    expect((await client.next('conversation.model.set')).payload).toMatchObject({
      conversation_id: id,
    });
    expect(h.service.repos.conversations.get(id)!.effort_override).toBe('none');
    // …and `xhigh`, which only `main` declares, is refused rather than stored.
    client.send('conversation.model', { conversation_id: id, effort: 'xhigh' });
    expect((await client.next('error')).payload.message).toContain('quick');
    expect(h.service.repos.conversations.get(id)!.effort_override).toBe('none');

    // A typed conversation on the same install still reads chat's model.
    const typed = h.service.chat.send({ text: 'typed' });
    await h.service.queue.drain();
    client.send('models.list', { conversation_id: typed.conversationId });
    const typedList = (await client.next('models.list.result')).payload.endpoints as {
      name: string;
      serves_this_conversation: boolean;
    }[];
    expect(typedList.find((e) => e.serves_this_conversation)?.name).toBe('main');
    client.close();
  });

  it('marks the endpoint that serves a tool-using turn, not an earlier one without the tools cap', async () => {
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
    await bootVoice({ chat: [BLIND, TOOLED], routes: { voice: { class: 'best' } } });
    // Take `main` out of `best`, so `blind` is the first `best` in config order.
    const file = path.join(h.dataDir, 'config', 'models.yaml');
    const models = YAML.parse(fs.readFileSync(file, 'utf8')) as {
      endpoints: Record<string, unknown>[];
    };
    models.endpoints[0]!.classes = ['fast'];
    fs.writeFileSync(file, YAML.stringify(models), 'utf8');
    h.app.config.reload();
    h.service.loadModels();
    speech.script('Hello.');
    h.fake.always({ text: 'Hi.' });
    const id = (await speak()).headers.get('x-turminder-conversation')!;
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);
    client.send('models.list', { conversation_id: id });
    const listed = (await client.next('models.list.result')).payload.endpoints as {
      name: string;
      serves_this_conversation: boolean;
    }[];
    expect(listed.filter((e) => e.serves_this_conversation).map((e) => e.name)).toEqual([
      'tooled',
    ]);
    client.close();
  });

  it('lets the conversation overrides beat routes.voice', async () => {
    await bootVoice({
      efforts: ['low', 'medium', 'xhigh'],
      chat: [QUICK],
      routes: { voice: { endpoint: 'quick', effort: 'medium' } },
    });
    speech.script('First.', 'Second.');
    h.fake.always({ text: 'Okay then.' });
    const first = await speak();
    const id = first.headers.get('x-turminder-conversation')!;
    h.service.repos.conversations.setModelOverride(id, 'main');
    h.service.repos.conversations.setEffortOverride(id, 'xhigh');
    h.fake.requests.length = 0;
    const before = llmRows().length;
    await speak();
    expect(
      llmRows()
        .slice(before)
        .find((r) => r.purpose === 'voice'),
    ).toMatchObject({
      endpoint: 'main',
      resolved_by: 'override',
    });
    expect(voiceCompletion('main').body.reasoning_effort).toBe('xhigh');
  });

  it('speaks a lone short answer at done', async () => {
    await bootVoice();
    speech.script('Did it work?');
    h.fake.always({ text: 'Done.' });
    await speak();
    expect(speech.spoken).toEqual(['Done.']);
  });

  it('does not split inside a decimal', async () => {
    await bootVoice();
    speech.script('How much?');
    h.fake.always({ text: 'It costs 3.5 kr. Then it is free of charge.' });
    await speak();
    expect(speech.spoken).toEqual(['It costs 3.5 kr.', 'Then it is free of charge.']);
  });

  it('never speaks reasoning', async () => {
    await bootVoice();
    speech.script('Think about it.');
    // A thinking model: the reasoning streams on its own channel and must not
    // reach the synthesiser, or the room hears the model talking to itself.
    h.fake.always({ text: 'The answer is four.', reasoning: 'let me consider this carefully' });
    await speak();
    expect(speech.spoken).toEqual(['The answer is four.']);
    expect(speech.spoken.join(' ')).not.toContain('consider');
  });
});

describe('what a speaker is handed', () => {
  it('recognises the silence hallucinations whatever their punctuation', () => {
    expect(isSilenceHallucination('Thank you.')).toBe(true);
    expect(isSilenceHallucination('  thanks for watching!  ')).toBe(true);
    expect(isSilenceHallucination('You')).toBe(true);
    // A real sentence that merely starts the same way must survive.
    expect(isSilenceHallucination('Thank you for the reminder')).toBe(false);
    expect(isSilenceHallucination('bye for now')).toBe(false);
  });

  it('strips markdown and reserved markers before anything is spoken', () => {
    expect(speakable('**Bold** and `code`')).toBe('Bold and code');
    expect(speakable('- one\n- two')).toBe('one two');
    expect(speakable('See [the docs](http://x/y)')).toBe('See the docs');
    expect(speakable('Done. [[used tools: files.append]]')).toBe('Done.');
    expect(speakable('# Heading\ntext')).toBe('Heading text');
  });
});

function runKinds(): string[] {
  return (
    h.app.db.prepare(`SELECT kind FROM runs ORDER BY started_at`).all() as { kind: string }[]
  ).map((r) => r.kind);
}

describe('spoken deliveries (§33.3, F.3, App. E)', () => {
  /** Queue a notify through the tool the model actually calls. */
  async function notify(args: Record<string, unknown>): Promise<any> {
    const tool = h.service.tools.handles().find((t) => t.name === 'deliver.notify')!;
    return (await tool.call(args, { runId: null, eventId: null })).output as any;
  }

  async function speakDelivery(deliveryId: unknown, token = h.token): Promise<VoiceResponse> {
    const res = await fetch(`${h.baseUrl}/api/speak`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ delivery_id: deliveryId }),
    });
    const body = Buffer.from(await res.arrayBuffer());
    let parsed: any = null;
    if (res.headers.get('content-type')?.includes('json')) {
      parsed = JSON.parse(body.toString('utf8'));
    }
    return { status: res.status, headers: res.headers, body, json: parsed };
  }

  it('speaks the handler line when there is one, and the title and body when there is not', async () => {
    await bootVoice();
    const withSpoken = await notify({
      title: 'Invoice from Hafslund',
      body: 'NOK 2300.00\nDue 2026-09-04\nFiled under bills',
      spoken: 'Invoice from Hafslund, two thousand three hundred kroner, due Friday.',
    });
    const heard = await speakDelivery(withSpoken.delivery_id);
    expect(heard.status).toBe(200);
    expect(heard.headers.get('content-type')).toBe('audio/wav');
    expect(readWavHeader(heard.body)).toMatchObject({ sampleRate: 22_050 });
    expect(speech.spoken).toEqual([
      'Invoice from Hafslund, two thousand three hundred kroner, due Friday.',
    ]);

    const plain = await notify({ title: 'Bin day', body: 'Paper and glass, tomorrow' });
    await speakDelivery(plain.delivery_id);
    // Title then body, each ending in punctuation so the synthesiser pauses.
    expect(speech.spoken.at(-1)).toBe('Bin day. Paper and glass, tomorrow.');
  });

  it('carries `spoken` into the payload and the delivery frame, and refuses one over the cap', async () => {
    await bootVoice();
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['notify.actions', 'voice']);
    await notify({ title: 'A thing', body: 'happened', spoken: 'A thing happened.' });
    const frame = await client.next('delivery');
    expect(frame.payload.payload).toMatchObject({ spoken: 'A thing happened.' });
    client.close();

    const tool = h.service.tools.handles().find((t) => t.name === 'deliver.notify')!;
    const tooLong = await tool.call(
      { title: 'x', body: 'y', spoken: 'a'.repeat(301) },
      { runId: null, eventId: null },
    );
    expect(JSON.stringify(tooLong.output)).toMatch(/300/);
  });

  it('composes a confirm server-side and never speaks a secret reference', async () => {
    await bootVoice();
    const delivery = h.service.outbox.queue({
      intent: 'confirm',
      payload: {
        title: 'Sleeper Service wants to send a message',
        body: 'to: ops@example.com\nkey: (a stored secret)',
        run_id: '01RUN',
        tool: 'mail.send',
        args_summary: 'to ops@example.com, using a stored secret',
        details: [{ label: 'key', value: '(a stored secret)' }],
        actions: [
          { id: 'approve', label: 'Approve' },
          { id: 'deny', label: 'Deny' },
        ],
      },
      ttlS: 3600,
    });
    const heard = await speakDelivery(delivery.id);
    expect(heard.status).toBe(200);
    expect(speech.spoken).toEqual([
      'Sleeper Service wants to send a message. to ops@example.com, using a stored secret. ' +
        'Approve or deny on a screen.',
    ]);
    expect(speech.spoken.join(' ')).not.toContain('${secret:');
  });

  it('is an id and never free text, and never acks', async () => {
    await bootVoice();
    const queued = await notify({ title: 'Bin day', body: 'tomorrow' });
    await speakDelivery(queued.delivery_id);
    const row = h.service.repos.deliveries.get(queued.delivery_id)!;
    // Hearing it is not displaying it: the device acks as it always has.
    expect(row.acked_at).toBeNull();
    expect(row.status).not.toBe('acked');

    const anon = await fetch(`${h.baseUrl}/api/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delivery_id: queued.delivery_id }),
    });
    expect(anon.status).toBe(401);
  });

  it('answers 404 for an unknown delivery, 410 for one whose moment has passed', async () => {
    await bootVoice();
    expect((await speakDelivery('01NOSUCHDELIVERY')).status).toBe(404);

    const queued = await notify({ title: 'Old news', body: 'from yesterday' });
    h.app.db
      .prepare(`UPDATE deliveries SET expires_at = ? WHERE id = ?`)
      .run(new Date(Date.now() - 60_000).toISOString(), queued.delivery_id);
    const stale = await speakDelivery(queued.delivery_id);
    expect(stale.status).toBe(410);
    expect(stale.json.error).toBe('expired');
    expect(speech.spoken).toEqual([]);
  });

  it('says which endpoint is missing when nothing can speak', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const queued = await notify({ title: 'Bin day', body: 'tomorrow' });
    const res = await speakDelivery(queued.delivery_id);
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ error: 'no_speech_endpoint', kind: 'tts' });
  });

  it('is invisible to a screen renderer', async () => {
    // `notify-send` reads title, body and actions and nothing else (§7.3), so
    // a `spoken` line changes nothing about what a screen shows. Driven
    // through the real renderer with a script standing in for the binary.
    const { NotifySendRenderer } = await import('../daemon/notify-send.js');
    const seen: string[] = [];
    const script = path.join(scriptDir(), 'echo-args.sh');
    const renderer = new NotifySendRenderer({ command: script, log: (m) => seen.push(m) });
    const out = await renderer.show({
      seq: 1,
      delivery_id: '01D',
      intent: 'notify',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      payload: { title: 'Bin day', body: 'tomorrow', spoken: 'Bins go out tonight.' },
    });
    expect(out.shown).toBe(true);
    const args = fs.readFileSync(path.join(scriptDir(), 'args.txt'), 'utf8');
    expect(args).toContain('Bin day');
    expect(args).toContain('tomorrow');
    expect(args).not.toContain('Bins go out tonight.');
  });

  it('accepts `voice` in hello and changes nothing about routing', async () => {
    await bootVoice();
    const client = await TestClient.connect(h.baseUrl, h.token);
    const welcome = await client.hello(['notify.actions', 'voice']);
    expect(welcome).toBeTruthy();
    // A voice device is still a notify.actions device: the same delivery
    // reaches it, spoken or not (§7.2).
    await notify({ title: 'A thing', body: 'happened' });
    const frame = await client.next('delivery');
    expect(frame.payload.intent).toBe('notify');
    client.close();
  });
});

describe('spokenForm (§33.3)', () => {
  const delivery = (intent: 'notify' | 'confirm', payload: Record<string, unknown>) =>
    ({ intent, payload }) as any;

  it('prefers the handler line, falls back to title and body', () => {
    expect(
      spokenForm(delivery('notify', { title: 'A', body: 'B', spoken: 'Just this.' })),
    ).toBe('Just this.');
    expect(spokenForm(delivery('notify', { title: 'A', body: 'B' }))).toBe('A. B.');
    // Already punctuated stays as written — no double full stop.
    expect(spokenForm(delivery('notify', { title: 'A?', body: 'B!' }))).toBe('A? B!');
  });

  it('composes a confirm and strips reserved markers from anything it speaks', () => {
    expect(
      spokenForm(
        delivery('confirm', { title: 'X wants to delete a file', args_summary: 'a.md' }),
      ),
    ).toBe('X wants to delete a file. a.md. Approve or deny on a screen.');
    expect(
      spokenForm(delivery('notify', { title: 'Done', body: '[[used tools: a]] and b' })),
    ).toBe('Done. and b.');
  });
});

/** A throwaway directory holding the stand-in for `notify-send`. */
let scripts: { dir: string; cleanup: () => void } | null = null;
function scriptDir(): string {
  if (!scripts) {
    scripts = tmpDir('turminder-notify-');
    const script = path.join(scripts.dir, 'echo-args.sh');
    fs.writeFileSync(
      script,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${path.join(scripts.dir, 'args.txt')}"\n`,
      { mode: 0o755 },
    );
  }
  return scripts.dir;
}

describe('GET /api/voice/preview (§33.5, App. E)', () => {
  async function preview(
    voice: string | null,
    token = h.token,
    extra = '',
  ): Promise<VoiceResponse> {
    const q = (voice === null ? '' : `?voice=${encodeURIComponent(voice)}`) + extra;
    const res = await fetch(`${h.baseUrl}/api/voice/preview${q}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = Buffer.from(await res.arrayBuffer());
    let parsed: any = null;
    if (res.headers.get('content-type')?.includes('json')) {
      parsed = JSON.parse(body.toString('utf8'));
    }
    return { status: res.status, headers: res.headers, body, json: parsed };
  }

  it('speaks the App. A sentence in that voice, and nothing else, ever', async () => {
    clearVoiceCache();
    await bootVoice();
    const res = await preview('nova');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/wav');
    expect(readWavHeader(res.body)).toMatchObject({ sampleRate: 22_050 });
    // The instance's own name (G.3), and the fixed line around it.
    expect(speech.spoken).toEqual([`Hello — I'm Sleeper Service. This is how I sound.`]);
    const sent = speech.requests.at(-1)!;
    // The query is the only input that reaches the endpoint.
    expect(sent.json.voice).toBe('nova');
  });

  it('refuses a voice the endpoint says it does not have, and takes any when it lists none', async () => {
    clearVoiceCache();
    await bootVoice();
    speech.voices = ['alloy', 'nova'];
    const unknown = await preview('vader');
    expect(unknown.status).toBe(400);
    expect(unknown.json.error).toBe('unknown_voice');
    expect(speech.spoken).toEqual([]);
    expect((await preview('nova')).status).toBe(200);

    // openedai-speech and OpenAI itself list nothing; an empty listing must
    // not make every voice unpreviewable.
    clearVoiceCache();
    speech.voices = null;
    expect((await preview('anything-at-all')).status).toBe(200);
  });

  it('needs a voice, a token, and a synthesiser', async () => {
    clearVoiceCache();
    await bootVoice();
    expect((await preview(null)).status).toBe(400);
    expect((await preview('nova', 'not-a-token')).status).toBe(401);

    await h.cleanup();
    h = await bootService({ onboarded: true, watchFiles: false });
    const none = await preview('nova');
    expect(none.status).toBe(503);
    expect(none.json).toMatchObject({ error: 'no_speech_endpoint', kind: 'tts' });
  });

  it('reads voices out of the model listing when there is no /voices route', async () => {
    // The Speaches shape (Christer, 2026-08-31): nothing flat answers, and the
    // voices live inside the `/v1/models` entry. Before this the form fell back
    // to OpenAI's six — which are openedai-speech's piper aliases, so the list
    // looked plausible and was wrong.
    clearVoiceCache();
    await bootVoice();
    speech.voices = null;
    // `fake-piper` is the model the tts entry names, so the endpoint has to
    // serve it for there to be anything to look inside.
    speech.otherModels = ['fake-piper'];
    speech.modelVoices = { 'fake-piper': ['af_heart', 'am_puck'] };
    expect((await preview('af_heart')).status).toBe(200);
    clearVoiceCache();
    const unknown = await preview('alloy');
    expect(unknown.status).toBe(400);
    expect(unknown.json.error).toBe('unknown_voice');
  });

  it('offers the configured model its own voices, not another model on the same box', async () => {
    // One Speaches commonly serves several synthesisers — the reference box has
    // Kokoro with fifty-four voices beside a Norwegian piper with one — and a
    // union offers voices the configured model will refuse.
    clearVoiceCache();
    await bootVoice();
    speech.voices = null;
    speech.otherModels = ['fake-piper', 'kokoro'];
    speech.modelVoices = {
      'fake-piper': ['talesyntese'],
      kokoro: ['af_heart', 'am_puck'],
    };
    // `fake-piper` is what the tts entry names.
    expect((await preview('talesyntese')).status).toBe(200);
    clearVoiceCache();
    expect((await preview('af_heart')).status).toBe(400);
  });

  it('caches a voice listing for a minute rather than asking on every render', async () => {
    clearVoiceCache();
    await bootVoice();
    speech.voices = ['alloy'];
    await preview('alloy');
    await preview('alloy');
    const listings = speech.requests.filter((r) => /voices$/.test(r.path));
    // One round of route-probing, not two.
    expect(listings.length).toBeGreaterThan(0);
    expect(listings.filter((r) => r.path.endsWith('/audio/speech/voices')).length).toBe(1);
  });

  it("sends speed only when set: the entry's, or the query's over it", async () => {
    clearVoiceCache();
    await bootVoice();
    expect((await preview('nova')).status).toBe(200);
    // Negative: no `speed` on the entry and none asked for means no field.
    expect('speed' in speech.requests.at(-1)!.json).toBe(false);

    await speech.stop();
    await h.cleanup();
    clearVoiceCache();
    await bootVoice({ ttsSpeed: 1.25 });
    expect((await preview('nova')).status).toBe(200);
    expect(speech.requests.at(-1)!.json.speed).toBe(1.25);
    expect((await preview('nova', h.token, '&speed=1.5')).status).toBe(200);
    expect(speech.requests.at(-1)!.json.speed).toBe(1.5);
  });

  it('refuses a speed outside 0.25 to 4 or not a number', async () => {
    clearVoiceCache();
    await bootVoice();
    for (const bad of ['9', '0.1', 'fast', '']) {
      const before = speech.requests.length;
      const res = await preview('nova', h.token, `&speed=${bad}`);
      expect(res.status, bad).toBe(400);
      expect(res.json.error).toBe('bad_request');
      expect(speech.requests.length, bad).toBe(before);
    }
  });

  it("speaks a spoken turn at the entry's speed, and at none without one", async () => {
    await bootVoice({ ttsSpeed: 1.25 });
    speech.script('Say something short.');
    h.fake.always({ text: 'Right.' });
    await speak();
    const spoke = speech.requests.filter(
      (r) => r.path.endsWith('/audio/speech') && r.json?.input,
    );
    expect(spoke.length).toBeGreaterThan(0);
    expect(spoke.every((r) => r.json.speed === 1.25)).toBe(true);
  });
});

describe('a form in a voice turn (§19.1, §33.2)', () => {
  const tokenFor = (device: string): string => {
    const created = h.app.tokens.create(device, {});
    if ('error' in created) throw new Error('token refused');
    return created.token;
  };

  async function connect(token: string, caps: string[]): Promise<TestClient> {
    const c = await TestClient.connect(h.baseUrl, token);
    await c.hello(caps);
    return c;
  }

  /** The model asks for the voice form once, then answers in words. */
  function scriptFormCall(): void {
    let asked = false;
    h.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.voice', args: {} }] };
      }
      return { text: 'Open the chat window to change that.' };
    });
  }

  it('refuses instantly when the owner has no forms session, and no frame reaches another one', async () => {
    await bootVoice();
    speech.script('Change the voice to something else.');
    scriptFormCall();
    const owner = await connect(h.token, ['chat', 'voice']);
    const elsewhere = await connect(tokenFor('phone'), ['chat', 'forms']);

    const res = await speak();
    await h.service.queue.drain();
    await new Promise((r) => setTimeout(r, 100));

    expect(res.status).toBe(200);
    expect(elsewhere.of('form.request')).toHaveLength(0);
    expect(h.service.forms.waiting).toBe(0);
    // The model was handed the refusal and its one sentence.
    const toolMessages = completions()
      .flatMap((r) => (r.body as any).messages)
      .filter((m: any) => m.role === 'tool')
      .map((m: any) => String(m.content));
    expect(toolMessages.some((c) => c.includes('no_form_surface'))).toBe(true);
    expect(toolMessages.some((c) => c.includes('do it from the chat window'))).toBe(true);
    // And the turn was answered normally rather than going silent.
    expect(speech.spoken).toEqual(['Open the chat window to change that.']);
    owner.close();
    elsewhere.close();
  });

  it('records who spoke on the event, not on typed ones, and the sender survives from the db alone', async () => {
    await bootVoice();
    speech.script('Anything at all please.');
    h.fake.always({ text: 'Fine.' });
    await speak();
    await h.service.queue.drain();
    const typed = h.service.chat.send({ text: 'typed hello' });
    await h.service.queue.drain();
    const payloads = (
      h.app.db.prepare(`SELECT id, payload FROM events WHERE type = 'chat.message'`).all() as {
        id: string;
        payload: string;
      }[]
    ).map((r) => ({ id: r.id, p: JSON.parse(r.payload) }));
    const spoken = payloads.filter((r) => r.p.spoken_by);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]!.p.spoken_by).toBe('ui');
    expect(payloads.find((r) => r.id === typed.eventId)!.p).not.toHaveProperty('spoken_by');

    // Nothing in memory remembers it: a form raised now for that spoken
    // turn's run is refused from the persisted payload.
    const run = h.service.repos.runs.forEvent(spoken[0]!.id)[0]!;
    const conversationId = (spoken[0]!.p as { conversation_id: string }).conversation_id;
    const outcome = await h.service.forms.request({
      runId: run.id,
      conversationId,
      title: 'T',
      fields: [],
    });
    expect(outcome).toMatchObject({ submitted: false, reason: 'no_form_surface' });
  });

  it('raises the form for a message typed from a browser into a tray-owned voice conversation', async () => {
    await bootVoice();
    scriptFormCall();
    const conv = h.service.repos.conversations.create({ voiceDevice: 'ui' });
    const browser = await connect(tokenFor('laptop'), ['chat', 'forms']);
    browser.send('chat.send', { conversation_id: conv.id, text: 'change the voice' });
    const form = (await browser.next('form.request', 8000)).payload;
    expect(form.conversation_id).toBe(conv.id);
    browser.send('form.cancel', { form_id: form.form_id });
    await h.service.queue.drain();
    browser.close();
  });

  it('raises the form for a device that can show it, and the spoken stream ends with the form sentence', async () => {
    await bootVoice();
    speech.script('Change the voice to something else.');
    scriptFormCall();
    const owner = await connect(h.token, ['chat', 'voice', 'forms']);

    const res = await speak();
    expect(res.status).toBe(200);
    expect(speech.spoken).toEqual(["I've put a form on your screen for that."]);
    const form = (await owner.next('form.request', 5000)).payload;
    // The run stays suspended until answered, as a typed one would.
    owner.send('form.cancel', { form_id: form.form_id });
    await h.service.queue.drain();
    owner.close();
  });
});

describe('voice.said (§33.2, App. D.2)', () => {
  const tokenFor = (device: string): string => {
    const created = h.app.tokens.create(device, {});
    if ('error' in created) throw new Error('token refused');
    return created.token;
  };

  /** The next `n` voice.said frames, waited for rather than assumed. */
  async function saidFrames(c: TestClient, n: number): Promise<Frame[]> {
    const out: Frame[] = [];
    for (let i = 0; i < n; i++) out.push(await c.next('voice.said'));
    return out;
  }

  async function listener(token: string, caps: string[]): Promise<TestClient> {
    const c = await TestClient.connect(h.baseUrl, token);
    await c.hello(caps);
    return c;
  }

  it('sends one frame per sentence, with contiguous offsets over the PCM written', async () => {
    await bootVoice();
    speech.script('What is on my calendar today?');
    speech.speechMs = 400;
    h.fake.always({ text: 'Nothing until four. Then a call with Sam.' });
    const owner = await listener(h.token, ['chat', 'voice']);

    const res = await speak();
    // The HTTP body and the WS are separate sockets: wait for the frames.
    const frames = await saidFrames(owner, 2);
    owner.close();

    expect(frames).toHaveLength(2);
    const [a, b] = frames.map((f) => f.payload);
    expect(a).toMatchObject({
      seq: 0,
      kind: 'answer',
      text: 'Nothing until four.',
      audio_offset_ms: 0,
    });
    // The synthesiser's own sample count, not a nominal 400.
    const pieceMs = Math.round(((silenceWav(400).length - 44) / (22_050 * 2)) * 1000);
    expect(a.audio_ms).toBe(pieceMs);
    expect(b).toMatchObject({ seq: 1, kind: 'answer', text: 'Then a call with Sam.' });
    expect(b.audio_offset_ms).toBe(a.audio_offset_ms + a.audio_ms);
    expect(a.conversation_id).toBe(res.headers.get('x-turminder-conversation'));
    expect(a.run_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    // Durations are the PCM the response actually carries.
    const pcmMs = ((res.body.length - 44) / (22_050 * 2)) * 1000;
    expect(b.audio_offset_ms + b.audio_ms).toBeCloseTo(pcmMs, 0);
  });

  it('marks the acknowledgement line as ack', async () => {
    await bootVoice({ config: { voice: { acknowledge_after_ms: 500 } } });
    speech.script('What is the weather like?');
    h.fake.always({ text: 'Sunny.', delayMs: 1200 });
    const owner = await listener(h.token, ['chat', 'voice']);
    await speak();
    const frames = (await saidFrames(owner, 2)).map((f) => f.payload);
    owner.close();
    expect(frames[0]).toMatchObject({ seq: 0, kind: 'ack', audio_offset_ms: 0 });
    expect(ACKNOWLEDGEMENTS).toContain(frames[0].text);
    expect(frames.at(-1)).toMatchObject({ kind: 'answer', text: 'Sunny.' });
  });

  it('marks a failure sentence as notice', async () => {
    await bootVoice();
    speech.script('Break please.');
    h.fake.always({ text: '' });
    const owner = await listener(h.token, ['chat', 'voice']);
    await speak();
    const frames = (await saidFrames(owner, 1)).map((f) => f.payload);
    owner.close();
    expect(frames.at(-1)).toMatchObject({ kind: 'notice', text: 'Sorry, that went wrong.' });
  });

  it('a piece that errors mid-body leaves the next sentence clean and correctly offset', async () => {
    await bootVoice();
    speech.script('Three sentences please.');
    speech.speechMs = 400;
    h.fake.always({ text: 'First sentence here. Second sentence here. Third sentence here.' });
    const gateway = h.service.modelStack!.gateway;
    const real = gateway.speak.bind(gateway);
    let call = 0;
    vi.spyOn(gateway, 'speak').mockImplementation(async (req) => {
      const out = await real(req);
      if (++call !== 2) return out;
      const whole = Buffer.from(await new Response(out.stream as never).arrayBuffer());
      async function* broken(): AsyncGenerator<Uint8Array> {
        // The header, then an odd number of sample bytes, then the body dies.
        yield whole.subarray(0, 44 + 101);
        throw new Error('body died');
      }
      return { ...out, stream: broken() as never };
    });
    const owner = await listener(h.token, ['chat', 'voice']);
    const res = await speak();
    const frames = (await saidFrames(owner, 2)).map((f) => f.payload);
    owner.close();

    // The broken piece sends no frame; the third is seq 1 and starts where
    // the first one ended plus the 100 whole bytes (50 samples) that survived.
    expect(frames.map((f) => f.text)).toEqual(['First sentence here.', 'Third sentence here.']);
    const survivedMs = Math.round(((8820 * 2 + 100) / (22_050 * 2)) * 1000);
    expect(frames[1]).toMatchObject({ seq: 1, audio_offset_ms: survivedMs });
    // Whole frames only, one RIFF header, and no header bytes inside the PCM.
    expect((res.body.length - 44) % 2).toBe(0);
    expect(res.body.length).toBe(44 + 8820 * 2 + 100 + 8820 * 2);
    expect(res.body.toString('latin1').split('RIFF').length - 1).toBe(1);
  });

  it('drops a piece in a different format and still plays the ones after it', async () => {
    await bootVoice();
    speech.script('Three sentences please.');
    h.fake.always({ text: 'First sentence here. Second sentence here. Third sentence here.' });
    const gateway = h.service.modelStack!.gateway;
    const real = gateway.speak.bind(gateway);
    let call = 0;
    vi.spyOn(gateway, 'speak').mockImplementation(async (req) => {
      const out = await real(req);
      if (++call !== 2) return out;
      const odd = silenceWav(400, 16_000);
      async function* one(): AsyncGenerator<Uint8Array> {
        yield odd;
      }
      return { ...out, stream: one() as never };
    });
    const owner = await listener(h.token, ['chat', 'voice']);
    const res = await speak();
    const frames = (await saidFrames(owner, 2)).map((f) => f.payload);
    owner.close();
    expect(frames.map((f) => f.text)).toEqual(['First sentence here.', 'Third sentence here.']);
    expect(frames[1].audio_offset_ms).toBe(frames[0].audio_ms);
    expect(res.body.length).toBe(44 + 8820 * 2 * 2);
  });

  it('goes only to the owning device, and only to sessions that declared voice', async () => {
    await bootVoice();
    speech.script('A question.');
    h.fake.always({ text: 'Here is one whole answer.' });
    const owner = await listener(h.token, ['chat', 'voice']);
    const noVoice = await listener(h.token, ['chat']);
    const other = await listener(tokenFor('kitchen'), ['chat', 'voice']);

    await speak();
    await h.service.queue.drain();
    await new Promise((r) => setTimeout(r, 100));

    expect(owner.of('voice.said')).toHaveLength(1);
    expect(noVoice.of('voice.said')).toHaveLength(0);
    expect(other.of('voice.said')).toHaveLength(0);
    for (const c of [owner, noVoice, other]) c.close();
  });

  it('is transient: nothing is outboxed or replayed to a later session', async () => {
    await bootVoice();
    speech.script('A question.');
    h.fake.always({ text: 'Here is one whole answer.' });
    const before = h.app.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as {
      n: number;
    };
    await speak();
    await h.service.queue.drain();
    const after = h.app.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as {
      n: number;
    };
    expect(after.n).toBe(before.n);

    const late = await listener(h.token, ['chat', 'voice']);
    await new Promise((r) => setTimeout(r, 100));
    expect(late.of('voice.said')).toHaveLength(0);
    late.close();
  });
});
