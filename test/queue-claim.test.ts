import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './event-core.js';
import { openDb, type Db } from '../src/db/index.js';
import { createRepos, type Repos } from '../src/db/repos/index.js';
import type { EventRecord } from '../src/db/repos/events.js';
import { WorkQueue, type EventProcessor } from '../src/ingress/queue.js';
import { isoPlusSeconds } from '../src/core/time.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A gate a processor can wait on, so an event stays `processing` until released. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

// The queue's private bookkeeping, read to prove a lost claim holds nothing.
interface QueueInternals {
  tick(): Promise<void>;
  inFlightIds: Set<string>;
  activeKeys: Set<string>;
}
const internals = (q: WorkQueue) => q as unknown as QueueInternals;

/**
 * §35.8 item 3: a one-shot command and the live service may drain one queue
 * from two processes. Two connections over one database file stand in for
 * them — each has its own repos and its own WorkQueue, as each process would.
 */
describe('an event is claimed by one process only (§35.8)', () => {
  let h: Harness;
  let dbB: Db;
  let reposB: Repos;
  const extraQueues: WorkQueue[] = [];

  beforeEach(() => {
    h = harness();
    dbB = openDb(h.db.name);
    reposB = createRepos(dbB);
  });
  afterEach(async () => {
    for (const q of extraQueues.splice(0)) await q.stop();
    dbB.close();
    await h.cleanup();
  });

  const queueOver = (repos: Repos, processor: EventProcessor, maxConcurrent = 4) => {
    const q = new WorkQueue(repos, processor, {
      retryAttempts: h.settings.retryAttempts,
      retryBackoffS: h.settings.retryBackoffS,
      pollMs: 20,
      maxConcurrent,
    });
    extraQueues.push(q);
    return q;
  };

  const submit = (type: string, key: string | null = null, payload: unknown = {}) =>
    h.intake.submit({ type, source: 'test', payload, serialization_key: key }).event;

  const claimRows = (id: string) =>
    h.repos.trace
      .forEvent(id)
      .filter((t) => t.kind === 'state' && (t.data as { to: string }).to === 'processing');

  /** Make `repos.events.eligible` return `stale` (once, or always) after running `meanwhile`. */
  const staleEligible = (
    repos: Repos,
    stale: () => EventRecord[],
    meanwhile: () => void = () => {},
    always = false,
  ) => {
    const original = repos.events.eligible.bind(repos.events);
    let used = false;
    repos.events.eligible = (now, limit) => {
      if (used && !always) return original(now, limit);
      used = true;
      const list = stale();
      meanwhile();
      return list;
    };
  };

  it('two queues over one database process every event exactly once', async () => {
    const ran: { by: string; id: string }[] = [];
    const proc =
      (by: string): EventProcessor =>
      async (e) => {
        ran.push({ by, id: e.id });
        await sleep(2);
      };
    const qA = queueOver(h.repos, proc('A'));
    const qB = queueOver(reposB, proc('B'));
    const ids: string[] = [];
    for (let i = 0; i < 18; i++) {
      const key = i % 3 === 0 ? null : i % 3 === 1 ? 'thread-a' : 'thread-b';
      ids.push(submit('email.received', key).id);
    }
    qA.start();
    qB.start();
    // Each drain stops at what *it* can run; a key held by the other queue is
    // not runnable here. Both are started, so they keep polling until settled.
    const deadline = Date.now() + 10_000;
    while (ids.some((id) => h.repos.events.get(id)?.status !== 'done')) {
      if (Date.now() > deadline) throw new Error('queues did not settle');
      await Promise.all([qA.drain(), qB.drain()]);
      await sleep(5);
    }

    expect(ran.map((r) => r.id).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const ev = h.repos.events.get(id);
      expect(ev?.status).toBe('done');
      expect(ev?.attempts).toBe(1);
      expect(claimRows(id)).toHaveLength(1);
      expect((claimRows(id)[0]!.data as { from: string }).from).toBe('received');
    }
  });

  it('a claim lost to a stale read writes nothing, holds nothing, and moves on', async () => {
    const holdB = gate();
    const qB = queueOver(
      reposB,
      async () => {
        await holdB.wait;
      },
      1,
    );
    const ranA: string[] = [];
    const qA = queueOver(h.repos, async (e) => {
      ranA.push(e.id);
    });
    const first = submit('email.received', 'thread-1');
    const second = submit('timer.fired');

    // A reads its candidates, then B claims the first before A writes.
    staleEligible(
      h.repos,
      () => h.repos.events.eligible(new Date().toISOString(), 32),
      () => void internals(qB).tick(),
    );
    const startedA = gate();
    let lostSeen = false;
    const originalClaim = h.repos.events.claim.bind(h.repos.events);
    h.repos.events.claim = (id, readAttempts) => {
      const won = originalClaim(id, readAttempts);
      if (id === first.id) {
        lostSeen = !won;
        // At the moment of losing, A holds nothing for the event or its key.
        expect(internals(qA).inFlightIds.has(first.id)).toBe(false);
        expect(internals(qA).activeKeys.has('thread-1')).toBe(false);
      }
      if (id === second.id) startedA.open();
      return won;
    };

    await internals(qA).tick();
    await startedA.wait;

    expect(lostSeen).toBe(true);
    expect(ranA).toEqual([second.id]);
    expect(internals(qA).inFlightIds.has(first.id)).toBe(false);
    expect(internals(qA).activeKeys.has('thread-1')).toBe(false);
    const firstRow = h.repos.events.get(first.id);
    expect(firstRow?.status).toBe('processing');
    expect(firstRow?.attempts).toBe(1);
    expect(claimRows(first.id)).toHaveLength(1);
    expect(claimRows(second.id)).toHaveLength(1);

    holdB.open();
    await qB.idle();
    await qA.idle();
    expect(h.repos.events.get(first.id)?.status).toBe('done');
    expect(h.repos.events.get(first.id)?.attempts).toBe(1);
  });

  it('does not spin on a lost event a stale read keeps returning', async () => {
    const holdB = gate();
    const qB = queueOver(reposB, async () => {
      await holdB.wait;
    });
    const ranA: string[] = [];
    const qA = queueOver(h.repos, async (e) => {
      ranA.push(e.id);
    });
    const ev = submit('timer.fired');
    const staleCopy = h.repos.events.get(ev.id)!;
    await internals(qB).tick();
    expect(h.repos.events.get(ev.id)?.status).toBe('processing');

    let reads = 0;
    staleEligible(
      h.repos,
      () => {
        reads += 1;
        return [staleCopy];
      },
      () => {},
      true,
    );
    await internals(qA).tick();

    expect(reads).toBeLessThan(5);
    expect(ranA).toEqual([]);
    expect(qA.inFlight).toBe(0);
    expect(claimRows(ev.id)).toHaveLength(1);
    holdB.open();
    await qB.idle();
  });

  it('holds back event 2 of a key while event 1 is processing in the other queue', async () => {
    const holdA = gate();
    const order: string[] = [];
    const qA = queueOver(
      h.repos,
      async (e) => {
        order.push(`A:start:${(e.payload as { tag: string }).tag}`);
        await holdA.wait;
        order.push(`A:end:${(e.payload as { tag: string }).tag}`);
      },
      1,
    );
    const qB = queueOver(reposB, async (e) => {
      order.push(`B:start:${(e.payload as { tag: string }).tag}`);
    });
    const one = submit('email.received', 'thread-k', { tag: 'one' });
    const two = submit('email.received', 'thread-k', { tag: 'two' });

    await internals(qA).tick();
    expect(h.repos.events.get(one.id)?.status).toBe('processing');

    await internals(qB).tick();
    await internals(qB).tick();
    expect(qB.inFlight).toBe(0);
    expect(h.repos.events.get(two.id)?.status).toBe('received');
    expect(claimRows(two.id)).toHaveLength(0);

    holdA.open();
    await qA.idle();
    await internals(qB).tick();
    await qB.idle();
    expect(order).toEqual(['A:start:one', 'A:end:one', 'B:start:two']);
    expect(h.repos.events.get(two.id)?.status).toBe('done');
  });

  it('still claims a failed event whose backoff has passed', async () => {
    const ran: string[] = [];
    const qB = queueOver(reposB, async (e) => {
      ran.push(e.id);
    });
    const ev = submit('flaky.thing');
    h.repos.events.setStatus(ev.id, 'failed', {
      attempts: 1,
      last_error: 'boom',
      next_attempt_at: isoPlusSeconds(-1),
    });
    await internals(qB).tick();
    await qB.idle();
    expect(ran).toEqual([ev.id]);
    const row = h.repos.events.get(ev.id);
    expect(row?.status).toBe('done');
    expect(row?.attempts).toBe(2);
    const claim = claimRows(ev.id);
    expect(claim).toHaveLength(1);
    expect((claim[0]!.data as { from: string }).from).toBe('failed');
  });

  it('refuses a claim whose attempts count is stale, even once the event is failed again', async () => {
    const ev = submit('flaky.thing');
    h.repos.events.setStatus(ev.id, 'failed', {
      attempts: 1,
      last_error: 'boom',
      next_attempt_at: isoPlusSeconds(-1),
    });
    // A's read: failed, attempts 1, backoff elapsed.
    const staleCopy = h.repos.events.get(ev.id)!;
    expect(staleCopy).toMatchObject({ status: 'failed', attempts: 1 });

    // B claims it (attempts 2) and fails it back to `failed` with a future backoff.
    const qB = queueOver(reposB, async () => {
      throw new Error('still broken');
    });
    await internals(qB).tick();
    await qB.idle();
    const afterB = h.repos.events.get(ev.id)!;
    expect(afterB.status).toBe('failed');
    expect(afterB.attempts).toBe(2);
    expect(afterB.next_attempt_at! > new Date().toISOString()).toBe(true);
    expect(claimRows(ev.id)).toHaveLength(1);

    // The repo refuses the stale count directly...
    expect(h.repos.events.claim(ev.id, 1)).toBe(false);
    // ...and so does a queue acting on the stale read.
    const ranA: string[] = [];
    const qA = queueOver(h.repos, async (e) => {
      ranA.push(e.id);
    });
    staleEligible(h.repos, () => [staleCopy]);
    await internals(qA).tick();

    expect(ranA).toEqual([]);
    expect(qA.inFlight).toBe(0);
    expect(h.repos.events.get(ev.id)).toMatchObject({
      status: 'failed',
      attempts: 2,
      next_attempt_at: afterB.next_attempt_at,
    });
    expect(claimRows(ev.id)).toHaveLength(1);
  });

  it('never re-claims a done, dead-lettered or processing event', async () => {
    const done = submit('a.done');
    const dead = submit('a.dead');
    const busy = submit('a.busy');
    h.repos.events.setStatus(done.id, 'done');
    h.repos.events.setStatus(dead.id, 'dead_letter', { attempts: 3, last_error: 'x' });
    h.repos.events.setStatus(busy.id, 'processing', { attempts: 1 });

    // The repo refuses directly, on status alone: each count is the real one.
    for (const ev of [done, dead, busy]) {
      const current = reposB.events.get(ev.id)!;
      expect(reposB.events.claim(ev.id, current.attempts)).toBe(false);
    }
    // ...and a queue fed a stale list naming them claims none of them.
    const stale = [done, dead, busy].map((e) => ({ ...e, status: 'received' as const }));
    staleEligible(
      reposB,
      () => stale,
      () => {},
      true,
    );
    const ran: string[] = [];
    const qB = queueOver(reposB, async (e) => {
      ran.push(e.id);
    });
    await internals(qB).tick();

    expect(ran).toEqual([]);
    expect(qB.inFlight).toBe(0);
    expect(h.repos.events.get(done.id)).toMatchObject({ status: 'done', attempts: 0 });
    expect(h.repos.events.get(dead.id)).toMatchObject({ status: 'dead_letter', attempts: 3 });
    expect(h.repos.events.get(busy.id)).toMatchObject({ status: 'processing', attempts: 1 });
    for (const ev of [done, dead, busy]) expect(claimRows(ev.id)).toHaveLength(0);
  });
});
