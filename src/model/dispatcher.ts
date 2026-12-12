import type { ToolSet } from 'ai';
import type { ToolCallTrace } from './types.js';

export interface DispatchCall {
  toolCallId: string;
  name: string;
  args: unknown;
  /**
   * The run's own abort (stop, timeout, failure). Handed to the tool as
   * `ToolContext.signal`, so a call the run has walked away from — a form
   * above all — is closed rather than left to write for nobody (§19.1).
   */
  signal?: AbortSignal;
  /**
   * Told `true` when the call starts waiting on a human's confirmation and
   * `false` when that wait ends, so the loop can pause the run's `timeout_s`
   * for it (§35.3.3). Absent means nobody is keeping time.
   */
  onConfirmWait?: (waiting: boolean) => void;
  /**
   * The effective window the run started with (§20.12), handed to the tool as
   * `ToolContext.runWindow` so the result budget scales with it. Absent when
   * the window is unknown, which is the budget before §20.12.
   */
  runWindow?: number;
  /**
   * What the run can see (§26.4), handed to the tool as
   * `ToolContext.runImages`: whether the endpoint serving this turn has the
   * `vision` capability, and how many pictures the run has been shown so
   * far. Absent when no run is calling — then nothing can be shown.
   */
  runImages?: RunImages;
}

/** A run's eye (§26.4): can its endpoint see, and how much has it seen. */
export interface RunImages {
  vision: boolean;
  /** Pictures already appended to this run's messages. */
  shown: number;
}

/**
 * A picture a tool asked to put in front of the model (§26.4). Bytes, moved by
 * the server: never in a result, a trace row or a log line. The loop appends
 * it as an image part after the turn's tool results.
 */
export interface ShownImage {
  /** Store-relative, for the marker line beside the part. */
  path: string;
  data: Uint8Array;
  mediaType: string;
}

export interface DispatchResult {
  ok: boolean;
  /** JSON-serialisable payload handed back to the model as the tool result. */
  output: unknown;
  /** Recorded on the trace when the call was refused rather than executed. */
  denied?: ToolCallTrace['denied'];
  /**
   * What the trace should record as `args`, when the raw arguments must not be
   * stored verbatim (App. F.9). Absent means "store them as they came".
   */
  traceArgs?: unknown;
  /**
   * What the trace should record as the result, when the transcript form was
   * capped (§20.3). Absent means `output` is the whole truth.
   */
  traceOutput?: unknown;
  /**
   * The result's full serialized length, when the §20.3 cap truncated it.
   * Recorded on the trace (C.1) so how often the cap bites is a query.
   */
  truncatedFrom?: number;
  /**
   * Leave this result out of the elision pass (§20.4) — a skill body is the
   * run's instructions, not data it can re-fetch without losing the thread.
   */
  neverElide?: boolean;
  /**
   * Content-bearing arg fields to stub out of the transcript now that the call
   * has run (§20.6). Present only on calls that actually executed — a refused
   * call stored nothing, and a stub claiming otherwise would be a lie.
   */
  bulkArgs?: readonly string[];
  /**
   * Did the call return nothing (§20.9)? Set by the dispatcher, counted by the
   * loop. Absent means "not known", which counts as not empty.
   */
  empty?: boolean;
  /**
   * The target this call failed to reach (§37.2), declared by the tool and
   * read by the dispatcher off the real result. Absent: it reached it, or the
   * tool names no target. The loop counts these per target for the run.
   */
  missed?: string;
  /**
   * The server that serves this tool, set by the dispatcher for an external
   * (MCP) tool and only for one (§35.2). The loop counts an external tool's
   * §20.9 futility streak under it: a server's tools keep their bare names, so
   * `name.split('.')[0]` would split one approach into as many streaks as the
   * server has tools. Absent for every bundled tool.
   */
  source?: string;
  /**
   * The namespace a granted-but-closed call paged in on its way through
   * (§21.2.4). Recorded on the trace so "why did the toolset change" has an
   * answer; absent on every call that needed no such thing.
   */
  implicitOpen?: string;
  /**
   * What this call changed, as one phrase for the run record (§20.2). Set by
   * the dispatcher on a `se` call that ran and did not return `{error}` — the
   * tool's own `effect` phrase, else `<tool> <target>`. Absent on every read,
   * every refusal and every failure: the record's "used tools" names those.
   */
  effect?: string;
  /**
   * End the run with this error once the result is recorded (§35.3.3). The
   * loop puts the result on the transcript and the trace like any other,
   * dispatches nothing more and makes no further model call. Set only when
   * continuing would be a lie about what happened — `confirm_interrupted`,
   * the service going down under a waiting confirm, is its one user in v1.
   */
  fatal?: string;
  /**
   * The picture this call showed (§26.4), set by the dispatcher from the
   * tool's own `image` hook on a call that succeeded. The output says what
   * the file is; this carries the bytes, which go only into the image part.
   */
  image?: ShownImage;
}

/**
 * The enforcement point (§11.4). The agent loop can only call tools through a
 * dispatcher, and a dispatcher only exposes what the run was granted — so a
 * forged or hallucinated call cannot reach an implementation.
 */
export interface ToolDispatcher {
  toolSet(): ToolSet;
  dispatch(call: DispatchCall): Promise<DispatchResult>;
}

/** No tools at all — the ingress agent's dispatcher (§5.3), and the default. */
export const emptyDispatcher: ToolDispatcher = {
  toolSet: () => ({}),
  dispatch: async (call) => ({
    ok: false,
    output: { error: 'unknown_tool', message: `There is no tool called ${call.name}.` },
    denied: 'not_granted',
  }),
};
