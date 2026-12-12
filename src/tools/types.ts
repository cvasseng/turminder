import type { z } from 'zod';
import type { RunImages, ShownImage } from '../model/dispatcher.js';

/** Read-only tools may auto-execute; side-effecting tools are gated (§11.3). */
export type ToolTier = 'ro' | 'se';

/**
 * Ambient per-run context. It travels as MCP request `_meta`, never as tool
 * arguments: provenance is stamped by the dispatcher, never model-supplied
 * (App. F.4).
 */
export interface ToolContext {
  runId: string | null;
  eventId: string | null;
  conversationId?: string | null;
  handlerName?: string | null;
  /**
   * Fires when whoever made this call has stopped waiting for it: the
   * transport timed out, or the run was stopped, timed out or failed (§19.1).
   * Not provenance and not `_meta` — it crosses the MCP transport as the
   * protocol's own `notifications/cancelled`, and arrives on the serving side
   * as that request's signal. A tool that waits on a human hands it to the
   * form broker, which is what stops an abandoned form from ever writing.
   */
  signal?: AbortSignal;
  /**
   * The effective window, in tokens, of the endpoint the calling run resolved
   * to when it started (§20.12); absent when unknown or when no run is
   * calling. A fact about the run, not a model the hub needs to know about:
   * the result cap and the sandbox's streams scale with it, and with it fixed
   * for the run, two identical calls get the same shape.
   */
  runWindow?: number;
  /**
   * What the calling run can see (§26.4): whether the endpoint serving it has
   * the `vision` capability, and how many pictures it has been shown. Absent
   * when no run is calling, which `files.view_image` reads as "nothing here
   * can look". Bundled tools only — never sent to an external server.
   */
  runImages?: RunImages;
  /**
   * Set only when a human approved this very call at a `confirm` (§35.3): a
   * call under a grant that does not ask is not confirmed, and a denied or
   * expired one never runs. `basis` is what the tool's own summary said the
   * human was shown (`ConfirmLines.basis`), so an approval covers that and
   * nothing wider (§23.7). Bundled tools only — never sent to an external
   * server.
   */
  confirmed?: { basis?: unknown };
}

export const META_KEY = 'turminder';

/**
 * What a picture hook gives back (§26.4): the picture, an error that replaces
 * a result claiming `shown: true` when the picture could not be shown after
 * all, or `null` when the call showed nothing and there is nothing to say.
 */
export type ImageOutcome = ShownImage | { error: string; message: string } | null;

/**
 * An expected failure, as a tool returns it (§35.4.1): a snake_case `error`
 * code, a `message` that says what to do next, and any extra keys beside them.
 * Built here so no failure goes out without a message.
 */
export function toolError<E extends Record<string, unknown> = Record<string, never>>(
  code: string,
  message: string,
  extra?: E,
): { error: string; message: string } & E {
  if (!message.trim()) throw new Error(`toolError(${code}): a message is required`);
  return { error: code, message, ...(extra ?? ({} as E)) };
}

/**
 * Result keys that say "I did not do it" by being `false` (§35.4.3): a form the
 * user cancelled, an approval declined, a delete that found nothing.
 * `committed` is not one (the file may have landed without a git commit), nor
 * `granted` (a successful sign-in returns `granted: false`, App. F.9).
 */
export const NOOP_MARKERS = ['submitted', 'approved', 'deleted'] as const;

/**
 * Did this call do nothing (§35.4.3)? An error return, or an object carrying
 * (bundled tools only) any `NOOP_MARKERS` key with the value `false` — an
 * external server's own `deleted: false` is domain data. A no-op reports no `bulkArgs`
 * and no `effect`: content was not stored and nothing changed.
 */
export function isNoop(output: unknown, external = false): boolean {
  if (!output || typeof output !== 'object') return false;
  if ('error' in output) return true;
  if (external) return false;
  const o = output as Record<string, unknown>;
  return NOOP_MARKERS.some((k) => o[k] === false);
}

/** How a bundled integration is authored (§11.1). Validated with zod at the edge. */
export interface ToolDefinition<A = any> {
  /** `<integration>.<verb>` (App. F). */
  name: string;
  description: string;
  tier: ToolTier;
  args: z.ZodType<A>;
  /**
   * Raise this tool's transcript budget above `tool_result_max_chars` (§20.3).
   * For tools whose *job* is returning a document, called with explicit
   * limits. External MCP tools never get an override.
   */
  maxResultChars?: number;
  /**
   * Keep this tool's results out of the §20.4 elision pass. For the one kind
   * of result that is not data but *instructions* — a skill body the run is
   * meant to be following. Eliding those trades a stale-data saving the run
   * never wanted for a re-fetch that costs a whole turn and, worse, sends the
   * model back to re-read its brief mid-task. Declare it nowhere else: every
   * other large result is exactly what elision is for.
   */
  neverElide?: boolean;
  /**
   * This call waits on a person — it raises a form (§19.1) — and returns the
   * longest that wait may take, in seconds, read at call time so a reload of
   * `form_timeout_s` applies. The transport then waits that long plus the
   * ordinary tool budget for the effect (App. A), instead of giving up at the
   * tool-call timeout while the human is still typing. Declare it only on a
   * tool that genuinely suspends on an answer; everything else keeps the
   * ceiling that makes a hung tool fail.
   */
  awaitsHuman?(): number;
  /**
   * Did this result contain nothing (§20.9)? A **structural** fact the tool
   * declares — zero matches, zero results, no entries — never a judgement
   * about usefulness, which stays with the model. The loop counts consecutive
   * empties per namespace and eventually says so; a tool that does not declare
   * this falls back to "an `{error}` return counts as empty, nothing else".
   */
  isEmpty?(result: unknown): boolean;
  /**
   * The target this call failed to reach, or null when it reached it or has
   * none (§37.2). A structural fact the tool declares, like `isEmpty`; the loop
   * counts misses per target for the run and says so. Only `ro` tools are asked.
   */
  missTarget?(args: A, result: any): string | null;
  /**
   * Arg fields that carry authored content (§20.6). After the call runs they
   * are stubbed out of the transcript, so an artifact is paid for once as
   * output tokens and never again as context. Name only the fields whose value
   * can be read back with another tool.
   */
  bulkArgs?: readonly string[];
  /**
   * Say what this call will do, for the person being asked to approve it
   * (§7.3, App. D.3). The generic humaniser reads this tool's description and
   * schema and is right for nearly everything — declare this only where that
   * reads badly, never for symmetry.
   *
   * `action` completes the sentence "<who> wants to …"; naming the actor is
   * not the tool's business, because a handler-gated call has to say *which
   * handler* is asking. Display text only: never a secret, never a value the
   * model wrote about itself.
   *
   * It may be asynchronous when what the human must be told needs a lookup
   * (§35.3) — the broker awaits it before the question is shown, for at most
   * `confirm_summary_lookup_s` and no longer than the run's abort allows, and
   * `opts.signal` fires when that time is up so the summary can still say
   * what it knows. A summary that throws, rejects or does not answer in time
   * falls back to the generic lines.
   */
  confirmSummary?(args: A, opts?: ConfirmSummaryOptions): ConfirmLines | Promise<ConfirmLines>;
  /**
   * What a successful call changed, in one terse phrase for the run record
   * (§20.2): `created embed <id> "<title>" (persistent; bindings: a, b)`,
   * `wrote <path>`. The next run reads it in place of the payload, so ids are
   * written whole and first, and the phrase is at most 120 chars. Called only
   * for a `se` call that did not return `{error}`, with the tool's real result
   * (not the transcript's capped form). `null` = this call changed nothing
   * worth naming, and it is listed as used instead. A `se` tool that declares
   * none gets `<tool> <target>`; declare it wherever a phrase beats that.
   */
  effect?(args: A, result: any): string | null;
  /**
   * The picture a successful call shows the model (§26.4): read by the
   * dispatcher after the call, with the tool's real result, and handed to the
   * loop as bytes beside the result rather than in it — a result crosses the
   * MCP transport and the trace as text, and no image may ride either. `null`
   * shows nothing; an `{error, message}` replaces the transcript's result,
   * for a result that said it showed a picture and could not (the trace keeps
   * the original). Declare it only on a tool whose job is putting a picture
   * in front of the model.
   */
  image?(args: A, result: any): Promise<ImageOutcome>;
  execute(args: A, ctx: ToolContext): Promise<unknown>;
}

/** A tool's own words for a confirmation dialog (§7.3). */
export interface ConfirmLines {
  action: string;
  lines: { label: string; value: string }[];
  /**
   * What the human is being shown, in the tool's own small value (§35.3) —
   * never rendered, never sent to a device. Handed back to the tool as
   * `ToolContext.confirmed.basis` when the call is approved. JSON only: it
   * crosses the in-process MCP transport.
   */
  basis?: unknown;
  /**
   * This call is refused before anyone is asked (§23.7: a target that is the
   * machine itself). The tool does not run and this is its result. A summary
   * can only stop a call this way, never let one through.
   */
  refuse?: { error: string; message: string };
}

/** What the broker hands a summary that may need to look something up (§35.3). */
export interface ConfirmSummaryOptions {
  /** Fires when the summary's time is up, or the run was stopped. */
  signal?: AbortSignal;
}

/**
 * What the agent layer sees: one shape for bundled integrations and external
 * MCP servers alike (§11.1).
 */
export interface ToolHandle {
  name: string;
  description: string;
  tier: ToolTier;
  /** JSON Schema, as advertised by the MCP server. */
  inputSchema: Record<string, unknown>;
  /** Which connection serves it — an integration name or an MCP server name. */
  source: string;
  /**
   * Set on the handles an external MCP server serves, and on nothing else
   * (§35.2). Half of a tool's identity: grants match it by `(source, name)`,
   * and the dispatcher reports its `source` on each result.
   */
  external?: true;
  /** Per-tool transcript budget (§20.3); bundled integrations only. */
  maxResultChars?: number;
  /** Exempt from elision (§20.4); bundled integrations only — never MCP. */
  neverElide?: boolean;
  /** Structural emptiness (§20.9); bundled integrations only — never MCP. */
  isEmpty?(result: unknown): boolean;
  /** The target a call missed (§37.2); bundled integrations only — never MCP. */
  missTarget?(args: unknown, result: unknown): string | null;
  /** Content-bearing arg fields to stub after execution (§20.6). */
  bulkArgs?: readonly string[];
  /** This tool's own words for an approval dialog (§7.3); bundled only. */
  confirmSummary?(
    args: unknown,
    opts?: ConfirmSummaryOptions,
  ): ConfirmLines | Promise<ConfirmLines>;
  /** The run-record phrase for a successful call (§20.2); bundled only. */
  effect?(args: unknown, result: unknown): string | null;
  /** The picture a successful call shows (§26.4); bundled only. */
  image?(args: unknown, result: unknown): Promise<ImageOutcome>;
  call(args: unknown, ctx: ToolContext): Promise<ToolCallOutcome>;
}

export interface ToolCallOutcome {
  ok: boolean;
  /** What goes into the transcript — capped at the hub boundary (§20.3). */
  output: unknown;
  /**
   * What the tool actually returned, when the transcript form was capped.
   * The trace and the activity summary must show this, not the excerpt: a
   * trace that records our truncation instead of the tool's answer is a trace
   * that cannot answer "what did the tool say".
   */
  traceOutput?: unknown;
  /**
   * The full serialized length, when the §20.3 cap fired — so how often the
   * cap bites, and how hard, is a query rather than a guess (C.1). Set only by
   * the cap itself: a tool that supplies its own `traceOutput` for other
   * reasons has truncated nothing.
   */
  truncatedFrom?: number;
}
