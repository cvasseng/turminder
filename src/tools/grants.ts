import { errMessage, UserFacingError } from '../core/errors.js';
import { log } from '../core/logger.js';
import { nowIso } from '../core/time.js';
import { writeGrants, type Config } from '../core/config.js';
import type { GrantLevel, GrantRecord } from '../core/config-schemas.js';
import type { DataHome } from '../core/datadir.js';
import { globMatch } from '../core/glob.js';
import type { Grants } from './dispatcher.js';
import type { ToolHandle } from './types.js';

const l = log('grants');

/** `GrantStore.add`'s refusal when the file is there but does not load (§35.1.2). */
export interface GrantsUnreadable {
  error: 'grants_unreadable';
  message: string;
}

/**
 * One entry of a grant list. A bare string is a pattern from `chat.tools`, a
 * handler's frontmatter or a hand-written list; the object form is a
 * `grants.yaml` record, whose `source` is part of what it matches (§35.2.1).
 */
export type GrantPattern = string | { pattern: string; source?: string };

/**
 * What a grant is matched against: a tool's identity, `(source, name)`.
 * `external` is set on the handles an external MCP server serves (connect.ts)
 * and on nothing else, so a hand-built handle counts as bundled.
 */
export type GrantSubject = Pick<ToolHandle, 'name' | 'source' | 'external'>;

/** `*` and `?` are the glob syntax (core/glob.ts); anything else is literal. */
const GLOB_CHARS = /[*?]/;

/**
 * The one matcher (§35.2.1), used by the dispatcher, `matchAccess`, handler
 * approval and the frozen-call checks.
 *
 * A bundled tool is globbed by name, as it always was. An external tool keeps
 * the bare name its server gives it (§21.2), and a bare name says nothing
 * about who serves it — `create_issue` could be anyone's. So a pattern
 * reaches an external tool only by naming its server (`github.*`), by being a
 * `grants.yaml` record for that very server, or by being exactly its name with
 * no glob and no record behind it (a hand-written list naming one tool).
 * `memory.*`, `*` and `*search*` therefore never reach one, and a record for
 * one server never covers another server's tool of the same name.
 */
export function grantMatches(
  pattern: string,
  recordSource: string | undefined,
  tool: GrantSubject,
): boolean {
  if (!tool.external) return globMatch(pattern, tool.name);
  const prefix = `${tool.source}.`;
  if (pattern.startsWith(prefix) && globMatch(pattern.slice(prefix.length), tool.name)) {
    return true;
  }
  if (recordSource !== undefined) {
    // An earlier writer joined the servers of one approval with commas
    // (`pricefeed, github`); such a record is read as that list (§35.2.1).
    const sources = recordSource.split(',').map((s) => s.trim());
    return sources.includes(tool.source) && globMatch(pattern, tool.name);
  }
  return !GLOB_CHARS.test(pattern) && pattern === tool.name;
}

/** Does any entry of a grant list reach this tool? */
export function grantsCover(
  patterns: readonly GrantPattern[] | undefined,
  tool: GrantSubject,
): boolean {
  return (patterns ?? []).some((p) =>
    typeof p === 'string'
      ? grantMatches(p, undefined, tool)
      : grantMatches(p.pattern, p.source, tool),
  );
}

export interface GrantInput {
  pattern: string;
  level: GrantLevel;
  reason?: string;
  source?: string;
}

/**
 * Runtime tool access (App. F.7). The configured `chat.tools` set covers what
 * ships; this covers what the user said yes to afterwards — the tools of an MCP
 * server they installed, most of the time.
 *
 * It is a separate store rather than an edit to `chat.tools` for two reasons:
 * the record keeps why and when, and the file is carved out of `config.write`,
 * so the only way into it is a human submitting a form. An agent that can grant
 * itself a capability has not been granted anything.
 */
export class GrantStore {
  constructor(
    private readonly home: DataHome,
    /** Read at call time: a grant must take effect without a restart. */
    private readonly config: Config,
  ) {}

  records(): GrantRecord[] {
    try {
      return this.config.grants().grants;
    } catch (e) {
      // A hand-edited grants.yaml with a typo must not take chat down; it just
      // means the runtime grants are ignored until it is fixed.
      l.error({ err: (e as Error).message }, 'config/grants.yaml is unusable; ignoring it');
      return [];
    }
  }

  /**
   * Additional patterns for a dispatcher, on top of the configured set. A
   * record with a `source` travels with it, because the source is half of
   * what it matches (§35.2.1); one without stays a plain pattern.
   */
  patterns(): Grants {
    const records = this.records();
    const entry = (g: GrantRecord): GrantPattern =>
      g.source !== undefined ? { pattern: g.pattern, source: g.source } : g.pattern;
    return {
      tools: records.filter((g) => g.level === 'tools').map(entry),
      confirm: records.filter((g) => g.level === 'confirm').map(entry),
    };
  }

  /** The configured grant plus everything granted since, ready for a run. */
  merged(base: Grants): Grants {
    const extra = this.patterns();
    return {
      tools: [...(base.tools ?? []), ...(extra.tools ?? [])],
      confirm: [...(base.confirm ?? []), ...(extra.confirm ?? [])],
    };
  }

  /** Whether a tool is already reachable under `base` plus the records. */
  covers(base: Grants, tool: GrantSubject): GrantLevel | null {
    const merged = this.merged(base);
    if (grantsCover(merged.confirm, tool)) return 'confirm';
    if (grantsCover(merged.tools, tool)) return 'tools';
    return null;
  }

  /**
   * Record grants and commit. Re-granting the same pattern for the same
   * source replaces it, so changing your mind about the level is one submit
   * rather than two files. The source is part of the key: two servers may
   * serve a tool of the same bare name, and approving one must not revoke the
   * other (§35.2.1).
   *
   * A file that exists and does not load is refused, not rewritten (§35.1.2):
   * `records()` reads it as empty, so writing on top of that would replace
   * every grant the user ever approved with this one.
   */
  add(inputs: GrantInput[], message: string): GrantRecord[] | GrantsUnreadable {
    let existing: GrantRecord[];
    try {
      existing = this.config.grants().grants;
    } catch (e) {
      const reason =
        e instanceof UserFacingError && e.detail ? `${e.message}: ${e.detail}` : errMessage(e);
      l.error({ err: reason }, 'config/grants.yaml is unusable; refusing to overwrite it');
      return {
        error: 'grants_unreadable',
        message: `config/grants.yaml exists but cannot be read (${reason}). Nothing was recorded: fix or revert that file first, then ask again.`,
      };
    }
    const key = (pattern: string, source: string | undefined) =>
      `${source ?? ''}\u0000${pattern}`;
    const replacing = new Set(inputs.map((i) => key(i.pattern, i.source)));
    const added: GrantRecord[] = inputs.map((input) => ({
      pattern: input.pattern,
      level: input.level,
      granted_at: nowIso(),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.source ? { source: input.source } : {}),
    }));
    const grants = [
      ...existing.filter((g) => !replacing.has(key(g.pattern, g.source))),
      ...added,
    ];
    writeGrants(this.home, { grants }, message);
    this.config.reload();
    return added;
  }
}
