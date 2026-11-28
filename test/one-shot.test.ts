import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ONE_SHOT_SERVICE } from '../src/cli/common.js';
import { createRepos } from '../src/db/repos/index.js';
import { isoPlusSeconds } from '../src/core/time.js';
import { bootService, type ServiceHarness } from './service-harness.js';

const CLI_DIR = path.join(__dirname, '..', 'src', 'cli');

/**
 * The source with comments and the insides of string and template literals
 * blanked to spaces (length kept), so a `)` or a spread named in prose cannot
 * fool the matchers below.
 */
function strip(src: string): string {
  let out = '';
  for (let i = 0; i < src.length;) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      out += c;
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') {
          out += ' ';
          i++;
        }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The text of each `new Service(...)` call in a source file. */
function serviceCalls(raw: string): string[] {
  const src = strip(raw);
  const calls: string[] = [];
  const re = /new\s+Service\s*\(/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (; end < src.length; end++) {
      if (src[end] === '(') depth++;
      else if (src[end] === ')' && --depth === 0) break;
    }
    calls.push(src.slice(m.index, end + 1));
  }
  return calls;
}

const spreadsProfile = (call: string): boolean => /\.\.\.\s*ONE_SHOT_SERVICE\b/.test(call);

/** Every way a file may mention `runQueue` that §35.8 does not allow. */
function runQueueViolations(file: string, raw: string): string[] {
  const src = strip(raw);
  const bad: string[] = [];
  const gate = file === 'events.ts' ? 'run' : file === 'sources.ts' ? 'process' : null;
  const re = /\brunQueue\b/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const after = src.slice(m.index + m[0].length, m.index + m[0].length + 30);
    const before = src.slice(Math.max(0, m.index - 80), m.index);
    if (file === 'common.ts') {
      if (!/^\s*:\s*false\b/.test(after)) bad.push(`common.ts: ${m[0]}${after}`);
    } else if (gate) {
      const gated = new RegExp(`opts\\.${gate}\\s*\\?[^?:;]*\\{\\s*$`).test(before);
      if (!/^\s*:\s*true\b/.test(after) || !gated) bad.push(`${file}: ungated or odd runQueue`);
    } else {
      bad.push(`${file}: runQueue`);
    }
  }
  return bad;
}

const cliFiles = fs.readdirSync(CLI_DIR).filter((f) => f.endsWith('.ts'));
const read = (f: string) => fs.readFileSync(path.join(CLI_DIR, f), 'utf8');

describe('one-shot commands share one Service profile (§35.8)', () => {
  const offends = (src: string) => serviceCalls(src).some((c) => !spreadsProfile(c));

  it('the detector flags every way of not spreading the profile', () => {
    for (const bad of [
      'const s = new Service(app, { sweepMs: 0 });',
      'new Service(app)',
      'new Service(app, ONE_SHOT_SERVICE)',
      'new  Service(app, {})',
      'new Service\n(app, { sweepMs: 0 })',
      'new Service(app, { /* ...ONE_SHOT_SERVICE */ })',
      'new Service(app, { // ...ONE_SHOT_SERVICE\n })',
      'new Service(app, { x: ")", y: 1 }); const z = { ...ONE_SHOT_SERVICE }',
      'new Service(app, { x: "...ONE_SHOT_SERVICE" })',
    ]) {
      expect(offends(bad), bad).toBe(true);
    }
    expect(offends('new Service(app, { ...ONE_SHOT_SERVICE })')).toBe(false);
    expect(offends('new Service(app, { x: ")", ...ONE_SHOT_SERVICE })')).toBe(false);
    expect(offends('new Service(app, { /* ) */ ...ONE_SHOT_SERVICE, a: f(1) })')).toBe(false);
  });

  it('every new Service( outside serve.ts spreads ONE_SHOT_SERVICE', () => {
    let seen = 0;
    for (const f of cliFiles.filter((x) => x !== 'serve.ts')) {
      for (const call of serviceCalls(read(f))) {
        seen++;
        expect(spreadsProfile(call), `${f}: ${call}`).toBe(true);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(9);
  });

  it('the runQueue detector flags every way of turning the queue on that is not allowed', () => {
    const ok = 'x({ ...ONE_SHOT_SERVICE, ...(opts.run ? { runQueue: true } : {}) })';
    expect(runQueueViolations('events.ts', ok)).toEqual([]);
    expect(runQueueViolations('sources.ts', ok.replace('opts.run', 'opts.process'))).toEqual(
      [],
    );
    for (const [file, bad] of [
      ['events.ts', 'x({ ...ONE_SHOT_SERVICE, runQueue: true })'],
      ['sources.ts', 'x({ ...ONE_SHOT_SERVICE, ...(opts.run ? { runQueue: true } : {}) })'],
      ['events.ts', 'x({ ...ONE_SHOT_SERVICE, ...(opts.run ? { runQueue } : {}) })'],
      ['events.ts', 'x({ ...(opts.run ? { runQueue: yes } : {}) })'],
      ['tools.ts', 'x({ runQueue: true })'],
      ['tools.ts', 'x({ runQueue })'],
      ['setup.ts', 'x({ runQueue: someVar })'],
      ['common.ts', 'const p = { runQueue: true }'],
    ] as const) {
      expect(runQueueViolations(file, bad), `${file}: ${bad}`).not.toEqual([]);
    }
  });

  it('only events.ts and sources.ts turn the queue back on, each behind its flag, and nothing else comes back', () => {
    for (const f of cliFiles.filter((x) => x !== 'serve.ts')) {
      expect(runQueueViolations(f, read(f)), f).toEqual([]);
      if (f === 'common.ts') continue;
      const src = strip(read(f));
      for (const key of Object.keys(ONE_SHOT_SERVICE)) {
        if (key === 'runQueue') continue;
        expect(src, `${f} re-states ${key}`).not.toMatch(new RegExp(`\\b${key}\\s*:`));
      }
    }
    expect(runQueueViolations('events.ts', read('events.ts'))).toEqual([]);
    expect(read('events.ts')).toMatch(/runQueue/);
    expect(read('sources.ts')).toMatch(/runQueue/);
  });

  it('the profile has the keys the spec lists', () => {
    expect(ONE_SHOT_SERVICE).toEqual({
      sweepMs: 0,
      watchMemory: false,
      watchFiles: false,
      runScheduler: false,
      runSources: false,
      runQueue: false,
      bundledDaemon: { enabled: false },
      greetOnStart: false,
    });
  });
});

describe('a one-shot Service beside a live data dir (§35.8)', () => {
  let h: ServiceHarness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    h = null;
  });

  const ids: { schedule: string; event: string; delivery: string } = {
    schedule: '',
    event: '',
    delivery: '',
  };
  const seed = (
    app: Parameters<NonNullable<Parameters<typeof bootService>[0]>['seed'] & object>[0],
  ) => {
    const repos = createRepos(app.db);
    ids.schedule = repos.schedules.create({
      fireAt: isoPlusSeconds(-3600),
      note: 'due',
    }).id;
    ids.event = repos.events.insert({
      type: 'test.noop',
      source: 'test',
      payload: {},
      occurred_at: null,
      idempotency_key: null,
      serialization_key: null,
      caused_by: null,
      depth: 0,
    }).event.id;
    ids.delivery = repos.deliveries.create({
      intent: 'notify',
      payload: { text: 'old' },
      ttlS: -60,
    }).id;
  };
  const boot = (extra: object) =>
    bootService({
      // configured, not onboarded: the install that would ask for a greeting.
      seed,
      config: { daemon: { bundled: true } },
      ...extra,
    });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('starts no queue, schedule, daemon, greeting or expiry sweep', async () => {
    h = await boot(ONE_SHOT_SERVICE);
    await wait(300);
    const repos = h.service.repos;
    expect(repos.events.get(ids.event)?.status).toBe('received');
    expect(repos.schedules.get(ids.schedule)?.last_fired_at).toBeNull();
    expect(repos.schedules.get(ids.schedule)?.status).toBe('active');
    expect((h.service as unknown as { bundled: unknown }).bundled).toBeNull();
    expect(repos.events.recent({ limit: 50 })).toHaveLength(1);
    expect(h.fake.requests).toHaveLength(0);
    expect((h.service.outbox as unknown as { sweepTimer: unknown }).sweepTimer).toBeNull();
    expect(repos.deliveries.get(ids.delivery)?.status).toBe('queued');
    // Submitting still writes the event, for the live service to process.
    const submitted = h.service.intake.submit({
      type: 'test.noop',
      source: 'cli',
      payload: {},
    });
    expect(submitted.status).not.toBe('rejected');
    await wait(100);
    expect(repos.events.get(submitted.event.id)?.status).toBe('received');
  });

  it('control: the same install asks for the greeting when the profile does not stop it', async () => {
    h = await boot({ ...ONE_SHOT_SERVICE, runQueue: false, greetOnStart: true });
    const types = h.service.repos.events.recent({ limit: 50 }).map((e) => e.type);
    expect(types).toHaveLength(2);
    expect(types).toContain('test.noop');
  });

  it('stops cleanly when the queue was never started', async () => {
    h = await boot(ONE_SHOT_SERVICE);
    await expect(h.service.stop()).resolves.toBeUndefined();
  });

  it('with runQueue on, the event is processed and still nothing else comes back', async () => {
    h = await boot({ ...ONE_SHOT_SERVICE, runQueue: true });
    const repos = h.service.repos;
    for (let i = 0; i < 100 && repos.events.get(ids.event)?.status === 'received'; i++) {
      await wait(20);
    }
    expect(repos.events.get(ids.event)?.status).not.toBe('received');
    expect(repos.schedules.get(ids.schedule)?.last_fired_at).toBeNull();
    expect((h.service as unknown as { bundled: unknown }).bundled).toBeNull();
    expect(h.fake.requests).toHaveLength(0);
  });
});
