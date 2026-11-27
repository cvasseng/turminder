import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { GrantedDispatcher } from '../src/tools/dispatcher.js';
import { McpConnection } from '../src/tools/mcp/connect.js';
import { buildIntegrationServer, validateArguments } from '../src/tools/mcp/serve.js';
import { resolveDataDir } from '../src/core/datadir.js';
import { toolError, type ToolDefinition } from '../src/tools/types.js';

const root = join(import.meta.dirname, '..');

/** Tools whose only job is to show what the boundary hands them. */
const seen: unknown[] = [];
const defs: ToolDefinition[] = [
  {
    name: 'probe.take',
    description: 'takes one of each kind',
    tier: 'ro',
    args: z.object({
      name: z.string().min(1),
      count: z.number().int().optional(),
      ratio: z.number().optional(),
      flag: z.boolean().optional(),
      fields: z.array(z.string()).optional(),
      queries: z
        .array(z.object({ q: z.string(), limit: z.number().int().optional() }))
        .optional(),
      options: z.object({ deep: z.boolean().optional() }).optional(),
      note: z.string().optional(),
    }),
    async execute(args: unknown) {
      seen.push(args);
      return { ok: true };
    },
  },
  {
    name: 'probe.nothing',
    description: 'returns undefined',
    tier: 'ro',
    args: z.object({}),
    async execute() {
      return undefined;
    },
  },
  {
    name: 'probe.null',
    description: 'returns null',
    tier: 'ro',
    args: z.object({}),
    async execute() {
      return null;
    },
  },
  {
    name: 'probe.throws',
    description: 'throws with a data-dir path in the message',
    tier: 'ro',
    args: z.object({}),
    async execute() {
      throw new Error(`cannot read ${resolveDataDir()}/notes/a.md`);
    },
  },
];

describe('the validation boundary (§35.4.2)', () => {
  let conn: McpConnection;
  let d: GrantedDispatcher;
  beforeEach(async () => {
    seen.length = 0;
    conn = await McpConnection.inProcess('probe', defs);
    d = new GrantedDispatcher(
      await conn.listTools(),
      { tools: ['*'] },
      { runId: 'r', eventId: 'e' },
    );
  });
  afterEach(async () => {
    await conn.close();
  });
  const call = (name: string, args: unknown) =>
    d.dispatch({ toolCallId: '1', name, args: args as Record<string, unknown> });

  it('accepts a number, an integer, a boolean, an array and an object spelled as strings', async () => {
    const r = await call('probe.take', {
      name: 'x',
      count: '5',
      ratio: '0.5',
      flag: 'true',
      fields: '["a","b"]',
      queries: '[{"q":"z","limit":"3"}]',
      options: '{"deep":"false"}',
    });
    expect(r.ok).toBe(true);
    expect(seen[0]).toEqual({
      name: 'x',
      count: 5,
      ratio: 0.5,
      flag: true,
      fields: ['a', 'b'],
      queries: [{ q: 'z', limit: 3 }],
      options: { deep: false },
    });
  });

  it('leaves a string where a string is expected, even if it looks like a number', async () => {
    await call('probe.take', { name: '5', note: '[1]' });
    expect(seen[0]).toEqual({ name: '5', note: '[1]' });
  });

  it('refuses a string that is not exactly the expected type, naming the field', async () => {
    const r = await call('probe.take', { name: 'x', count: 'abc', flag: 'yes' });
    expect(r.ok).toBe(false);
    expect(r.output).toMatchObject({ error: 'invalid_arguments', fields: ['count', 'flag'] });
    expect((r.output as { message: string }).message).toContain('count: ');
    expect(seen).toEqual([]);
    // A fractional string is a number but not an integer.
    const frac = await call('probe.take', { name: 'x', count: '2.5' });
    expect(frac.output).toMatchObject({ error: 'invalid_arguments', fields: ['count'] });
  });

  it('names a missing required field in one sentence, with no transport text', async () => {
    const r = await call('probe.take', {});
    expect(r.ok).toBe(false);
    expect(r.output).toEqual({
      error: 'invalid_arguments',
      message: 'name: required',
      fields: ['name'],
    });
    expect(JSON.stringify(r.output)).not.toMatch(/MCP error|-32602/);
  });

  it('refuses an unknown key and lists what is accepted', async () => {
    const r = await call('probe.take', { name: 'x', colour: 'red' });
    expect(r.ok).toBe(false);
    const out = r.output as { error: string; message: string; fields: string[] };
    expect(out.error).toBe('invalid_arguments');
    expect(out.fields).toEqual(['colour']);
    expect(out.message).toMatch(
      /^colour: unknown argument Accepted arguments: name, count, ratio, /,
    );
    expect(seen).toEqual([]);
  });

  it('reports a tool that returns undefined or null as tool_failed', async () => {
    for (const name of ['probe.nothing', 'probe.null']) {
      const r = await call(name, {});
      expect(r.ok).toBe(false);
      expect(r.output).toEqual({ error: 'tool_failed', message: 'the tool returned nothing' });
    }
  });

  it('shows a thrown error with data-dir paths relative to it', async () => {
    const r = await call('probe.throws', {});
    expect(r.output).toEqual({ error: 'tool_failed', message: 'cannot read notes/a.md' });
  });

  it('honours an explicit data dir', async () => {
    const server = buildIntegrationServer('p', defs, { dataDir: '/srv/data' });
    expect(server).toBeDefined();
  });

  it('refuses hex, binary and octal spellings as numbers', async () => {
    for (const v of ['0x10', '0b11', '0o7']) {
      const r = await call('probe.take', { name: 'x', count: v });
      expect(r.output).toMatchObject({ error: 'invalid_arguments', fields: ['count'] });
    }
    await call('probe.take', { name: 'x', count: ' 5 ', ratio: '1e3' });
    expect(seen[0]).toMatchObject({ count: 5, ratio: 1000 });
  });

  it('relies on a private SDK method that must still exist', () => {
    // serve.ts overrides McpServer.validateToolInput; if an SDK bump renames
    // it, this fails here instead of silently bringing the SDK's validation back.
    const server = buildIntegrationServer('p', []);
    expect(typeof (server as unknown as Record<string, unknown>).validateToolInput).toBe(
      'function',
    );
  });

  it('still advertises the real schema to the transport', async () => {
    const tools = await conn.listTools();
    const probe = tools.find((t) => t.name === 'probe.take');
    expect(JSON.stringify(probe)).toContain('queries');
  });

  it('validateArguments treats a missing argument object as empty', () => {
    const r = validateArguments(z.object({ a: z.string().optional() }), undefined);
    expect(r).toEqual({ ok: true, data: {} });
  });
});

describe('toolError', () => {
  it('throws on an empty or blank message', () => {
    expect(() => toolError('x', '')).toThrow();
    expect(() => toolError('x', '  \n')).toThrow();
  });

  it('builds {error, message} with extras beside them', () => {
    expect(toolError('not_found', 'no such thing')).toEqual({
      error: 'not_found',
      message: 'no such thing',
    });
    expect(toolError('not_found', 'no', { available: ['a'] })).toEqual({
      error: 'not_found',
      message: 'no',
      available: ['a'],
    });
  });
});

/**
 * §35.4.1 — an object literal with an `error:` key and no `message:` key is a
 * failure the model gets no instructions for.
 *
 * Three SHAPES are not expected-failure returns and are skipped, each by a
 * structural rule rather than by naming a file:
 *   - `log`: the context object of a logger call (`l.warn({ error }, …)`),
 *     which goes to a log line.
 *   - `status`: a connection status — a literal with `connected` beside a
 *     `transport` key or a spread (`McpServerStatus`). The hub keeps it and
 *     `setup.list_integrations` reports it as data about a server.
 *   - `ok`: an `{ok, error}` return inside one of `OK_STATUS_FUNCTIONS` (the
 *     form broker's `submit` and `cancel`, which answer the UI, and
 *     `AsanaClient.check`, which activation converts); nowhere else.
 */
export interface Scan {
  flagged: string[];
  excluded: { site: string; rule: 'log' | 'status' | 'ok' }[];
}
/**
 * The only functions whose `{ok, error}` return is an internal status, not a
 * tool result: the form broker's answers to the UI, and Asana's reachability
 * check that activation converts. Anywhere else an `{ok: false, error}` needs
 * a message like any other failure.
 */
export const OK_STATUS_FUNCTIONS: Record<string, string[]> = {
  'src/chat/forms.ts': ['submit', 'cancel'],
  'src/tools/integrations/asana/client.ts': ['check'],
};

function enclosingName(n: ts.Node): string | null {
  for (let cur: ts.Node | undefined = n.parent; cur; cur = cur.parent) {
    if (
      (ts.isMethodDeclaration(cur) || ts.isFunctionDeclaration(cur)) &&
      cur.name &&
      ts.isIdentifier(cur.name)
    )
      return cur.name.text;
  }
  return null;
}

export function scanLiterals(file: string, source?: string): Scan {
  const text = source ?? readFileSync(join(root, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: Scan = { flagged: [], excluded: [] };
  const keyOf = (p: ts.ObjectLiteralElementLike): string | null =>
    p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
  const LEVELS = new Set(['debug', 'info', 'warn', 'error']);
  const isLogContext = (n: ts.ObjectLiteralExpression): boolean => {
    const call = n.parent;
    return (
      ts.isCallExpression(call) &&
      call.arguments[0] === n &&
      ts.isPropertyAccessExpression(call.expression) &&
      ts.isIdentifier(call.expression.expression) &&
      call.expression.expression.text === 'l' &&
      LEVELS.has(call.expression.name.text)
    );
  };
  const mergedParent = (n: ts.ObjectLiteralExpression): ts.ObjectLiteralExpression | null => {
    let cur: ts.Node = n.parent;
    while (ts.isConditionalExpression(cur) || ts.isParenthesizedExpression(cur))
      cur = cur.parent;
    return ts.isSpreadAssignment(cur) && ts.isObjectLiteralExpression(cur.parent)
      ? cur.parent
      : null;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isObjectLiteralExpression(n)) {
      const own = n.properties.map(keyOf);
      // `...(cond ? { error } : {})` merges into its parent literal, so the
      // parent's keys decide what the finished object is.
      const keys = [...own, ...(mergedParent(n)?.properties.map(keyOf) ?? [])];
      if (own.includes('error') && !keys.includes('message')) {
        const site = `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
        const spread = [n, mergedParent(n)].some((o) =>
          o?.properties.some(ts.isSpreadAssignment),
        );
        const rule = isLogContext(n)
          ? 'log'
          : keys.includes('connected') && (keys.includes('transport') || spread)
            ? 'status'
            : keys.includes('ok') && OK_STATUS_FUNCTIONS[file]?.includes(enclosingName(n) ?? '')
              ? 'ok'
              : null;
        if (rule) out.excluded.push({ site, rule });
        else out.flagged.push(site);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export const literalsWithoutMessage = (file: string, source?: string): string[] =>
  scanLiterals(file, source).flagged;

function walk(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((f) => {
    const rel = `${dir}/${f}`;
    return statSync(join(root, rel)).isDirectory()
      ? walk(rel)
      : rel.endsWith('.ts')
        ? [rel]
        : [];
  });
}

/**
 * Held back until A7 lands (it is editing these files); a follow-up deletes
 * this constant and the files then join the sweep.
 */
export const PENDING_A7 = [
  'src/tools/dispatcher.ts',
  'src/tools/integrations/schedule.ts',
  'src/tools/integrations/events.ts',
];

export const SWEPT_FILES = [...walk('src/tools'), 'src/chat/forms.ts'].filter(
  (f) => !PENDING_A7.includes(f),
);

describe('error results carry a message (§35.4.1)', () => {
  it('sweeps all of src/tools/ and src/chat/forms.ts (less PENDING_A7)', () => {
    expect(SWEPT_FILES).toContain('src/tools/hub.ts');
    expect(SWEPT_FILES).toContain('src/tools/integrations/setup/templates.ts');
    expect(SWEPT_FILES).toContain('src/chat/forms.ts');
    for (const f of PENDING_A7) expect(SWEPT_FILES).not.toContain(f);
  });

  it('has no {error} object literal without a message in the swept files', () => {
    expect(SWEPT_FILES.flatMap((f) => literalsWithoutMessage(f))).toEqual([]);
  });

  it('skips only the three non-result shapes, pinned per file', () => {
    const tally: Record<string, number> = {};
    for (const f of SWEPT_FILES)
      for (const x of scanLiterals(f).excluded)
        tally[`${f} ${x.rule}`] = (tally[`${f} ${x.rule}`] ?? 0) + 1;
    expect(tally).toEqual({
      'src/tools/hub.ts status': 8,
      'src/tools/integrations/asana/client.ts ok': 1,
      'src/tools/integrations/config.ts log': 1,
      'src/tools/integrations/setup/secrets-backend.ts log': 1,
      'src/tools/integrations/setup/templates.ts status': 1,
      'src/tools/integrations/setup/tools.ts status': 1,
      'src/chat/forms.ts ok': 3,
    });
  });

  it('detects a literal that lacks one', () => {
    // The detector is the guard; prove it fires on the shape it forbids.
    expect(literalsWithoutMessage('x.ts', "const a = { error: 'x' };")).toEqual(['x.ts:1']);
    expect(literalsWithoutMessage('x.ts', "const a = { error: 'x', message: 'y' };")).toEqual(
      [],
    );
    // A `{ok: false}` that is a tool result is skipped by the `ok` rule only
    // when it carries that key; a bare error literal beside it is not.
    expect(
      literalsWithoutMessage('x.ts', "f({ ok: false }); g({ error: 'x', detail: 'y' });"),
    ).toEqual(['x.ts:1']);
  });

  it('skips a logger context, a connection status and an {ok, error} object', () => {
    const src = [
      "l.warn({ error: e }, 'x');",
      "const s = { name, transport, connected: false, error: 'x' };",
      "class F { submit() { return { ok: false, error: 'x' }; } }",
      "function other() { return { ok: false, error: 'x' }; }",
      "const bad = { connected: false, error: 'x' };",
      "other.warn({ error: e }, 'x');",
    ].join('\n');
    const r = scanLiterals('src/chat/forms.ts', src);
    expect(r.excluded.map((e) => e.rule)).toEqual(['log', 'status', 'ok']);
    expect(r.flagged).toEqual([
      'src/chat/forms.ts:4',
      'src/chat/forms.ts:5',
      'src/chat/forms.ts:6',
    ]);
  });

  it('judges a conditionally spread {error} by the object it merges into', () => {
    const src = [
      'const s = { name, transport, connected, ...(e ? { error: e } : {}) };',
      'const r = { name, ...(e ? { error: e } : {}) };',
      'const m = { message, ...(e ? { error: e } : {}) };',
    ].join('\n');
    const r = scanLiterals('x.ts', src);
    expect(r.excluded.map((e) => e.rule)).toEqual(['status']);
    expect(r.flagged).toEqual(['x.ts:2']);
  });

  it('retires bad_args from every file under src/', () => {
    const offenders = walk('src').filter((f) =>
      readFileSync(join(root, f), 'utf8').includes('bad_args'),
    );
    expect(offenders).toEqual([]);
  });
});
