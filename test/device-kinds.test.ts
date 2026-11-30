import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VOICE_DEVICE_REFUSAL,
  VOICE_DEVICE_ROUTES,
  voiceDeviceAllowed,
} from '../src/core/tokens.js';
import { bootService, postJson, TestClient, type ServiceHarness } from './service-harness.js';
import { write } from './helpers.js';
import { FakeSpeech, silenceWav } from './fake-speech.js';
import type { RecordedRequest } from './fake-llama.js';

/**
 * Device kinds (§24.6). A voice token is accepted on exactly three routes and
 * refused — 403, never 401 — everywhere else, by one gate ahead of routing.
 * Most of what is tested here is the refusal: the property that matters is
 * what a microphone in a room cannot do (§14.3), not that it can talk.
 */

const REFUSAL = {
  error: 'voice_device',
  message:
    'This token belongs to a voice-only device. It can use /api/voice and /api/speak and nothing else.',
};

let h: ServiceHarness | null = null;
let speech: FakeSpeech | null = null;
afterEach(async () => {
  await h?.cleanup();
  h = null;
  await speech?.stop();
  speech = null;
});

/** Mint a voice device the way the CLI does — through the one store (§24.1). */
function voiceToken(harness: ServiceHarness, device = 'kitchen-mic'): string {
  const created = harness.app.tokens.create(device, { kind: 'voice' });
  if ('error' in created) throw new Error('create refused');
  return created.token;
}

async function call(
  method: string,
  route: string,
  token: string,
  body?: string | Uint8Array,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; json: any }> {
  const res = await fetch(`${h!.baseUrl}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

/** Point models.yaml at a fake speech endpoint, as `test/voice.test.ts` does. */
async function withSpeech(harness: ServiceHarness): Promise<FakeSpeech> {
  const fake = new FakeSpeech();
  const url = await fake.start();
  const file = path.join(harness.dataDir, 'config', 'models.yaml');
  const models = YAML.parse(fs.readFileSync(file, 'utf8')) as {
    endpoints: Record<string, unknown>[];
  };
  models.endpoints.push(
    { name: 'whisper', url, kind: 'stt', model: 'fake-whisper' },
    { name: 'piper', url, kind: 'tts', model: 'fake-piper', voice: 'alloy' },
  );
  fs.writeFileSync(file, YAML.stringify(models), 'utf8');
  harness.app.config.reload();
  harness.service.loadModels();
  return fake;
}

describe('the voice gate (§24.6)', () => {
  it('is one constant naming exactly three routes', () => {
    expect([...VOICE_DEVICE_ROUTES].sort()).toEqual([
      'GET /api/whoami',
      'POST /api/speak',
      'POST /api/voice',
    ]);
    expect(VOICE_DEVICE_REFUSAL).toEqual(REFUSAL);
  });

  it('refuses a route nobody has written yet, and the right path with the wrong method', () => {
    expect(voiceDeviceAllowed('POST /api/voice')).toBe(true);
    expect(voiceDeviceAllowed('GET /api/some-route-added-next-year')).toBe(false);
    expect(voiceDeviceAllowed('POST /api/some-route-added-next-year')).toBe(false);
    expect(voiceDeviceAllowed('GET /api/voice')).toBe(false);
    expect(voiceDeviceAllowed('POST /api/whoami')).toBe(false);
    expect(voiceDeviceAllowed('GET /api/voice/preview')).toBe(false);
  });
});

describe('a voice token over HTTP (§24.6, App. E)', () => {
  it('says who it is on /api/whoami, with its kind; a screen token has none', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const mic = voiceToken(h);
    const who = await call('GET', '/api/whoami', mic);
    expect(who.status).toBe(200);
    expect(who.json).toEqual({ device: 'kitchen-mic', kind: 'voice' });
    expect(who.text).not.toContain(mic);

    const screen = await call('GET', '/api/whoami', h.token);
    expect(screen.json).toEqual({ device: 'ui' });
  });

  it('is heard on /api/voice and answered on /api/speak', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    speech = await withSpeech(h);
    const mic = voiceToken(h);
    speech.script('What time is it?');
    h.fake.always({ text: 'Half past four.' });

    const heard = await call(
      'POST',
      '/api/voice',
      mic,
      new Uint8Array(silenceWav(1500, 16_000)),
      {
        'content-type': 'audio/wav',
      },
    );
    expect(heard.status).toBe(200);
    // The voice conversation belongs to the voice device that spoke (§33.1).
    const conversations = h.app.db
      .prepare(`SELECT voice_device FROM conversations WHERE voice_device IS NOT NULL`)
      .all() as { voice_device: string }[];
    expect(conversations.map((c) => c.voice_device)).toEqual(['kitchen-mic']);

    const tool = h.service.tools.handles().find((t) => t.name === 'deliver.notify')!;
    const queued = (
      await tool.call({ title: 'Bin day', body: 'tomorrow' }, { runId: null, eventId: null })
    ).output as { delivery_id: string };
    const spoken = await call(
      'POST',
      '/api/speak',
      mic,
      JSON.stringify({ delivery_id: queued.delivery_id }),
      { 'content-type': 'application/json' },
    );
    expect(spoken.status).toBe(200);
  });

  it('is refused 403 voice_device on every other route, and nothing behind it runs', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const mic = voiceToken(h);
    const eventsBefore = h.service.repos.events.recent({ limit: 100 }).length;
    const uploadsBefore = (
      h.app.db.prepare(`SELECT COUNT(*) AS n FROM uploads`).get() as { n: number }
    ).n;

    const refused = [
      await call(
        'POST',
        '/api/events',
        mic,
        JSON.stringify({ type: 'test.ping', payload: {} }),
        {
          'content-type': 'application/json',
        },
      ),
      await call('GET', '/api/files/manifest', mic),
      await call('GET', '/api/files/raw?path=notes.md', mic),
      await call('PUT', '/api/files/sync?path=planted.md', mic, 'planted', {
        'x-turminder-base': 'none',
      }),
      await call('DELETE', '/api/files/sync?path=notes.md', mic, undefined, {
        'x-turminder-base': 'none',
      }),
      await call('POST', '/api/uploads', mic, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        'content-type': 'image/png',
        'x-upload-name': 'a.png',
      }),
      await call('GET', '/api/uploads/01NOSUCHUPLOAD', mic),
      await call('GET', '/api/voice/preview?voice=alloy', mic),
      await call(
        'POST',
        '/api/setup/probe',
        mic,
        JSON.stringify({ url: 'http://example.test' }),
      ),
      await call('POST', '/v1/chat/completions', mic, '{}'),
      // The embed routes never take a device token (§22.3.2); the gate still
      // answers a voice token there first rather than let it in to be judged.
      await call('GET', '/embed-api/01NOSUCHEMBED/state?t=x', mic),
      // A route that does not exist yet: default deny.
      await call('GET', '/api/some-route-added-next-year', mic),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      expect(r.json).toEqual(REFUSAL);
      expect(r.text).not.toContain(mic);
    }

    expect(h.service.repos.events.recent({ limit: 100 })).toHaveLength(eventsBefore);
    expect(fs.existsSync(path.join(h.dataDir, 'files', 'planted.md'))).toBe(false);
    expect(
      (h.app.db.prepare(`SELECT COUNT(*) AS n FROM uploads`).get() as { n: number }).n,
    ).toBe(uploadsBefore);
  });

  it('leaves a screen token exactly as it was on the routes it refuses', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    voiceToken(h);
    const ping = await postJson(
      `${h.baseUrl}/api/events`,
      { type: 'test.ping', payload: {} },
      h.token,
    );
    expect(ping.status).toBe(200);
    expect((await call('GET', '/api/files/manifest', h.token)).status).toBe(200);
    expect((await call('GET', '/api/some-route-added-next-year', h.token)).status).toBe(404);
  });

  it('fires no authentication hook when refused, and one when allowed', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const mic = voiceToken(h);
    const seen: string[] = [];
    h.app.tokens.onAuthenticated((device, kind) => void seen.push(`${device}:${kind}`));

    await call('POST', '/api/events', mic, JSON.stringify({ type: 'test.ping', payload: {} }));
    await call('GET', '/api/files/manifest', mic);
    await TestClient.connect(h.baseUrl, mic).catch(() => null);
    expect(seen).toEqual([]);

    await call('GET', '/api/whoami', mic);
    expect(seen).toEqual(['kitchen-mic:voice']);
    await call('GET', '/api/whoami', h.token);
    expect(seen).toEqual(['kitchen-mic:voice', 'ui:screen']);
  });
});

describe('a voice token opens no session (§24.6, §14.3)', () => {
  it('is refused 403 at the /ws upgrade and leaves no connection', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const mic = voiceToken(h);
    await expect(TestClient.connect(h.baseUrl, mic)).rejects.toThrow(/HTTP 403/);
    expect(h.http.ws.connectionCount).toBe(0);
    // A screen token still connects as it always did.
    const client = await TestClient.connect(h.baseUrl, h.token);
    expect((await client.hello(['chat'])).type).toBe('welcome');
    client.close();
  });

  it('cannot settle a pending confirm by any route', async () => {
    h = await bootService({ onboarded: true });
    write(
      path.join(h.dataDir, 'handlers', 'sender.md'),
      '---\nname: sender\ndescription: Use for anything that needs sending.\n' +
        'match:\n  types: ["webhook.send"]\nconfirm: [deliver.notify]\n---\n\nSend it.\n',
    );
    h.fake.always((req: RecordedRequest) => {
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
    const screen = await TestClient.connect(h.baseUrl, h.token);
    await screen.hello(['notify.actions']);
    h.service.intake.submit({ type: 'webhook.send', source: 'http', payload: {} });
    let confirm;
    for (;;) {
      confirm = await screen.next('delivery', 15000);
      if (confirm.payload.intent === 'confirm') break;
    }
    expect(h.service.confirm.waiting).toBe(1);

    const mic = voiceToken(h);
    await expect(TestClient.connect(h.baseUrl, mic)).rejects.toThrow(/HTTP 403/);
    const injected = await postJson(
      `${h.baseUrl}/api/events`,
      {
        type: 'notification.action',
        payload: { delivery_id: confirm.payload.delivery_id, action: 'approve' },
      },
      mic,
    );
    expect(injected.status).toBe(403);
    expect(injected.body).toEqual(REFUSAL);

    expect(h.service.confirm.waiting).toBe(1);
    const row = h.service.repos.deliveries.get(confirm.payload.delivery_id)!;
    expect(row.status).not.toBe('acked');
    expect(
      h.service.repos.events
        .recent({ limit: 50 })
        .filter((e) => e.type === 'notification.action'),
    ).toHaveLength(0);
    screen.close();
  });

  it('cannot approve a pairing, nor list, mint or revoke tokens', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const mic = voiceToken(h);
    const devicesBefore = h.app.tokens.list();

    const asked = await postJson(`${h.baseUrl}/api/pair/request`, {});
    const { code, ticket } = asked.body as { code: string; ticket: string };

    // Every one of these needs a session (D.1), and the session is refused.
    await expect(TestClient.connect(h.baseUrl, mic)).rejects.toThrow(/HTTP 403/);
    // Nor through the generic ingress, whatever it claims to be.
    for (const type of ['form.submit', 'token.create', 'token.revoke', 'chat.message']) {
      const r = await postJson(
        `${h.baseUrl}/api/events`,
        { type, payload: { code, device: 'sneaky', text: 'hello' } },
        mic,
      );
      expect(r.status).toBe(403);
    }

    expect(h.service.pairing.awaitingApproval(code)).toBe(true);
    expect((await postJson(`${h.baseUrl}/api/pair/claim`, { ticket })).body).toEqual({
      status: 'pending',
    });
    expect(h.app.tokens.list()).toEqual(devicesBefore);
  });

  it('shows in the device list as voice, and nowhere carries a token value', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const mic = voiceToken(h);
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);
    client.send('token.list', {});
    const listed = await client.next('token.list.result');
    const row = listed.payload.devices.find((d: any) => d.device === 'kitchen-mic');
    expect(row).toEqual({
      device: 'kitchen-mic',
      created_at: expect.any(String),
      kind: 'voice',
      last_seen: 0,
    });
    expect(listed.payload.devices.find((d: any) => d.device === 'ui')).not.toHaveProperty(
      'kind',
    );
    expect(JSON.stringify(listed)).not.toContain(mic);
    expect(
      fs.readFileSync(path.join(h.dataDir, 'config', 'channels.yaml'), 'utf8'),
    ).not.toContain(mic);
    client.close();
  });
});

describe('the UI device list (§24.6)', () => {
  it('labels a voice device "(voice only)"', () => {
    const app = fs.readFileSync(
      path.resolve(import.meta.dirname, '..', 'ui', 'app.js'),
      'utf8',
    );
    const render = app.slice(app.indexOf('function renderDevices'));
    expect(render).toMatch(/d\.kind === 'voice'\) name\.textContent \+= ' \(voice only\)'/);
  });
});

describe('"linked" means a screen device (§24.6 item 4)', () => {
  const health = async (harness: ServiceHarness) =>
    (await (await fetch(`${harness.baseUrl}/healthz`)).json()) as Record<string, unknown>;

  it('is not linked when the only device is a voice one, and pairing says nothing_linked', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    h.app.tokens.revoke('ui');
    voiceToken(h);
    expect(h.app.tokens.linked()).toBe(false);
    expect(await health(h)).toMatchObject({ linked: false });
    const asked = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'browser' });
    expect(asked.body).toMatchObject({ error: 'nothing_linked' });
  });

  it('is linked as before when a screen device sits beside the voice one', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    voiceToken(h);
    expect(await health(h)).toMatchObject({ linked: true });
    const asked = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'browser' });
    expect(asked.status).toBe(200);
    expect(h.service.pairing.awaitingApproval(asked.body.code)).toBe(true);
  });
});

describe('a live session follows its row (§24.6 item 8)', () => {
  /** A hand edit: the `ui` row gains `kind: voice`, its hash untouched. */
  function makeUiVoice(harness: ServiceHarness): void {
    const file = path.join(harness.dataDir, 'config', 'channels.yaml');
    const doc = YAML.parse(fs.readFileSync(file, 'utf8')) as {
      devices: Record<string, unknown>[];
    };
    for (const row of doc.devices) if (row.device === 'ui') row.kind = 'voice';
    fs.writeFileSync(file, YAML.stringify(doc), 'utf8');
  }

  it('closes a screen session within a heartbeat when its row becomes voice outside the process', async () => {
    h = await bootService({
      onboarded: true,
      watchFiles: false,
      dataDefaults: { ws_heartbeat_s: 1 },
    });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);

    makeUiVoice(h);
    expect(await client.closed(5000)).toBe(4401);
    expect(h.http.ws.connectionCount).toBe(0);
  });

  it('closes it at once when an in-process change lands after the edit', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);

    makeUiVoice(h);
    // Any write through the store fires the change notification the gateway acts on.
    h.app.tokens.create('laptop');
    const denied = await client.next('error');
    expect(denied.payload.code).toBe('auth_failed');
    expect(await client.closed(5000)).toBe(4401);
    expect(h.http.ws.connectionCount).toBe(0);
  });

  it('leaves a session whose row stayed screen alone', async () => {
    h = await bootService({ onboarded: true, watchFiles: false });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);
    voiceToken(h);
    expect(h.http.ws.connectionCount).toBe(1);
    client.close();
  });
});
