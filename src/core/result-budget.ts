/**
 * Result budgets scale with the window (§20.12).
 *
 * §20.3's cap and §20.4's elision were sized for a 32k-token window and held
 * there by hand, so an install whose model had six times that worked through
 * the same keyhole: a sandbox run's output cut at 1,500 characters on a 192k
 * endpoint, and a model re-running a command three times to read three short
 * files. Every number that strips a result is therefore derived here, from the
 * run's window and the configured values, by one pure function — the hub's
 * cap, a tool's raised cap, the elision threshold and its start line, and the
 * sandbox's stream size cannot drift apart because none of them is computed
 * anywhere else.
 *
 * The window is the one the run resolved to when it started (§20.12): a budget
 * that moved mid-run would re-cut nothing already in the transcript and would
 * make two identical calls return different shapes. Unknown → `k = 1`, which
 * is exactly the behaviour before this section, byte for byte.
 */

/** App. A `result_scale_reference_tokens`: the window the budgets were sized for. */
export const RESULT_SCALE_REFERENCE_TOKENS = 32_768;
/** App. A `tool_result_max_chars_ceiling`: the most a scaled cap may reach. */
export const TOOL_RESULT_MAX_CHARS_CEILING = 32_000;
/** App. A `tool_result_override_ceiling`: the most a scaled per-tool override may reach. */
export const TOOL_RESULT_OVERRIDE_CEILING = 120_000;
/** App. A `elide_start_fraction`: the share of a known window before §20.4 elides. */
export const ELIDE_START_FRACTION = 0.5;
/**
 * §20.12's sandbox stream: `floor((cap − 1000) / 2)` chars of output per
 * stream. Escapes can still push a result past the cap; `code.run` then cuts
 * both streams further until it fits (`fitStreams`).
 */
const CODE_STREAM_SLACK_CHARS = 1000;

/** The configured half of the inputs — App. A defaults overridden by G.1. */
export interface ResultBudgetConfig {
  toolResultMaxChars: number;
  elideThresholdChars: number;
  /** `tool_result_max_chars` was set in `data_defaults`: used as set (§20.12). */
  toolResultMaxCharsSet?: boolean;
  /** `elide_threshold_chars` was set in `data_defaults`: used as set (§20.12). */
  elideThresholdCharsSet?: boolean;
}

export interface ResultBudget {
  /** The run's effective window at its start, or null when unknown. */
  window: number | null;
  /** `W / RESULT_SCALE_REFERENCE_TOKENS`, never below 1; 1 when `W` is unknown. */
  k: number;
  /** §20.3's cap for a tool that declares no override — every external tool. */
  capChars: number;
  /** §20.4's size threshold. */
  elideThresholdChars: number;
  /**
   * The estimated prompt, in tokens, under which §20.4 elides nothing. Null
   * when the window is unknown: there is no line to wait for, so it does not.
   */
  elideStartTokens: number | null;
  /** Each sandbox stream in a `code.run` result (§38.3 step 4). */
  codeStreamChars: number;
  /** A tool's declared `maxResultChars`, scaled the way the cap is (§20.3). */
  overrideChars(declared: number): number;
}

/**
 * `base × k`, rounded down to a hundred, at most `ceiling`. At `k = 1` the
 * base is used exactly as it is, so an unknown or reference-sized window is
 * the behaviour before §20.12 to the character, whatever the base.
 */
function scaled(base: number, k: number, ceiling: number): number {
  const raw = k === 1 ? base : Math.floor((base * k) / 100) * 100;
  return Math.min(raw, ceiling);
}

/** The run's result budget (§20.12), from its window and the configured values. */
export function resultBudget(
  window: number | null | undefined,
  configured: ResultBudgetConfig,
): ResultBudget {
  const W = window && window > 0 ? window : null;
  const k = W === null ? 1 : Math.max(1, W / RESULT_SCALE_REFERENCE_TOKENS);
  const capChars = configured.toolResultMaxCharsSet
    ? configured.toolResultMaxChars
    : scaled(configured.toolResultMaxChars, k, TOOL_RESULT_MAX_CHARS_CEILING);
  // `× k` with no rounding stated; `size > threshold` on whole characters
  // reads the same for the floor as for the fraction it drops.
  const elideThresholdChars = configured.elideThresholdCharsSet
    ? configured.elideThresholdChars
    : Math.floor(configured.elideThresholdChars * k);
  return {
    window: W,
    k,
    capChars,
    elideThresholdChars,
    elideStartTokens: W === null ? null : Math.floor(W * ELIDE_START_FRACTION),
    // A hand-set cap under the slack would make this negative; a stream of
    // nothing still carries the hint pointing at `.run/`.
    codeStreamChars: Math.max(0, Math.floor((capChars - CODE_STREAM_SLACK_CHARS) / 2)),
    overrideChars: (declared) => scaled(declared, k, TOOL_RESULT_OVERRIDE_CEILING),
  };
}
