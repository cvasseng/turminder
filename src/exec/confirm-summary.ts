import path from 'node:path';
import { maskSecretRefs } from '../core/config.js';
import { errMessage } from '../core/errors.js';
import { log } from '../core/logger.js';
import type { ToolHandle } from '../tools/types.js';

const l = log('confirm');

/** One `label: value` line of an approval dialog (App. D.3). */
export interface ConfirmDetail {
  label: string;
  value: string;
}

/** Everything a human is shown when asked to authorise a call (§7.3, §14.2). */
export interface ConfirmDescription {
  title: string;
  details: ConfirmDetail[];
  /** The same content as one plain-text block, for a channel with no DOM. */
  text: string;
  /**
   * The tool's own record of what this question showed (§35.3), handed back
   * to it on approval. Never rendered and never put in a delivery.
   */
  basis?: unknown;
  /** The tool refuses this call before anyone is asked (§23.7); nobody is. */
  refuse?: { error: string; message: string };
}

/** A summary's answer, every property read once and checked. */
interface Picked {
  action?: string;
  lines?: ConfirmDetail[];
  basis?: unknown;
  refuse?: { error: string; message: string };
}

/**
 * What a summary said, taken apart exactly once. A `refuse` counts only when
 * it is an object with a non-empty string `error` and a non-empty string
 * `message` (a tool error always has one, §35.4.1):
 * anything else is ignored and the question is asked, as for a summary that
 * said nothing useful — a malformed refusal never becomes a refusal, and
 * never lets anything through either.
 */
function pick(answer: unknown): Picked | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const a = answer as Record<string, unknown>;
  const action = a.action;
  const lines = a.lines;
  const basis = a.basis;
  const refuse = a.refuse;
  const out: Picked = {};
  if (typeof action === 'string') out.action = action;
  if (Array.isArray(lines)) {
    out.lines = lines.map((d: unknown) => {
      const line = (d ?? {}) as Record<string, unknown>;
      return { label: String(line.label ?? ''), value: String(line.value ?? '') };
    });
  }
  if (basis !== undefined) out.basis = basis;
  if (refuse && typeof refuse === 'object') {
    const r = refuse as Record<string, unknown>;
    const error = r.error;
    const message = r.message;
    if (
      typeof error === 'string' &&
      error.trim() &&
      typeof message === 'string' &&
      message.trim()
    ) {
      out.refuse = { error, message };
    }
  }
  return out;
}

/** App. A: how long the broker waits for a summary that needs a lookup (§35.3). */
export const CONFIRM_SUMMARY_LOOKUP_S = 5;

const NO_ANSWER = Symbol('no answer');

/**
 * The summary's answer, or `NO_ANSWER` once `signal` has fired and the
 * summary has had one more turn of the event loop to say what it knows — a
 * summary that honours the signal answers in that turn; one that does not is
 * not waited for.
 */
function answeredBy<T>(work: Promise<T>, signal: AbortSignal): Promise<T | typeof NO_ANSWER> {
  return new Promise((resolve, reject) => {
    const giveUp = (): void => {
      setImmediate(() => resolve(NO_ANSWER));
    };
    if (signal.aborted) giveUp();
    else signal.addEventListener('abort', giveUp, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', giveUp);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', giveUp);
        reject(e);
      },
    );
  });
}

/** Where a value stops being readable and starts being a wall of text. */
const VALUE_MAX = 160;
/** How many entries of a list earn their place before the count carries it. */
const LIST_SAMPLE = 3;
/** How many keys of a nested object are worth showing on one line. */
const OBJECT_SAMPLE = 4;
/** How much of a description may become the sentence's verb phrase. */
const ACTION_MAX = 100;
/** How deep into a nested argument the rendering follows before giving up. */
const MAX_DEPTH = 2;

interface RenderOpts {
  dataDir: string;
  /** Authored content (§20.6): measured, never shown. */
  bulk: boolean;
  depth: number;
}

/**
 * The verb phrase for the title, taken from the tool's own catalog entry.
 *
 * Tool descriptions are written as imperatives — "Delete a file from the
 * shared workspace" — which is precisely the clause `<who> wants to …` needs.
 * It is the one place in the system where prose written for the model is also
 * the right prose for a person, and it is the reason this needs no second
 * field on every tool.
 */
function actionClause(handle: { name: string; description?: string }): string {
  const raw = (handle.description ?? '').trim();
  // An external MCP server may describe nothing; then the name is all there is,
  // and saying so plainly beats inventing a sentence about it.
  if (!raw || raw === handle.name) return `run ${handle.name}`;
  const clause = openLowercase(firstClause(raw));
  return clause.length > ACTION_MAX ? `${clause.slice(0, ACTION_MAX).trimEnd()}…` : clause;
}

function firstClause(text: string): string {
  const cut = /[.:;](\s|$)|\s—\s/.exec(text);
  let clause = cut ? text.slice(0, cut.index) : text;
  // A break inside a parenthetical is not a break: "(or reopen it with
  // completed: false)" would otherwise end the sentence mid-aside.
  const open = clause.indexOf('(');
  if (open >= 0 && !clause.slice(open).includes(')')) clause = clause.slice(0, open);
  return clause.trim().replace(/[.,:;]+$/, '');
}

/** Lower the opening letter — unless the first word is an acronym (RSVP). */
function openLowercase(text: string): string {
  const first = text.split(/\s/)[0] ?? '';
  if (first.length > 1 && /[A-Z]/.test(first) && first === first.toUpperCase()) return text;
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** `embed_id` → `Embed id`. The argument's own name is the only name it has. */
function humanLabel(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} byte${bytes === 1 ? '' : 's'}`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderString(text: string, dataDir: string): string {
  // Masked before anything measures or cuts it: eliding first could slice a
  // reference in half and put the front of a key name on screen (§27).
  const masked = maskSecretRefs(text);
  const relative =
    dataDir && masked.startsWith(`${dataDir}${path.sep}`)
      ? path.relative(dataDir, masked)
      : masked;
  const flat = relative.replace(/\s+/g, ' ').trim();
  if (!flat) return '(empty)';
  return flat.length > VALUE_MAX ? `${flat.slice(0, VALUE_MAX)}…` : flat;
}

/**
 * Authored content is measured rather than shown (§20.6). A 400-line document
 * in an approval dialog is a wall nobody reads, and reading it is not what the
 * decision turns on — whether this call should happen at all is.
 */
function renderBulk(value: unknown): string {
  if (typeof value !== 'string')
    return renderValue(value, { dataDir: '', bulk: false, depth: 0 });
  const lines = value ? value.split('\n').length : 0;
  return `${lines} line${lines === 1 ? '' : 's'}, ${humanSize(Buffer.byteLength(value, 'utf8'))}`;
}

function renderValue(value: unknown, opts: RenderOpts): string {
  if (opts.bulk) return renderBulk(value);
  if (value === null || value === undefined) return '(not set)';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'string') return renderString(value, opts.dataDir);
  const deeper = { ...opts, depth: opts.depth + 1 };
  if (Array.isArray(value)) {
    if (!value.length) return '(none)';
    if (opts.depth >= MAX_DEPTH) return `${value.length} items`;
    const shown = value.slice(0, LIST_SAMPLE).map((v) => renderValue(v, deeper));
    const more = value.length > shown.length ? ', …' : '';
    return `${value.length} item${value.length === 1 ? '' : 's'}: ${shown.join(', ')}${more}`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) return '(empty)';
    if (opts.depth >= MAX_DEPTH) return `${entries.length} fields`;
    const shown = entries
      .slice(0, OBJECT_SAMPLE)
      .map(([k, v]) => `${humanLabel(k)}: ${renderValue(v, deeper)}`);
    return shown.join('; ') + (entries.length > shown.length ? '; …' : '');
  }
  return String(value);
}

/** The schema's own field order — the order the tool's author wrote them in. */
function schemaOrder(inputSchema: Record<string, unknown> | undefined): string[] {
  const properties = inputSchema?.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return [];
  return Object.keys(properties as Record<string, unknown>);
}

function genericDetails(
  handle: ConfirmSubject,
  args: unknown,
  dataDir: string,
): ConfirmDetail[] {
  if (args === null || args === undefined) return [];
  if (typeof args !== 'object' || Array.isArray(args)) {
    return [
      { label: 'Argument', value: renderValue(args, { dataDir, bulk: false, depth: 0 }) },
    ];
  }
  const record = args as Record<string, unknown>;
  const bulk = new Set(handle.bulkArgs ?? []);
  const declared = schemaOrder(handle.inputSchema);
  // Schema order first, then anything the model sent that the schema does not
  // describe — surfaced rather than hidden, because an unexpected argument is
  // exactly what somebody approving a call would want to see.
  const order = [
    ...declared.filter((k) => k in record),
    ...Object.keys(record).filter((k) => !declared.includes(k)),
  ];
  return order
    .filter((k) => record[k] !== undefined)
    .map((k) => ({
      label: humanLabel(k),
      value: renderValue(record[k], { dataDir, bulk: bulk.has(k), depth: 0 }),
    }));
}

/** What `describeConfirm` needs of a tool — a handle, or anything shaped like one. */
export type ConfirmSubject = Pick<ToolHandle, 'name' | 'description'> &
  Partial<Pick<ToolHandle, 'inputSchema' | 'bulkArgs' | 'confirmSummary'>>;

/**
 * Describe a gated call to the person being asked to allow it (§7.3, §14.2).
 *
 * **The server writes every word of this.** The obvious-looking alternative —
 * let the model pass a sentence along with the call — hands the description of
 * an action to the party asking to perform it, and a model that garbles a path
 * garbles the sentence about it identically. What the server knows is the tool
 * and the arguments, so the server does the writing; the model's only
 * contribution is the values, rendered.
 */
export async function describeConfirm(
  handle: ConfirmSubject,
  args: unknown,
  ctx: {
    actor: string;
    dataDir: string;
    /** The run's abort: a summary stops looking when the run stops. */
    signal?: AbortSignal;
    /** `confirm_summary_lookup_s`, in ms; a test may lower it. */
    lookupMs?: number;
  },
): Promise<ConfirmDescription> {
  let picked: Picked | undefined;
  const lookupS = (ctx.lookupMs ?? CONFIRM_SUMMARY_LOOKUP_S * 1000) / 1000;
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(new Error(`no answer within ${lookupS}s`)),
    ctx.lookupMs ?? CONFIRM_SUMMARY_LOOKUP_S * 1000,
  );
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, limit.signal]) : limit.signal;
  try {
    // Awaited, because a summary may need a lookup (§35.3), and bounded,
    // because the question waits for it; a synchronous one reads as before.
    if (handle.confirmSummary) {
      const summary = handle.confirmSummary;
      const answer = await answeredBy(
        Promise.resolve().then(() => summary(args, { signal })),
        signal,
      );
      if (answer === NO_ANSWER) {
        l.warn(
          { tool: handle.name },
          'confirmSummary did not answer in time; describing generically',
        );
      } else {
        // Every property is read here, inside the try: a getter that throws is
        // a broken summary like any other.
        picked = pick(answer);
      }
    }
  } catch (e) {
    // A broken override must not take the dialog down with it: the generic
    // rendering is always available, and a call nobody can be asked about is a
    // call that silently denies.
    l.warn(
      { tool: handle.name, err: errMessage(e) },
      'confirmSummary failed; describing generically',
    );
  } finally {
    clearTimeout(timer);
  }
  const action = picked?.action ?? actionClause(handle);
  const lines = picked?.lines ?? genericDetails(handle, args, ctx.dataDir);
  // One door for the §27 rule. Whoever composed these lines — this module or a
  // tool's own override — a reference reaches no reader from here.
  const details = lines.map((d) => ({
    label: maskSecretRefs(d.label),
    value: maskSecretRefs(d.value),
  }));
  return {
    title: maskSecretRefs(`${ctx.actor} wants to ${action}`),
    details,
    text: details.length
      ? details.map((d) => `${d.label}: ${d.value}`).join('\n')
      : '(no arguments)',
    ...(picked && picked.basis !== undefined ? { basis: picked.basis } : {}),
    ...(picked?.refuse ? { refuse: picked.refuse } : {}),
  };
}
