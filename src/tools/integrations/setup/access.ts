import { log } from '../../../core/logger.js';
import type { GrantLevel } from '../../../core/config-schemas.js';
import { agentWords, type FieldSpec, type FormOutcome } from '../../../chat/forms.js';
import type { Grants } from '../../dispatcher.js';
import { grantMatches, grantsCover, type GrantInput, type GrantStore } from '../../grants.js';
import type { ToolHandle } from '../../types.js';

const l = log('tool:setup');

/** How the form's answer maps onto the three grant levels (App. F.7). */
export const LEVEL_CHOICES: Record<string, GrantLevel> = {
  'Yes — let it use these on its own': 'tools',
  'Yes, but ask me before each call': 'confirm',
};

/** *Ask me each time* — the form's default (§35.2.4). */
const CONFIRM_CHOICE = 'Yes, but ask me before each call';

/** How a tool's current level reads in the form's listing. */
const LEVEL_LABEL: Record<GrantLevel, string> = {
  tools: 'on its own',
  confirm: 'asks first',
};

export interface AccessRequest {
  /** Globs or exact names, as the agent asked for them. */
  patterns: string[];
  /** What the agent says it needs them for. Shown to the user verbatim. */
  reason: string;
  /** What these tools are, in the agent's words. Shown under the title. */
  description?: string;
}

export interface MatchedAccess {
  /** Tools that exist, are not yet reachable, and match what was asked for. */
  missing: ToolHandle[];
  /**
   * Tools that match and are reachable only through `grants.yaml`, with the
   * level they have now. Offered again rather than refused (§35.2.4): the
   * form is how a level is changed, and the submit replaces their records.
   */
  regrant: { handle: ToolHandle; level: GrantLevel }[];
  /** Tools reachable through the configured grant — nothing to do for these. */
  already: { name: string; level: GrantLevel }[];
  /** Patterns that matched nothing at all in this process. */
  unmatched: string[];
}

/**
 * Work out what a request actually amounts to. A tool that does not exist
 * cannot be granted, and saying so is the difference between the agent trying
 * something else and the agent asking again forever.
 *
 * Patterns resolve with `grantMatches` (§35.2.1), the matcher the dispatcher
 * enforces with — so `["<server>.*"]`, the form every install hint uses,
 * names exactly that server's tools, whatever bare names it gives them.
 */
export function matchAccess(
  request: AccessRequest,
  available: readonly ToolHandle[],
  base: Grants,
  grants: GrantStore,
): MatchedAccess {
  const missing = new Map<ToolHandle, ToolHandle>();
  const regrant = new Map<ToolHandle, GrantLevel>();
  const already: { name: string; level: GrantLevel }[] = [];
  const unmatched: string[] = [];

  for (const pattern of request.patterns) {
    const hits = available.filter((t) => grantMatches(pattern, undefined, t));
    if (!hits.length) {
      unmatched.push(pattern);
      continue;
    }
    for (const handle of hits) {
      // The configured grant is the user's settings file, not a record this
      // form can rewrite: a tool it covers is simply already there.
      const configured = grantsCover(base.confirm, handle)
        ? 'confirm'
        : grantsCover(base.tools, handle)
          ? 'tools'
          : null;
      if (configured) {
        if (!already.some((a) => a.name === handle.name)) {
          already.push({ name: handle.name, level: configured });
        }
        continue;
      }
      const recorded = grants.covers({}, handle);
      if (recorded) regrant.set(handle, recorded);
      else missing.set(handle, handle);
    }
  }
  return {
    missing: [...missing.values()],
    regrant: [...regrant].map(([handle, level]) => ({ handle, level })),
    already,
    unmatched,
  };
}

/** Everything the form offers: what is missing, then what changes level. */
export function offered(matched: MatchedAccess): ToolHandle[] {
  return [...matched.missing, ...matched.regrant.map((r) => r.handle)];
}

/**
 * The form the user answers. Everything they need to decide is on it: which
 * tools, where they came from, what each one does, and why the assistant wants
 * them — because "grant access to github.*" is not a question anyone can
 * answer well.
 */
export function accessForm(
  request: AccessRequest,
  missing: ToolHandle[],
  current: ReadonlyMap<ToolHandle, GrantLevel> = new Map(),
): {
  title: string;
  description: string;
  fields: FieldSpec[];
} {
  const sources = [...new Set(missing.map((t) => t.source))];
  const subject =
    sources.length === 1
      ? `${sources[0]} (${missing.length} tool${missing.length === 1 ? '' : 's'})`
      : `${missing.length} tools from ${sources.length} sources`;

  const listing = missing
    .map((t) => {
      const level = current.get(t);
      const now = level ? ` (now: ${LEVEL_LABEL[level]})` : '';
      return `• ${t.name}${now} — ${firstSentence(t.description)}`;
    })
    .join('\n');

  return {
    title: `Let the assistant use ${subject}?`,
    // The agent's words as one line each, which they cannot break out of
    // (§14.2 item 6).
    description:
      `${request.description ? `It describes them as: ${agentWords(request.description)}\n\n` : ''}` +
      `It wants these for: ${agentWords(request.reason)}\n\n${listing}\n\n` +
      'Approving records this in config/grants.yaml, which you can edit or revert like any other config.',
    fields: [
      {
        name: 'decision',
        label: 'Enable these tools',
        type: 'select',
        options: Object.keys(LEVEL_CHOICES),
        // The cautious answer is the default (§35.2.4): a form submitted
        // without reading it should not hand over unattended use.
        value: CONFIRM_CHOICE,
      },
    ],
  };
}

/** One sentence is enough to judge a tool by; a paragraph is not readable in a list. */
function firstSentence(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  const stop = trimmed.search(/\.\s|\.$/);
  const sentence = stop > 0 ? trimmed.slice(0, stop + 1) : trimmed;
  return sentence.length > 160 ? `${sentence.slice(0, 157)}…` : sentence;
}

/**
 * What an approval writes (§35.2.4): one record per concrete tool the user
 * saw, with its `source`. Globs are expanded here and never written, as
 * handler approval already does — `github.*` approved today must not grow to
 * cover a tool the server adds next month, and a bare name with its source is
 * the only record that cannot reach another server's tool of the same name.
 */
export function recordsFor(
  tools: readonly ToolHandle[],
  level: GrantLevel,
  reason: string,
): GrantInput[] {
  return tools.map((t) => ({ pattern: t.name, level, reason, source: t.source }));
}

export function accessResult(
  outcome: FormOutcome,
  matched: MatchedAccess,
  granted: { level: GrantLevel; patterns: string[]; callable: string[] } | null,
): Record<string, unknown> {
  if (!granted) {
    return {
      granted: false,
      reason: outcome.submitted ? 'declined' : outcome.reason,
      message:
        !outcome.submitted && outcome.reason === 'no_form_surface'
          ? outcome.message
          : 'The user did not grant this. Say what you cannot do because of it, and do not ask again unprompted.',
    };
  }
  l.info({ patterns: granted.patterns, level: granted.level }, 'tool access granted');
  return {
    granted: true,
    level: granted.level,
    patterns: granted.patterns,
    tools: granted.callable,
    ...(matched.already.length ? { already_had: matched.already.map((a) => a.name) } : {}),
    message:
      granted.level === 'confirm'
        ? 'You can call these now; each call asks the user first.'
        : 'You can call these now, on your next turn.',
  };
}
