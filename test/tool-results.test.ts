import { readFileSync } from 'node:fs';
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
 * failure the model gets no instructions for. Scoped to the files this
 * package swept; a later package widens it to all of src/tools/ and
 * src/chat/forms.ts.
 */
export function literalsWithoutMessage(file: string, source?: string): string[] {
  const text = source ?? readFileSync(join(root, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const bad: string[] = [];
  const keyOf = (p: ts.ObjectLiteralElementLike): string | null =>
    p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
  const visit = (n: ts.Node): void => {
    if (ts.isObjectLiteralExpression(n)) {
      const keys = n.properties.map(keyOf);
      if (keys.includes('error') && !keys.includes('message')) {
        bad.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return bad;
}

export const OWNED_FILES = [
  'src/tools/paged.ts',
  'src/tools/skills.ts',
  'src/tools/mcp/serve.ts',
  ...[
    'memory',
    'docs',
    'web-query',
    'weather',
    'events',
    'time',
    'usage',
    'history',
    'project',
    'watch',
    'embeds',
    'files',
    'print/tools',
  ].map((f) => `src/tools/integrations/${f}.ts`),
];

describe('error results carry a message (§35.4.1)', () => {
  it('has no {error} object literal without a message in the swept files', () => {
    expect(OWNED_FILES.flatMap((f) => literalsWithoutMessage(f))).toEqual([]);
  });

  it('detects a literal that lacks one', () => {
    // The detector is the guard; prove it fires on the shape it forbids.
    expect(literalsWithoutMessage('x.ts', "const a = { error: 'x' };")).toEqual(['x.ts:1']);
    expect(literalsWithoutMessage('x.ts', "const a = { error: 'x', message: 'y' };")).toEqual(
      [],
    );
  });

  it('retires bad_args from the swept files', () => {
    for (const f of OWNED_FILES)
      expect(readFileSync(join(root, f), 'utf8')).not.toContain('bad_args');
  });
});
