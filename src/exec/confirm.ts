import { log } from '../core/logger.js';
import { msUntil } from '../core/time.js';
import type { Config } from '../core/config.js';
import { describeConfirm } from './confirm-summary.js';
import type { ToolHandle } from '../tools/types.js';
import type { ConfirmAnswer, ConfirmOutcome } from '../tools/dispatcher.js';
import type { DispatchCall } from '../model/dispatcher.js';
import type { Outbox } from '../egress/outbox.js';

const l = log('confirm');

/** How many settled delivery ids the broker remembers for the pipeline (§35.3.1). */
const SETTLED_MEMORY = 100;

/**
 * `setTimeout` takes a signed 32-bit delay; anything longer fires at once. A
 * `confirm_ttl_s` past ~24.8 days is absurd but legal, so the timer re-arms
 * rather than expiring a question the moment it is asked.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

interface Pending {
  runId: string;
  tool: string;
  deliveryId: string;
  timer: NodeJS.Timeout | null;
  /** Ends the wait with this outcome, exactly once, and cleans up after it. */
  finish(outcome: ConfirmOutcome): void;
}

/**
 * The human confirmation round-trip (§7.3, §11.3, §35.3, App. F.7). A gated
 * tool call queues a `confirm` delivery and the run suspends until a click,
 * the delivery's own `expires_at`, the run's abort signal, or shutdown —
 * whichever comes first. The click still becomes a `notification.action`
 * event (one loop, one audit trail), but it is applied by the device session
 * as the frame arrives (§35.3.1): a run waiting here holds a work-queue slot,
 * and an answer that had to wait for a free slot could wait forever.
 *
 * V1 limitation, accepted (App. D.3): a suspended run does not survive a
 * restart. Shutdown resolves every wait `interrupted`; nothing is persisted.
 */
export class ConfirmBroker {
  /** Keyed by delivery id: the answer names the card, not the run (§35.3.2). */
  private readonly pending = new Map<string, Pending>();
  /** Insertion-ordered, capped at `SETTLED_MEMORY`. */
  private readonly settledIds = new Set<string>();
  /** Set by `interruptAll`: shutdown has begun and nobody is asked any more. */
  private closed = false;

  constructor(
    private readonly outbox: Outbox,
    /** Read at call time: a config reload must actually take effect. */
    private readonly config: Config,
  ) {}

  get waiting(): number {
    return this.pending.size;
  }

  /**
   * Who is asking. A handler-gated call names the handler, because "the
   * assistant wants to send email" is not what happened when `inbox-triage`
   * asked for it — and the instance answers to its own name (§12.1), which is
   * the name on every other thing it says.
   */
  private actor(handlerName?: string | null): string {
    if (handlerName) return `Handler ${handlerName}`;
    const name = this.config.identity()?.frontmatter.instance_name;
    return name ?? 'The assistant';
  }

  /**
   * Ask the human (§35.3.3). Never rejects: every ending is an outcome. An
   * approval of a tool whose summary recorded a basis comes back carrying it
   * (§35.3), for the dispatcher to hand to the tool.
   */
  async request(
    call: DispatchCall,
    handle: ToolHandle,
    ctx: { runId: string | null; eventId: string | null; handlerName?: string | null },
  ): Promise<ConfirmAnswer> {
    const runId = ctx.runId;
    if (!runId) {
      l.warn({ tool: call.name }, 'no run id to correlate a confirmation');
      return 'no_run';
    }
    // After shutdown has begun (§35.3.3): a card now would hold `stop()` until
    // it expired, for a question the process will not be here to hear.
    if (this.closed) return 'interrupted';
    const signal = call.signal;
    // A run already stopped asks nobody: a card for a dead question would be
    // the very thing §35.3.4 exists to retract.
    if (signal?.aborted) return 'stopped';

    const described = await describeConfirm(handle, call.args, {
      actor: this.actor(ctx.handlerName),
      dataDir: this.config.home.root,
      ...(signal ? { signal } : {}),
    });
    // The summary may have taken a lookup's time (§35.3): whatever ended
    // meanwhile still ends the question before anyone is shown it.
    if (this.closed) return 'interrupted';
    if (signal?.aborted) return 'stopped';
    // The tool refuses this call before anyone is asked (§23.7): no card.
    if (described.refuse) {
      l.info({ run: runId, tool: call.name }, 'refused before asking');
      return { outcome: 'refused', ...described.refuse };
    }
    const outcome = await this.wait(call, runId, ctx.eventId, signal, described);
    return outcome === 'approved' && described.basis !== undefined
      ? { outcome, basis: described.basis }
      : outcome;
  }

  /** Queue the card and wait for its one ending. */
  private wait(
    call: DispatchCall,
    runId: string,
    eventId: string | null,
    signal: AbortSignal | undefined,
    described: Awaited<ReturnType<typeof describeConfirm>>,
  ): Promise<ConfirmOutcome> {
    const delivery = this.outbox.queue({
      intent: 'confirm',
      payload: {
        title: described.title,
        body: described.text,
        run_id: runId,
        tool: call.name,
        args_summary: described.text,
        details: described.details,
        actions: [
          { id: 'approve', label: 'Approve' },
          { id: 'deny', label: 'Deny' },
        ],
      },
      createdByRun: runId,
      eventId,
    });

    return new Promise<ConfirmOutcome>((resolve) => {
      const onAbort = () => entry.finish('stopped');
      const entry: Pending = {
        runId,
        tool: call.name,
        deliveryId: delivery.id,
        timer: null,
        finish: (outcome) => {
          if (this.pending.get(delivery.id) !== entry) return;
          this.pending.delete(delivery.id);
          if (entry.timer) clearTimeout(entry.timer);
          signal?.removeEventListener('abort', onAbort);
          // Every ending nobody clicked retracts the card (§35.3.4).
          if (outcome === 'timeout' || outcome === 'stopped' || outcome === 'interrupted') {
            this.outbox.expire(delivery.id);
          }
          l.info({ run: runId, tool: call.name, outcome }, 'confirmation ended');
          resolve(outcome);
        },
      };
      // One deadline (§35.1.3): the delivery's own `expires_at`, the moment the
      // card itself says silence becomes an answer.
      const arm = () => {
        const ms = msUntil(delivery.expires_at);
        if (ms <= 0) {
          entry.finish('timeout');
          return;
        }
        entry.timer = setTimeout(arm, Math.min(ms, MAX_TIMER_MS));
        entry.timer.unref?.();
      };
      this.pending.set(delivery.id, entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      arm();
      l.info(
        { run: runId, tool: call.name, delivery: delivery.id },
        'waiting for the user to approve a tool call',
      );
    });
  }

  /**
   * Apply an answer from a device session's `event` frame (§35.3.1–2), before
   * the event is submitted. Only a payload naming the pending confirm's own
   * `delivery_id` settles it — `run_id` alone settles nothing — and an
   * expired card settles nothing either. Returns true when this was the answer.
   */
  settle(payload: unknown, device: string): boolean {
    const p = (payload && typeof payload === 'object' ? payload : {}) as {
      delivery_id?: unknown;
      action?: unknown;
    };
    if (typeof p.delivery_id !== 'string') return false;
    const waiting = this.pending.get(p.delivery_id);
    if (!waiting) return false;
    const delivery = this.outbox.get(waiting.deliveryId);
    if (!delivery || delivery.status === 'expired' || msUntil(delivery.expires_at) <= 0) {
      // The timer is about to say so; a click in the gap is still late.
      return false;
    }

    this.outbox.answered(waiting.deliveryId, device);
    this.settledIds.add(waiting.deliveryId);
    if (this.settledIds.size > SETTLED_MEMORY) {
      const oldest = this.settledIds.values().next().value;
      if (oldest !== undefined) this.settledIds.delete(oldest);
    }
    l.info({ run: waiting.runId, device }, 'confirmation answered');
    waiting.finish(p.action === 'approve' ? 'approved' : 'denied');
    return true;
  }

  /**
   * Did `settle` apply this delivery's answer? The pipeline asks when the
   * `notification.action` event is processed, to write the
   * `confirmation_settled` state row (§35.3.1). True once: the id is consumed,
   * so a second frame for the same card records nothing.
   */
  takeSettled(deliveryId: unknown): boolean {
    return typeof deliveryId === 'string' && this.settledIds.delete(deliveryId);
  }

  /** End every wait `interrupted` — the process is going down (App. D.3). */
  interruptAll(): number {
    this.closed = true;
    const waiting = [...this.pending.values()];
    for (const entry of waiting) entry.finish('interrupted');
    if (waiting.length) l.warn({ count: waiting.length }, 'interrupted pending confirmations');
    return waiting.length;
  }
}
