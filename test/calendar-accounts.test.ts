import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDataHome, type DataHome } from '../src/core/datadir.js';
import { Config, DEFAULT_SETTINGS } from '../src/core/config.js';
import { openDb, type Db } from '../src/db/index.js';
import { createRepos, type Repos } from '../src/db/repos/index.js';
import { EventIntake } from '../src/ingress/intake.js';
import { FileStore } from '../src/files/store.js';
import {
  googleTokenKey,
  GoogleTokenStore,
  type StoredToken,
} from '../src/tools/integrations/google/auth.js';
import { CalendarClient, calendarTools } from '../src/tools/integrations/google/calendar.js';
import { CalendarSource } from '../src/tools/integrations/google/calendar-source.js';
import {
  calendarAccounts,
  calendarSettings,
  createSourceStack,
} from '../src/tools/integrations/external.js';
import { runActivation, runDeactivation } from '../src/tools/integrations/setup/activate.js';
import type { ActivationContext } from '../src/tools/integrations/setup/records.js';
import { manifestFor } from '../src/tools/integrations/registry.js';
import { pickGoogleAccount } from '../src/cli/auth.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { FakeGoogle, googleFetch, googleFetchAccounts } from './fake-google.js';
import { tmpDir, write } from './helpers.js';
import { writeIntegrations } from '../src/core/config.js';
import { bootService, TestClient, type ServiceHarness } from './service-harness.js';

const ctx = { runId: null, eventId: null };
const BOTH_SCOPES =
  'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events';
// Recognisable values: the point of several tests is that they surface nowhere.
const PRIVATE_REFRESH = 'sentinel-refresh-private';
const WORK_REFRESH = 'sentinel-refresh-work';

interface Env {
  home: DataHome;
  config: Config;
  db: Db;
  repos: Repos;
  intake: EventIntake;
  cleanup(): void;
}

function env(): Env {
  const t = tmpDir('turminder-gacc-');
  const { home } = openDataHome(path.join(t.dir, 'home'));
  const db = openDb(home.dbPath);
  const repos = createRepos(db);
  const config = new Config(home);
  config.secretStore.merge({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'sec' });
  config.reload();
  return {
    home,
    config,
    db,
    repos,
    intake: new EventIntake(repos, DEFAULT_SETTINGS),
    cleanup() {
      db.close();
      t.cleanup();
    },
  };
}

const token = (refresh: string, scope = BOTH_SCOPES): StoredToken => ({
  refresh_token: refresh,
  obtained_at: new Date().toISOString(),
  scope,
});

const recordsFile = (e: Env) => e.home.path('config', 'integrations.yaml');
const writeRecords = (e: Env, doc: unknown) => write(recordsFile(e), YAML.stringify(doc));
const readRecords = (e: Env) => YAML.parse(fs.readFileSync(recordsFile(e), 'utf8'));

const TWO_ACCOUNTS = {
  integrations: {
    'google-calendar': {
      active: true,
      activated_at: '2026-12-01T00:00:00.000Z',
      settings: {
        upcoming_lead_min: 15,
        accounts: [
          { name: 'private', calendars: ['primary'] },
          { name: 'work', calendars: ['primary'] },
        ],
      },
    },
  },
};

const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

describe('googleTokenKey (§19.6)', () => {
  it('keeps the original key for default and suffixes every other name', () => {
    expect(googleTokenKey('default')).toBe('GOOGLE_OAUTH_TOKEN');
    expect(googleTokenKey('work')).toBe('GOOGLE_OAUTH_TOKEN_WORK');
    expect(googleTokenKey('side-gig')).toBe('GOOGLE_OAUTH_TOKEN_SIDE_GIG');
  });

  it('gives each account its own token in the store', () => {
    const e = env();
    try {
      new GoogleTokenStore(e.config, 'work').save(token(WORK_REFRESH));
      expect(e.config.secretStore.list()).toContain('GOOGLE_OAUTH_TOKEN_WORK');
      expect(new GoogleTokenStore(e.config).load()).toBeNull();
      expect(new GoogleTokenStore(e.config, 'work').load()?.refresh_token).toBe(WORK_REFRESH);
    } finally {
      e.cleanup();
    }
  });
});

describe('a legacy record reads as one account named default', () => {
  let e: Env;
  beforeEach(() => {
    e = env();
  });
  afterEach(() => e.cleanup());

  it('carries its calendars over, and nothing is written on load', async () => {
    const legacy =
      'integrations:\n  google-calendar:\n    active: true\n    settings:\n      calendars: [primary, team@example.com]\n';
    write(recordsFile(e), legacy);
    const record = e.config.integrations().integrations['google-calendar'];
    expect(calendarAccounts(calendarSettings(record))).toEqual([
      { name: 'default', calendars: ['primary', 'team@example.com'] },
    ]);
    const stack = createSourceStack({
      home: e.home,
      config: e.config,
      intake: e.intake,
      meta: e.repos.meta,
      files: new FileStore({ root: e.home.filesDir, git: null }),
    });
    expect(stack.tools.calendar?.map((t) => t.name)).toContain('calendar.list_events');
    expect(fs.readFileSync(recordsFile(e), 'utf8')).toBe(legacy);
  });

  it('defaults to the primary calendar when the legacy record names none', () => {
    write(recordsFile(e), 'integrations:\n  google-calendar:\n    active: true\n');
    const record = e.config.integrations().integrations['google-calendar'];
    expect(calendarAccounts(calendarSettings(record))).toEqual([
      { name: 'default', calendars: ['primary'] },
    ]);
  });
});

describe('two Google accounts, end to end (exit scenario)', () => {
  let e: Env;
  let priv: FakeGoogle;
  let work: FakeGoogle;
  let tools: ToolDefinition[];

  const tool = (name: string) => tools.find((t) => t.name === name)!;
  const writes = (fake: FakeGoogle) =>
    fake.requests.filter((r) => r.method !== 'GET' && r.path.includes('/calendar/'));

  beforeEach(async () => {
    e = env();
    priv = new FakeGoogle();
    work = new FakeGoogle();
    priv.accessToken = 'access-private';
    work.accessToken = 'access-work';
    const privBase = await priv.start();
    const workBase = await work.start();
    priv.events = [
      {
        id: 'p1',
        summary: 'Dentist',
        start: { dateTime: '2026-12-11T15:00:00Z' },
        end: { dateTime: '2026-12-11T16:00:00Z' },
      },
    ];
    work.events = [
      {
        id: 'w1',
        summary: 'Standup',
        start: { dateTime: '2026-12-11T09:00:00Z' },
        end: { dateTime: '2026-12-11T09:15:00Z' },
      },
      {
        id: 'w2',
        summary: 'Planning',
        start: { dateTime: '2026-12-11T17:00:00Z' },
        end: { dateTime: '2026-12-11T18:00:00Z' },
      },
    ];
    writeRecords(e, TWO_ACCOUNTS);
    new GoogleTokenStore(e.config, 'private').save(token(PRIVATE_REFRESH));
    new GoogleTokenStore(e.config, 'work').save(token(WORK_REFRESH));
    const stack = createSourceStack({
      home: e.home,
      config: e.config,
      intake: e.intake,
      meta: e.repos.meta,
      files: new FileStore({ root: e.home.filesDir, git: null }),
      fetch: googleFetchAccounts([
        { base: privBase, refreshToken: PRIVATE_REFRESH, accessToken: 'access-private' },
        { base: workBase, refreshToken: WORK_REFRESH, accessToken: 'access-work' },
      ]),
    });
    tools = stack.tools.calendar!;
    expect(stack.status.find((s) => s.name === 'google-calendar')?.detail).toMatch(
      /^private: authorised \(read and write\); work: authorised/,
    );
  });
  afterEach(async () => {
    await priv.stop();
    await work.stop();
    e.cleanup();
  });

  const today = { time_min: '2026-12-11T00:00:00Z', time_max: '2026-12-12T00:00:00Z' };

  it('lists both accounts in one answer, merged by start, each event tagged', async () => {
    const out = (await tool('calendar.list_events').execute(today, ctx)) as any;
    expect(out.events.map((ev: any) => [ev.summary, ev.account])).toEqual([
      ['Standup', 'work'],
      ['Dentist', 'private'],
      ['Planning', 'work'],
    ]);
    expect(out.untrusted).toBe(true);
    expect(out).not.toHaveProperty('failed_accounts');
  });

  it('applies max_results after the merge, not per account', async () => {
    const out = (await tool('calendar.list_events').execute(
      { ...today, max_results: 2 },
      ctx,
    )) as any;
    expect(out.events.map((ev: any) => ev.summary)).toEqual(['Standup', 'Dentist']);
  });

  it('narrows a read to the account named', async () => {
    const out = (await tool('calendar.list_events').execute(
      { ...today, account: 'private' },
      ctx,
    )) as any;
    expect(out.events.map((ev: any) => ev.account)).toEqual(['private']);
    expect(work.requests.some((r) => r.path.endsWith('/events'))).toBe(false);
  });

  it('lists every account’s calendars, each carrying its account', async () => {
    priv.calendars = [{ id: 'primary', summary: 'Mine', primary: true }];
    work.calendars = [{ id: 'primary', summary: 'Office', primary: true }];
    const out = (await tool('calendar.list_calendars').execute({}, ctx)) as any;
    expect(out.calendars).toEqual([
      { id: 'primary', summary: 'Mine', primary: true, account: 'private' },
      { id: 'primary', summary: 'Office', primary: true, account: 'work' },
    ]);
  });

  it('refuses a write that names no account, and calls nothing upstream', async () => {
    const out = (await tool('calendar.create_event').execute(
      { summary: 'Lunch', start: '2026-12-12T11:00:00Z', end: '2026-12-12T12:00:00Z' },
      ctx,
    )) as any;
    expect(out).toEqual({
      error: 'account_required',
      accounts: ['private', 'work'],
      message: 'name which account: private, work',
    });
    expect(writes(priv)).toHaveLength(0);
    expect(writes(work)).toHaveLength(0);
    expect(priv.requests).toHaveLength(0);
    expect(work.requests).toHaveLength(0);
  });

  it('lands a write only in the account named', async () => {
    const out = (await tool('calendar.create_event').execute(
      {
        summary: 'Review',
        start: '2026-12-12T11:00:00Z',
        end: '2026-12-12T12:00:00Z',
        account: 'work',
      },
      ctx,
    )) as any;
    expect(out.created).toBe(true);
    expect(out.event.account).toBe('work');
    expect(writes(work)).toHaveLength(1);
    expect(writes(priv)).toHaveLength(0);
  });

  it('asks for the account on get_event and on any read that names a calendar', async () => {
    for (const [name, args] of [
      ['calendar.get_event', { event_id: 'w1' }],
      ['calendar.list_events', { calendar_id: 'primary' }],
      ['calendar.next_event', { calendar_id: 'primary' }],
      ['calendar.update_event', { event_id: 'w1', summary: 'x' }],
      ['calendar.delete_event', { event_id: 'w1' }],
      ['calendar.respond', { event_id: 'w1', response: 'accepted' }],
    ] as const) {
      const out = (await tool(name).execute(args, ctx)) as any;
      expect(out.error, name).toBe('account_required');
    }
    expect(priv.requests).toHaveLength(0);
    expect(work.requests).toHaveLength(0);
  });

  it('treats a blank calendar_id as absent: a spanning read, not account_required', async () => {
    for (const name of ['calendar.list_events', 'calendar.next_event']) {
      const out = (await tool(name).execute({ ...today, calendar_id: '' }, ctx)) as any;
      expect(out, name).not.toHaveProperty('error');
    }
    const listed = (await tool('calendar.list_events').execute(
      { ...today, calendar_id: '' },
      ctx,
    )) as any;
    expect(listed.events.map((ev: any) => ev.account)).toEqual(['work', 'private', 'work']);
  });

  it('names the accounts when one does not exist', async () => {
    for (const name of [
      'calendar.list_events',
      'calendar.get_event',
      'calendar.list_calendars',
    ]) {
      const out = (await tool(name).execute({ event_id: 'w1', account: 'school' }, ctx)) as any;
      expect(out, name).toMatchObject({
        error: 'unknown_account',
        accounts: ['private', 'work'],
      });
    }
    expect(priv.requests).toHaveLength(0);
    expect(work.requests).toHaveLength(0);
  });

  it('takes the earliest next event across accounts', async () => {
    priv.events = [
      {
        id: 'p-soon',
        summary: 'Call',
        start: { dateTime: soon(30) },
        end: { dateTime: soon(60) },
      },
    ];
    work.events = [
      {
        id: 'w-later',
        summary: 'Sync',
        start: { dateTime: soon(90) },
        end: { dateTime: soon(120) },
      },
    ];
    const out = (await tool('calendar.next_event').execute({}, ctx)) as any;
    expect(out.event).toMatchObject({ id: 'p-soon', account: 'private' });
  });

  it('answers from the account that works when another one’s token is refused', async () => {
    work.refuseRefresh = true;
    // Force a refresh: the stored token has no live access token.
    const out = (await tool('calendar.list_events').execute(today, ctx)) as any;
    expect(out.events.map((ev: any) => ev.account)).toEqual(['private']);
    expect(out.failed_accounts).toHaveLength(1);
    expect(out.failed_accounts[0].account).toBe('work');
    expect(out.failed_accounts[0].message).toMatch(/auth google --account work --force/);
    const text = JSON.stringify(out);
    expect(text).not.toContain(WORK_REFRESH);
    expect(text).not.toContain(PRIVATE_REFRESH);
  });

  it('is the whole call’s failure only when no account answered', async () => {
    work.refuseRefresh = true;
    priv.refuseRefresh = true;
    const out = (await tool('calendar.list_events').execute(today, ctx)) as any;
    expect(out.error).toBe('calendar_failed');
    expect(out.message).toMatch(/^private: .*; work: /);
    expect(JSON.stringify(out)).not.toMatch(/sentinel-refresh/);
  });

  it('removing work keeps its token in the store', async () => {
    const actx: ActivationContext = {
      home: e.home,
      config: e.config,
      intake: e.intake,
      reloadIntegrations: async () => [],
    };
    const out = await runDeactivation(manifestFor('google-calendar')!, actx, 'work');
    expect(out).toMatchObject({
      integration: 'google-calendar',
      account: 'work',
      removed: true,
      deactivated: false,
      secrets_retained: true,
    });
    expect(readRecords(e).integrations['google-calendar']).toMatchObject({
      active: true,
      settings: { accounts: [{ name: 'private', calendars: ['primary'] }] },
    });
    expect(e.config.secretStore.list()).toContain('GOOGLE_OAUTH_TOKEN_WORK');
  });
});

describe('setup.deactivate with an account (§19.6, F.9)', () => {
  let e: Env;
  let actx: ActivationContext;
  beforeEach(() => {
    e = env();
    actx = {
      home: e.home,
      config: e.config,
      intake: e.intake,
      reloadIntegrations: async () => [],
    };
    writeRecords(e, TWO_ACCOUNTS);
    new GoogleTokenStore(e.config, 'private').save(token(PRIVATE_REFRESH));
    new GoogleTokenStore(e.config, 'work').save(token(WORK_REFRESH));
  });
  afterEach(() => e.cleanup());

  it('deactivates the integration when the last account goes', async () => {
    const gcal = manifestFor('google-calendar')!;
    await runDeactivation(gcal, actx, 'work');
    const out = await runDeactivation(gcal, actx, 'private');
    expect(out).toMatchObject({ account: 'private', removed: true, deactivated: true });
    expect(readRecords(e).integrations['google-calendar']).toBeUndefined();
    expect(e.config.secretStore.list()).toEqual(
      expect.arrayContaining(['GOOGLE_OAUTH_TOKEN_PRIVATE', 'GOOGLE_OAUTH_TOKEN_WORK']),
    );
  });

  it('names the accounts for one that does not exist, and changes nothing', async () => {
    const before = fs.readFileSync(recordsFile(e), 'utf8');
    const out = await runDeactivation(manifestFor('google-calendar')!, actx, 'school');
    expect(out).toMatchObject({ error: 'unknown_account', accounts: ['private', 'work'] });
    expect(fs.readFileSync(recordsFile(e), 'utf8')).toBe(before);
  });

  it('refuses an account for an integration that has none', async () => {
    const out = await runDeactivation(manifestFor('asana')!, actx, 'work');
    expect(out).toMatchObject({ error: 'accounts_not_supported' });
  });

  it('removing the only account of a legacy record deactivates the integration', async () => {
    write(
      recordsFile(e),
      'integrations:\n  google-calendar:\n    active: true\n    settings:\n      calendars: [primary]\n',
    );
    const out = await runDeactivation(manifestFor('google-calendar')!, actx, 'default');
    // The only account was `default`, so this is the whole integration.
    expect(out).toMatchObject({ account: 'default', deactivated: true });
  });
});

describe('the poller over several accounts', () => {
  let e: Env;
  let priv: FakeGoogle;
  let work: FakeGoogle;
  let clients: CalendarClient[];

  beforeEach(async () => {
    e = env();
    priv = new FakeGoogle();
    work = new FakeGoogle();
    const privBase = await priv.start();
    const workBase = await work.start();
    clients = [
      CalendarClient.create(e.config, googleFetch(privBase), {
        name: 'default',
        calendars: ['primary'],
      }),
      CalendarClient.create(e.config, googleFetch(workBase), {
        name: 'work',
        calendars: ['primary'],
      }),
    ];
    new GoogleTokenStore(e.config).save(token('r-default'));
    new GoogleTokenStore(e.config, 'work').save(token('r-work'));
    const start = soon(10);
    const end = soon(40);
    priv.events = [
      { id: 'same', summary: 'A', start: { dateTime: start }, end: { dateTime: end } },
    ];
    work.events = [
      { id: 'same', summary: 'B', start: { dateTime: start }, end: { dateTime: end } },
    ];
  });
  afterEach(async () => {
    await priv.stop();
    await work.stop();
    e.cleanup();
  });

  const source = () =>
    new CalendarSource({ intake: e.intake, meta: e.repos.meta }, clients, {
      pollSeconds: 300,
      leadMinutes: 15,
      watchChanges: true,
    });

  it('emits per account, keyed the old way for default and prefixed for others', async () => {
    expect(await source().tick()).toBe(2);
    const rows = e.repos.events.recent({ limit: 5 });
    const byAccount = Object.fromEntries(
      rows.map((r) => [(r.payload as any).event.account, r]),
    );
    const start = (byAccount.default!.payload as any).event.start;
    expect(byAccount.default!.idempotency_key).toBe(`upcoming:primary:same:${start}`);
    expect(byAccount.work!.idempotency_key).toBe(`upcoming:work:primary:same:${start}`);
    // Source and serialization key are the calendar's, as before.
    expect(byAccount.work!.source).toBe('gcal.primary');
    expect(byAccount.work!.serialization_key).toBe('calendar:primary:same');
  });

  it('does not re-announce what a single-account install already announced', async () => {
    const start = new Date(priv.events[0]!.start!.dateTime!).toISOString();
    // What the pre-accounts poller submitted for this occurrence.
    e.intake.submit({
      type: 'calendar.event_upcoming',
      source: 'gcal.primary',
      payload: {},
      idempotency_key: `upcoming:primary:same:${start}`,
    });
    const before = e.repos.events.recent({ limit: 10 }).length;
    await source().tick();
    const added = e.repos.events.recent({ limit: 10 }).slice(0, -before);
    expect(added.map((r) => (r.payload as any).event?.account)).toEqual(['work']);
  });

  it('skips an account with no token and keeps polling the others', async () => {
    new GoogleTokenStore(e.config, 'work').clear();
    expect(await source().tick()).toBe(1);
    const row = e.repos.events.recent({ limit: 5 })[0]!;
    expect((row.payload as any).event.account).toBe('default');
  });

  it('skips an account whose token is refused and keeps polling the others', async () => {
    work.refuseRefresh = true;
    expect(await source().tick()).toBe(1);
    expect((e.repos.events.recent({ limit: 5 })[0]!.payload as any).event.account).toBe(
      'default',
    );
  });
});

describe('activation adds or re-authorises one account (§19.6)', () => {
  let e: Env;
  let fake: FakeGoogle;
  let base: string;
  let actx: ActivationContext;

  beforeEach(async () => {
    e = env();
    fake = new FakeGoogle();
    base = await fake.start();
    actx = {
      home: e.home,
      config: e.config,
      intake: e.intake,
      reloadIntegrations: async () => [],
      fetch: googleFetch(base),
    };
  });
  afterEach(async () => {
    await fake.stop();
    e.cleanup();
  });

  /** Run the form's effect, then play the browser coming back. */
  const current = () =>
    fs.existsSync(recordsFile(e)) ? fs.readFileSync(recordsFile(e), 'utf8') : null;
  const signIn = async (values: Record<string, string>) => {
    const before = current();
    const out = (await runActivation(
      manifestFor('google-calendar')!,
      { values, secrets: {} },
      actx,
    )) as any;
    expect(out.pending).toBe(true);
    // Nothing changes until the sign-in completes.
    expect(current()).toBe(before);
    const auth = new URL(out.auth_url);
    const redirect = new URL(auth.searchParams.get('redirect_uri')!);
    redirect.searchParams.set('code', 'code');
    redirect.searchParams.set('state', auth.searchParams.get('state')!);
    expect((await fetch(redirect)).status).toBe(200);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && current() === before) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return out;
  };

  it('a first sign-in with no name is the default account', async () => {
    await signIn({});
    expect(readRecords(e).integrations['google-calendar'].settings.accounts).toEqual([
      { name: 'default', calendars: ['primary'] },
    ]);
    expect(e.config.secretStore.list()).toContain('GOOGLE_OAUTH_TOKEN');
  });

  it('appends a new name, and drops the legacy calendars when it writes', async () => {
    writeRecords(e, {
      integrations: {
        'google-calendar': { active: true, settings: { calendars: ['primary', 'team@x'] } },
      },
    });
    new GoogleTokenStore(e.config).save(token('legacy-refresh'));
    await signIn({ account: 'Work' });
    const settings = readRecords(e).integrations['google-calendar'].settings;
    expect(settings).not.toHaveProperty('calendars');
    expect(settings.accounts).toEqual([
      { name: 'default', calendars: ['primary', 'team@x'] },
      { name: 'work', calendars: ['primary'] },
    ]);
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN')).toContain('legacy-refresh');
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN_WORK')).toContain('fake-refresh-token');
  });

  it('re-authorising an existing name replaces its token and keeps its calendars', async () => {
    writeRecords(e, {
      integrations: {
        'google-calendar': {
          active: true,
          settings: {
            accounts: [
              { name: 'private', calendars: ['primary'] },
              { name: 'work', calendars: ['primary', 'team@x'] },
            ],
          },
        },
      },
    });
    new GoogleTokenStore(e.config, 'work').save(token('old-work'));
    await signIn({ account: 'work' });
    expect(readRecords(e).integrations['google-calendar'].settings.accounts).toEqual([
      { name: 'private', calendars: ['primary'] },
      { name: 'work', calendars: ['primary', 'team@x'] },
    ]);
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN_WORK')).toContain('fake-refresh-token');
  });

  it('rename_default moves the token and leaves no copy under the old key', async () => {
    writeRecords(e, {
      integrations: { 'google-calendar': { active: true, settings: {} } },
    });
    new GoogleTokenStore(e.config).save(token('the-first-one'));
    await signIn({ account: 'work', rename_default: 'private' });
    expect(readRecords(e).integrations['google-calendar'].settings.accounts).toEqual([
      { name: 'private', calendars: ['primary'] },
      { name: 'work', calendars: ['primary'] },
    ]);
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN')).toBeNull();
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN_PRIVATE')).toContain('the-first-one');
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN_WORK')).toContain('fake-refresh-token');
  });

  it('account default with rename_default re-authorises the renamed account', async () => {
    writeRecords(e, { integrations: { 'google-calendar': { active: true, settings: {} } } });
    new GoogleTokenStore(e.config).save(token('the-first-one'));
    await signIn({ account: 'default', rename_default: 'private' });
    expect(readRecords(e).integrations['google-calendar'].settings.accounts).toEqual([
      { name: 'private', calendars: ['primary'] },
    ]);
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN')).toBeNull();
    // The new sign-in, not the one it replaced.
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN_PRIVATE')).toContain(
      'fake-refresh-token',
    );
    expect(
      e.config.secretStore.list().filter((k) => k.startsWith('GOOGLE_OAUTH_TOKEN')),
    ).toEqual(['GOOGLE_OAUTH_TOKEN_PRIVATE']);
  });

  it('refuses an account named what default is being renamed to, before any sign-in', async () => {
    writeRecords(e, { integrations: { 'google-calendar': { active: true, settings: {} } } });
    new GoogleTokenStore(e.config).save(token('the-first-one'));
    const before = fs.readFileSync(recordsFile(e), 'utf8');
    // Compared after slugging: `Private` and `private` are one name.
    const out = (await runActivation(
      manifestFor('google-calendar')!,
      { values: { account: 'private', rename_default: 'Private' }, secrets: {} },
      actx,
    )) as any;
    expect(out).toMatchObject({ activated: false, error: 'invalid_account' });
    expect(out).not.toHaveProperty('auth_url');
    expect(fake.requests).toHaveLength(0);
    expect(fs.readFileSync(recordsFile(e), 'utf8')).toBe(before);
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN')).toContain('the-first-one');
  });

  it('keeps the first activation’s activated_at when an account is added', async () => {
    writeRecords(e, TWO_ACCOUNTS);
    const before = readRecords(e).integrations['google-calendar'].activated_at;
    await signIn({ account: 'side' });
    const after = readRecords(e).integrations['google-calendar'];
    expect(after.settings.accounts.map((a: any) => a.name)).toEqual([
      'private',
      'work',
      'side',
    ]);
    expect(after.activated_at).toBe(before);
  });

  it('ignores rename_default once the only account is no longer default', async () => {
    writeRecords(e, {
      integrations: {
        'google-calendar': {
          active: true,
          settings: { accounts: [{ name: 'private', calendars: ['primary'] }] },
        },
      },
    });
    new GoogleTokenStore(e.config, 'private').save(token('p'));
    await signIn({ account: 'work', rename_default: 'home' });
    expect(
      readRecords(e).integrations['google-calendar'].settings.accounts.map((a: any) => a.name),
    ).toEqual(['private', 'work']);
    expect(e.config.secretStore.get('GOOGLE_OAUTH_TOKEN_PRIVATE')).toContain('"p"');
  });

  it('asks for a name before any sign-in when accounts already exist', async () => {
    writeRecords(e, TWO_ACCOUNTS);
    const out = (await runActivation(
      manifestFor('google-calendar')!,
      { values: {}, secrets: {} },
      actx,
    )) as any;
    expect(out).toMatchObject({ activated: false, error: 'account_required' });
    expect(out.accounts).toEqual(['private', 'work']);
    expect(out).not.toHaveProperty('auth_url');
  });

  it('settings written by activation still load (strict schema)', async () => {
    await signIn({ account: 'work', upcoming_lead_min: '20' });
    const record = e.config.integrations().integrations['google-calendar'];
    expect(calendarSettings(record)).toMatchObject({
      upcoming_lead_min: 20,
      accounts: [{ name: 'work', calendars: ['primary'] }],
    });
  });
});

describe('turminder auth google --account', () => {
  it('defaults to the only account, or default on a fresh install', () => {
    expect(pickGoogleAccount(undefined, [])).toBe('default');
    expect(pickGoogleAccount(undefined, ['private'])).toBe('private');
    expect(pickGoogleAccount('work', ['private'])).toBe('work');
  });

  it('fails with the list when there are several and none is named', () => {
    expect(() => pickGoogleAccount(undefined, ['private', 'work'])).toThrow(/private, work/);
  });

  it('refuses a name that is not a slug', () => {
    expect(() => pickGoogleAccount('Work Mail', [])).toThrow(/slug/);
  });
});

describe('setup.activate on an active google-calendar (§19.6, F.9)', () => {
  let h: ServiceHarness | undefined;
  let fake: FakeGoogle;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
    await fake?.stop();
  });

  /** Google hosts to the fake, everything else (the fake model) untouched. */
  const routed = (base: string): typeof globalThis.fetch =>
    (async (input: any, init?: any) => {
      const url = new URL(String(input instanceof URL ? input : (input.url ?? input)));
      if (!url.hostname.endsWith('googleapis.com')) return globalThis.fetch(input, init);
      const p = url.hostname.startsWith('oauth2') ? '/token' : url.pathname;
      return globalThis.fetch(new URL(p + url.search, base), init);
    }) as unknown as typeof globalThis.fetch;

  const boot = async (records: Record<string, unknown>, tokens: Record<string, string>) => {
    fake = new FakeGoogle();
    const base = await fake.start();
    h = await bootService({
      onboarded: true,
      watchFiles: false,
      runSources: false,
      fetch: routed(base),
      seed: (app) => {
        writeIntegrations(app.home, { integrations: records as any }, 'test: seed');
        app.config.secretStore.merge({
          GOOGLE_CLIENT_ID: 'id',
          GOOGLE_CLIENT_SECRET: 'sec',
          ...tokens,
        });
        app.config.reload();
      },
    });
    const client = await TestClient.connect(h.baseUrl, h.token);
    await client.hello(['chat', 'forms']);
    return client;
  };

  /** Script one `setup.activate` call and send the turn that makes it. */
  const ask = async (client: TestClient, args: Record<string, unknown>) => {
    let called = false;
    h!.fake.always((req) => {
      if (req.body.tools && !called) {
        called = true;
        return { toolCalls: [{ name: 'setup.activate', args }] };
      }
      return { text: 'Done.' };
    });
    const sent = h!.service.chat.send({ text: 'add my work calendar' });
    return sent;
  };

  const result = (eventId: string): any => {
    const row = h!.service.repos.trace.forEvent(eventId).find((t) => t.kind === 'tool_call')!
      .data as any;
    return JSON.parse(row.result_excerpt);
  };
  const records = () =>
    YAML.parse(fs.readFileSync(path.join(h!.dataDir, 'config', 'integrations.yaml'), 'utf8'))
      .integrations;

  it('offers account (blank) and rename_default on a single-default install, and adds the account only once the sign-in completes', async () => {
    const client = await boot(
      { 'google-calendar': { active: true, settings: { calendars: ['primary'] } } },
      { GOOGLE_OAUTH_TOKEN: JSON.stringify(token(PRIVATE_REFRESH)) },
    );
    fake.refreshToken = WORK_REFRESH;
    const sent = await ask(client, { integration: 'google-calendar' });
    const form = await client.next('form.request', 15000);
    const fields = form.payload.fields as any[];
    expect(fields.map((f) => f.name)).toEqual([
      'client_id',
      'client_secret',
      'upcoming_lead_min',
      'account',
      'rename_default',
    ]);
    expect(fields.find((f) => f.name === 'account').value ?? '').toBe('');
    client.send('form.submit', {
      form_id: form.payload.form_id,
      values: { account: 'work', rename_default: 'private' },
    });
    await h!.service.queue.drain();
    const out = result(sent.eventId);
    expect(out).toMatchObject({ pending: true });
    // Nothing is added until the browser comes back.
    expect(records()['google-calendar'].settings).toEqual({ calendars: ['primary'] });

    const auth = new URL(out.auth_url);
    const redirect = new URL(auth.searchParams.get('redirect_uri')!);
    redirect.searchParams.set('code', 'code');
    redirect.searchParams.set('state', auth.searchParams.get('state')!);
    expect((await fetch(redirect)).status).toBe(200);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !records()['google-calendar'].settings.accounts) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(records()['google-calendar'].settings.accounts).toEqual([
      { name: 'private', calendars: ['primary'] },
      { name: 'work', calendars: ['primary'] },
    ]);
    const store = h!.app.config.secretStore;
    expect(store.get('GOOGLE_OAUTH_TOKEN')).toBeNull();
    expect(store.get('GOOGLE_OAUTH_TOKEN_PRIVATE')).toContain(PRIVATE_REFRESH);
    expect(store.get('GOOGLE_OAUTH_TOKEN_WORK')).toContain(WORK_REFRESH);

    // Both refresh tokens — the moved one and the new one — live in the secret
    // store and nowhere else: not the record, not events.db (and its WAL),
    // not any file in the data dir, not the data repo's history (§27).
    for (const sentinel of [PRIVATE_REFRESH, WORK_REFRESH]) {
      expect(
        fs.readFileSync(path.join(h!.dataDir, 'config', 'integrations.yaml'), 'utf8'),
      ).not.toContain(sentinel);
      expect(sweep(h!.dataDir, sentinel)).toEqual(['secrets/secrets.yaml']);
      const history = spawnSync(
        'git',
        ['-C', h!.dataDir, 'log', '--all', '-p', '--format=%B'],
        {
          encoding: 'utf8',
        },
      );
      expect(history.status).toBe(0);
      expect(history.stdout).toContain('setup: activate google calendar (work)');
      expect(history.stdout).not.toContain(sentinel);
    }
  });

  it('offers no rename_default with two accounts, and a blank name starts no sign-in', async () => {
    const client = await boot(TWO_ACCOUNTS.integrations, {});
    const sent = await ask(client, { integration: 'google-calendar' });
    const form = await client.next('form.request', 15000);
    const names = (form.payload.fields as any[]).map((f) => f.name);
    expect(names).toContain('account');
    expect(names).not.toContain('rename_default');
    client.send('form.submit', { form_id: form.payload.form_id, values: {} });
    await h!.service.queue.drain();
    const out = result(sent.eventId);
    expect(out).toMatchObject({
      activated: false,
      error: 'account_required',
      accounts: ['private', 'work'],
    });
    expect(out).not.toHaveProperty('auth_url');
    expect(fake.requests).toHaveLength(0);
  });

  it('still refuses another integration that is already active', async () => {
    const client = await boot({ asana: { active: true, settings: {} } }, { ASANA_PAT: 'p' });
    const sent = await ask(client, { integration: 'asana' });
    await h!.service.queue.drain();
    expect(result(sent.eventId)).toMatchObject({ error: 'already_active' });
  });
});

/** Every file under `root` whose bytes contain `needle`, relative to it. */
function sweep(root: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (fs.readFileSync(abs).includes(needle)) hits.push(path.relative(root, abs));
    }
  };
  walk(root);
  return hits.sort();
}

describe('a blank calendar_id on a single account', () => {
  let e: Env;
  let fake: FakeGoogle;
  let tools: ToolDefinition[];
  beforeEach(async () => {
    e = env();
    fake = new FakeGoogle();
    const base = await fake.start();
    new GoogleTokenStore(e.config).save(token('r'));
    tools = calendarTools(CalendarClient.create(e.config, googleFetch(base)));
  });
  afterEach(async () => {
    await fake.stop();
    e.cleanup();
  });

  it('reads and writes the primary calendar, never `/calendars//`', async () => {
    const run = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.name === name)!.execute(args, ctx);
    await run('calendar.list_events', { calendar_id: '' });
    await run('calendar.next_event', { calendar_id: '' });
    await run('calendar.create_event', {
      summary: 'X',
      start: '2026-12-12T09:00:00Z',
      end: '2026-12-12T10:00:00Z',
      calendar_id: '',
    });
    const calls = fake.requests.filter((r) => r.path.startsWith('/calendar/'));
    expect(calls.length).toBe(3);
    for (const r of calls) expect(r.path).toBe('/calendar/v3/calendars/primary/events');
  });
});
