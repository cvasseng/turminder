import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_DEVICE_DOOR_KEY,
  PairingBroker,
  type DoorStore,
  PAIR_PENDING_MAX,
  PAIR_POLL_INTERVAL_S,
  PAIR_TTL_S,
} from '../src/core/pairing.js';
import { DeviceTokens, tokenSha256 } from '../src/core/tokens.js';
import { Config } from '../src/core/config.js';
import { openDataHome } from '../src/core/datadir.js';
import { tmpDir } from './helpers.js';
import { bootService, postJson, TestClient, type ServiceHarness } from './service-harness.js';
import { Service } from '../src/service.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * Page-initiated pairing (§24.4). Two properties, and everything here is one of
 * them: the **code** is a thing a human reads out, so it does nothing on its
 * own; the **ticket** is what the token is delivered against, and it never
 * leaves the browser that asked. Around those, the §24 invariant that outlives
 * every mechanism: no value at rest, anywhere, ever.
 */
function broker(clock: { ms: number }): {
  pairing: PairingBroker;
  tokens: DeviceTokens;
  dataDir: string;
  cleanup: () => void;
} {
  const t = tmpDir('turminder-pair-');
  const dataDir = path.join(t.dir, 'home');
  const { home } = openDataHome(dataDir);
  const config = new Config(home);
  const tokens = new DeviceTokens(home, config);
  return {
    pairing: new PairingBroker(tokens, () => clock.ms),
    tokens,
    dataDir,
    cleanup: t.cleanup,
  };
}

describe('the pairing broker (§24.4)', () => {
  let b: ReturnType<typeof broker> | null = null;
  afterEach(() => {
    b?.cleanup();
    b = null;
  });

  it('hands out a readable code and a secret ticket, and mints nothing yet', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    const asked = b.pairing.request();
    if ('error' in asked) throw new Error(`request refused: ${asked.error}`);

    // Six characters an alphabet with no 0/1/I/L/O/U can produce, in two halves
    // because it gets read out loud.
    expect(asked.code).toMatch(/^[2-9A-HJ-NP-TV-Z]{3}-[2-9A-HJ-NP-TV-Z]{3}$/);
    expect(asked.ticket).toMatch(/^[0-9a-f]{64}$/);
    expect(asked.expires_in_s).toBe(PAIR_TTL_S);
    // Asking is not being let in.
    expect(b.pairing.claim(asked.ticket)).toEqual({ status: 'pending' });
    expect(b.tokens.list().map((d) => d.device)).toEqual(['ui']);
  });

  it('delivers the token to the ticket-holder exactly once', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    const asked = b.pairing.request();
    if ('error' in asked) throw new Error('request refused');

    const approved = b.pairing.approve(asked.code, 'phone', 'My phone');
    expect(approved).toEqual({
      device: 'phone',
      label: 'My phone',
      approved: true,
      delivered_to_device: true,
    });
    // The approval's return value is the whole of what the approver learns: no
    // token, not even a hash of one (§24.2).
    expect(JSON.stringify(approved)).not.toMatch(/[0-9a-f]{64}/);

    const claim = b.pairing.claim(asked.ticket);
    if (claim.status !== 'approved') throw new Error(`claim said ${claim.status}`);
    expect(claim.device).toBe('phone');
    expect(b.tokens.authenticate(claim.token)).toBe('phone');
    // Once. A replayed ticket is indistinguishable from one that never existed.
    expect(b.pairing.claim(asked.ticket)).toEqual({ status: 'expired' });
    expect(b.pairing.waiting).toBe(0);
  });

  it('gives the token to nobody but the ticket-holder', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    const asked = b.pairing.request();
    if ('error' in asked) throw new Error('request refused');
    b.pairing.approve(asked.code, 'phone');

    // Knowing the code — which is read out loud in a room — is not knowing the
    // ticket, and the ticket is what the value answers to.
    expect(b.pairing.claim(asked.code)).toEqual({ status: 'expired' });
    expect(b.pairing.claim('0'.repeat(64))).toEqual({ status: 'expired' });
    const claim = b.pairing.claim(asked.ticket);
    expect(claim.status).toBe('approved');
  });

  it('matches a code the way a person would say it', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    const asked = b.pairing.request();
    if ('error' in asked) throw new Error('request refused');

    const spoken = asked.code.toLowerCase().replace('-', ' ');
    expect(b.pairing.approve(spoken, 'phone')).toMatchObject({ approved: true });
  });

  it('expires, and an expired code writes no row', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    const asked = b.pairing.request();
    if ('error' in asked) throw new Error('request refused');

    clock.ms += PAIR_TTL_S * 1000 + 1;
    const refused = b.pairing.approve(asked.code, 'phone');
    expect(refused).toMatchObject({ error: 'no_such_request' });
    expect(b.tokens.has('phone')).toBe(false);
    expect(b.pairing.claim(asked.ticket)).toEqual({ status: 'expired' });
  });

  it('refuses a second approval, and a name already taken — keeping the request', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    const asked = b.pairing.request();
    if ('error' in asked) throw new Error('request refused');

    // The model guessed a name that exists. The request has to survive that, or
    // a naming clash costs the user another trip to the phone.
    expect(b.pairing.approve(asked.code, 'ui')).toMatchObject({ error: 'device_exists' });
    expect(b.pairing.approve(asked.code, 'phone')).toMatchObject({ approved: true });
    expect(b.pairing.approve(asked.code, 'phone2')).toMatchObject({
      error: 'already_approved',
    });
    expect(b.tokens.has('phone2')).toBe(false);
  });

  it('bounds what an unauthenticated caller can pile up', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    for (let i = 0; i < PAIR_PENDING_MAX; i++) {
      expect(b.pairing.request()).not.toHaveProperty('error');
    }
    expect(b.pairing.request()).toMatchObject({ error: 'too_many_pending' });
    // And the cap is a window, not a wall: they age out.
    clock.ms += PAIR_TTL_S * 1000 + 1;
    expect(b.pairing.request()).not.toHaveProperty('error');
  });

  it('refuses to start on an install with nothing to approve it', () => {
    const clock = { ms: 1_000_000 };
    b = broker(clock);
    b.tokens.revoke('ui');
    expect(b.pairing.request()).toMatchObject({ error: 'nothing_linked' });
  });
});

/**
 * The same flow through the routes and the tool the real thing uses — and the
 * §24.2 sentinel, extended to this path: after a pairing the value exists in
 * the page that claimed it and nowhere else on the machine.
 */
describe('pairing end to end (§24.4, App. E, F.9)', () => {
  let h: ServiceHarness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    h = null;
  });

  /** Script the model to approve whatever code the user reads out. */
  function scriptApprove(harness: ServiceHarness, args: Record<string, unknown>): void {
    let asked = false;
    harness.fake.always((req: any) => {
      if (req.body.tools && !asked) {
        asked = true;
        return { toolCalls: [{ name: 'setup.pair_approve', args }] };
      }
      return { text: 'Your phone is connected.' };
    });
  }

  it('takes a device from a gate with no token to a working one', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);

    // The gate asks. No auth: it has nothing to authenticate with, which is
    // why it is asking.
    const asked = await postJson(`${h.baseUrl}/api/pair/request`, {});
    expect(asked.status).toBe(200);
    const { code, ticket } = asked.body as { code: string; ticket: string };
    expect(code).toMatch(/^[2-9A-HJ-NP-TV-Z]{3}-[2-9A-HJ-NP-TV-Z]{3}$/);

    const pending = await postJson(`${h.baseUrl}/api/pair/claim`, { ticket });
    expect(pending.body).toEqual({ status: 'pending' });

    // The user reads the code out; the assistant approves it by name.
    scriptApprove(h, { code, device: 'phone', label: 'My phone' });
    const sent = h.service.chat.send({ text: `connect this device, the code is ${code}` });
    await h.service.queue.drain();

    const claimed = await postJson(`${h.baseUrl}/api/pair/claim`, { ticket });
    const body = claimed.body as { status: string; token: string; device: string };
    expect(body.status).toBe('approved');
    expect(body.device).toBe('phone');
    // It is a real token: the whole point is that the page can now connect.
    expect(h.app.tokens.authenticate(body.token)).toBe('phone');
    const paired = await TestClient.connect(h.baseUrl, body.token);
    await paired.hello(['chat']);
    paired.close();

    // What the model got back: that it happened, and nothing it could repeat.
    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(call.tool).toBe('setup.pair_approve');
    expect(JSON.parse(call.result_excerpt)).toEqual({
      device: 'phone',
      label: 'My phone',
      approved: true,
      delivered_to_device: true,
    });

    // The sentinel (§24.2) over the new path: LLM request bodies, trace rows,
    // persisted turns, and every file under config/.
    const value = body.token;
    for (const req of h.fake.requests) {
      expect(JSON.stringify(req.body)).not.toContain(value);
    }
    const traced = h.app.db.prepare(`SELECT data FROM trace`).all() as { data: string }[];
    for (const row of traced) expect(row.data).not.toContain(value);
    const turns = h.app.db.prepare(`SELECT content FROM turns`).all() as { content: string }[];
    for (const row of turns) expect(row.content).not.toContain(value);
    const configDir = path.join(h.dataDir, 'config');
    for (const file of fs.readdirSync(configDir)) {
      expect(fs.readFileSync(path.join(configDir, file), 'utf8')).not.toContain(value);
    }
    // Only the hash is on disk, and it authenticates.
    const channels = fs.readFileSync(path.join(configDir, 'channels.yaml'), 'utf8');
    expect(channels).toContain(tokenSha256(value));
    client.close();
  });

  it('puts the approval in front of the user, and lets them name the device', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    const asked = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'phone' });
    const { code, ticket } = asked.body as { code: string; ticket: string };

    // No dictation, no model: asking is what raises the dialog.
    const form = await client.next('form.request', 15000);
    expect(form.payload.title).toContain(code);
    // It belongs to a device, not to a conversation — so it renders wherever
    // the reader happens to be looking (App. D.5).
    expect(form.payload.conversation_id).toBe('');
    expect(String(form.payload.description)).toMatch(/own screen/);
    const fields = form.payload.fields as { name: string; type: string; value?: string }[];
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ name: 'device', type: 'text' });
    // Prefilled from the kind the asker declared, so the common case is one
    // tap — a word this server wrote, never one the caller supplied.
    expect(fields[0]?.value).toBe('phone');
    expect(h.fake.requests).toHaveLength(0);

    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { device: 'pixel' },
    });
    await client.next('form.accepted');

    const claimed = await postJson(`${h.baseUrl}/api/pair/claim`, { ticket });
    const body = claimed.body as { status: string; token: string; device: string };
    expect(body.status).toBe('approved');
    expect(body.device).toBe('pixel');
    expect(h.app.tokens.authenticate(body.token)).toBe('pixel');
    // The model was never involved — nothing was said, so nothing ran.
    expect(h.fake.requests).toHaveLength(0);
    client.close();
  });

  it('takes only a kind it knows, and writes the words itself', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    // An unauthenticated caller picks a category. It does not get to put text
    // of its own in front of the person answering (§24.4).
    const bad = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'trusted-laptop' });
    expect(bad.status).toBe(400);
    const alsoBad = await postJson(`${h.baseUrl}/api/pair/request`, { device: 'laptop' });
    expect(alsoBad.status).toBe(400);
    expect(h.service.pairing.waiting).toBe(0);

    await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'browser' });
    const form = await client.next('form.request', 15000);
    expect((form.payload.fields as { value?: string }[])[0]?.value).toBe('browser');
    client.close();
  });

  it('re-asks when the name is taken, and again when it is unusable', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    const asked = await postJson(`${h.baseUrl}/api/pair/request`, {});
    const { ticket } = asked.body as { ticket: string };

    const first = await client.next('form.request', 15000);
    client.send('form.submit', { form_id: first.payload.form_id, values: { device: 'ui' } });
    await client.next('form.accepted');

    // The request survives a naming clash: walking back to the phone because
    // of a name is exactly the round trip this flow exists to remove.
    const second = await client.next('form.request', 15000);
    expect(String(second.payload.description)).toContain('already a device called ui');
    client.send('form.submit', {
      form_id: second.payload.form_id,
      values: { device: 'my phone!' },
    });
    await client.next('form.accepted');

    const third = await client.next('form.request', 15000);
    expect(String(third.payload.description)).toMatch(/not a usable device name/);
    client.send('form.submit', { form_id: third.payload.form_id, values: { device: 'phone' } });
    await client.next('form.accepted');

    const claimed = await postJson(`${h.baseUrl}/api/pair/claim`, { ticket });
    expect((claimed.body as { status: string }).status).toBe('approved');
    expect(h.app.tokens.has('my phone!')).toBe(false);
    client.close();
  });

  it('tells the device it was refused, not that it timed out', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);

    const asked = await postJson(`${h.baseUrl}/api/pair/request`, {});
    const { code, ticket } = asked.body as { code: string; ticket: string };
    const form = await client.next('form.request', 15000);
    client.send('form.cancel', { form_id: form.payload.form_id });

    // "declined" and "expired" are different facts, and the device says so.
    // Polled because the cancel travels the socket before it reaches the form.
    const claim = `${h.baseUrl}/api/pair/claim`;
    await expect
      .poll(async () => ((await postJson(claim, { ticket })).body as { status: string }).status)
      .toBe('declined');
    // And a declined code cannot then be approved by talking to the model.
    expect(h.service.pairing.approve(code, 'phone')).toMatchObject({
      error: 'no_such_request',
    });
    expect(h.app.tokens.has('phone')).toBe(false);
    client.close();
  });

  it('leaves the request standing when there is no screen to ask on', async () => {
    // `no_channel` is not a refusal: a daemon-only install has nobody to show
    // a form to, and the spoken path still has to work.
    h = await bootService({ onboarded: true });
    const asked = await postJson(`${h.baseUrl}/api/pair/request`, {});
    const { code, ticket } = asked.body as { code: string; ticket: string };
    expect(h.service.pairing.approve(code, 'phone')).toMatchObject({ approved: true });
    const claimed = await postJson(`${h.baseUrl}/api/pair/claim`, { ticket });
    expect((claimed.body as { status: string }).status).toBe('approved');
  });

  it('rejects a claim with no ticket rather than guessing what was meant', async () => {
    h = await bootService({ onboarded: true });
    expect((await postJson(`${h.baseUrl}/api/pair/claim`, {})).status).toBe(400);
    expect((await postJson(`${h.baseUrl}/api/pair/claim`, { ticket: 'nope' })).body).toEqual({
      status: 'expired',
    });
  });

  it('tells the model when a code has expired, and writes nothing', async () => {
    h = await bootService({ onboarded: true });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat']);
    scriptApprove(h, { code: 'ABC-DEF', device: 'phone' });

    const sent = h.service.chat.send({ text: 'connect this device, the code is ABC-DEF' });
    await h.service.queue.drain();

    const call = h.service.repos.trace
      .forEvent(sent.eventId)
      .find((t) => t.kind === 'tool_call')!.data as any;
    expect(JSON.parse(call.result_excerpt).error).toBe('no_such_request');
    expect(h.app.tokens.has('phone')).toBe(false);
    client.close();
  });

  it('offers no way for the model to discover what is waiting', async () => {
    // §24.4: the code comes from the human, or approving is a formality the
    // model can perform alone. A listing tool would be exactly that.
    h = await bootService({ onboarded: true });
    await postJson(`${h.baseUrl}/api/pair/request`, {});
    const names = h.service.tools.handles().map((t) => t.name);
    expect(names).toContain('setup.pair_approve');
    expect(names.filter((n) => /pair/.test(n))).toEqual(['setup.pair_approve']);
  });
});

/** A `meta` table of one process's worth, for the broker on its own. */
function memoryMeta(): DoorStore & { rows: Map<string, string> } {
  const rows = new Map<string, string>();
  return {
    rows,
    get: (key) => rows.get(key) ?? null,
    set: (key, value) => void rows.set(key, value),
  };
}

function doorBroker(enabled: boolean, meta: DoorStore = memoryMeta()) {
  const t = tmpDir('turminder-door-');
  const { home } = openDataHome(path.join(t.dir, 'home'));
  const tokens = new DeviceTokens(home, new Config(home));
  const clock = { ms: Date.parse('2026-10-14T12:00:00.000Z') };
  return {
    pairing: new PairingBroker(tokens, () => clock.ms, { enabled, meta }),
    tokens,
    meta,
    cleanup: t.cleanup,
  };
}

/**
 * The first-device door (§24.5): with the operator's say-so, the next request
 * is approved without a human, and then the door shuts for good — on its own
 * approval, or on any device token authenticating, whichever is first.
 */
describe('the first-device door (§24.5)', () => {
  let d: ReturnType<typeof doorBroker> | null = null;
  afterEach(() => {
    d?.cleanup();
    d = null;
  });

  it('is not there without the variable: nothing_linked, then an ordinary request', () => {
    d = doorBroker(false);
    d.tokens.revoke('ui');
    expect(d.pairing.doorOpen).toBe(false);
    expect(d.pairing.request('browser')).toMatchObject({ error: 'nothing_linked' });

    d.tokens.create('ui');
    const asked = d.pairing.request('browser');
    if ('error' in asked) throw new Error(`request refused: ${asked.error}`);
    expect(d.pairing.claim(asked.ticket)).toEqual({ status: 'pending' });
    expect(d.pairing.awaitingApproval(asked.code)).toBe(true);
    expect(d.tokens.list().map((t) => t.device)).toEqual(['ui']);
    expect(d.meta.get(FIRST_DEVICE_DOOR_KEY)).toBeNull();
  });

  it('lets the first device in, names it as the dialog would, and shuts', () => {
    const meta = memoryMeta();
    d = doorBroker(true, meta);
    d.tokens.revoke('ui');
    expect(d.pairing.doorOpen).toBe(true);

    const asked = d.pairing.request('browser');
    if ('error' in asked) throw new Error(`request refused: ${asked.error}`);
    expect(asked.expires_in_s).toBe(PAIR_TTL_S);
    // The name the approval dialog's prefill would have offered — the same
    // function, not a second rule.
    expect(d.pairing.freeDeviceName('browser')).toBe('browser-2');
    const claim = d.pairing.claim(asked.ticket);
    if (claim.status !== 'approved') throw new Error(`claim said ${claim.status}`);
    expect(claim.device).toBe('browser');
    expect(d.tokens.authenticate(claim.token)).toBe('browser');
    expect(d.tokens.list()).toEqual([
      expect.objectContaining({ device: 'browser', label: 'first device' }),
    ]);

    // Shut, with the time it shut — and the row is what keeps it shut.
    expect(meta.rows.get(FIRST_DEVICE_DOOR_KEY)).toBe('2026-10-14T12:00:00.000Z');
    expect(d.pairing.doorOpen).toBe(false);

    // Negative: the second device is *not* let in. It waits for a human.
    const second = d.pairing.request('browser');
    if ('error' in second) throw new Error(`second request refused: ${second.error}`);
    expect(d.pairing.awaitingApproval(second.code)).toBe(true);
    expect(d.pairing.claim(second.ticket)).toEqual({ status: 'pending' });
    expect(d.tokens.list().map((t) => t.device)).toEqual(['browser']);
  });

  it('shuts when any device authenticates, before anything asked', () => {
    d = doorBroker(true);
    // The scaffold's `ui` token exists; the door is open until it is used.
    expect(d.pairing.doorOpen).toBe(true);
    d.tokens.onAuthenticated(() => d!.pairing.shutDoor('a device authenticated'));
    const ui = d.tokens.create('ui', { rotate: true });
    if ('error' in ui) throw new Error('mint failed');
    // A token that is not recognised authenticates nobody, and shuts nothing.
    expect(d.tokens.authenticate('f'.repeat(64))).toBeNull();
    expect(d.pairing.doorOpen).toBe(true);

    expect(d.tokens.authenticate(ui.token)).toBe('ui');
    expect(d.pairing.doorOpen).toBe(false);
    expect(d.meta.get(FIRST_DEVICE_DOOR_KEY)).not.toBeNull();
    const asked = d.pairing.request('phone');
    if ('error' in asked) throw new Error('request refused');
    expect(d.pairing.awaitingApproval(asked.code)).toBe(true);
  });

  it('never fails an authentication because a hook threw', () => {
    d = doorBroker(true);
    const ui = d.tokens.create('ui', { rotate: true });
    if ('error' in ui) throw new Error('mint failed');
    const seen: string[] = [];
    d.tokens.onAuthenticated(() => {
      throw new Error('SQLITE_BUSY: database is locked');
    });
    // A hook after the failing one still runs: one bad listener is not all.
    d.tokens.onAuthenticated((device) => void seen.push(device));
    expect(d.tokens.authenticate(ui.token)).toBe('ui');
    expect(seen).toEqual(['ui']);
  });

  it('lets go of the token hook when the service stops', async () => {
    const h = await bootService({ onboarded: true, pairFirstDevice: true });
    try {
      const shut = vi.spyOn(h.service.pairing, 'shutDoor');
      await h.service.stop();
      expect(h.app.tokens.authenticate(h.token)).toBe('ui');
      expect(shut).not.toHaveBeenCalled();
    } finally {
      await h.http.close();
      h.app.close();
      await h.fake.stop();
      fs.rmSync(path.dirname(h.dataDir), { recursive: true, force: true });
    }
  });

  it('stays shut across a restart with the variable still set', () => {
    const meta = memoryMeta();
    meta.set(FIRST_DEVICE_DOOR_KEY, '2026-10-13T08:00:00.000Z');
    d = doorBroker(true, meta);
    d.tokens.revoke('ui');
    expect(d.pairing.doorOpen).toBe(false);
    expect(d.pairing.request('browser')).toMatchObject({ error: 'nothing_linked' });
    expect(d.tokens.list()).toEqual([]);
    // Shutting a shut door rewrites nothing.
    d.pairing.shutDoor('a device authenticated');
    expect(meta.rows.get(FIRST_DEVICE_DOOR_KEY)).toBe('2026-10-13T08:00:00.000Z');
  });
});

/** The door through the routes, the socket and the service that owns both. */
describe('the first-device door end to end (§24.5, App. E)', () => {
  let h: ServiceHarness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    h = null;
  });

  const health = async (harness: ServiceHarness) =>
    (await (await fetch(`${harness.baseUrl}/healthz`)).json()) as Record<string, unknown>;

  it('says nothing about a door that was never opened', async () => {
    h = await bootService({ onboarded: true });
    expect(await health(h)).not.toHaveProperty('pair_open');
    expect(h.service.pairing.doorOpen).toBe(false);
    const asked = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'browser' });
    expect(h.service.pairing.awaitingApproval(asked.body.code)).toBe(true);
    expect(
      h.app.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(FIRST_DEVICE_DOOR_KEY),
    ).toBeUndefined();
  });

  it('is open until the ui token authenticates on /ws, then shut for good', async () => {
    h = await bootService({ onboarded: true, pairFirstDevice: true });
    expect(await health(h)).toMatchObject({ linked: true, pair_open: true });

    const client = await TestClient.connect(h.baseUrl, h.token);
    expect(h.service.pairing.doorOpen).toBe(false);
    expect(await health(h)).not.toHaveProperty('pair_open');
    expect(h.service.repos.meta.get(FIRST_DEVICE_DOOR_KEY)).not.toBeNull();

    const asked = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'browser' });
    const { code, ticket } = asked.body as { code: string; ticket: string };
    expect(h.service.pairing.awaitingApproval(code)).toBe(true);
    expect((await postJson(`${h.baseUrl}/api/pair/claim`, { ticket })).body).toEqual({
      status: 'pending',
    });
    client.close();

    // A restart with the variable still set: the row keeps it shut.
    const again = new Service(h.app, { pairFirstDevice: true, sweepMs: 0 });
    expect(again.pairing.doorOpen).toBe(false);
    await again.stop();
  });

  it('is shut by a bearer call as well (GET /api/whoami)', async () => {
    h = await bootService({ onboarded: true, pairFirstDevice: true });
    expect(h.service.pairing.doorOpen).toBe(true);
    const res = await fetch(`${h.baseUrl}/api/whoami`, {
      headers: { authorization: `Bearer ${h.token}` },
    });
    expect(res.status).toBe(200);
    expect(h.service.pairing.doorOpen).toBe(false);
    expect(await health(h)).not.toHaveProperty('pair_open');
  });

  it('lets the gate in with no dialog, and the value reaches nothing else', async () => {
    h = await bootService({ onboarded: true, pairFirstDevice: true });
    const forms = vi.spyOn(h.service.forms, 'request');

    const asked = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'phone' });
    expect(asked.status).toBe(200);
    const { ticket } = asked.body as { ticket: string };
    expect(await health(h)).not.toHaveProperty('pair_open');

    const claimed = await postJson(`${h.baseUrl}/api/pair/claim`, { ticket });
    const body = claimed.body as { status: string; token: string; device: string };
    expect(body.status).toBe('approved');
    expect(body.device).toBe('phone');
    // The ordinary path calls this synchronously from the request, so a
    // dialog that was going to be raised would already show here.
    expect(forms).not.toHaveBeenCalled();

    // The new device talks, so there are LLM bodies, traces and turns to grep.
    const paired = await TestClient.connect(h.baseUrl, body.token);
    await paired.hello(['chat']);
    h.fake.always(() => ({ text: 'Hello, new device.' }));
    h.service.chat.send({ text: 'hello from the first device' });
    await h.service.queue.drain();
    paired.close();
    expect(h.fake.requests.length).toBeGreaterThan(0);

    // The §24.2 sentinel over the door path.
    const value = body.token;
    for (const req of h.fake.requests) expect(JSON.stringify(req.body)).not.toContain(value);
    const traced = h.app.db.prepare(`SELECT data FROM trace`).all() as { data: string }[];
    for (const row of traced) expect(row.data).not.toContain(value);
    const turns = h.app.db.prepare(`SELECT content FROM turns`).all() as { content: string }[];
    for (const row of turns) expect(row.content).not.toContain(value);
    const meta = h.app.db.prepare(`SELECT value FROM meta`).all() as { value: string }[];
    for (const row of meta) expect(row.value).not.toContain(value);
    const configDir = path.join(h.dataDir, 'config');
    for (const file of fs.readdirSync(configDir)) {
      expect(fs.readFileSync(path.join(configDir, file), 'utf8')).not.toContain(value);
    }
  });

  it('is not shut by a voice device authenticating, nor by its being refused (§24.6)', async () => {
    h = await bootService({ onboarded: true, pairFirstDevice: true });
    const mic = h.app.tokens.create('kitchen-mic', { kind: 'voice' });
    if ('error' in mic) throw new Error('create refused');
    const bearer = { authorization: `Bearer ${mic.token}` };

    // An allowed route: an ordinary authentication, and still not "a device is in".
    expect((await fetch(`${h.baseUrl}/api/whoami`, { headers: bearer })).status).toBe(200);
    // A refused route and a refused socket: not authentications at all.
    expect(
      (await fetch(`${h.baseUrl}/api/events`, { method: 'POST', headers: bearer, body: '{}' }))
        .status,
    ).toBe(403);
    await expect(TestClient.connect(h.baseUrl, mic.token)).rejects.toThrow(/HTTP 403/);
    expect(h.service.pairing.doorOpen).toBe(true);
    expect(await health(h)).toMatchObject({ pair_open: true });
    expect(h.service.repos.meta.get(FIRST_DEVICE_DOOR_KEY)).toBeNull();

    // A screen device authenticating shuts it, exactly as before.
    await fetch(`${h.baseUrl}/api/whoami`, { headers: { authorization: `Bearer ${h.token}` } });
    expect(h.service.pairing.doorOpen).toBe(false);
  });

  it('lets a screen device in when the only device is a voice one (§24.6)', async () => {
    h = await bootService({ onboarded: true, pairFirstDevice: true });
    h.app.tokens.revoke('ui');
    const mic = h.app.tokens.create('kitchen-mic', { kind: 'voice' });
    if ('error' in mic) throw new Error('create refused');
    await fetch(`${h.baseUrl}/api/whoami`, {
      headers: { authorization: `Bearer ${mic.token}` },
    });
    expect(h.service.pairing.doorOpen).toBe(true);

    const asked = await postJson(`${h.baseUrl}/api/pair/request`, { kind: 'browser' });
    const claimed = await postJson(`${h.baseUrl}/api/pair/claim`, {
      ticket: asked.body.ticket,
    });
    expect(claimed.body).toMatchObject({ status: 'approved', device: 'browser' });
    // The door mints a screen device and takes no kind.
    expect(h.app.tokens.list().find((d) => d.device === 'browser')).not.toHaveProperty('kind');
    expect(h.service.pairing.doorOpen).toBe(false);
  });
});

/**
 * The constants and the clients that hold copies of them. Three files carry the
 * poll interval — the broker, the chat gate, the extension's options page — and
 * two of those are hand-written JavaScript that no compiler checks against
 * anything. The interval drifting is not a crash; it is a device that feels
 * slow to connect on one surface and hammers the service on another.
 */
describe('the pairing constants say what App. A says (§24.4)', () => {
  /** The App. A row for a constant, as a number. */
  function specConstant(name: string): number {
    const row = read('spec.md')
      .split('\n')
      .find((line) => line.startsWith('|') && line.includes(`\`${name}\``));
    if (!row) throw new Error(`App. A should carry a table row for ${name}`);
    const match = /\|\s*(\d+)/.exec(row.slice(row.indexOf('|', 1)));
    if (!match) throw new Error(`App. A row for ${name} should state a number: ${row}`);
    return Number(match[1]);
  }

  it('pins the broker to the table', () => {
    expect(PAIR_TTL_S).toBe(specConstant('pair_ttl_s'));
    expect(PAIR_PENDING_MAX).toBe(specConstant('pair_pending_max'));
    expect(PAIR_POLL_INTERVAL_S).toBe(specConstant('pair_poll_interval_s'));
  });

  it('pins both waiting clients to the same interval', () => {
    const ms = specConstant('pair_poll_interval_s') * 1000;
    for (const file of ['ui/app.js', 'extension/options.js']) {
      const match = /PAIR_POLL_MS = (\d+)/.exec(read(file));
      expect(match, `${file} should define PAIR_POLL_MS`).toBeTruthy();
      expect(Number(match?.[1]), file).toBe(ms);
    }
  });

  it('has both clients ask, wait, and keep the value out of the page', () => {
    for (const file of ['ui/app.js', 'extension/options.js']) {
      const source = read(file);
      expect(source, file).toContain('/api/pair/request');
      expect(source, file).toContain('/api/pair/claim');
      // The ticket travels in the body, never a query string (§24.4).
      expect(source, file).not.toMatch(/pair\/claim\?/);
      // Both say which of the two endings it was.
      expect(source, file).toContain("'declined'");
    }
    // The extension has a token field, and a paired token must not land in it:
    // it arrived without anyone reading it (§29.5).
    const options = read('extension/options.js');
    expect(options).not.toMatch(/\$\('token'\)\.value = body\.token/);
    expect(options).toContain("body: JSON.stringify({ kind: 'browser' })");
  });
});
