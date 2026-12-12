import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveDataDir } from '../../core/datadir.js';
import { errMessage } from '../../core/errors.js';
import { META_KEY, toolError, type ToolContext, type ToolDefinition } from '../types.js';

function contextFromMeta(meta: unknown, signal?: AbortSignal): ToolContext {
  const raw = (meta as Record<string, unknown> | undefined)?.[META_KEY] as
    Record<string, unknown> | undefined;
  return {
    runId: typeof raw?.run_id === 'string' ? raw.run_id : null,
    eventId: typeof raw?.event_id === 'string' ? raw.event_id : null,
    conversationId: typeof raw?.conversation_id === 'string' ? raw.conversation_id : null,
    handlerName: typeof raw?.handler_name === 'string' ? raw.handler_name : null,
    ...(typeof raw?.run_window === 'number' && raw.run_window > 0
      ? { runWindow: raw.run_window }
      : {}),
    ...runImagesFrom(raw?.run_images),
    // Only a well-formed mark counts as an approval (§35.3): anything else in
    // that slot is not one, and a tool that reads it fails closed.
    ...(isConfirmedMark(raw?.confirmed)
      ? {
          confirmed:
            raw.confirmed.basis === undefined || raw.confirmed.basis === null
              ? {}
              : { basis: raw.confirmed.basis },
        }
      : {}),
    // The request's own signal, aborted when the caller cancels or times out
    // the call (§19.1) — never something a caller can put in `_meta`.
    ...(signal ? { signal } : {}),
  };
}

/**
 * What the calling run can see (§26.4). Only a well-formed value counts:
 * anything else is no run's eye, and `files.view_image` then shows nothing.
 */
function runImagesFrom(value: unknown): { runImages?: { vision: boolean; shown: number } } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const { vision, shown } = value as { vision?: unknown; shown?: unknown };
  if (typeof vision !== 'boolean' || typeof shown !== 'number' || !(shown >= 0)) return {};
  return { runImages: { vision, shown } };
}

function isConfirmedMark(value: unknown): value is { basis?: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Decimal notation only: `Number()` alone would also take 0x10, 0b11 and 0o7. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

type Kind = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'other';

interface ZodDef {
  type?: string;
  innerType?: z.ZodTypeAny;
  in?: z.ZodTypeAny;
  options?: z.ZodTypeAny[];
  element?: z.ZodTypeAny;
  shape?: Record<string, z.ZodTypeAny>;
  valueType?: z.ZodTypeAny;
  getter?: () => z.ZodTypeAny;
}

function defOf(schema: z.ZodTypeAny): ZodDef {
  return ((schema as unknown as { _zod?: { def?: ZodDef } })._zod?.def ?? {}) as ZodDef;
}

/** What types a schema accepts, looking through optional/default/pipe wrappers. */
function kindsOf(schema: z.ZodTypeAny, out = new Set<Kind>()): Set<Kind> {
  const d = defOf(schema);
  switch (d.type) {
    case 'string':
    case 'enum':
    case 'literal':
    case 'template_literal':
      out.add('string');
      break;
    case 'number':
    case 'int':
      out.add('number');
      break;
    case 'boolean':
      out.add('boolean');
      break;
    case 'array':
    case 'tuple':
      out.add('array');
      break;
    case 'object':
    case 'record':
      out.add('object');
      break;
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      if (d.innerType) kindsOf(d.innerType, out);
      break;
    case 'pipe':
      if (d.in) kindsOf(d.in, out);
      break;
    case 'union':
      for (const o of d.options ?? []) kindsOf(o, out);
      break;
    case 'lazy':
      if (d.getter) kindsOf(d.getter(), out);
      break;
    default:
      out.add('other');
  }
  return out;
}

/** The first schema under the wrappers that has the wanted structure. */
function unwrap(schema: z.ZodTypeAny, type: 'array' | 'object' | 'record'): ZodDef | undefined {
  const d = defOf(schema);
  if (d.type === type) return d;
  if (d.innerType) return unwrap(d.innerType, type);
  if (d.in) return unwrap(d.in, type);
  if (d.options) {
    for (const o of d.options) {
      const found = unwrap(o, type);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Coercion before validation (§35.4.2): a string is replaced by the number,
 * boolean, array or object it spells only where the schema expects that type
 * and the string parses to exactly that. Nothing else is touched.
 */
function coerce(schema: z.ZodTypeAny, value: unknown): unknown {
  const kinds = kindsOf(schema);
  let v = value;
  if (typeof v === 'string' && !kinds.has('string') && !kinds.has('other')) {
    const t = v.trim();
    if (kinds.has('number') && t !== '' && DECIMAL.test(t)) {
      v = Number(t);
    } else if (kinds.has('boolean') && (t === 'true' || t === 'false')) {
      v = t === 'true';
    } else if (kinds.has('array') || kinds.has('object')) {
      try {
        const parsed: unknown = JSON.parse(t);
        const isArr = Array.isArray(parsed);
        const isObj = typeof parsed === 'object' && parsed !== null && !isArr;
        if ((isArr && kinds.has('array')) || (isObj && kinds.has('object'))) v = parsed;
      } catch {
        /* not JSON; validation will say what was expected */
      }
    }
  }
  if (Array.isArray(v)) {
    const el = unwrap(schema, 'array')?.element;
    if (el) return v.map((x) => coerce(el, x));
  } else if (typeof v === 'object' && v !== null) {
    const obj = unwrap(schema, 'object');
    if (obj?.shape) {
      const shape = obj.shape;
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, shape[k] ? coerce(shape[k], x) : x]),
      );
    }
    const rec = unwrap(schema, 'record');
    if (rec?.valueType) {
      const vt = rec.valueType;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, coerce(vt, x)]));
    }
  }
  return v;
}

function atPath(path: PropertyKey[]): string {
  return path.length ? path.map(String).join('.') : '(root)';
}

/**
 * The one validation boundary for a bundled tool (§35.4.2): coerce, refuse
 * unknown keys, then the tool's own schema. The transport's pre-validation is
 * switched off (see `buildIntegrationServer`), so this is all a model sees.
 */
export function validateArguments(
  schema: z.ZodType,
  raw: unknown,
): { ok: true; data: unknown } | { ok: false; failure: ReturnType<typeof toolError> } {
  const args = raw ?? {};
  const coerced = coerce(schema as z.ZodTypeAny, args);
  const problems: { path: string; text: string }[] = [];
  let accepted: string[] = [];
  if (schema instanceof z.ZodObject) {
    accepted = Object.keys(schema.shape);
    if (typeof coerced === 'object' && coerced !== null && !Array.isArray(coerced)) {
      for (const key of Object.keys(coerced)) {
        if (!accepted.includes(key)) problems.push({ path: key, text: 'unknown argument' });
      }
    }
  }
  const parsed = schema.safeParse(coerced);
  if (!parsed.success) {
    for (const i of parsed.error.issues) {
      problems.push({
        path: atPath(i.path),
        text: /received undefined/.test(i.message) ? 'required' : i.message,
      });
    }
  }
  if (problems.length === 0 && parsed.success) return { ok: true, data: parsed.data };
  const unknownKey = problems.some((p) => p.text === 'unknown argument');
  const message =
    problems.map((p) => `${p.path}: ${p.text}`).join('; ') +
    (unknownKey ? ` Accepted arguments: ${accepted.join(', ') || '(none)'}.` : '');
  return {
    ok: false,
    failure: toolError('invalid_arguments', message, { fields: problems.map((p) => p.path) }),
  };
}

/**
 * Wraps a set of bundled tools as a real MCP server (§11.1). The point is not
 * ceremony: an integration built this way can be lifted out into a standalone
 * server process without the agent layer noticing.
 *
 * `dataDir` is only used to show paths in thrown errors relative to it.
 */
export function buildIntegrationServer(
  name: string,
  defs: ToolDefinition[],
  opts: { dataDir?: string } = {},
): McpServer {
  const server = new McpServer(
    { name: `turminder-${name}`, version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  // The SDK would validate against the registered shape first and strip
  // unknown keys, and its failure text is a JSON-RPC error. The shape is still
  // registered so `tools/list` advertises the real schema; what it validates
  // is replaced with the pass-through below, and the handler is the boundary.
  if (typeof (server as unknown as Record<string, unknown>).validateToolInput !== 'function') {
    throw new Error(
      'the MCP SDK no longer has McpServer.validateToolInput; serve.ts relies on overriding it (§35.4.2)',
    );
  }
  (
    server as unknown as { validateToolInput: (t: unknown, a: unknown) => Promise<unknown> }
  ).validateToolInput = async (_tool, args) => args ?? {};
  const dataRoot = opts.dataDir ?? resolveDataDir();
  const relative = (text: string): string => text.split(dataRoot + path.sep).join('');

  const reply = (result: unknown, isError: boolean) => ({
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  });

  for (const def of defs) {
    const shape =
      def.args instanceof z.ZodObject
        ? (def.args.shape as Record<string, z.ZodTypeAny>)
        : undefined;
    server.registerTool(
      def.name,
      {
        description: def.description,
        ...(shape ? { inputSchema: shape } : {}),
        annotations: { readOnlyHint: def.tier === 'ro', destructiveHint: def.tier === 'se' },
      },
      async (args: unknown, extra: { _meta?: unknown; signal?: AbortSignal }) => {
        const ctx = contextFromMeta(extra?._meta, extra?.signal);
        try {
          const checked = validateArguments(def.args, args);
          if (!checked.ok) return reply(checked.failure, true);
          const result = await def.execute(checked.data, ctx);
          if (result === undefined || result === null) {
            return reply(toolError('tool_failed', 'the tool returned nothing'), true);
          }
          return reply(result, false);
        } catch (e) {
          return reply(toolError('tool_failed', relative(errMessage(e))), true);
        }
      },
    );
  }

  return server;
}
