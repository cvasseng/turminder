import { jsonSchema, tool, type ToolSet } from 'ai';
import { errMessage } from '../core/errors.js';
import { log } from '../core/logger.js';
import { effectPhrase, fallbackEffect } from '../core/markers.js';
import type { DispatchCall, DispatchResult, ToolDispatcher } from '../model/dispatcher.js';
import { grantsCover, type GrantPattern } from './grants.js';
import { redactTraceArgs } from './redact.js';
import {
  isNoop,
  toolError,
  type ImageOutcome,
  type ToolCallOutcome,
  type ToolContext,
  type ToolHandle,
} from './types.js';

const l = log('tools');

export interface Grants {
  /** Patterns whose tools auto-execute, matched by `grantMatches` (§35.2.1). */
  tools?: readonly GrantPattern[];
  /** Patterns whose tools are visible but human-gated (App. F.7). */
  confirm?: readonly GrantPattern[];
}

/**
 * How a confirmation wait ended (§35.3.3). Distinct because each means
 * something different to the model: a human said no, nobody answered, the run
 * was stopped, the service went down, or there was nowhere to ask.
 */
export type ConfirmOutcome =
  'approved' | 'denied' | 'timeout' | 'stopped' | 'interrupted' | 'no_run';

/**
 * Asks the human about a `confirm`-level call (§7.3, §35.3, App. F.7). Both
 * executors supply `ConfirmBroker.request`, which queues a `confirm` delivery
 * and suspends the run until a click, the delivery's expiry, the call's abort
 * signal, or shutdown.
 */
export type ConfirmFn = (call: DispatchCall, handle: ToolHandle) => Promise<ConfirmAnswer>;

/**
 * An outcome, or an approval that carries the basis the tool's summary
 * recorded (§35.3) — what the human was shown, handed back to the tool. Only
 * an approval carries one; every other ending is the bare outcome.
 */
export type ConfirmAnswer =
  | ConfirmOutcome
  | { outcome: 'approved'; basis: unknown }
  /** The tool's summary refused the call; nobody was asked and it never runs. */
  | { outcome: 'refused'; error: string; message: string };

/**
 * The default for dispatchers built with no `confirm` globs at all — the embed
 * binder, most tests. Reaching it means a gated tool got through to a
 * dispatcher that has nobody to ask, so the only safe answer is no.
 */
const denyUnasked: ConfirmFn = async () => 'no_run';

/**
 * What the model is told for each way a wait can end short of approval
 * (§35.3.3). `stopped` and `interrupted` carry no `denied`: nobody refused
 * anything, and C.1's `denied` names only who did.
 */
const CONFIRM_REFUSALS: Record<
  Exclude<ConfirmOutcome, 'approved'>,
  { error: string; message: string; denied?: 'confirm_denied' | 'confirm_timeout' }
> = {
  denied: {
    error: 'denied_by_user',
    message:
      'The user declined this. Do not retry it; say what you would have done and ask how they want to proceed.',
    denied: 'confirm_denied',
  },
  timeout: {
    error: 'confirm_timeout',
    message:
      'Nobody answered the confirmation in time, so nothing was done. The user did not decline — tell them it expired and offer to ask again.',
    denied: 'confirm_timeout',
  },
  stopped: {
    error: 'stopped',
    message: 'The run was stopped while waiting for a confirmation.',
  },
  interrupted: {
    error: 'confirm_interrupted',
    message: 'The service restarted while this was waiting; nothing was done.',
  },
  no_run: {
    error: 'denied_by_user',
    message: 'There is nowhere to ask for confirmation from here.',
    denied: 'confirm_denied',
  },
};

/**
 * The enforcement point (§11.4, App. F.7). Built per run from that run's grants:
 * ungranted tools are absent from the definitions the model sees, and a forged
 * call is refused here rather than reaching an implementation.
 *
 * Three grant levels per tool: absent (invisible), `confirm` (visible,
 * human-gated), `tools` (visible, auto).
 */
/** Either a fixed value or something re-read whenever the dispatcher looks. */
type OrProvider<T> = T | (() => T);

function read<T>(input: OrProvider<T>): T {
  return typeof input === 'function' ? (input as () => T)() : input;
}

export class GrantedDispatcher implements ToolDispatcher {
  /**
   * @param available Tools in the process. Pass a function when the set can
   *   change during the run — installing an MCP server mid-conversation does
   *   exactly that (§19.3).
   * @param grants The run's grant. Also accepts a function, so access approved
   *   part-way through a run is usable on the next turn of that same run
   *   rather than the next message.
   */
  constructor(
    private readonly available: OrProvider<readonly ToolHandle[]>,
    private readonly grants: OrProvider<Grants>,
    private readonly ctx: ToolContext,
    private readonly confirm: ConfirmFn = denyUnasked,
  ) {}

  /**
   * Split what is available into auto and human-gated. Recomputed per call
   * rather than cached: it is a handful of glob matches, and a stale grant is
   * either a capability the user revoked and still has, or one they approved
   * and cannot use. Every match goes through `grantMatches` (§35.2.1).
   */
  private resolve(): { auto: ToolHandle[]; gated: ToolHandle[] } {
    const available = read(this.available);
    const grants = read(this.grants);
    // `confirm` wins over `tools`: naming one tool for confirmation is always
    // more specific than the broad glob that also swept it up, so
    // `tools: [calendar.*]` + `confirm: [calendar.delete_event]` means what it
    // looks like it means.
    // Matched on identity, not name alone (§35.2.1): an external tool is
    // reached through its server's name or its exact bare name, never by a
    // bundled glob that happens to fit.
    const gated = available.filter((t) => grantsCover(grants.confirm, t));
    const auto = available.filter((t) => grantsCover(grants.tools, t) && !gated.includes(t));
    return { auto, gated };
  }

  /** Names the model can see — auto plus human-gated. */
  granted(): string[] {
    const { auto, gated } = this.resolve();
    return [...auto, ...gated].map((t) => t.name);
  }

  /** The handles behind `granted()`, for callers that need more than names. */
  grantedHandles(): ToolHandle[] {
    const { auto, gated } = this.resolve();
    return [...auto, ...gated];
  }

  toolSet(): ToolSet {
    const { auto, gated } = this.resolve();
    const set: ToolSet = {};
    // Sorted by name (§21.2.7): the definitions are serialised in insertion
    // order at the head of every prompt, so anything but a stable order is a
    // prefix-cache miss on a turn that changed nothing.
    const ordered = [...auto, ...gated].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const handle of ordered) {
      set[handle.name] = tool({
        description: gated.includes(handle)
          ? `${handle.description} (requires the user's approval)`
          : handle.description,
        inputSchema: jsonSchema(handle.inputSchema as never),
      });
    }
    return set;
  }

  async dispatch(call: DispatchCall): Promise<DispatchResult> {
    // Computed once and attached to every return path: a refused call is still
    // a traced call, and a `setup.*` refusal must not record what it refused.
    // Absent when nothing needed masking, which is the common case.
    const redacted = redactTraceArgs(call.name, call.args);
    const traceArgs = redacted === call.args ? {} : { traceArgs: redacted };
    const { auto, gated } = this.resolve();
    let handle =
      auto.find((t) => t.name === call.name) ?? gated.find((t) => t.name === call.name);
    if (!handle) {
      l.warn({ tool: call.name, granted: this.granted() }, 'refused ungranted tool call');
      return this.ungranted(call.name, traceArgs);
    }

    let confirmed: { basis?: unknown } | undefined;
    if (gated.includes(handle)) {
      // The run's own clock stops for the human (§35.3.3); the card's
      // `expires_at` is this wait's deadline.
      call.onConfirmWait?.(true);
      let answer: ConfirmAnswer;
      try {
        answer = await this.confirm(call, handle);
      } finally {
        call.onConfirmWait?.(false);
      }
      if (typeof answer !== 'string' && answer.outcome === 'refused') {
        // Refused by the tool's own rules before anyone was asked (§23.7):
        // nobody declined it, so it carries no `denied`.
        return {
          ok: false,
          output: toolError(answer.error, answer.message),
          ...traceArgs,
          ...(handle.external ? { source: handle.source } : {}),
        };
      }
      const outcome = typeof answer === 'string' ? answer : answer.outcome;
      if (outcome !== 'approved') {
        const { error, message, denied } = CONFIRM_REFUSALS[outcome];
        return {
          ok: false,
          output: toolError(error, message),
          ...(denied ? { denied } : {}),
          ...traceArgs,
          ...(handle.external ? { source: handle.source } : {}),
          // The service is going down: the run fails rather than carrying on
          // as if the user had answered (D.3).
          ...(outcome === 'interrupted' ? { fatal: 'confirm_interrupted' } : {}),
        };
      }
      // The answer can arrive an hour later (§35.3.6): a grant revoked in the
      // meantime is revoked, whatever the card said when it was asked. Found
      // by identity (§35.2): another server now serving that name is not the
      // tool the user approved.
      const now = this.resolve();
      const approved = handle;
      const still = [...now.auto, ...now.gated].find(
        (t) =>
          t.name === call.name &&
          t.source === approved.source &&
          Boolean(t.external) === Boolean(approved.external),
      );
      if (!still) {
        l.warn({ tool: call.name }, 'approved call no longer granted');
        return this.ungranted(call.name, traceArgs);
      }
      handle = still;
      // The tool is told a human approved this very call, and what they were
      // shown (§35.3). Set here and nowhere else: only this path is approval.
      confirmed =
        typeof answer === 'string' || !('basis' in answer) ? {} : { basis: answer.basis };
    }

    try {
      // `traceOutput` (§20.3) rides through untouched: the trace must show what
      // the tool returned, not what the transcript budget left of it.
      // `bulkArgs` is reported only from here, the one path where the tool ran
      // and its content is therefore readable back (§20.6) — and only when it
      // succeeded: a refused or failed write stored nothing, and a stub saying
      // "written and is stored" over content that was not is exactly the lie
      // that sent a model re-sending its writes (2026-08-30).
      let outcome: ToolCallOutcome = await handle.call(
        call.args,
        call.signal ||
          call.runWindow !== undefined ||
          call.runImages ||
          confirmed ||
          this.ctx.confirmed
          ? {
              ...this.ctx,
              ...(call.signal ? { signal: call.signal } : {}),
              ...(call.runWindow !== undefined ? { runWindow: call.runWindow } : {}),
              ...(call.runImages ? { runImages: call.runImages } : {}),
              // Never inherited from the run's context: only the approval above
              // confirms a call.
              confirmed,
            }
          : this.ctx,
      );
      // The tool's real result when the transcript form was capped (§20.3):
      // a cut-off string would hide the very keys the no-op test reads.
      const stored =
        outcome.ok &&
        !isNoop(
          outcome.traceOutput !== undefined ? outcome.traceOutput : outcome.output,
          handle.external === true,
        );
      const effect = stored ? effectOf(handle, redacted, outcome) : null;
      const shown = stored ? await imageOf(handle, call.args, outcome) : null;
      const image = shown && !('error' in shown) ? shown : null;
      if (shown && 'error' in shown) {
        /**
         * `shown: true` means it was shown (§26.4). The result said so and the
         * picture could not be handed over after all — the file changed or
         * went in between — so the transcript gets the honest error, nothing
         * is attached and no slot is spent. The trace keeps what the tool
         * actually returned.
         */
        outcome = {
          ok: false,
          output: shown,
          traceOutput: outcome.traceOutput !== undefined ? outcome.traceOutput : outcome.output,
        };
      }
      return {
        ...outcome,
        ...traceArgs,
        // The run record's phrase (§20.2), from here for the reason `bulkArgs`
        // is: only a call that ran and succeeded changed anything.
        ...(effect ? { effect } : {}),
        ...(handle.bulkArgs?.length && stored ? { bulkArgs: handle.bulkArgs } : {}),
        // A static property of the tool, reported per call for the same reason
        // `bulkArgs` is: the loop holds the transcript, and the handle is here.
        ...(handle.neverElide ? { neverElide: true } : {}),
        // The picture rides beside the result, never in it (§26.4): the loop
        // turns it into an image part, and nothing else ever sees the bytes.
        ...(image ? { image } : {}),
        // Who served it, for external tools only (§35.2.5): the loop's futility
        // streak counts per server, and a bundled tool has no server to blame.
        ...(handle.external ? { source: handle.source } : {}),
        // Structural emptiness, decided here because this is where the handle
        // is (§20.9). The loop counts; it does not judge.
        empty: isEmptyResult(handle, outcome.output),
        // The target this read failed to reach (§37.2). From the real result:
        // the capped excerpt form drops `redirected_from`.
        ...missedOf(
          handle,
          call.args,
          outcome.traceOutput !== undefined ? outcome.traceOutput : outcome.output,
        ),
      };
    } catch (e) {
      l.warn({ tool: call.name, err: errMessage(e) }, 'tool execution failed');
      return {
        ok: false,
        output: toolError(
          'tool_failed',
          errMessage(e) || 'The tool failed without saying why.',
        ),
        ...traceArgs,
        ...(handle.external ? { source: handle.source } : {}),
        // A write that blew up is a broken write, not a search that found
        // nothing — the same distinction `isEmptyResult` draws below.
        empty: handle.tier === 'ro',
        // A read that threw is a miss like a returned error (§37.2).
        ...missedOf(handle, call.args, toolError('tool_failed', errMessage(e))),
      };
    }
  }

  /**
   * The refusal for a call outside the grant (§35.3.3, F.7 item 3). The
   * message says whether asking would help: `available` is every tool in the
   * process, so a name found there exists and can be requested.
   */
  private ungranted(name: string, traceArgs: { traceArgs?: unknown }): DispatchResult {
    const exists = read(this.available).some((t) => t.name === name);
    const message = exists
      ? `${name} exists but you have not been granted it — ask with setup.request_access {tools: ["${name}"]}.`
      : `There is no tool called ${name}.`;
    return {
      ok: false,
      output: toolError('unknown_tool', message),
      denied: 'not_granted',
      ...traceArgs,
    };
  }
}

/**
 * Did the tool return nothing (§20.9)? A declared predicate answers for the
 * tools that can; everything else — including every external MCP tool — gets
 * the fail-open fallback: an `{error: …}` return from a **read** counts as
 * empty, and nothing else does. "Returned nothing" is structural; "was
 * useless" is the model's call, and this must never quietly become that.
 *
 * The tier is the line, and it was drawn from a run that crossed it: a
 * `config.read` on a directory plus two writes the loader refused made three
 * `config.*` errors, and the streak note told a model that had found the
 * *exact* problem to change its whole approach because "the approach is likely
 * wrong, not the parameters" (2026-09-11). A refused write is the parameters,
 * always — the tool is telling the caller precisely what to fix, which is the
 * opposite of a search that keeps coming back empty. Only a read can be futile.
 */
function isEmptyResult(handle: ToolHandle, output: unknown): boolean {
  if (handle.isEmpty) {
    try {
      return handle.isEmpty(output);
    } catch {
      // A predicate that throws is a bug in one tool, not a reason to stop.
      return false;
    }
  }
  return handle.tier === 'ro' && isErrorReturn(output);
}

/**
 * §37.2: only a read is asked, a throw is "no target" (fail-open), and a tool
 * that declares nothing contributes nothing. External handles never carry one.
 */
function missedOf(handle: ToolHandle, args: unknown, output: unknown): { missed?: string } {
  if (handle.tier !== 'ro' || !handle.missTarget) return {};
  try {
    const target = handle.missTarget(args, output);
    return target ? { missed: target } : {};
  } catch {
    return {};
  }
}

/**
 * The picture a successful call shows (§26.4), from the tool's own hook and
 * the tool's real result: the picture, an error that must replace a result
 * claiming `shown: true`, or null. Bundled tools only — no external handle
 * carries the hook. A hook that throws on a result that claimed a picture
 * makes that claim false, so it becomes the same honest error.
 */
async function imageOf(
  handle: ToolHandle,
  args: unknown,
  outcome: { output: unknown; traceOutput?: unknown },
): Promise<ImageOutcome> {
  if (!handle.image || handle.external) return null;
  const result = outcome.traceOutput !== undefined ? outcome.traceOutput : outcome.output;
  try {
    return await handle.image(args, result);
  } catch (e) {
    l.warn({ tool: handle.name, err: errMessage(e) }, 'image hook failed; nothing shown');
    return (result as { shown?: unknown } | null)?.shown === true
      ? toolError(
          'not_an_image',
          'The picture could not be read when it was to be shown, so nothing was shown.',
        )
      : null;
  }
}

/**
 * What a successful call changed, for the run record (§20.2). Reads change
 * nothing. A `se` tool's own phrase wins; one that declares none gets `<tool>
 * <target>`. The phrase is computed from the tool's real result — the capped
 * transcript form may have cut away the very id the next run needs — and from
 * the redacted args, because the record rides into every later request and a
 * `setup.*` value must not ride with it (App. F.9). A phrase function that
 * throws is a bug in one tool, and costs that tool its own wording, nothing
 * more.
 */
function effectOf(
  handle: ToolHandle,
  args: unknown,
  outcome: { output: unknown; traceOutput?: unknown },
): string | null {
  if (handle.tier !== 'se') return null;
  const result = outcome.traceOutput !== undefined ? outcome.traceOutput : outcome.output;
  if (isNoop(result, handle.external === true)) return null;
  if (handle.effect) {
    try {
      const phrase = handle.effect(args, result);
      return phrase && phrase.trim() ? effectPhrase(phrase) : null;
    } catch (e) {
      l.warn({ tool: handle.name, err: errMessage(e) }, 'effect phrase failed; using fallback');
    }
  }
  return fallbackEffect(handle.name, args, handle.bulkArgs);
}

/** The expected-failure shape every tool speaks (`{error, message}`). */
function isErrorReturn(output: unknown): boolean {
  return Boolean(output && typeof output === 'object' && 'error' in output);
}
